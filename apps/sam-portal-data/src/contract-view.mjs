// Serialisation boundary between the internal reader projections and the published
// DATA contract. Each view returns only fields the contract declares, so a reader
// change cannot silently alter the wire shape: a missing field throws here and the
// contract example build fails.

import { FACT_STATES } from "./contract-spec.mjs";
import { STATE } from "./informational.mjs";
import { displayableOwner } from "./owner.mjs";

const CONTRACT_VERSION = "portal-data.v1";

function req(object, keys, label) {
  const missing = keys.filter((key) => object === null || object === undefined || !Object.hasOwn(object, key));
  if (missing.length > 0) throw new TypeError(`${label} is missing ${missing.join(", ")}`);
  return object;
}

function owner(value, label) {
  // The read is authorized, so a label that exists may be shown; the flag is explicit.
  const fact = displayableOwner(value);
  req(fact, ["state", "ref", "label", "evidence_ref"], label);
  return {
    state: fact.state,
    ref: fact.ref ?? null,
    label: fact.label ?? null,
    label_authorized: fact.label === null ? null : fact.label_authorized === true,
    evidence_ref: fact.evidence_ref ?? null,
    identity_proven: fact.identity_proven === true,
    executor_used_as_owner: false,
  };
}

function envelope(operation, {
  resource, state = STATE.CONFIRMED, authority = "server_derived_membership",
  generatedAt, provenance = {}, warnings = [], data = null, items = null,
  counts = null, coverage = null, pagination = null,
}) {
  const response = {
    contract_version: CONTRACT_VERSION,
    // Namespaced: portal.v1 also declares projects.list and tasks.list.
    operation: operation.startsWith("data.") ? operation : `data.${operation}`,
    resource,
    state,
    generated_at: generatedAt,
    authority,
    provenance: {
      source: provenance.source ?? "synthetic:fixture",
      observed_at: provenance.observed_at ?? null,
      workspace_id: provenance.workspace_id ?? null,
    },
    warnings: [...warnings],
  };
  if (items !== null) response.items = items;
  if (data !== null) response.data = data;
  if (counts !== null) response.counts = { total: counts.total ?? null, basis: counts.basis };
  if (coverage !== null) response.coverage = coverage;
  if (pagination !== null) response.pagination = pagination;
  return response;
}

const project = (row) => ({
  id: row.id,
  code: row.code,
  name: row.name,
  status: row.status,
  priority: row.priority ?? null,
  owner: owner(row.owner, "project.owner"),
  updated_at: row.updated_at,
});

const workItem = (row) => ({
  id: row.id,
  code: row.code ?? null,
  title: row.title,
  status: row.status,
  priority: row.priority ?? null,
  work_type: row.work_type,
  owner: owner(row.owner, "workItem.owner"),
  project_id: row.project_id ?? null,
  evidence_id: row.evidence_id ?? null,
  updated_at: row.updated_at,
});

const blocker = (row) => ({
  id: row.id,
  title: row.title,
  blocker_type: row.blocker_type,
  status: row.status,
  owner: owner(row.owner, "blocker.owner"),
  requester: row.requester ?? null,
  resolution_owner: row.resolution_owner ?? null,
  approver: row.approver ?? null,
  work_item_id: row.work_item_id,
  project_id: row.project_id ?? null,
  // The reader carries a fact here; the contract carries its confirmed value.
  opened_at: typeof row.opened_at === "string" ? row.opened_at : row.opened_at.value,
});

const actor = (row) => ({
  kind: row.kind,
  principal_id: row.principal_id ?? null,
  agent_profile_id: row.agent_profile_id ?? null,
  name: row.name,
  definition: row.definition,
  deployment_count: row.deployment_count,
});

function pageCoverage(page) {
  return { coverage: page.coverage?.coverage ?? (page.coverage?.complete ? "complete" : "partial"),
    complete: page.coverage?.complete === true,
    partial: page.coverage?.partial === true,
    total: page.coverage?.total ?? null };
}

const provenanceOf = (source, workspaceId) => ({ source, observed_at: null, workspace_id: workspaceId });

export const VIEWS = Object.freeze({
  "identity.principal": (result, { generatedAt }) => envelope("identity.principal", {
    resource: "principal", authority: "server_verifier", generatedAt,
    data: {
      principal_id: result.principal_id,
      actor_kind: result.actor_kind,
      authorization: result.authorization,
      authenticated_at: result.authenticated_at,
      valid_until: result.valid_until,
      attribution: result.attribution,
      // No credential material is ever carried into a response.
      minimised: true,
    },
  }),

  "authorization.scope": (result, { generatedAt, workspaceId }) => envelope("authorization.scope", {
    resource: "authorization", generatedAt, provenance: provenanceOf("server_derived_membership", workspaceId),
    data: {
      granted: true,
      allowed: result.rows.length,
      excluded: { out_of_scope: result.excluded.out_of_scope ?? 0, revoked: result.excluded.revoked ?? 0 },
      scope: { workspace_id: workspaceId },
    },
  }),

  "authorization.revocation": (grant, { generatedAt, workspaceId }) => envelope("authorization.revocation", {
    resource: "authorization", generatedAt, provenance: provenanceOf("server_derived_membership", workspaceId),
    data: { granted: true, issued_at: grant.issued_at ?? null, scope: { workspace_id: workspaceId } },
  }),

  "informational.states": (_, { generatedAt }) => envelope("informational.states", {
    resource: "informational", authority: "server_derived", generatedAt,
    data: {
      vocabulary: [...FACT_STATES],
      examples: {
        confirmed: { state: "confirmed", value: 3, reason: null, basis: "scoped_rows" },
        absent: { state: "absent", value: null, reason: "recorded_absent", basis: null },
        unknown: { state: "unknown", value: null, reason: "not_carried", basis: null },
        unavailable: { state: "unavailable", value: null, reason: "source_unavailable", basis: null },
        withheld: { state: "withheld", value: null, reason: "not_authorized", basis: null },
      },
      rules: { zero_requires_complete_coverage: true, withheld_is_not_zero: true },
    },
  }),

  "traceability.events": (result, { generatedAt, workspaceId }) => envelope("traceability.events", {
    resource: "events", state: result.state, generatedAt,
    provenance: provenanceOf("oms.work_item_event", workspaceId),
    items: result.items.map((row) => req(row, ["id", "event_type", "occurred_at", "attribution", "payload", "minimised"], "event") && ({
      id: row.id, event_type: row.event_type, occurred_at: row.occurred_at,
      attribution: row.attribution, payload: row.payload, minimised: true,
    })),
    counts: result.total === null ? { total: null, basis: "unavailable" } : { total: result.total, basis: "scoped_rows" },
  }),

  "directory.actors.list": (page, { generatedAt, workspaceId }) => envelope("directory.actors.list", {
    resource: "directory", generatedAt, provenance: provenanceOf("oms.principal+oms.agent_profile", workspaceId),
    items: page.items.map(actor), counts: page.counts, coverage: pageCoverage(page), pagination: page.pagination,
  }),

  "directory.actors.get": (result, { generatedAt, workspaceId }) => envelope("directory.actors.get", {
    resource: "directory", generatedAt, provenance: provenanceOf("oms.principal+oms.agent_profile", workspaceId),
    data: { matched_by: result.matched_by, actor: actor(result.actor) },
  }),

  "directory.definition.get": (fact, { generatedAt, workspaceId }) => envelope("directory.definition.get", {
    resource: "directory", generatedAt, provenance: provenanceOf("oms.agent_profile", workspaceId),
    data: { definition: fact },
  }),

  "directory.deployments.list": (result, { generatedAt, workspaceId }) => envelope("directory.deployments.list", {
    resource: "directory", state: result.state, generatedAt,
    provenance: provenanceOf("oms.agent_deployment", workspaceId),
    items: result.items.map((row) => req(row, ["id", "agent_profile_id", "deployment_code", "status", "observed_at", "freshness"], "deployment") && ({
      id: row.id, agent_profile_id: row.agent_profile_id, deployment_code: row.deployment_code,
      status: row.status, observed_at: row.observed_at, freshness: row.freshness,
    })),
    counts: result.total === null ? { total: null, basis: "unavailable" } : { total: result.total, basis: "scoped_rows" },
  }),

  "directory.operations.get": (result, { generatedAt, workspaceId }) => envelope("directory.operations.get", {
    resource: "directory", generatedAt, provenance: provenanceOf("oms.agent_deployment", workspaceId),
    data: {
      agent_profile_id: result.agent_profile_id,
      dimensions: result.dimensions,
      declared_status: result.declared_status,
      eligibility: result.eligibility,
      eligible: result.eligible,
      distinct: result.distinct,
      health_inferred: result.health_inferred,
    },
  }),

  "directory.exceptions.list": (result, { generatedAt, workspaceId }) => envelope("directory.exceptions.list", {
    resource: "directory", state: result.state, generatedAt,
    provenance: provenanceOf("oms.agent_profile+oms.agent_deployment", workspaceId),
    items: result.items.map((row) => req(row, ["id", "kind", "subject_type", "subject_id", "detail", "survivor", "merged"], "exception") && ({
      id: row.id, kind: row.kind, subject_type: row.subject_type, subject_id: row.subject_id,
      detail: row.detail, survivor: null, merged: false,
    })),
    counts: result.total === null ? { total: null, basis: "unavailable" } : { total: result.total, basis: "scoped_rows" },
  }),

  "projects.list": (page, { generatedAt, workspaceId }) => envelope("projects.list", {
    resource: "projects", generatedAt, provenance: provenanceOf("portal.v1", workspaceId),
    items: page.items.map(project), counts: page.counts, coverage: pageCoverage(page), pagination: page.pagination,
  }),

  "projects.resolve": (result, { generatedAt, workspaceId }) => envelope("projects.resolve", {
    resource: "projects", generatedAt, provenance: provenanceOf("portal.v1", workspaceId),
    data: { matched_by: result.matched_by, project: project(result.project) },
  }),

  "projects.detail": (result, { generatedAt, workspaceId }) => envelope("projects.detail", {
    resource: "projects", generatedAt, provenance: provenanceOf("portal.v1", workspaceId),
    data: { project: project(result.project), relations: result.relations },
  }),

  "work-items.list": (page, { generatedAt, workspaceId }) => envelope("work-items.list", {
    resource: "tasks", generatedAt, provenance: provenanceOf("portal.v1", workspaceId),
    items: page.items.map(workItem), counts: page.counts, coverage: pageCoverage(page), pagination: page.pagination,
  }),

  "work-items.resolve": (result, { generatedAt, workspaceId }) => envelope("work-items.resolve", {
    resource: "tasks", generatedAt, provenance: provenanceOf("portal.v1", workspaceId),
    data: { matched_by: result.matched_by, work_item: workItem(result.work_item) },
  }),

  "work-items.detail": (result, { generatedAt, workspaceId }) => envelope("work-items.detail", {
    resource: "tasks", generatedAt, provenance: provenanceOf("portal.v1", workspaceId),
    data: {
      work_item: workItem(result.work_item),
      dimensions: result.work_item.dimensions,
      criteria: result.criteria,
      acceptance: result.acceptance,
    },
  }),

  "blockers.list": (page, { generatedAt, workspaceId }) => envelope("blockers.list", {
    resource: "blockers", state: page.absence === STATE.UNKNOWN ? STATE.UNKNOWN : STATE.CONFIRMED, generatedAt,
    provenance: provenanceOf("oms.blocker", workspaceId),
    items: page.items.map(blocker), counts: page.counts, coverage: pageCoverage(page), pagination: page.pagination,
    warnings: page.definitive === false ? ["coverage_partial"] : [],
  }),

  "blockers.resolve": (result, { generatedAt, workspaceId }) => envelope("blockers.resolve", {
    resource: "blockers", generatedAt, provenance: provenanceOf("oms.blocker", workspaceId),
    data: { matched_by: result.matched_by, blocker: blocker(result.blocker) },
  }),

  "blockers.detail": (result, { generatedAt, workspaceId }) => envelope("blockers.detail", {
    resource: "blockers", generatedAt, provenance: provenanceOf("oms.blocker", workspaceId),
    data: { blocker: blocker(result.blocker), reason: result.reason, impact: result.impact, project: result.project },
  }),

  "blockers.ownership": (result, { generatedAt, workspaceId }) => envelope("blockers.ownership", {
    resource: "blockers", state: result.owner.state.startsWith("confirmed") ? STATE.CONFIRMED
      : result.owner.state === "absence_confirmed" ? STATE.ABSENT : result.owner.state,
    generatedAt, provenance: provenanceOf("oms.blocker", workspaceId),
    data: { owner: owner(result.owner, "blocker.owner"), actions: result.actions, inferred: result.inferred },
  }),

  "blockers.resolution": (result, { generatedAt, workspaceId }) => envelope("blockers.resolution", {
    resource: "blockers", generatedAt, provenance: provenanceOf("oms.blocker", workspaceId),
    data: {
      action: result.action, result: result.result, closure: result.closure, status: result.status,
      resolved_at: result.resolved_at, evidence_ref: result.evidence_ref, distinct: result.distinct,
    },
  }),

  "references.list": (result, { generatedAt, workspaceId }) => envelope("references.list", {
    resource: "references", state: result.state, generatedAt,
    provenance: provenanceOf("oms.document_ref+oms.evidence_ref", workspaceId),
    items: result.documents.items.map((row) => req(row, ["id", "title", "document_type", "external_system", "canonical_url", "status", "content_hash"], "reference") && ({
      id: row.id, title: row.title, document_type: row.document_type,
      external_system: row.external_system, canonical_url: row.canonical_url, content_hash: row.content_hash, status: row.status,
    })),
    counts: { total: result.total, basis: "scoped_rows" },
    warnings: ["work_item_document_link_unknown"],
  }),

  "references.detail": (result, { generatedAt, workspaceId }) => envelope("references.detail", {
    resource: "references", generatedAt, provenance: provenanceOf("oms.document_ref+oms.document_version", workspaceId),
    data: {
      document: result.document,
      current: result.current,
      approved: result.approved,
      vigent: result.vigent,
      recent_is_approved: result.recent_is_approved,
      multiple_approved: result.multiple_approved,
      versions: result.versions,
    },
  }),

  "evidence.detail": (result, { generatedAt, workspaceId }) => envelope("evidence.detail", {
    resource: "evidence", generatedAt, provenance: provenanceOf("oms.evidence_ref+oms.outcome_assessment", workspaceId),
    data: { content_hash: result.content_hash, dimensions: result.dimensions, distinct: result.distinct, collapsed: result.collapsed },
  }),

  "references.open": (result, { generatedAt, workspaceId }) => envelope("references.open", {
    resource: "references", state: result.state, authority: "open_policy", generatedAt,
    provenance: provenanceOf("oms.document_ref", workspaceId),
    data: {
      state: result.state, href: result.href, document_id: result.document_id,
      classification: result.classification, checked_at: result.checked_at,
      basis: result.basis, cached: false,
    },
  }),

  "recovery.read": (result, { generatedAt, workspaceId }) => envelope("recovery.read", {
    resource: result.resource, state: result.state, generatedAt,
    provenance: provenanceOf("postgresql:oms", workspaceId),
    data: {
      state: result.state, resource: result.resource, cache: result.cache, stored: result.stored,
      revalidated_at: result.revalidated_at, generated_at: result.generated_at ?? null,
    },
    counts: result.counts && Number.isSafeInteger(result.counts.total)
      ? { total: result.counts.total, basis: result.counts.basis ?? "scoped_rows" }
      : { total: null, basis: "unavailable" },
  }),
});
