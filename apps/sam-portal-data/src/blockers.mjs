// HU-08-01 ... HU-08-05 — DA-18 ... DA-22.
//
// Blockers are read from oms.blocker rows. The table has no workspace or project
// column: scope and project come from the linked work item, so an unlinked blocker is
// never guessed into a project. A partial source never produces a confirmed zero.
//
// Owner, proposed action, authorized action, executed action, result and closure are
// separate facts. None of them is inferred from another.

import { fail } from "./errors.mjs";
import * as info from "./informational.mjs";
import { coverageOf, countsFor } from "./coverage.mjs";
import { ownerOf } from "./owner.mjs";
import { createQuery } from "./query.mjs";
import { countBy } from "./scope.mjs";
import { isDateTime, isPlainObject, isUuid, readClock } from "./validate.mjs";

export const BLOCKER_STATUS = Object.freeze(["open", "working", "resolved", "accepted", "closed"]);
export const BLOCKER_TYPE = Object.freeze([
  "approval", "dependency", "quota", "technical", "access", "information", "other",
]);
export const ACTION_STATES = Object.freeze(["proposed", "authorized", "executed"]);

const CLOSED_STATUS = new Set(["resolved", "accepted", "closed"]);

const blockerQuery = createQuery({ filters: ["status", "blocker_type", "project_id", "work_item_id"], searchable: ["search_text"] });

function ageInDays(openedAt, time) {
  const opened = Date.parse(openedAt);
  if (!Number.isFinite(opened) || time === null) return null;
  return Math.max(0, Math.floor((time - opened) / 86_400_000));
}

function ownerFacts(blocker, principalsById) {
  if (!blocker.owner_id) {
    // DEF-01: the row was read and `oms.blocker.owner_id` is null, so the absence is
    // declared by that column. It is not derived from a missing display label.
    return Object.freeze({
      ...ownerOf({ state: "absence_confirmed", evidence_ref: "oms.blocker.owner_id" }),
      reason: "no_blocker_owner",
      identity: info.absent("no_blocker_owner"),
      responsible: null,
      // The work-item assignee is not the blocker owner.
      executor_used_as_owner: false,
    });
  }
  const principal = principalsById.get(blocker.owner_id);
  if (!principal) {
    return Object.freeze({
      ...ownerOf({ state: info.STATE.UNKNOWN }),
      reason: "owner_not_resolved",
      identity: info.unknown("owner_not_resolved"),
      responsible: null,
      owner_id: blocker.owner_id,
      executor_used_as_owner: false,
    });
  }
  const named = principal.display_name !== null && principal.display_name !== undefined;
  return Object.freeze({
    ...ownerOf({
      state: named ? "confirmed_named" : "confirmed_unnamed",
      ref: principal.id,
      label: named ? principal.display_name : null,
      label_authorized: named ? true : null,
    }),
    identity: info.confirmed(Object.freeze({ principal_id: principal.id, display_name: principal.display_name ?? null })),
    responsible: principal.id,
    owner_id: principal.id,
    executor_used_as_owner: false,
  });
}

function actionView(row, principalsById, expectedState) {
  const person = (id) => {
    if (!id) return info.absent("not_recorded");
    const principal = principalsById.get(id);
    return principal ? info.confirmed(principal.id) : info.unknown("actor_not_resolved");
  };
  return Object.freeze({
    id: row.id,
    action_text: row.action_text,
    // The source state is authoritative; an authorized_by value never promotes a proposal.
    state: row.state === expectedState ? row.state : "inconsistent",
    proposed_by: person(row.proposed_by),
    authorized_by: person(row.authorized_by),
    authorized_at: row.authorized_at ? info.confirmed(row.authorized_at) : info.absent("not_authorized"),
    executed_at: row.executed_at ? info.confirmed(row.executed_at) : info.absent("not_executed"),
  });
}

export function createBlockerReader({
  blockers = null,
  workItems = null,
  projects = null,
  relations = null,
  actions = null,
  principals = [],
  access,
  workspaceId,
  complete = true,
  now = Date.now,
} = {}) {
  if (!access || typeof access.authorize !== "function" || typeof access.filterRows !== "function") {
    throw new TypeError("A blocker reader needs access control.");
  }
  if (!isUuid(workspaceId)) throw new TypeError("A blocker reader needs an authorized workspace identifier.");
  if (!Array.isArray(workItems)) throw new TypeError("A blocker reader needs the work items that carry scope.");
  const principalsById = new Map((principals ?? []).filter(isPlainObject).map((row) => [row.id, row]));
  const workItemsById = new Map(workItems.filter(isPlainObject).map((row) => [row.id, row]));
  const projectById = new Map((projects ?? []).filter(isPlainObject).map((row) => [row.id, row]));

  function authorize(principal, resourceId = null) {
    return access.authorize(principal, { workspace_id: workspaceId, resource_type: "blockers", resource_id: resourceId });
  }

  function placed(blocker) {
    const item = workItemsById.get(blocker.work_item_id);
    if (!item || item.workspace_id !== workspaceId) return null;
    return Object.freeze({
      ...blocker,
      workspace_id: item.workspace_id,
      project_id: item.project_id ?? null,
      work_item_title: item.title ?? null,
    });
  }

  function project(blocker) {
    const time = readClock(now);
    return Object.freeze({
      id: blocker.id,
      work_item_id: blocker.work_item_id,
      project_id: blocker.project_id,
      title: blocker.title,
      blocker_type: blocker.blocker_type,
      status: blocker.status,
      owner: ownerFacts(blocker, principalsById),
      opened_at: info.confirmed(blocker.opened_at),
      age_days: blocker.opened_at ? info.confirmed(ageInDays(blocker.opened_at, time)) : info.unknown("no_opened_at"),
      relation: info.confirmed(
        Object.freeze({ work_item_id: blocker.work_item_id, project_id: blocker.project_id }),
        { basis: "oms.blocker.work_item_id -> oms.work_item" },
      ),
      search_text: [blocker.title, blocker.blocker_type, blocker.status].join(" "),
    });
  }

  function list(principal, raw = {}) {
    authorize(principal);
    if (blockers === null || blockers === undefined) {
      return Object.freeze({
        resource: "blockers",
        items: Object.freeze([]),
        pagination: Object.freeze({ limit: 50, returned: 0, has_more: false, next_cursor: null, order: "updated_at_desc_id_asc" }),
        counts: Object.freeze({ total: null, basis: "unavailable" }),
        coverage: info.collectionOf({ basis: "unavailable", source: "oms.blocker" }),
        partial: true,
        definitive: false,
      });
    }
    if (!Array.isArray(blockers)) throw new TypeError("Invalid blocker source.");

    const placedRows = [];
    let unresolved = 0;
    let outside = 0;
    for (const row of blockers) {
      if (!isPlainObject(row) || !isUuid(row.id)) continue;
      const item = workItemsById.get(row.work_item_id);
      if (!item) {
        unresolved += 1;
        continue;
      }
      if (item.workspace_id !== workspaceId) {
        outside += 1;
        continue;
      }
      placedRows.push(placed(row));
    }

    const filtered = access.filterRows(principal, placedRows, {
      workspace_id: workspaceId,
      resource_type: "blockers",
    });
    const rows = filtered.rows.map(project);
    const result = blockerQuery.run(rows, raw);

    const measured = result.counts.total;
    // DEF-02: coverage is explicit per collection; a definitive total is impossible
    // while the source is partial, and an incomplete empty page is not a zero.
    const coverage = coverageOf({ sourceAvailable: true, complete: complete === true });
    const counts = countsFor({ coverage, total: measured });
    const absence = coverage !== "complete" && measured === 0
      ? info.STATE.UNKNOWN
      : (measured === 0 ? info.STATE.ABSENT : info.STATE.CONFIRMED);

    return Object.freeze({
      resource: "blockers",
      items: result.items,
      pagination: result.pagination,
      counts,
      aggregates: Object.freeze({
        by_status: countBy(result.items, (row) => row.status),
        by_type: countBy(result.items, (row) => row.blocker_type),
      }),
      coverage: Object.freeze({
        ...info.collectionOf({
          items: result.items,
          total: measured,
          basis: "scoped_rows",
          source: "oms.blocker",
          complete: coverage === "complete",
          withheldCount: filtered.excluded.revoked,
        }),
        coverage,
        counts_basis: counts.basis,
      }),
      partial: !complete,
      definitive: complete,
      absence,
      excluded: Object.freeze({
        ...filtered.excluded,
        out_of_scope: filtered.excluded.out_of_scope + outside,
        unresolved_scope: unresolved,
      }),
      provenance: Object.freeze({ source: "postgresql:oms", tables: ["oms.blocker", "oms.work_item"], complete }),
    });
  }

  function resolve(principal, reference) {
    authorize(principal);
    if (typeof reference?.id !== "string") fail("invalid_query", { reason: "one_identifier_required" });
    if (Object.hasOwn(reference, "title")) fail("invalid_query", { reason: "title_is_not_identity" });
    if (blockers === null || !Array.isArray(blockers)) fail("unavailable", { reason: "blocker_source_not_supplied" });
    const rows = blockers.map(placed).filter(Boolean);
    const match = rows.find((row) => row.id === reference.id);
    if (!match) fail("not_found", { reason: "blocker_not_in_scope" });
    if (reference.work_item_id !== undefined && reference.work_item_id !== match.work_item_id) {
      fail("conflict", { reason: "work_item_mismatch" });
    }
    access.authorize(principal, { workspace_id: workspaceId, resource_type: "blockers", resource_id: match.id });
    return Object.freeze({ state: "confirmed", matched_by: "id", blocker: project(match) });
  }

  function detail(principal, id) {
    const resolved = resolve(principal, { id });
    const rows = blockers.map(placed).filter(Boolean);
    const row = rows.find((item) => item.id === id);
    const affected = relations === null || relations === undefined
      ? info.unknown("relation_source_not_supplied")
      : info.confirmed(
        Object.freeze(relations
          .filter((link) => link.source_work_item_id === row.work_item_id || link.target_work_item_id === row.work_item_id)
          .map((link) => Object.freeze({
            relation_type: link.relation_type,
            other_work_item_id: link.source_work_item_id === row.work_item_id ? link.target_work_item_id : link.source_work_item_id,
          }))),
        { basis: "oms.work_item_relation" },
      );
    return Object.freeze({
      state: "confirmed",
      blocker: resolved.blocker,
      reason: Object.freeze({
        blocker_type: info.confirmed(row.blocker_type),
        details: row.details ? info.confirmed(row.details) : info.absent("no_details"),
      }),
      impact: Object.freeze({
        affected,
        cardinality: affected.state === "confirmed"
          ? info.confirmed(new Set(affected.value.map((link) => link.other_work_item_id)).size)
          : info.unknown(affected.reason ?? "impact_unavailable"),
        declared_impact: info.unknown("no_impact_field_in_schema"),
      }),
      project: row.project_id
        ? (projectById.has(row.project_id)
          ? info.confirmed(row.project_id)
          : info.unknown("project_not_confirmed"))
        : info.absent("work_item_has_no_project"),
    });
  }

  function ownership(principal, id) {
    const resolved = resolve(principal, { id });
    return Object.freeze({
      state: resolved.blocker.owner.state,
      owner: resolved.blocker.owner,
      inferred: false,
    });
  }

  function actionsOf(principal, id) {
    const resolved = resolve(principal, { id });
    const groups = { proposed: [], authorized: [], executed: [] };
    if (actions === null || actions === undefined) {
      return Object.freeze({
        state: info.STATE.UNAVAILABLE,
        reason: "action_source_not_supplied",
        proposed: info.unavailable("action_source_not_supplied"),
        authorized: info.unavailable("action_source_not_supplied"),
        executed: info.unavailable("action_source_not_supplied"),
        blocker_id: resolved.blocker.id,
      });
    }
    for (const row of actions.filter((item) => item.blocker_id === resolved.blocker.id)) {
      if (!ACTION_STATES.includes(row.state)) continue;
      groups[row.state].push(actionView(row, principalsById, row.state));
    }
    return Object.freeze({
      state: info.STATE.CONFIRMED,
      total: groups.proposed.length + groups.authorized.length + groups.executed.length,
      proposed: info.collectionOf({ items: groups.proposed, total: groups.proposed.length, source: "oms.approval_request" }),
      authorized: info.collectionOf({ items: groups.authorized, total: groups.authorized.length, source: "oms.approval_decision" }),
      executed: info.collectionOf({ items: groups.executed, total: groups.executed.length, source: "oms.audit_event" }),
      blocker_id: resolved.blocker.id,
      inferred: false,
    });
  }

  function resolutionOf(principal, id) {
    const resolved = resolve(principal, { id });
    const rows = blockers.map(placed).filter(Boolean);
    const row = rows.find((item) => item.id === id);
    const closedByStatus = CLOSED_STATUS.has(row.status);
    let closure;
    if (!row.resolved_at) {
      closure = closedByStatus
        ? info.unknown("closed_status_without_resolved_at")
        : info.absent("not_resolved");
    } else if (!closedByStatus) {
      closure = info.unknown("resolved_at_with_open_status");
    } else {
      closure = info.confirmed(true, { basis: "oms.blocker.resolved_at+status" });
    }
    const executed = actionsOf(principal, id).executed;
    return Object.freeze({
      action: executed.state === "confirmed" ? info.confirmed(executed.total) : executed,
      result: row.resolution ? info.confirmed(row.resolution) : info.absent("no_resolution_text"),
      closure,
      status: info.confirmed(row.status),
      resolved_at: row.resolved_at ? info.confirmed(row.resolved_at) : info.absent("not_resolved"),
      evidence_ref: row.evidence_ref ? info.confirmed(row.evidence_ref) : info.absent("no_evidence"),
      // Action, result and closure are never collapsed into one another.
      distinct: true,
      collapsed: false,
    });
  }

  return Object.freeze({ list, resolve, detail, ownership, actions: actionsOf, resolution: resolutionOf });
}

export { isDateTime };
