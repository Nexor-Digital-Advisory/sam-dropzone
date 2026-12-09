// Safe failure type. Messages are fixed and short: a denial must never reveal a
// protected resource, an identifier or a caller-supplied value (HU-27-01 RV-05).
// `reason` is a machine token restricted to [a-z0-9_-]; it is never free text.

const MESSAGE = Object.freeze({
  invalid_query: "The request is not valid.",
  invalid_document: "The document does not satisfy portal.v1.",
  identity_unverifiable: "The presented identity cannot be verified.",
  not_authorized: "This data is not available in the authorized scope.",
  revoked: "Access to this data has been revoked.",
  unavailable: "The data source is unavailable.",
  not_found: "The requested record is not available.",
  conflict: "The request conflicts with the current state.",
  invalid_reference: "The reference is not admissible.",
});

const REASON_RE = /^[a-z0-9_-]{1,64}$/;

export class DataError extends Error {
  constructor(code, { reason = null, cause = null } = {}) {
    const safe = Object.hasOwn(MESSAGE, code) ? code : "unavailable";
    super(MESSAGE[safe]);
    this.name = "DataError";
    this.code = safe;
    this.reason = typeof reason === "string" && REASON_RE.test(reason) ? reason : null;
    if (cause) this.cause = cause;
  }
}

export function fail(code, options) {
  throw new DataError(code, options);
}

export function isDataError(error, code) {
  return error instanceof DataError && (code === undefined || error.code === code);
}
