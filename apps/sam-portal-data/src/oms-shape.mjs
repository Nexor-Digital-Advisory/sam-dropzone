// Column whitelists taken from `reference/oms/baseline_schema.sql` (commit 27b364b).
// They exist so the OMS adapter can reject a row that carries a column the schema does
// not declare, instead of projecting an invented field or silently accepting a typo.

export const OMS_SCHEMA_SHA256 = "b1b593441bab3e30b5b8197bee5268fb51a0ae042c3a7ffe43d23adcabacddec";

export const OMS_TABLES = Object.freeze({
  "oms.project": Object.freeze([
    "id", "workspace_id", "portfolio_id", "code", "name", "objective", "status", "priority",
    "owner_principal_id", "sponsor_principal_id", "notion_page_id", "notion_url",
    "github_repository_url", "started_at", "target_date", "completed_at", "created_at", "updated_at",
  ]),
  "oms.work_item": Object.freeze([
    "id", "workspace_id", "project_id", "code", "title", "description", "work_type", "status",
    "priority", "complexity", "requester_id", "owner_id", "baseline_version", "target_at",
    "started_at", "completed_at", "created_at", "updated_at", "task_class_id",
  ]),
  "oms.blocker": Object.freeze([
    "id", "work_item_id", "execution_attempt_id", "title", "details", "blocker_type", "status",
    "owner_id", "opened_at", "resolved_at", "resolution", "evidence_ref", "created_at", "updated_at",
  ]),
  "oms.principal": Object.freeze([
    "id", "principal_type", "display_name", "external_system", "external_id", "status",
    "attributes", "created_at", "updated_at",
  ]),
  "oms.agent_profile": Object.freeze([
    "id", "principal_id", "code", "name", "mandate", "specialty", "execution_limits",
    "escalation_rules", "status", "created_at", "updated_at",
  ]),
  "oms.agent_deployment": Object.freeze([
    "id", "agent_profile_id", "runtime_instance_id", "deployment_code", "status",
    "deployed_version", "config_ref", "observed_at", "created_at", "updated_at",
  ]),
  "oms.document_ref": Object.freeze([
    "id", "workspace_id", "project_id", "external_system", "external_id", "canonical_url",
    "document_type", "title", "owner_id", "status", "classification", "rag_eligibility",
    "rag_exclusion_reason", "last_seen_edited_at", "created_at", "updated_at",
  ]),
  "oms.document_version": Object.freeze([
    "id", "document_ref_id", "version_label", "content_hash", "source_edited_at",
    "captured_at", "approved", "supersedes_id",
  ]),
  "oms.evidence_ref": Object.freeze([
    "id", "work_item_id", "execution_attempt_id", "evidence_type", "external_system",
    "external_id", "url", "title", "content_hash", "classification", "verified_by",
    "verified_at", "created_at", "produced_by", "recorded_db_role", "supersedes_id",
  ]),
  "oms.work_item_event": Object.freeze([
    "id", "work_item_id", "event_type", "previous_status", "new_status", "actor_id", "reason",
    "policy_ref", "evidence_ref", "event_data", "occurred_at",
  ]),
  "oms.workspace_membership": Object.freeze([
    "id", "workspace_id", "principal_id", "role_id", "valid_from", "valid_until",
    "granted_by", "evidence_ref",
  ]),
  "oms.outcome_assessment": Object.freeze([
    "id", "execution_attempt_id", "accepted", "quality_score", "rework_required",
    "value_score", "assessor_id", "assessment_notes", "assessed_at", "evidence_ref", "created_at",
  ]),
  "oms.execution_attempt": Object.freeze([
    "id", "work_item_id", "assignment_id", "attempt_number", "status", "langgraph_thread_id",
    "langgraph_run_id", "started_at", "ended_at", "summary", "error_class", "error_summary",
    "created_at", "updated_at", "agent_profile_id", "latency_ms", "deadline_at", "retry_of_attempt_id",
  ]),
  "oms.work_item_relation": Object.freeze([
    "id", "source_work_item_id", "target_work_item_id", "relation_type", "rationale",
    "created_by", "created_at",
  ]),
  "oms.acceptance_criterion": Object.freeze([
    "id", "work_item_id", "criteria_version", "ordinal", "criterion_text", "required",
    "verification_method", "created_at",
  ]),
  "oms.approval_request": Object.freeze([
    "id", "workspace_id", "project_id", "subject_type", "subject_id", "subject_version",
    "subject_hash", "requested_action", "requested_by", "requested_at", "due_at", "status",
    "policy_ref", "created_at", "updated_at",
  ]),
  "oms.approval_decision": Object.freeze([
    "id", "approval_request_id", "decision", "approver_id", "rationale", "decided_at", "evidence_ref",
  ]),
  "oms.audit_event": Object.freeze([
    "id", "event_type", "actor_id", "object_type", "object_id", "reason", "policy_ref",
    "correlation_id", "evidence_ref", "event_payload", "occurred_at",
  ]),
});

export class OmsShapeError extends Error {
  constructor(message) {
    super(message);
    this.name = "OmsShapeError";
    this.code = "invalid_document";
  }
}

/** A row must be an object, carry its id, and declare no column outside the table. */
export function assertRow(table, row) {
  const columns = OMS_TABLES[table];
  if (!columns) throw new OmsShapeError(`unknown table ${table}`);
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new OmsShapeError(`${table} row is not an object`);
  }
  if (!Object.hasOwn(row, "id")) throw new OmsShapeError(`${table} row has no id`);
  const unknown = Object.keys(row).filter((key) => !columns.includes(key));
  if (unknown.length > 0) {
    throw new OmsShapeError(`${table} row carries undeclared columns: ${unknown.join(", ")}`);
  }
  return row;
}

export function assertRows(table, rows) {
  if (!Array.isArray(rows)) throw new OmsShapeError(`${table} rows are not an array`);
  rows.forEach((row) => assertRow(table, row));
  return rows;
}

/**
 * The baseline has no outcome_assessment.work_item_id column: acceptance is linked to a
 * work item through oms.execution_attempt. A reader that filters outcomes by work item
 * directly would invent that column.
 */
export const OUTCOME_WORK_ITEM_LINK = Object.freeze({
  from: "oms.outcome_assessment.execution_attempt_id",
  via: "oms.execution_attempt.id",
  to: "oms.execution_attempt.work_item_id",
  note: "Joining is mandatory; oms.outcome_assessment has no work_item_id column.",
});
