// portal.v1 envelope validation for the pinned contract revision (d5492fd).
// The contract file is not copied here: field names, enums and limits are asserted
// against the shapes the pinned validator accepts, and any extra row field is rejected.

import { fail } from "./errors.mjs";
import {
  isDate, isDateTime, isNonEmptyString, isNonNegativeInteger, isPlainObject, isPositiveInteger, isUuid,
} from "./validate.mjs";

export const CONTRACT_VERSION = "portal.v1";

export const PRIORITY = Object.freeze(["critical", "high", "normal", "low"]);

export const PROJECT_STATUS = Object.freeze([
  "proposed", "discovery", "awaiting_approval", "approved", "active",
  "blocked", "on_hold", "completed", "cancelled", "archived",
]);

export const TASK_STATUS = Object.freeze([
  "intake", "triage", "planned", "awaiting_approval", "ready", "assigned",
  "in_progress", "blocked", "in_review", "partially_accepted",
  "awaiting_final_approval", "done", "cancelled", "archived",
]);

export const WORK_TYPE = Object.freeze([
  "epic", "feature", "story", "task", "incident", "research", "decision", "change",
]);

const DOCUMENT_FIELDS = [
  "contract_version", "resource", "generated_at", "provenance", "pagination",
  "counts", "truncated", "items",
];

export const ROW_FIELDS = Object.freeze({
  projects: Object.freeze([
    "id", "workspace_id", "portfolio_id", "code", "name", "objective", "status",
    "priority", "owner_principal_id", "owner_label", "target_date", "updated_at",
  ]),
  tasks: Object.freeze([
    "id", "workspace_id", "project_id", "code", "title", "status", "priority",
    "work_type", "owner_id", "owner_label", "target_at", "updated_at",
  ]),
});

const PROVENANCE_FIELDS = [
  "source", "contract_version", "mode", "authorization", "scope", "observed_at", "read_only",
];

function documentError(reason) {
  return fail("invalid_document", { reason });
}

function validateProvenance(provenance, resource) {
  if (!isPlainObject(provenance)) documentError(`missing_provenance_${resource}`);
  for (const field of PROVENANCE_FIELDS) {
    if (!Object.hasOwn(provenance, field)) documentError(`provenance_missing_${field}`);
  }
  const { source, mode, authorization, observed_at: observedAt } = provenance;
  if (provenance.contract_version !== CONTRACT_VERSION) documentError("provenance_version");
  if (provenance.read_only !== true) documentError("provenance_not_read_only");
  if (!["postgresql:oms", "synthetic:fixture"].includes(source)) documentError("provenance_source");
  if (!["snapshot", "live", "synthetic"].includes(mode)) documentError("provenance_mode");
  if (!["server_authorized_scope", "trusted_operator_projection", "none"].includes(authorization)) {
    documentError("provenance_authorization");
  }

  if (source === "synthetic:fixture") {
    if (mode !== "synthetic") documentError("synthetic_mode");
    if (authorization !== "none") documentError("synthetic_authorization");
    if (observedAt !== null) documentError("synthetic_observed_at");
  } else {
    if (!["snapshot", "live"].includes(mode)) documentError("oms_mode");
    if (!["server_authorized_scope", "trusted_operator_projection"].includes(authorization)) {
      documentError("oms_authorization");
    }
    if (!isDateTime(observedAt)) documentError("oms_observed_at");
  }

  const scope = provenance.scope;
  if (!isPlainObject(scope) || !isNonEmptyString(scope.label, 120)) documentError("provenance_scope");
  if (scope.workspace_id !== null && !isUuid(scope.workspace_id)) documentError("provenance_workspace");

  return Object.freeze({
    source,
    mode,
    authorization,
    observedAt: observedAt ?? null,
    label: scope.label,
    workspaceId: scope.workspace_id ?? null,
    synthetic: source === "synthetic:fixture",
  });
}

function validatePagination(pagination, itemCount) {
  if (!isPlainObject(pagination)) documentError("missing_pagination");
  if (!isPositiveInteger(pagination.limit, 200)) documentError("pagination_limit");
  if (pagination.returned !== itemCount) documentError("pagination_returned");
  if (pagination.order !== "updated_at_desc_id_asc") documentError("pagination_order");
  if (typeof pagination.has_more !== "boolean") documentError("pagination_has_more");
  if (pagination.has_more) {
    if (typeof pagination.next_cursor !== "string" || pagination.next_cursor.length === 0) {
      documentError("pagination_cursor");
    }
  } else if (pagination.next_cursor !== null) {
    documentError("pagination_cursor");
  }
  return pagination;
}

function validateCounts(counts, itemCount, truncated, hasMore) {
  if (!isPlainObject(counts)) documentError("missing_counts");
  if (counts.basis === "unavailable") {
    if (counts.total !== null) documentError("counts_unavailable_total");
    return "unavailable";
  }
  if (counts.basis !== "scoped_rows") documentError("counts_basis");
  if (!isNonNegativeInteger(counts.total) || counts.total < itemCount) documentError("counts_total");
  // A complete single page states exactly the scoped rows it carries.
  if (!truncated && !hasMore && counts.total !== itemCount) documentError("counts_incomplete");
  return "scoped_rows";
}

function validateRow(row, resource, workspaceId) {
  if (!isPlainObject(row)) documentError(`row_${resource}`);
  const fields = ROW_FIELDS[resource];
  for (const field of fields) {
    if (!Object.hasOwn(row, field)) documentError(`row_missing_${field}`);
  }
  if (Object.keys(row).some((key) => !fields.includes(key))) documentError(`row_unknown_field_${resource}`);
  if (!isUuid(row.id)) documentError("row_id");
  if (!isUuid(row.workspace_id)) documentError("row_workspace");
  if (workspaceId && row.workspace_id !== workspaceId) documentError("row_outside_scope");
  if (!isDateTime(row.updated_at)) documentError("row_updated_at");
  if (!isNonEmptyString(row.name ?? row.title, 240)) documentError("row_title");
  if (!PRIORITY.includes(row.priority)) documentError("row_priority");
  if (resource === "projects") {
    if (!PROJECT_STATUS.includes(row.status)) documentError("row_status");
    if (!isNonEmptyString(row.code, 120)) documentError("row_code");
    if (typeof row.objective !== "string" || row.objective.length > 2000) documentError("row_objective");
    if (row.portfolio_id !== null && !isUuid(row.portfolio_id)) documentError("row_portfolio");
    if (row.owner_principal_id !== null && !isUuid(row.owner_principal_id)) documentError("row_owner_principal");
    if (row.owner_label !== null && (typeof row.owner_label !== "string" || row.owner_label.length > 120)) {
      documentError("row_owner_label");
    }
    if (row.target_date !== null && !isDate(row.target_date)) documentError("row_target_date");
  } else {
    if (!TASK_STATUS.includes(row.status)) documentError("row_status");
    if (!WORK_TYPE.includes(row.work_type)) documentError("row_work_type");
    if (row.project_id !== null && !isUuid(row.project_id)) documentError("row_project");
    if (row.code !== null && (typeof row.code !== "string" || row.code.length > 120)) documentError("row_code");
    if (row.owner_id !== null && !isUuid(row.owner_id)) documentError("row_owner");
    if (row.owner_label !== null && (typeof row.owner_label !== "string" || row.owner_label.length > 120)) {
      documentError("row_owner_label");
    }
    if (row.target_at !== null && !isDateTime(row.target_at)) documentError("row_target_at");
  }
}

/**
 * Validate a portal.v1 response envelope for `resource` and return a read-only view.
 * @returns {{document: object, workspaceId: string|null, provenance: object}}
 */
export function requireEnvelope(envelope, resource) {
  if (!["projects", "tasks"].includes(resource)) throw new TypeError("Unsupported envelope resource.");
  const document = isPlainObject(envelope) && isPlainObject(envelope.document) ? envelope.document : envelope;
  if (!isPlainObject(document)) documentError("missing_document");
  for (const field of DOCUMENT_FIELDS) {
    if (!Object.hasOwn(document, field)) documentError(`document_missing_${field}`);
  }
  if (document.contract_version !== CONTRACT_VERSION) documentError("contract_version");
  if (document.resource !== resource) documentError("resource");
  if (!isDateTime(document.generated_at)) documentError("generated_at");
  if (typeof document.truncated !== "boolean") documentError("truncated");
  if (!Array.isArray(document.items)) documentError("items");
  if (resource === "tasks" && document.items.some((row) => isPlainObject(row) && Object.hasOwn(row, "description"))) {
    // portal.v1 carries no task description; a producer must not smuggle one in.
    documentError("task_description");
  }

  const provenance = validateProvenance(document.provenance, resource);
  const pagination = validatePagination(document.pagination, document.items.length);
  validateCounts(document.counts, document.items.length, document.truncated, pagination.has_more);
  for (const row of document.items) validateRow(row, resource, provenance.workspaceId);

  return Object.freeze({
    document,
    resource,
    workspaceId: provenance.workspaceId,
    provenance,
    generatedAt: document.generated_at,
    complete: !document.truncated && !pagination.has_more,
  });
}
