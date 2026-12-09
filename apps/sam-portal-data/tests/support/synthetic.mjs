// Synthetic rows for isolated DATA-layer tests. Every identifier is reserved for
// tests and no row was read from a real OMS deployment. Where a test needs a
// portal.v1 document it is built here with the pinned contract shape.

import { resolvePrincipal } from "../../src/principal.mjs";
import { createAccessControl } from "../../src/scope.mjs";

export const IDS = Object.freeze({
  WS1: "90000000-0000-4000-8000-000000000010",
  WS2: "90000000-0000-4000-8000-000000000011",
  HUMAN: "90000000-0000-4000-8000-000000000501",
  HUMAN2: "90000000-0000-4000-8000-000000000502",
  AGENT_PRINCIPAL: "90000000-0000-4000-8000-000000000503",
  SERVICE: "90000000-0000-4000-8000-000000000504",
  AGENT_PROFILE: "90000000-0000-4000-8000-000000000601",
  AGENT_RETIRED: "90000000-0000-4000-8000-000000000602",
  DEPLOYMENT_1: "90000000-0000-4000-8000-000000000701",
  DEPLOYMENT_2: "90000000-0000-4000-8000-000000000702",
  DEPLOYMENT_3: "90000000-0000-4000-8000-000000000703",
  ROLE: "90000000-0000-4000-8000-000000000801",
  PROJECT_A: "90000000-0000-4000-8000-000000000101",
  PROJECT_B: "90000000-0000-4000-8000-000000000102",
  TASK_A: "90000000-0000-4000-8000-000000000201",
  TASK_B: "90000000-0000-4000-8000-000000000202",
  TASK_WS2: "90000000-0000-4000-8000-0000000002a1",
  BLOCKER_1: "90000000-0000-4000-8000-000000000b01",
  BLOCKER_2: "90000000-0000-4000-8000-000000000b02",
  BLOCKER_3: "90000000-0000-4000-8000-000000000b03",
  BLOCKER_4: "90000000-0000-4000-8000-000000000b04",
  DOC_1: "90000000-0000-4000-8000-000000000d01",
  DOC_2: "90000000-0000-4000-8000-000000000d02",
  DOC_HTTP: "90000000-0000-4000-8000-000000000d03",
  VERSION_1: "90000000-0000-4000-8000-000000000d11",
  VERSION_2: "90000000-0000-4000-8000-000000000d12",
  VERSION_3: "90000000-0000-4000-8000-000000000d13",
  EVIDENCE_1: "90000000-0000-4000-8000-000000000e01",
  ATTEMPT_1: "90000000-0000-4000-8000-000000000a01",
  ACTION_1: "90000000-0000-4000-8000-000000000f01",
  EVENT_1: "90000000-0000-4000-8000-000000000c01",
  EVENT_2: "90000000-0000-4000-8000-000000000c02",
  EVENT_SECRET: "90000000-0000-4000-8000-000000000c03",
  EVENT_UNKNOWN_FIELD: "90000000-0000-4000-8000-000000000c04",
});

export const NOW = Date.parse("2026-12-08T00:00:00Z");
export const VALID_UNTIL = "2099-01-01T00:00:00Z";
export const EXPIRED = "2020-01-01T00:00:00Z";

export function principalFor(id = IDS.HUMAN, {
  kind = "human",
  validUntil = VALID_UNTIL,
  verify,
} = {}) {
  return resolvePrincipal(
    {
      principal_id: id,
      actor_kind: kind,
      credential_ref: "synthetic-credential-value",
      expires_at: validUntil,
    },
    {
      verify: verify ?? ((claim) => ({
        verified: true,
        principal_id: claim.principal_id,
        actor_kind: claim.actor_kind,
      })),
      now: () => NOW,
    },
  );
}

export function membership(principalId = IDS.HUMAN, workspaceId = IDS.WS1, overrides = {}) {
  return {
    id: "90000000-0000-4000-8000-000000000802",
    workspace_id: workspaceId,
    principal_id: principalId,
    role_id: IDS.ROLE,
    valid_from: "2026-01-01T00:00:00Z",
    valid_until: null,
    granted_by: null,
    evidence_ref: null,
    ...overrides,
  };
}

export function accessFor({ memberships = [membership()], revocations = [] } = {}) {
  return createAccessControl({ memberships, revocations, now: () => NOW });
}

export function projectRow({
  id = IDS.PROJECT_A,
  code = "PRJ-SYNTH-A",
  name = "Synthetic project",
  status = "active",
  priority = "normal",
  ownerPrincipal = null,
  ownerLabel = "Synthetic owner",
  targetDate = null,
  updatedAt = "2026-11-26T08:00:00Z",
  workspaceId = IDS.WS1,
  objective = "",
  portfolioId = null,
} = {}) {
  return {
    id, workspace_id: workspaceId, portfolio_id: portfolioId, code, name, objective,
    status, priority, owner_principal_id: ownerPrincipal, owner_label: ownerLabel,
    target_date: targetDate, updated_at: updatedAt,
  };
}

export function taskRow({
  id = IDS.TASK_A,
  projectId = IDS.PROJECT_A,
  code = null,
  title = "Synthetic work item",
  status = "in_progress",
  priority = "normal",
  workType = "task",
  ownerId = null,
  ownerLabel = null,
  targetAt = null,
  updatedAt = "2026-11-26T08:00:00Z",
  workspaceId = IDS.WS1,
} = {}) {
  return {
    id, workspace_id: workspaceId, project_id: projectId, code, title, status, priority,
    work_type: workType, owner_id: ownerId, owner_label: ownerLabel,
    target_at: targetAt, updated_at: updatedAt,
  };
}

export function makeEnvelope({
  resource = "projects",
  items,
  workspaceId = IDS.WS1,
  generatedAt = "2026-11-26T09:00:00Z",
  truncated = false,
  hasMore = false,
} = {}) {
  return {
    contract_version: "portal.v1",
    resource,
    generated_at: generatedAt,
    provenance: {
      source: "synthetic:fixture",
      contract_version: "portal.v1",
      mode: "synthetic",
      authorization: "none",
      scope: { label: "Synthetic test scope", workspace_id: workspaceId },
      observed_at: null,
      read_only: true,
    },
    pagination: {
      limit: 50,
      returned: items.length,
      has_more: hasMore,
      next_cursor: hasMore ? "c3ludGhldGlj" : null,
      order: "updated_at_desc_id_asc",
    },
    counts: { total: items.length, basis: "scoped_rows" },
    truncated,
    items,
  };
}

// --- Directory ---------------------------------------------------------------
export const principals = Object.freeze([
  { id: IDS.HUMAN, principal_type: "human", display_name: "Synthetic Human", external_system: null, external_id: null, status: "active", attributes: { team: "data" } },
  { id: IDS.HUMAN2, principal_type: "human", display_name: "Synthetic Human Two", external_system: "idp", external_id: "h-2", status: "active", attributes: null },
  { id: IDS.AGENT_PRINCIPAL, principal_type: "agent", display_name: "Synthetic Agent Principal", external_system: "registry", external_id: "a-1", status: "active", attributes: { token: "leaked" } },
  { id: IDS.SERVICE, principal_type: "service", display_name: "Synthetic Service", external_system: "platform", external_id: "s-1", status: "active", attributes: null },
]);

export const agents = Object.freeze([
  { id: IDS.AGENT_PROFILE, principal_id: IDS.AGENT_PRINCIPAL, code: "AGT-ALPHA", name: "Agent Alpha", mandate: "Synthetic mandate", specialty: "review", execution_limits: {}, escalation_rules: {}, status: "active" },
  { id: IDS.AGENT_RETIRED, principal_id: null, code: "AGT-RETIRED", name: "Agent Retired", mandate: null, specialty: null, execution_limits: {}, escalation_rules: {}, status: "retired" },
]);

export const deployments = Object.freeze([
  { id: IDS.DEPLOYMENT_1, agent_profile_id: IDS.AGENT_PROFILE, runtime_instance_id: "90000000-0000-4000-8000-000000000901", deployment_code: "dep-alpha-1", status: "active", deployed_version: "1.0.0", config_ref: null, observed_at: "2026-12-01T00:00:00Z" },
  { id: IDS.DEPLOYMENT_2, agent_profile_id: IDS.AGENT_RETIRED, runtime_instance_id: "90000000-0000-4000-8000-000000000902", deployment_code: "dep-retired-1", status: "active", deployed_version: "0.9.0", config_ref: null, observed_at: "2026-12-02T00:00:00Z" },
  { id: IDS.DEPLOYMENT_3, agent_profile_id: IDS.AGENT_RETIRED, runtime_instance_id: "90000000-0000-4000-8000-000000000903", deployment_code: "dep-retired-2", status: "active", deployed_version: "0.9.1", config_ref: null, observed_at: "2026-12-03T00:00:00Z" },
]);

export const assessments = Object.freeze([
  { id: "90000000-0000-4000-8000-000000000a11", agent_profile_id: IDS.AGENT_PROFILE, rubric_ref: "rubric:agent-v1", evidence_ref: "evidence:agent-v1", outcome: "met", assessed_at: "2026-11-30T00:00:00Z" },
  { id: "90000000-0000-4000-8000-000000000a12", agent_profile_id: IDS.AGENT_RETIRED, outcome: "met", assessed_at: "2026-11-30T00:00:00Z" },
]);

// --- Blockers ----------------------------------------------------------------
export function blockerRows({ taskA = IDS.TASK_A, taskB = IDS.TASK_B, taskWs2 = IDS.TASK_WS2 } = {}) {
  return [
    { id: IDS.BLOCKER_1, work_item_id: taskA, execution_attempt_id: null, title: "Synthetic access blocker", details: "Access to the synthetic environment is pending.", blocker_type: "access", status: "open", owner_id: IDS.HUMAN, opened_at: "2026-11-20T00:00:00Z", resolved_at: null, resolution: null, evidence_ref: null, created_at: "2026-11-20T00:00:00Z", updated_at: "2026-11-25T00:00:00Z" },
    { id: IDS.BLOCKER_2, work_item_id: taskB, execution_attempt_id: null, title: "Synthetic resolved blocker", details: "", blocker_type: "technical", status: "resolved", owner_id: null, opened_at: "2026-11-10T00:00:00Z", resolved_at: "2026-11-18T00:00:00Z", resolution: "Synthetic resolution recorded.", evidence_ref: "evidence:blocker-2", created_at: "2026-11-10T00:00:00Z", updated_at: "2026-11-18T00:00:00Z" },
    { id: IDS.BLOCKER_3, work_item_id: "90000000-0000-4000-8000-000000000fff", execution_attempt_id: null, title: "Synthetic orphan blocker", details: "", blocker_type: "other", status: "open", owner_id: null, opened_at: "2026-11-21T00:00:00Z", resolved_at: null, resolution: null, evidence_ref: null, created_at: "2026-11-21T00:00:00Z", updated_at: "2026-11-21T00:00:00Z" },
    { id: IDS.BLOCKER_4, work_item_id: taskWs2, execution_attempt_id: null, title: "Synthetic other-workspace blocker", details: "", blocker_type: "dependency", status: "open", owner_id: null, opened_at: "2026-11-22T00:00:00Z", resolved_at: null, resolution: null, evidence_ref: null, created_at: "2026-11-22T00:00:00Z", updated_at: "2026-11-22T00:00:00Z" },
  ];
}

export const blockerActions = Object.freeze([
  { id: IDS.ACTION_1, blocker_id: IDS.BLOCKER_1, action_text: "Request the synthetic access grant.", state: "proposed", proposed_by: IDS.HUMAN2, authorized_by: null, authorized_at: null, executed_at: null },
]);

// --- References --------------------------------------------------------------
export const documents = Object.freeze([
  { id: IDS.DOC_1, workspace_id: IDS.WS1, project_id: IDS.PROJECT_A, external_system: "notion", external_id: "doc-1", canonical_url: "https://www.notion.so/synthetic/doc-1", document_type: "spec", title: "Synthetic specification", owner_id: IDS.HUMAN, status: "active", classification: "internal", rag_eligibility: "included", rag_exclusion_reason: null, last_seen_edited_at: "2026-11-25T00:00:00Z", created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-25T00:00:00Z" },
  { id: IDS.DOC_2, workspace_id: IDS.WS1, project_id: IDS.PROJECT_A, external_system: "notion", external_id: "doc-2", canonical_url: "https://github.com/synthetic/doc-2", document_type: "reference", title: "Synthetic excluded reference", owner_id: null, status: "active", classification: "restricted", rag_eligibility: "excluded", rag_exclusion_reason: "classification", last_seen_edited_at: null, created_at: "2026-11-02T00:00:00Z", updated_at: "2026-11-02T00:00:00Z" },
  { id: IDS.DOC_HTTP, workspace_id: IDS.WS1, project_id: IDS.PROJECT_B, external_system: "wiki", external_id: "doc-3", canonical_url: "http://www.notion.so/synthetic/doc-3", document_type: "note", title: "Synthetic insecure reference", owner_id: null, status: "active", classification: "internal", rag_eligibility: "included", rag_exclusion_reason: null, last_seen_edited_at: null, created_at: "2026-11-03T00:00:00Z", updated_at: "2026-11-03T00:00:00Z" },
]);

export const versions = Object.freeze([
  { id: IDS.VERSION_1, document_ref_id: IDS.DOC_1, version_label: "v1", content_hash: "sha256:v1", source_edited_at: "2026-11-01T00:00:00Z", captured_at: "2026-11-01T01:00:00Z", approved: true, supersedes_id: null },
  { id: IDS.VERSION_2, document_ref_id: IDS.DOC_1, version_label: "v2", content_hash: "sha256:v2", source_edited_at: "2026-11-19T00:00:00Z", captured_at: "2026-11-20T01:00:00Z", approved: false, supersedes_id: IDS.VERSION_1 },
  { id: IDS.VERSION_3, document_ref_id: IDS.DOC_1, version_label: "v3", content_hash: "sha256:v3", source_edited_at: "2026-11-24T00:00:00Z", captured_at: "2026-11-25T01:00:00Z", approved: false, supersedes_id: IDS.VERSION_2 },
]);

export const evidenceRows = Object.freeze([
  { id: IDS.EVIDENCE_1, work_item_id: IDS.TASK_A, execution_attempt_id: IDS.ATTEMPT_1, evidence_type: "artifact", external_system: "ci", external_id: "run-1", url: "https://example.test/run-1", title: "Synthetic run", content_hash: "sha256:run", classification: "internal", verified_by: IDS.HUMAN2, verified_at: "2026-11-24T00:00:00Z", created_at: "2026-11-23T00:00:00Z", produced_by: IDS.AGENT_PRINCIPAL, recorded_db_role: "sam_data", supersedes_id: null },
]);

export const outcomes = Object.freeze([
  { id: "90000000-0000-4000-8000-000000000a21", execution_attempt_id: IDS.ATTEMPT_1, work_item_id: IDS.TASK_A, accepted: false, quality_score: null, rework_required: true, value_score: null, assessor_id: IDS.HUMAN, assessment_notes: "Synthetic rejection for tests.", assessed_at: "2026-11-24T02:00:00Z" },
]);

// --- Events ------------------------------------------------------------------
export function eventRows() {
  return [
    { id: IDS.EVENT_1, work_item_id: IDS.TASK_A, event_type: "status_changed", previous_status: "ready", new_status: "in_progress", actor_id: IDS.HUMAN, reason: "Synthetic start", policy_ref: "policy:1", evidence_ref: null, event_data: { note: "synthetic" }, occurred_at: "2026-11-23T10:00:00Z" },
    { id: IDS.EVENT_2, work_item_id: IDS.TASK_A, event_type: "assignment_recorded", previous_status: null, new_status: null, actor_id: null, reason: "Synthetic background", policy_ref: null, evidence_ref: null, event_data: null, occurred_at: "2026-11-23T11:00:00Z" },
    { id: IDS.EVENT_SECRET, work_item_id: IDS.TASK_A, event_type: "note", previous_status: null, new_status: null, actor_id: IDS.HUMAN, reason: null, policy_ref: null, evidence_ref: null, event_data: { token: "super-secret-value" }, occurred_at: "2026-11-23T12:00:00Z" },
    { id: IDS.EVENT_UNKNOWN_FIELD, work_item_id: IDS.TASK_A, event_type: "note", previous_status: null, new_status: null, actor_id: IDS.HUMAN, reason: null, policy_ref: null, evidence_ref: null, event_data: null, occurred_at: "2026-11-23T13:00:00Z", actor_name: "smuggled" },
  ];
}
