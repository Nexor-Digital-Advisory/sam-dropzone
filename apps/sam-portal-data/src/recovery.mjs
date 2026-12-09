// HU-10-01 / DA-27: recover authorized query information.
//
// A recovery is a fresh authorized read: identity vigency and scope are revalidated at
// request time, and no stored result, cache or persistence layer is introduced.
// States are explicit so a revoked or unavailable recovery cannot look like a refresh.

import { fail } from "./errors.mjs";
import * as info from "./informational.mjs";
import { isPrincipalCurrent } from "./principal.mjs";
import { isPlainObject, isUuid } from "./validate.mjs";

const RESOURCES = Object.freeze(["projects", "tasks"]);

export function createRecoveryReader({ access, sources, now = Date.now } = {}) {
  if (!access || typeof access.authorize !== "function") throw new TypeError("A recovery reader needs access control.");
  if (!isPlainObject(sources)) throw new TypeError("A recovery reader needs read sources.");

  /**
   * @param {object} principal confirmed principal
   * @param {object} request { resource, workspace_id, query?, expected_generated_at? }
   */
  async function recover(principal, request = {}) {
    if (!isPrincipalCurrent(principal, { now })) {
      fail("identity_unverifiable", { reason: "expired" });
    }
    const resource = request.resource;
    if (!RESOURCES.includes(resource)) fail("invalid_query", { reason: "unknown_resource" });
    if (!isUuid(request.workspace_id)) fail("invalid_query", { reason: "missing_scope" });
    const query = request.query ?? {};
    if (!isPlainObject(query)) fail("invalid_query", { reason: "query_not_object" });

    // Fresh authorization: a prior grant is never reused as authority.
    let grant;
    try {
      grant = access.authorize(principal, {
        workspace_id: request.workspace_id,
        resource_type: resource,
      });
    } catch (error) {
      if (error?.code === "revoked") {
        return Object.freeze({ state: "revoked", resource, items: null, counts: info.withheld("revoked"), revalidated_at: new Date(now()).toISOString(), cache: false });
      }
      if (error?.code === "not_authorized" || error?.code === "identity_unverifiable") {
        return Object.freeze({ state: "scope_changed", resource, items: null, counts: info.withheld("outside_scope"), revalidated_at: new Date(now()).toISOString(), cache: false });
      }
      throw error;
    }

    const source = sources[resource];
    if (!source || typeof source.read !== "function") {
      return Object.freeze({
        state: "unavailable",
        resource,
        items: null,
        counts: info.unavailable("source_not_configured"),
        revalidated_at: grant.issued_at,
        cache: false,
      });
    }

    let envelope;
    try {
      envelope = await source.read(principal, query);
    } catch (error) {
      if (error?.code === "revoked") {
        return Object.freeze({ state: "revoked", resource, items: null, counts: info.withheld("revoked"), revalidated_at: grant.issued_at, cache: false });
      }
      if (error?.code === "not_authorized" || error?.code === "identity_unverifiable") {
        return Object.freeze({ state: "scope_changed", resource, items: null, counts: info.withheld("outside_scope"), revalidated_at: grant.issued_at, cache: false });
      }
      return Object.freeze({ state: "unavailable", resource, items: null, counts: info.unavailable("read_failed"), revalidated_at: grant.issued_at, cache: false });
    }

    if (!isPlainObject(envelope) || !Array.isArray(envelope.items)) {
      return Object.freeze({ state: "unavailable", resource, items: null, counts: info.unavailable("malformed_read"), revalidated_at: grant.issued_at, cache: false });
    }

    const unchanged = typeof request.expected_generated_at === "string"
      && typeof envelope.generated_at === "string"
      && request.expected_generated_at === envelope.generated_at
      && query.cursor === undefined;

    return Object.freeze({
      state: unchanged ? "unchanged" : "refreshed",
      resource,
      items: envelope.items,
      pagination: envelope.pagination ?? null,
      counts: envelope.counts ?? info.unknown("no_counts"),
      coverage: envelope.coverage ?? info.unknown("no_coverage"),
      generated_at: envelope.generated_at ?? null,
      revalidated_at: grant.issued_at,
      // No persistence was added: the caller receives the current read only.
      cache: false,
      stored: false,
    });
  }

  return Object.freeze({ recover });
}
