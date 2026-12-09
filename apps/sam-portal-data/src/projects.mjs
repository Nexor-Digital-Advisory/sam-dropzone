// HU-04-01 / HU-04-02 / HU-04-03 — DA-06, DA-07, DA-09.
//
// Project reader over a portal.v1 projects envelope:
//  - authorization is applied before filters, ordering, pagination and counts;
//  - DEF-01: the owner is read only from owner_principal_id/owner_label. An executor
//    or assignee never becomes the owner, and a label without a principal is a
//    confirmed label with an unknown principal, not a fabricated identity;
//  - resolution is by id or exact code. A name never resolves and equal codes are a
//    conflict, never a merge.

import { fail } from "./errors.mjs";
import { requireEnvelope } from "./envelope.mjs";
import * as info from "./informational.mjs";
import { ownerFacts } from "./owner.mjs";
import { createQuery } from "./query.mjs";

const projectQuery = createQuery({
  filters: ["status", "priority"],
  searchable: ["search_text"],
});

export function projectProjection(row) {
  return Object.freeze({
    id: row.id,
    workspace_id: row.workspace_id,
    code: row.code,
    name: row.name,
    status: row.status,
    priority: row.priority,
    objective: info.confirmed(row.objective),
    portfolio: row.portfolio_id === null ? info.absent("no_portfolio") : info.confirmed(row.portfolio_id),
    owner: ownerFacts(row),
    target_date: row.target_date === null ? info.absent("no_target_date") : info.confirmed(row.target_date),
    updated_at: row.updated_at,
    search_text: [row.code, row.name, row.objective, row.owner_label ?? ""].join(" "),
  });
}

export function createProjectReader({ envelope, access, now = Date.now, staleAfterMs = null } = {}) {
  if (!access || typeof access.filterRows !== "function") throw new TypeError("A project reader needs access control.");
  const view = requireEnvelope(envelope, "projects");
  const workspaceId = view.workspaceId;

  function scope(principal) {
    if (!workspaceId) fail("not_authorized", { reason: "no_workspace_scope" });
    return access.filterRows(principal, view.document.items, {
      workspace_id: workspaceId,
      resource_type: "projects",
    });
  }

  function list(principal, raw = {}) {
    const filtered = scope(principal);
    const rows = filtered.rows.map(projectProjection);
    const result = projectQuery.run(rows, raw);
    return Object.freeze({
      resource: "projects",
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
      freshness: info.freshness(view.provenance.observedAt, { now, staleAfterMs }),
      excluded: filtered.excluded,
      def_01: Object.freeze({ owner_fields: ["owner_principal_id", "owner_label"], executor_as_owner: false }),
    });
  }

  function resolve(principal, reference) {
    const filtered = scope(principal);
    const hasId = typeof reference?.id === "string";
    const hasCode = typeof reference?.code === "string";
    if (hasId === hasCode) fail("invalid_query", { reason: "one_identifier_required" });
    if (!hasId && Object.hasOwn(reference, "name")) fail("invalid_query", { reason: "name_is_not_identity" });

    const matches = hasId
      ? filtered.rows.filter((row) => row.id === reference.id)
      : filtered.rows.filter((row) => row.code === reference.code);
    if (matches.length === 0) fail("not_found", { reason: "project_not_in_scope" });
    if (matches.length > 1) fail("conflict", { reason: "ambiguous_code" });
    return Object.freeze({
      state: "confirmed",
      matched_by: hasId ? "id" : "code",
      project: projectProjection(matches[0]),
    });
  }

  function detail(principal, id, { tasks = null, blockers = null } = {}) {
    const resolved = resolve(principal, { id });
    const taskFacts = tasks === null
      ? info.unavailable("tasks_source_not_supplied")
      : tasksFor(principal, id, tasks);
    const blockerFacts = blockers === null
      ? info.unavailable("blockers_source_not_supplied")
      : blockersFor(id, blockers);
    return Object.freeze({
      state: "confirmed",
      project: resolved.project,
      relations: Object.freeze({
        tasks: taskFacts,
        blockers: blockerFacts,
      }),
      provenance: view.provenance,
    });
  }

  function tasksFor(principal, projectId, taskEnvelope) {
    const taskView = requireEnvelope(taskEnvelope, "tasks");
    if (!workspaceId) fail("not_authorized", { reason: "no_workspace_scope" });
    const filtered = access.filterRows(principal, taskView.document.items, {
      workspace_id: workspaceId,
      resource_type: "tasks",
    });
    const related = filtered.rows.filter((row) => row.project_id === projectId);
    return info.collectionOf({
      items: Object.freeze(related.map((row) => Object.freeze({
        id: row.id,
        title: row.title,
        status: row.status,
        priority: row.priority,
        relation: info.confirmed(projectId, { basis: "portal.v1 task.project_id" }),
      }))),
      total: related.length,
      basis: "scoped_rows",
      source: taskView.provenance.source,
      complete: taskView.complete,
      withheldCount: filtered.excluded.revoked,
    });
  }

  function blockersFor(projectId, blockerRows) {
    const related = blockerRows.filter((row) => row.project_id === projectId);
    return info.collectionOf({
      items: Object.freeze(related.map((row) => Object.freeze({
        id: row.id,
        title: row.title,
        state: row.status,
        relation: info.confirmed(projectId, { basis: "oms.blocker.work_item_id -> oms.work_item.project_id" }),
      }))),
      total: related.length,
      basis: "scoped_rows",
      source: "oms.blocker",
      complete: true,
    });
  }

  return Object.freeze({ list, resolve, detail, provenance: view.provenance });
}

// Re-exported so a consumer of the previous shape keeps one import path.
export { ownerFacts };
