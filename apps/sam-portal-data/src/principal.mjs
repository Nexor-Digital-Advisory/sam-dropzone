// HU-27-01 / DA-01: resolve a verifiable principal.
//
// Boundaries, from the approved story:
//  - a name, profile, message, declared role, URL or private network never authenticates;
//  - the effective principal must be verified by an injected authority, never chosen by
//    resemblance, and never replaced by a privileged fallback;
//  - confirming identity does not grant resource authorization (`authorization: pending`);
//  - credential material is passed to the verifier and never returned or attributed.
//
// This module is a mapping/verification boundary, not an authentication provider.

import { DataError, fail } from "./errors.mjs";
import { isDateTime, isPlainObject, isUuid, readClock, containsSecretKey } from "./validate.mjs";

export const ACTOR_KINDS = Object.freeze(["human", "agent", "service"]);

// The only fields an identity claim may present. Anything else (display_name, role,
// url, network, director, ...) is a declaration, and a declaration cannot verify.
const CLAIM_FIELDS = Object.freeze([
  "principal_id",
  "actor_kind",
  "logical_id",
  "deployment_id",
  "credential_ref",
  "authenticated_at",
  "expires_at",
]);

export const DENIALS = Object.freeze({
  declaration_only: "Identity could not be verified from the presented declarations.",
  expired: "The authentication has expired. Authenticate again through the authorized mechanism.",
  verification_unavailable: "Identity could not be verified right now. Try again later.",
  mismatch: "The presented identity does not match the verified credential.",
  invalid_claim: "The presented identity is not valid.",
});

function deny(reason) {
  return new DataError("identity_unverifiable", { reason });
}

function validClaimShape(claim) {
  if (!isPlainObject(claim)) return false;
  const keys = Object.keys(claim);
  if (keys.some((key) => !CLAIM_FIELDS.includes(key))) return false;
  if (!isUuid(claim.principal_id)) return false;
  if (!ACTOR_KINDS.includes(claim.actor_kind)) return false;
  if (claim.logical_id !== undefined && claim.logical_id !== null && !isUuid(claim.logical_id)) return false;
  if (claim.deployment_id !== undefined && claim.deployment_id !== null && !isUuid(claim.deployment_id)) return false;
  if (typeof claim.credential_ref !== "string" || claim.credential_ref.length === 0 || claim.credential_ref.length > 512) return false;
  return true;
}

/**
 * Resolve the effective principal.
 * @param {object} claim  { principal_id, actor_kind, credential_ref, expires_at, logical_id?, deployment_id?, authenticated_at? }
 * @param {object} options { verify(claim) => { verified, principal_id, actor_kind }, now }
 * @returns confirmed identity with `authorization: "pending"` and no credential material.
 */
export function resolvePrincipal(claim, { verify, now = Date.now } = {}) {
  if (typeof verify !== "function") throw new TypeError("resolvePrincipal requires a verify callback.");

  // Reject declarations first: no verifier call happens for an unverifiable claim.
  if (!validClaimShape(claim)) throw deny("declaration_only");

  const clock = readClock(now);
  if (clock === null) throw deny("verification_unavailable");

  if (!isDateTime(claim.expires_at)) throw deny("expired");
  if (Date.parse(claim.expires_at) <= clock) throw deny("expired");
  if (claim.authenticated_at !== undefined && claim.authenticated_at !== null) {
    if (!isDateTime(claim.authenticated_at) || Date.parse(claim.authenticated_at) > clock) throw deny("invalid_claim");
  }

  let result;
  try {
    result = verify(Object.freeze({
      principal_id: claim.principal_id,
      actor_kind: claim.actor_kind,
      deployment_id: claim.deployment_id ?? null,
      credential_ref: claim.credential_ref,
    }));
  } catch (error) {
    // A verifier fault is a denial, never a bypass.
    throw deny("verification_unavailable");
  }

  if (!isPlainObject(result) || result.verified !== true) throw deny("verification_unavailable");
  if (!isUuid(result.principal_id) || !ACTOR_KINDS.includes(result.actor_kind)) throw deny("mismatch");
  if (result.principal_id !== claim.principal_id) throw deny("mismatch");
  if (result.actor_kind !== claim.actor_kind) throw deny("mismatch");
  if (claim.deployment_id && result.deployment_id !== undefined
    && result.deployment_id !== null && result.deployment_id !== claim.deployment_id) throw deny("mismatch");

  const attribution = Object.freeze({
    principal_id: result.principal_id,
    actor_kind: result.actor_kind,
    logical_id: claim.logical_id ?? null,
    deployment_id: claim.deployment_id ?? null,
  });

  // Defensive: an attribution may carry identifiers and the actor kind only.
  if (containsSecretKey(attribution)) throw deny("invalid_claim");

  return Object.freeze({
    status: "confirmed",
    principal_id: attribution.principal_id,
    actor_kind: attribution.actor_kind,
    attribution,
    // AC-06: confirmation of identity does not confirm resource authorization.
    authorization: "pending",
    authenticated_at: claim.authenticated_at ?? null,
    valid_until: claim.expires_at,
    secrets_included: false,
  });
}

/** A denial is reported with a fixed safe sentence and no resource detail (AC-05). */
export function describeDenial(error) {
  if (error?.code !== "identity_unverifiable") return DENIALS.invalid_claim;
  return DENIALS[error.reason] ?? DENIALS.invalid_claim;
}

/** Re-check that a confirmed principal is still inside its authentication window. */
export function isPrincipalCurrent(principal, { now = Date.now } = {}) {
  if (!principal || principal.status !== "confirmed" || !isDateTime(principal.valid_until)) return false;
  const clock = readClock(now);
  return clock !== null && Date.parse(principal.valid_until) > clock;
}

/** Attribution for a material event: identifiers only, never a credential or secret. */
export function attributionOf(principal) {
  if (!principal || principal.status !== "confirmed") return null;
  return Object.freeze({
    principal_id: principal.principal_id,
    actor_kind: principal.actor_kind,
    logical_id: principal.attribution?.logical_id ?? null,
    deployment_id: principal.attribution?.deployment_id ?? null,
  });
}

export { fail };
