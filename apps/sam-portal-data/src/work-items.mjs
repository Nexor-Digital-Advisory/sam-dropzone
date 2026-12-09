// HU-05-01 / HU-05-02 / HU-05-03 — DA-08, DA-10, DA-11.
//
// Work-item reader over a portal.v1 tasks envelope. Owner, executor, situational
// status, execution and acceptance are separate dimensions:
//  - owner comes only from owner_id/owner_label (DEF-01);
//  - an assignment is the executor, never the owner;
//  - a missing assessment is `unknown`/`absent`, never "not accepted";
//  - dependencies, criteria and attempts are not carried by portal.v1, so they stay
//    unknown unless an admitted auxiliary source supplies them.

import { fail } from "./errors.mjs";
import { requireEnvelope } from "./envelope.mjs";
import * as info from "./informational.mjs";
import { createQuery } from "./query.mjs";
import { ownerFacts } from "./projects.mjs";

const workItemQuery = createQuery({
  filters: ["status", "priority", "project_id", "work_type"],
  searchable: ["search_text"],
});

const ACTIVE_ASSIGNMENT = new Set(["assigned", "in_progress"]);

function assignmentFacts(row, assignments) {
  if (assignments === null || assignments === undefined) {
    return Object.freeze({
      state: info.unknown("assignment_not_in_contract"),
      active: null,
      executor: info.unknown("assignment_not_in_contract"),
    });
  }
  const rows = assignments.filter((item) => item.work_item_id === row.id);
  if (rows.length === 0) {
    return Object.freeze({
      state: info.absent("no_assignment_recorded"),
      active: info.absent("no_assignment_recorded"),
      executor: info.absent("no_assignment_recorded"),
    });
  }
  const active = rows.filter((item) => ACTIVE_ASSIGNMENT.has(item.assignment_status) && item.released_at === null);
  const current = active.at(-1) ?? rows.at(-1);
  return Object.freeze({
    state: info.confirmed(rows.length, { basis: "oms.assignment" }),
    active: info.confirmed(active.length, { basis: "oms.assignment.assignment_status" }),
    consistent: active.length <= 1,
    executor: info.confirmed(current.agent_profile_id, { basis: "oms.assignment.agent_profile_id" }),
    assignment_status: info.confirmed(current.assignment_status),
    due_at: current.due_at === null ? info.absent("no_assignment_due") : info.confirmed(current.due_at),
    released_at: current.released_at === null ? info.absent("still_assigned") : info.confirmed(current.released_at),
  });
}

function acceptanceFacts(row, outcomes) {
  if (outcomes === null || outcomes === undefined) {
    return Object.freeze({
      state: info.unknown("outcome_not_in_contract"),
      accepted: info.unknown("outcome_not_in_contract"),
    });
  }
  const rows = outcomes.filter((item) => item.work_item_id === row.id);
  if (rows.length === 0) {
    return Object.freeze({
      state: info.absent("not_assessed"),
      accepted: info.absent("not_assessed"),
    });
  }
  const latest = rows.at(-1);
  return Object.freeze({
    state: info.confirmed(rows.length, { basis: "oms.outcome_assessment" }),
    accepted: typeof latest.accepted === "boolean" ? info.confirmed(latest.accepted) : info.unknown("accepted_not_recorded"),
    assessed_at: info.confirmed(latest.assessed_at ?? null),
    // Acceptance never rewrites the situational status.
    overrides_status: false,
  });
}

function projectRelation(row, projectIds) {
  if (row.project_id === null) {
    return Object.freeze({ state: info.STATE.ABSENT, reason: "standalone_work_item", project_id: null });
  }
  if (projectIds === null) {
    return Object.freeze({ state: info.STATE.UNKNOWN, reason: "project_source_not_supplied", project_id: row.project_id });
  }
  if (!projectIds.has(row.project_id)) {
    return Object.freeze({ state: info.STATE.UNKNOWN, reason: "project_not_confirmed", project_id: row.project_id });
  }
  return Object.freeze({
    state: info.STATE.CONFIRMED,
    project_id: row.project_id,
    basis: "portal.v1 task.project_id",
  });
}

export function workItemProjection(row, { assignments = null, outcomes = null, projectIds = null } = {}) {
  const assignment = assignmentFacts(row, assignments);
  const acceptance = acceptanceFacts(row, outcomes);
  return Object.freeze({
    id: row.id,
    workspace_id: row.workspace_id,
    project_id: row.project_id,
    code: row.code,
    title: row.title,
    status: row.status,
    priority: row.priority,
    work_type: row.work_type,
    owner: ownerFacts({ owner_label: row.owner_label, owner_principal_id: row.owner_id }),
    target_at: row.target_at === null ? info.absent("no_target") : info.confirmed(row.target_at),
    updated_at: row.updated_at,
    project: projectRelation(row, projectIds),
    assignment,
    // Three independent dimensions: a status change never implies an outcome.
    dimensions: Object.freeze({
      situation: info.confirmed(row.status, { basis: "portal.v1 task.status" }),
      execution: assignment.state,
      acceptance: acceptance.accepted,
      distinct: true,
      status_overrides_acceptance: false,
    }),
    search_text: [row.code ?? "", row.title, row.owner_label ?? ""].join(" "),
  });
}

export function createWorkItemReader({
  envelope, access, projects = null, assignments = null, outcomes = null, criteria = null, now = Date.now,
} = {}) {
  if (!access || typeof access.filterRows !== "function") throw new TypeError("A work-item reader needs access control.");
  const view = requireEnvelope(envelope, "tasks");
  const workspaceId = view.workspaceId;
  const projectIds = projects === null ? null : new Set(requireEnvelope(projects, "projects").document.items.map((row) => row.id));

  function scope(principal) {
    if (!workspaceId) fail("not_authorized", { reason: "no_workspace_scope" });
    return access.filterRows(principal, view.document.items, {
      workspace_id: workspaceId,
      resource_type: "tasks",
    });
  }

  function decorate(row) {
    return workItemProjection(row, { assignments, outcomes, projectIds });
  }

  function list(principal, raw = {}) {
    const filtered = scope(principal);
    const rows = filtered.rows.map(decorate);
    const result = workItemQuery.run(rows, raw);
    return Object.freeze({
      resource: "tasks",
      items: result.items,
      pagination: result.pagination,
      counts: result.counts,
      coverage: info.collectionOf({
        items: result.items,
        total: result.counts.total,
        basis: result.counts.basis,
        source: view.provenance.source,
        complete: view.complete,
        withheldCount: filtered.excluded.revoked,
      }),
      provenance: view.provenance,
      freshness: info.freshness(view.provenance.observedAt, { now }),
      excluded: filtered.excluded,
      def_01: Object.freeze({ owner_fields: ["owner_id", "owner_label"], executor_field: "oms.assignment.agent_profile_id" }),
    });
  }

  function resolve(principal, reference) {
    const filtered = scope(principal);
    const hasId = typeof reference?.id === "string";
    const hasCode = typeof reference?.code === "string";
    if (hasId === hasCode) fail("invalid_query", { reason: "one_identifier_required" });
    if (!hasId && Object.hasOwn(reference, "title")) fail("invalid_query", { reason: "title_is_not_identity" });
    const matches = hasId
      ? filtered.rows.filter((row) => row.id === reference.id)
      : filtered.rows.filter((row) => row.code === reference.code);
    if (matches.length === 0) fail("not_found", { reason: "work_item_not_in_scope" });
    if (matches.length > 1) fail("conflict", { reason: "ambiguous_code" });
    return Object.freeze({
      state: "confirmed",
      matched_by: hasId ? "id" : "code",
      work_item: decorate(matches[0]),
    });
  }

  function detail(principal, id) {
    const resolved = resolve(principal, { id });
    const row = resolved.work_item;
    const criteriaFacts = criteria === null || criteria === undefined
      ? info.unknown("criteria_not_in_contract")
      : info.collectionOf({
        items: criteria.filter((item) => item.work_item_id === id).map((item) => Object.freeze({
          id: item.id,
          ordinal: item.ordinal,
          criterion_text: item.criterion_text,
          required: item.required === true,
          verification_method: item.verification_method ?? null,
        })),
        total: criteria.filter((item) => item.work_item_id === id).length,
        basis: "scoped_rows",
        source: "oms.acceptance_criterion",
      });
    return Object.freeze({
      state: "confirmed",
      work_item: row,
      criteria: criteriaFacts,
      execution: row.assignment,
      acceptance: row.dimensions.acceptance,
      provenance: view.provenance,
    });
  }

  return Object.freeze({ list, resolve, detail, provenance: view.provenance });
}
