/** Transport errors that carry a contract error code.
 *
 * Codes and messages are always client-safe: no SQL, DSN, token, stack or
 * record content reaches the response or the log.
 */
export class HttpError extends Error {
  constructor({ status, code, message, field = null, retryable = false, headers = {} }) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.field = field;
    this.retryable = retryable;
    this.headers = headers;
  }
}

/** 400 for a rejected parameter. `field` names the offending parameter. */
export const invalidRequest = (field, message) =>
  new HttpError({ status: 400, code: 'invalid_request', message, field });

/** 401 when there is no valid session. Never says why in more detail. */
export const unauthenticated = (message = 'Session is required.') =>
  new HttpError({
    status: 401,
    code: 'unauthenticated',
    message,
    retryable: false,
    headers: { 'www-authenticate': 'Bearer realm="portal.v1"' },
  });

/** 403 when the session is valid but its derived scope does not cover the data. */
export const outOfScope = (message = 'Requested scope is not available to this session.') =>
  new HttpError({ status: 403, code: 'out_of_scope', message, retryable: false });

/** 429 when the single-operator budget is exhausted. */
export const rateLimited = (retryAfterSeconds) =>
  new HttpError({
    status: 429,
    code: 'rate_limited',
    message: 'Too many requests.',
    retryable: true,
    headers: { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSeconds))) },
  });

/** 404 for an unknown path or resource. */
export const notFound = (message = 'Resource not found.') =>
  new HttpError({ status: 404, code: 'not_found', message });

/** 503 for a resource the contract declares but this build does not serve.
 *
 * Deliberately not 404: "this deployment cannot answer right now" and "no such
 * resource exists" are different facts, and the contract's error table gives
 * them different codes. Conflating them would tell a client that
 * `settings.catalog` does not exist, which is false.
 */
export const unavailable = (message = 'Resource is declared by the contract and not served by this build.') =>
  new HttpError({ status: 503, code: 'unavailable', message, retryable: true });

/** 400 when the request tries to name the acting identity or its scope.
 *
 * The contract resolves identity server-side; a client-supplied actor, role,
 * capacity, approver or workspace is refused rather than ignored, because
 * ignoring it hides a caller that believes it is scoping the read.
 */
export const forbiddenActorField = (field) =>
  new HttpError({
    status: 400,
    code: 'forbidden_actor_field',
    message: 'Actor, role and scope are derived from the session, not from the request.',
    field,
  });

/** 400 for a query parameter the operation does not define. */
export const unknownField = (field) =>
  new HttpError({ status: 400, code: 'unknown_field', message: 'Unknown query parameter.', field });

/** 405 for a non-GET method. The candidate's error table has no 405 entry, so
 * the response reuses `invalid_request` and advertises `Allow: GET`; the
 * mismatch is reported to DATA as delta D4. */
export const methodNotAllowed = () =>
  new HttpError({
    status: 405,
    code: 'invalid_request',
    message: 'Only GET is supported.',
    headers: { allow: 'GET' },
  });
