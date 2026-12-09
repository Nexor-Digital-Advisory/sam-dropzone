/**
 * Session boundary for `portal.v1` reads.
 *
 * The service has no identity of its own and does not authenticate against
 * OMS here: it validates a session token that the private network's entry
 * point already issued. Two properties matter more than the format:
 *
 * 1. **Closed by default.** With no secret and no injected verifier, every
 *    `/v1` request is `unauthenticated`. There is no "anonymous dev mode".
 * 2. **Scope comes from the session, never from the request.** `workspace_id`
 *    is read from the verified payload only; a query parameter or body value
 *    that names a workspace is ignored.
 *
 * The token is a compact HMAC-SHA256 signed payload:
 *
 *   <base64url(payload)>.<base64url(hmac_sha256(secret, "portal.v1." + payload))>
 *
 * Payload: `{ sub, workspace_id, role, iat, exp }` with `exp` in seconds.
 *
 * The issuer below is meant for the trusted operator surface only (a CLI on the
 * private host, or that host's own entry point). It holds the same secret and
 * ships as a separate entry point so the HTTP service still only verifies.
 *
 * **Rotation.** The verifier accepts several keys at once: the current secret
 * plus the previous one. New tokens are always signed with the current secret,
 * so a rotation is: promote the old key to `previous`, install the new one as
 * current, wait out the longest TTL, then drop `previous`. Removing the old
 * key revokes every token it signed immediately.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

import { unauthenticated } from './errors.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer ([A-Za-z0-9._-]{16,4096})$/;
const MAX_TTL_SECONDS = 12 * 60 * 60;
const MAX_CLOCK_SKEW_SECONDS = 60;
const MIN_SECRET_LENGTH = 16;

/** Current key first, previous second. Shorter values are ignored, not padded. */
function usableSecrets({ secret, previousSecret, secrets } = {}) {
  const candidates = [secret, previousSecret, ...(Array.isArray(secrets) ? secrets : [])];
  return [...new Set(candidates.filter((value) => typeof value === 'string' && value.length >= MIN_SECRET_LENGTH))];
}

const sign = (secret, payload) =>
  createHmac('sha256', secret).update(`portal.v1.${payload}`, 'utf8').digest();

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Verifies a signed session token. Returns the session, or null if invalid.
 * `secret` is the current key; `previousSecret` (and the escape hatch
 * `secrets`) are accepted during a rotation window.
 */
export function verifySignedSession(token, options = {}) {
  const detailed = verifySignedSessionDetailed(token, options);
  return detailed ? detailed.session : null;
}

/**
 * Same verification, but also returns the signed claims.
 *
 * The boundary needs `jti` and `iat` to revalidate revocation on every request;
 * the four-field session object stays exactly as it was, so nothing that reads
 * a session has to change.
 */
export function verifySignedSessionDetailed(
  token,
  { secret, previousSecret, secrets, clock = () => Date.now() } = {},
) {
  const keys = usableSecrets({ secret, previousSecret, secrets });
  if (keys.length === 0) return null;
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  let presented;
  try {
    presented = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  // Every accepted key is tried; the payload is not trusted until one matches.
  if (!keys.some((key) => safeEqual(presented, sign(key, payload)))) return null;

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return null;

  const now = Math.floor(clock() / 1000);
  const { sub, workspace_id: workspaceId, role, iat, exp, jti } = claims;
  if (!UUID.test(String(sub))) return null;
  if (!UUID.test(String(workspaceId))) return null;
  if (typeof role !== 'string' || role.length === 0 || role.length > 64) return null;
  if (typeof exp !== 'number' || !Number.isInteger(exp)) return null;
  if (exp <= now) return null;
  if (exp - now > MAX_TTL_SECONDS) return null;
  if (iat !== undefined) {
    if (typeof iat !== 'number' || !Number.isInteger(iat)) return null;
    if (iat - now > MAX_CLOCK_SKEW_SECONDS) return null;
  }
  // `nbf` is honoured when present: a token used before its activation time
  // is refused, and a future activation beyond the tolerated skew is refused.
  // Issuers that do not set it are unaffected.
  const nbf = claims.nbf;
  if (nbf !== undefined) {
    if (typeof nbf !== 'number' || !Number.isInteger(nbf)) return null;
    if (nbf - now > MAX_CLOCK_SKEW_SECONDS) return null;
  }

  if (jti !== undefined && (typeof jti !== 'string' || jti.length === 0 || jti.length > 128)) return null;
  // `nbf` is returned with the claims so a caller that needs it (for
  // example a revocation check) sees the same verified value.


  return {
    session: Object.freeze({
      principal_id: sub,
      workspace_id: workspaceId,
      role,
      expires_at: new Date(exp * 1000).toISOString(),
    }),
    claims: Object.freeze({ sub, workspace_id: workspaceId, role, iat, exp, jti, nbf }),
  };
}

/**
 * Creates the boundary used by the HTTP layer.
 *
 * @param {object} [options]
 * @param {string} [options.secret]   signing secret; absent means closed.
 * @param {(token: string) => object | null} [options.verifier] injected
 *   transport (tests, or an entry point that validates sessions elsewhere).
 * @param {() => number} [options.clock]
 */
function requireSecret(secret) {
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new TypeError('A session signing secret of at least 16 characters is required.');
  }
  return secret;
}

/**
 * Mints a signed session token for the private operator surface.
 *
 * Refuses everything the verifier would reject (bad scope, empty role, TTL
 * outside `1..MAX_TTL_SECONDS`) so a caller never hands out a token that is
 * dead on arrival. The secret never appears in the result.
 *
 * @param {object} options
 * @param {string} options.secret        same secret the boundary verifies.
 * @param {string} options.principalId   operator principal UUID (`sub`).
 * @param {string} options.workspaceId   scope UUID; the only scope the token grants.
 * @param {string} [options.role]        defaults to `operator`.
 * @param {number} [options.ttlSeconds]  defaults to one hour.
 * @param {() => number} [options.clock]
 * @returns {{ token: string, session: { principal_id: string, workspace_id: string, role: string, expires_at: string } }}
 */
export function issueSignedSession({
  secret,
  principalId,
  workspaceId,
  role = 'operator',
  ttlSeconds = 3600,
  clock = () => Date.now(),
  sessionId = randomUUID(),
} = {}) {
  requireSecret(secret);
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) {
    throw new TypeError('sessionId must be a non-empty string of at most 128 characters.');
  }
  if (!UUID.test(String(principalId))) throw new TypeError('principalId must be a UUID.');
  if (!UUID.test(String(workspaceId))) throw new TypeError('workspaceId must be a UUID.');
  if (typeof role !== 'string' || role.length === 0 || role.length > 64) {
    throw new TypeError('role must be a non-empty string of at most 64 characters.');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new TypeError(`ttlSeconds must be an integer between 1 and ${MAX_TTL_SECONDS}.`);
  }

  const iat = Math.floor(clock() / 1000);
  const exp = iat + ttlSeconds;
  const payload = Buffer.from(
    JSON.stringify({ sub: principalId, workspace_id: workspaceId, role, iat, exp, jti: sessionId }),
    'utf8',
  ).toString('base64url');
  const signature = sign(secret, payload).toString('base64url');

  return Object.freeze({
    token: `${payload}.${signature}`,
    // The identifier a revocation is expressed against. It is not a secret and
    // carries no scope; the token is the credential.
    session_id: sessionId,
    session: Object.freeze({
      principal_id: principalId,
      workspace_id: workspaceId,
      role,
      expires_at: new Date(exp * 1000).toISOString(),
    }),
  });
}

export function createSessionBoundary({
  secret,
  previousSecret,
  secrets,
  verifier,
  revoked = null,
  clock = () => Date.now(),
} = {}) {
  const keys = usableSecrets({ secret, previousSecret, secrets });
  const verify =
    typeof verifier === 'function'
      ? verifier
      : keys.length > 0
        ? (token) => verifySignedSessionDetailed(token, { secrets: keys, clock })
        : null;

  const authenticate = (authorizationHeader) => {
    if (!verify) throw unauthenticated('No session provider is configured.');
    if (typeof authorizationHeader === 'string' && authorizationHeader.length > 4096) {
      throw unauthenticated('Session is not valid.');
    }
    const match = BEARER.exec(String(authorizationHeader ?? ''));
    if (!match) throw unauthenticated('Session is required.');
    const verified = verify(match[1]);
    if (!verified) throw unauthenticated('Session is not valid.');
    // A signed-token verifier answers `{ session, claims }`; an injected one may
    // answer the bare session. Both are accepted so the boundary stays usable
    // as a seam.
    const session = verified.session ?? verified;
    const claims = verified.claims ?? null;
    if (!UUID.test(String(session.workspace_id)) || !UUID.test(String(session.principal_id))) {
      throw unauthenticated('Session is not valid.');
    }
    // Revocation is revalidated here, on every request, never cached: this is
    // the only place where an already-issued token stops being accepted.
    if (
      revoked &&
      revoked.isRevoked({
        session_id: claims?.jti ?? null,
        principal_id: session.principal_id,
        issued_at: claims?.iat ?? null,
      })
    ) {
      // Deliberately identical to an invalid signature: a revoked session and a
      // forged one are indistinguishable from outside.
      throw unauthenticated('Session is not valid.');
    }
    return session;
  };

  return Object.freeze({
    /** False means every `/v1` request is denied with `unauthenticated`. */
    configured: Boolean(verify),
    /** Number of accepted keys: 2 while a rotation window is open. */
    key_count: keys.length,
    authenticate,
  });
}
