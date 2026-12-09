// DEF-01 — explicit owner state (HU-04-01 AC-03, HU-05-01 AC-05, HU-04-03 AC-03,
// HU-05-03 AC-03, HU-08-04 AC-01).
//
// The pinned portal.v1 carries `owner_label: string|null` and an optional owner
// reference. Those two values cannot distinguish three different business facts:
// an owner confirmed without an authorized name, a confirmed absence of owner, and an
// owner that is simply not established. This module makes the distinction explicit
// and keeps it impossible to derive one state from another.
//
// Rules enforced here and by the contract schema:
//   1. `state` is required on project, work item and blocker owner projections.
//      A missing state normalises to `unknown`, never to "no owner".
//   2. `absence_confirmed` requires an `evidence_ref`; a null label never proves it.
//   3. `label != null` requires `label_authorized: true`.
//   4. `confirmed_named` requires a label; `confirmed_unnamed` requires a reference
//      and forbids a label.
//   5. An executor, assignee, requester, reviewer or approver is never an owner.
//   6. A legacy `null` normalises to `unknown` and is never promoted to absence.

import { fail } from "./errors.mjs";
import { isNonEmptyString, isPlainObject, isUuid } from "./validate.mjs";
import { STATE, absent, confirmed, unavailable, unknown } from "./informational.mjs";

export const OWNER_STATES = Object.freeze([
  "confirmed_named",
  "confirmed_unnamed",
  "absence_confirmed",
  STATE.UNKNOWN,
  STATE.UNAVAILABLE,
]);

const OWNER_STATE_SET = new Set(OWNER_STATES);

function ownerError(reason) {
  fail("invalid_document", { reason });
}

/**
 * Build a validated owner fact.
 *
 * @param {object} input
 * @param {string} input.state  one of OWNER_STATES
 * @param {string|null} input.ref  permitted principal reference (never a display name)
 * @param {string|null} input.label  display label, only when authorized
 * @param {boolean|null} input.label_authorized
 * @param {string|null} input.evidence_ref  required for absence_confirmed
 */
export function ownerOf({
  state,
  ref = null,
  label = null,
  label_authorized = null,
  evidence_ref = null,
} = {}) {
  if (!OWNER_STATE_SET.has(state)) ownerError("owner_state_invalid");
  if (ref !== null && !isUuid(ref)) ownerError("owner_ref_invalid");
  if (label !== null && !isNonEmptyString(label, 200)) ownerError("owner_label_invalid");
  if (evidence_ref !== null && !isNonEmptyString(evidence_ref, 500)) ownerError("owner_evidence_invalid");

  if (state === "absence_confirmed" && evidence_ref === null) ownerError("absence_requires_evidence");
  // The label may be carried internally without being displayable; the flag says
  // whether the read may show it. A non-null label always needs an explicit verdict,
  // and `true` is never claimed without a label.
  if (label !== null && typeof label_authorized !== "boolean") ownerError("label_requires_authorization");
  if (label === null && label_authorized === true) ownerError("authorization_without_label");
  if (state === "confirmed_named" && label === null) ownerError("named_owner_requires_label");
  if (state === "confirmed_unnamed" && ref !== null && label !== null) ownerError("unnamed_owner_forbids_label");
  if (state === "confirmed_unnamed" && ref === null) ownerError("unnamed_owner_requires_ref");
  if ((state === STATE.UNKNOWN || state === STATE.UNAVAILABLE) && (ref !== null || label !== null)) {
    ownerError("indeterminate_owner_carries_no_value");
  }

  return Object.freeze({
    state,
    ref,
    label,
    label_authorized: label === null ? null : label_authorized === true,
    evidence_ref,
    // A display label is never an identity proof and a reference is never a name.
    identity_proven: state === "confirmed_named" || state === "confirmed_unnamed",
    executor_used_as_owner: false,
  });
}

/**
 * Serialisation boundary: a label that this read may not show is dropped, and the
 * owner degrades to `confirmed_unnamed` (or `unknown`) rather than leaking a name.
 */
export function displayableOwner(owner) {
  if (!owner || owner.label === null || owner.label_authorized === true) return owner;
  if (owner.state === "confirmed_named") {
    return owner.ref === null
      ? ownerOf({ state: STATE.UNKNOWN })
      : ownerOf({ state: "confirmed_unnamed", ref: owner.ref });
  }
  return owner;
}

/**
 * Normalise a legacy owner projection (portal.v1 `owner_principal_id`/`owner_label` or
 * `oms.blocker.owner_id`) into an explicit state. Missing state becomes `unknown`.
 *
 * @param {object} row
 * @param {boolean} options.labelAuthorized  true only when the read may display the name
 * @param {string|null} options.evidenceRef  passed through for a declared absence
 */
export function normalizeLegacyOwner(
  { owner_principal_id: principalId = null, owner_label: label = null } = {},
  { labelAuthorized = false, evidenceRef = null } = {},
) {
  if (!isPlainObject({ owner_principal_id: principalId, owner_label: label })) ownerError("owner_row_invalid");
  if (principalId !== null && principalId !== undefined && !isUuid(principalId)) ownerError("owner_ref_invalid");
  if (label !== null && label !== undefined && !isNonEmptyString(label, 200)) ownerError("owner_label_invalid");

  const ref = principalId ?? null;
  const visibleLabel = label ?? null;

  if (ref === null && visibleLabel === null) {
    // Not established. Never `absence_confirmed`: no source asserted the absence.
    return ownerOf({ state: STATE.UNKNOWN });
  }
  return ownerOf({
    state: visibleLabel === null ? "confirmed_unnamed" : "confirmed_named",
    ref,
    label: visibleLabel,
    label_authorized: visibleLabel === null ? null : labelAuthorized,
    evidence_ref: evidenceRef,
  });
}

/** A confirmed absence with its evidence; the only way to produce this state. */
export function declaredAbsence(evidenceRef, reason = "owner_absence_declared") {
  if (!isNonEmptyString(evidenceRef, 500)) ownerError("absence_requires_evidence");
  return ownerOf({ state: "absence_confirmed", evidence_ref: evidenceRef });
}

/** An owner that exists but whose read was not obtained. */
export function ownerUnavailable(reason = "owner_source_unavailable") {
  return unavailable(reason);
}

/**
 * Read-side wrapper used by projections: legacy row plus the fact helpers. It keeps
 * the historical `label`/`principal_id` facts so an existing consumer keeps working
 * while gaining the explicit state.
 */
export function ownerFacts(row = {}, { labelAuthorized = false, evidenceRef = null } = {}) {
  const label = row.owner_label === null || row.owner_label === undefined
    ? absent("no_owner_label")
    : confirmed(row.owner_label);
  const principal = row.owner_principal_id === null || row.owner_principal_id === undefined
    ? absent("no_owner_principal")
    : confirmed(row.owner_principal_id);
  // An unrecorded owner is `unknown`, and it still returns the full five-state shape.
  const fact = label.state === STATE.ABSENT && principal.state === STATE.ABSENT
    ? ownerOf({ state: STATE.UNKNOWN })
    : normalizeLegacyOwner(row, { labelAuthorized, evidenceRef });
  return Object.freeze({
    ...fact,
    // The explicit state owns `label`/`ref`; the raw facts keep their own names so a
    // display label is never confused with the contract field.
    label_fact: label,
    principal_fact: principal,
    representation: fact.state === "absence_confirmed" ? "absence_confirmed"
      : fact.state === STATE.UNKNOWN ? STATE.UNKNOWN
        : fact.state === STATE.UNAVAILABLE ? STATE.UNAVAILABLE
          : principal.state === STATE.CONFIRMED ? "confirmed_principal" : "label_only",
    executor_as_owner: false,
  });
}
