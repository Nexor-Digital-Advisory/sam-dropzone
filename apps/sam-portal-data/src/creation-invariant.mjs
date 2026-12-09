// DEF-01 — mandatory owner at project creation (D-I1-02).
//
// The read layer can only describe an owner. This module states the creation
// invariant without implementing the creation flow (which is outside I1's read-only
// scope): every new project must carry an owner derived from the verified requesting
// user, never from the executor, never from a body-supplied identifier and never from
// a hardcoded person.
//
// It is a pure guard. It writes nothing, backfills nothing and is not wired into any
// write path by this package.

import { fail } from "./errors.mjs";
import { isPlainObject, isUuid } from "./validate.mjs";
import { isPrincipalCurrent } from "./principal.mjs";
import { ownerOf } from "./owner.mjs";

export const CREATION_OWNER_RULE = Object.freeze({
  id: "def-01.new-project-owner.v1",
  source: "D-I1-02",
  applies_to: "project.create",
  owner_source: "verified_requesting_user",
  permitted_states: ["confirmed_named", "confirmed_unnamed"],
  forbidden_states: ["absence_confirmed", "unknown", "unavailable"],
  forbidden_sources: ["executor", "request_body", "display_name", "hardcoded_person"],
  absence_is_integrity_exception: true,
  mass_backfill: false,
  creation_flow_in_scope: false,
  note: "The creation flow is outside I1 read-only scope. The invariant is recorded for I4/WF-001 and must be inspected before any repair.",
});

const PERMITTED = new Set(CREATION_OWNER_RULE.permitted_states);

function deny(code, reason) {
  fail(code, { reason });
}

/**
 * Derive the owner that a new project must carry.
 *
 * @param {object} input
 * @param {object} input.principal confirmed principal from resolvePrincipal
 * @param {string|null} input.requestedOwnerRef identifier the caller asked to store
 * @param {string|null} input.executorRef identifier that will execute the creation
 * @param {string|null} input.label server-resolved display label, never request input
 * @param {boolean} input.labelAuthorized true only when the label may be displayed
 * @param {object} input.authorization { current: boolean } revalidation verdict
 */
export function deriveCreationOwner({
  principal,
  requestedOwnerRef = null,
  executorRef = null,
  label = null,
  labelAuthorized = false,
  now = Date.now,
} = {}) {
  if (!isPlainObject(principal) || principal.status !== "confirmed") {
    deny("identity_unverifiable", "not_confirmed");
  }
  if (!isPrincipalCurrent(principal, { now })) {
    deny("identity_unverifiable", "expired");
  }
  // Only a verified human user can own a new project under the current direction.
  if (principal.actor_kind !== "human") {
    deny("not_authorized", "human_requester_required");
  }
  if (requestedOwnerRef !== null && requestedOwnerRef !== undefined) {
    if (!isUuid(requestedOwnerRef)) deny("invalid_query", "owner_ref_invalid");
    if (requestedOwnerRef !== principal.principal_id) {
      deny("conflict", "owner_must_match_requester");
    }
  }
  if (executorRef !== null && executorRef !== undefined) {
    if (!isUuid(executorRef)) deny("invalid_query", "executor_ref_invalid");
    // The owner is the requester. A different executor can act, but can never become
    // the stored owner through this rule.
    if (executorRef !== principal.principal_id && requestedOwnerRef === executorRef) {
      deny("conflict", "executor_is_not_owner");
    }
  }
  if (label !== null && label !== undefined && labelAuthorized !== true) {
    deny("invalid_query", "label_requires_authorization");
  }

  const owner = label
    ? ownerOf({
      state: "confirmed_named",
      ref: principal.principal_id,
      label,
      label_authorized: true,
    })
    : ownerOf({ state: "confirmed_unnamed", ref: principal.principal_id });

  return Object.freeze({
    owner,
    derived_from: principal.principal_id,
    derived_from_kind: principal.actor_kind,
    requested_owner_ref: requestedOwnerRef ?? null,
    executor_used_as_owner: false,
    hardcoded_person: false,
    rule: CREATION_OWNER_RULE.id,
  });
}

/**
 * Validate a project that is about to be created. An absent, unknown or unavailable
 * owner is an integrity exception, never a permitted new-project state.
 *
 * @param {object} project { owner, executor_ref?, created_by? }
 * @param {object} options { principal }
 */
export function assertNewProjectOwner(project, { principal } = {}) {
  if (!isPlainObject(project)) deny("invalid_document", "project_not_object");
  if (!isPlainObject(project.owner)) deny("invalid_document", "owner_missing");
  if (PERMITTED.has(project.owner.state) !== true) {
    deny("conflict", "owner_required_for_new_project");
  }
  if (project.owner.executor_used_as_owner === true) {
    deny("conflict", "executor_is_not_owner");
  }
  if (!isUuid(project.owner.ref)) deny("invalid_document", "owner_ref_required");
  if (isPlainObject(principal)) {
    if (project.owner.ref !== principal.principal_id) {
      deny("conflict", "owner_must_match_requester");
    }
    if (project.created_by !== undefined && project.created_by !== principal.principal_id) {
      deny("conflict", "created_by_must_match_requester");
    }
  }
  if (project.executor_ref !== undefined && project.executor_ref !== null) {
    if (!isUuid(project.executor_ref)) deny("invalid_document", "executor_ref_invalid");
    if (project.executor_ref === project.owner.ref && project.executor_ref !== principal?.principal_id) {
      deny("conflict", "executor_is_not_owner");
    }
  }
  return Object.freeze({
    valid: true,
    owner_state: project.owner.state,
    owner_ref: project.owner.ref,
    rule: CREATION_OWNER_RULE.id,
  });
}

/**
 * Classify an existing project owner without repairing it. Absence is reported as an
 * integrity exception so a later authorised flow can inspect it; nothing is written
 * and no owner is invented.
 */
export function auditLegacyProjectOwner(project) {
  const owner = project?.owner;
  if (!isPlainObject(owner)) {
    return Object.freeze({ status: "integrity_exception", reason: "owner_missing", repairable: false, backfill: false });
  }
  if (PERMITTED.has(owner.state)) {
    return Object.freeze({ status: "conforming", reason: null, repairable: false, backfill: false });
  }
  if (owner.state === "absence_confirmed") {
    return Object.freeze({ status: "integrity_exception", reason: "absence_confirmed", repairable: false, backfill: false });
  }
  return Object.freeze({ status: "unverified", reason: owner.state ?? "unknown", repairable: false, backfill: false });
}
