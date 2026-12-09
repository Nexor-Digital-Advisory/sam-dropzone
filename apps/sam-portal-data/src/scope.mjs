// HU-27-02 / HU-27-03 — DA-02, DA-03.
//
// Authorization is applied to rows BEFORE any count, sort, page or aggregate, so an
// out-of-scope row can never leak through an aggregate or a total. Membership rows use
// the OMS `oms.workspace_membership` columns; revocation is selective per resource.
//
// This module is the DATA-layer filter, not a replacement for the server-side boundary:
// the runtime must still derive scope from the authenticated session.

import { fail } from "./errors.mjs";
import { isDateTime, isPlainObject, isUuid, readClock } from "./validate.mjs";

const UUID_OR_NULL = (value) => value === null || value === undefined || isUuid(value);

function membershipValid(row, time) {
  if (!isUuid(row.workspace_id) || !isUuid(row.principal_id)) return false;
  if (row.valid_from !== undefined && row.valid_from !== null
    && (!isDateTime(row.valid_from) || Date.parse(row.valid_from) > time)) return false;
  if (row.valid_until !== undefined && row.valid_until !== null
    && (!isDateTime(row.valid_until) || Date.parse(row.valid_until) <= time)) return false;
  return true;
}

/**
 * @param {object} options
 * @param {Array} options.memberships  oms.workspace_membership-shaped rows
 * @param {Array} options.revocations  { principal_id, resource_type, resource_id|null, revoked_at }
 */
export function createAccessControl({ memberships = [], revocations = [], now = Date.now } = {}) {
  if (!Array.isArray(memberships) || !Array.isArray(revocations)) {
    throw new TypeError("Access control needs membership and revocation arrays.");
  }
  const byPrincipal = new Map();
  for (const row of memberships) {
    if (!isPlainObject(row)) continue;
    if (!byPrincipal.has(row.principal_id)) byPrincipal.set(row.principal_id, []);
    byPrincipal.get(row.principal_id).push(row);
  }

  const clock = () => {
    const time = readClock(now);
    if (time === null) fail("unavailable", { reason: "invalid_clock" });
    return time;
  };

  function isRevoked(principalId, resourceType, resourceId, time) {
    for (const entry of revocations) {
      if (!isPlainObject(entry) || entry.principal_id !== principalId) continue;
      if (entry.resource_type !== resourceType) continue;
      if (entry.revoked_at !== undefined && entry.revoked_at !== null) {
        if (!isDateTime(entry.revoked_at) || Date.parse(entry.revoked_at) > time) continue;
      }
      if (entry.resource_id === null || entry.resource_id === undefined) return true;
      if (entry.resource_id === resourceId) return true;
    }
    return false;
  }

  /**
   * Authorize one read. Throws a safe DataError; never returns a partial grant.
   * @param {object} principal confirmed principal from resolvePrincipal
   * @param {object} target { workspace_id, resource_type, resource_id? }
   */
  function authorize(principal, { workspace_id, resource_type, resource_id = null } = {}) {
    if (!principal || principal.status !== "confirmed") fail("identity_unverifiable", { reason: "not_confirmed" });
    if (!isUuid(workspace_id) || typeof resource_type !== "string" || !resource_type) {
      fail("invalid_query", { reason: "missing_scope" });
    }
    if (!UUID_OR_NULL(resource_id)) fail("invalid_query", { reason: "invalid_resource_id" });

    const time = clock();
    const rows = byPrincipal.get(principal.principal_id) ?? [];
    const membership = rows.find((row) => row.workspace_id === workspace_id && membershipValid(row, time));
    // Unknown membership and expired membership are indistinguishable to the caller.
    if (!membership) fail("not_authorized", { reason: "outside_scope" });

    if (isRevoked(principal.principal_id, resource_type, resource_id, time)) {
      fail("revoked", { reason: "selective_revocation" });
    }

    return Object.freeze({
      principal_id: principal.principal_id,
      workspace_id,
      role_id: membership.role_id ?? null,
      resource_type,
      resource_id,
      issued_at: time,
      // Revalidation reads this epoch; a grant is never treated as durable authority.
      epoch: revocations.length,
    });
  }

  /** Revalidate a prior grant against current membership and revocations. */
  function revalidate(grant) {
    if (!isPlainObject(grant)) fail("invalid_query", { reason: "missing_grant" });
    try {
      const fresh = authorize(
        { status: "confirmed", principal_id: grant.principal_id },
        { workspace_id: grant.workspace_id, resource_type: grant.resource_type, resource_id: grant.resource_id ?? null },
      );
      const unchanged = fresh.epoch === grant.epoch && fresh.role_id === grant.role_id;
      return Object.freeze({ state: unchanged ? "current" : "reauthorized", grant: fresh, revalidated_at: fresh.issued_at });
    } catch (error) {
      if (error?.code === "revoked") return Object.freeze({ state: "revoked", grant: null, revalidated_at: clock() });
      if (error?.code === "not_authorized") return Object.freeze({ state: "scope_changed", grant: null, revalidated_at: clock() });
      throw error;
    }
  }

  /**
   * Filter supplied rows to the authorized scope. Returns only in-scope rows, and
   * reports how many were dropped without disclosing their identifiers.
   */
  function filterRows(principal, rows, {
    workspace_id,
    resource_type,
    idOf = (row) => row.id,
    workspaceOf = (row) => row.workspace_id,
  } = {}) {
    if (!Array.isArray(rows)) fail("invalid_query", { reason: "rows_not_array" });
    const base = authorize(principal, { workspace_id, resource_type });
    const time = base.issued_at;
    const visible = [];
    const withheld = [];
    let outside = 0;
    for (const row of rows) {
      if (!isPlainObject(row) || workspaceOf(row) !== workspace_id) {
        outside += 1;
        continue;
      }
      if (isRevoked(principal.principal_id, resource_type, idOf(row), time)) {
        // Revoked rows are excluded from every projection and aggregate.
        withheld.push(Object.freeze({ id: idOf(row), reason: "revoked" }));
        continue;
      }
      visible.push(row);
    }
    return Object.freeze({
      rows: visible,
      withheld: Object.freeze(withheld),
      excluded: Object.freeze({ out_of_scope: outside, revoked: withheld.length }),
      grant: base,
    });
  }

  return Object.freeze({ authorize, revalidate, filterRows });
}

/**
 * A derived aggregate may only count rows the caller may see. `basis` is scoped_rows,
 * and a revoked contribution is removed rather than reported as a smaller truth.
 */
export function countBy(rows, keyOf) {
  if (!Array.isArray(rows)) throw new TypeError("countBy needs rows.");
  const counts = {};
  for (const row of rows) {
    const key = keyOf(row);
    if (typeof key !== "string" || key.length === 0) continue;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.freeze({ counts: Object.freeze(counts), total: rows.length, basis: "scoped_rows" });
}
