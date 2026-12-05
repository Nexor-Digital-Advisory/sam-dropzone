// Candidate portal session primitive (MVP-CC-SESSION-01).
//
// Boundary: this module only issues, resolves and revokes opaque in-memory
// session cookies. It is NOT the authentication provider and NOT a database
// authorization boundary. The injected `authenticate` callback (server-side,
// e.g. a future OAuth/Tailscale provider) alone verifies identity. HTTP wiring
// must call assertWriteOrigin on every POST/PATCH/DELETE (including logout),
// and OMS must recheck workspace membership/roles per operation.
// All access must be served over HTTPS; the cookie is always Secure.
import { createHash, randomBytes } from 'node:crypto';

export const SESSION_COOKIE = '__Host-sam_session';
const COOKIE_ATTRS = 'Path=/; Secure; HttpOnly; SameSite=Strict';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROLE_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const PRINCIPAL_KEYS = ['humanId', 'workspaceId', 'roleCodes'];

/** Safe error: fixed short code/message, never echoes input. */
export class PortalSessionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PortalSessionError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new PortalSessionError(code, message);
};

function checkOrigin(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    fail('invalid_config', 'Invalid origin setting.');
  }
  // Exact match with the serialized origin excludes credentials, path, query and fragment.
  if (url.protocol !== 'https:' || origin !== url.origin) fail('invalid_config', 'Invalid origin setting.');
  return origin;
}

function isInt(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Validate the verified principal and return a frozen copy; extra fields are rejected.
 * Each field and each role slot is read exactly once into locals, and only those
 * validated locals are stored, so getters or custom iterators cannot swap values
 * after validation. The original role array is never iterated.
 */
function toPrincipal(p) {
  const bad = () => fail('invalid_principal', 'Invalid principal.');
  if (
    p === null ||
    typeof p !== 'object' ||
    Array.isArray(p) ||
    Reflect.ownKeys(p).length !== PRINCIPAL_KEYS.length || // includes symbol and non-enumerable keys
    !PRINCIPAL_KEYS.every((k) => Object.hasOwn(p, k))
  ) bad();
  const humanId = p.humanId;
  const workspaceId = p.workspaceId;
  const roles = p.roleCodes;
  if (typeof humanId !== 'string' || !UUID_RE.test(humanId)) bad();
  if (typeof workspaceId !== 'string' || !UUID_RE.test(workspaceId)) bad();
  if (!Array.isArray(roles)) bad();
  const length = roles.length;
  if (!isInt(length, 0, 32)) bad();
  const roleCodes = [];
  for (let i = 0; i < length; i += 1) {
    if (!Object.hasOwn(roles, i)) bad(); // holes are rejected
    const role = roles[i];
    if (typeof role !== 'string' || !ROLE_RE.test(role)) bad();
    if (!roleCodes.includes(role)) roleCodes.push(role); // deduplicate validated locals only
  }
  return Object.freeze({ humanId, workspaceId, roleCodes: Object.freeze(roleCodes) });
}

const copyPrincipal = (p) => ({ ...p, roleCodes: [...p.roleCodes] });
const digest = (token) => createHash('sha256').update(token).digest('hex');

/** Extract exactly one well-formed session token from a Cookie header. */
function readToken(cookieHeader) {
  if (typeof cookieHeader !== 'string') fail('invalid_cookie', 'Invalid session cookie.');
  const values = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${SESSION_COOKIE}=`))
    .map((part) => part.slice(SESSION_COOKIE.length + 1));
  if (values.length !== 1 || !TOKEN_RE.test(values[0])) fail('invalid_cookie', 'Invalid session cookie.');
  return values[0];
}

export function createSessionManager({ authenticate, origin, ttlMs = 900000, maxSessions = 8, now = Date.now } = {}) {
  if (typeof authenticate !== 'function') fail('invalid_config', 'Authenticate callback required.');
  if (typeof now !== 'function') fail('invalid_config', 'Invalid clock setting.');
  if (!isInt(ttlMs, 1000, 86400000)) fail('invalid_config', 'Invalid TTL setting.');
  if (!isInt(maxSessions, 1, 100000)) fail('invalid_config', 'Invalid capacity setting.');
  const allowedOrigin = checkOrigin(origin);
  const maxAge = Math.floor(ttlMs / 1000);

  // digest(token) -> { principal, expiresAt }. Raw tokens are never stored.
  const sessions = new Map();

  /** Fail closed unless now() is a safe nonnegative integer and now() + headroom stays safe. */
  const readClock = (headroom = 0) => {
    let t;
    try {
      t = now();
    } catch {
      fail('invalid_clock', 'Invalid clock reading.');
    }
    if (!isInt(t, 0, Number.MAX_SAFE_INTEGER - headroom)) fail('invalid_clock', 'Invalid clock reading.');
    return t;
  };

  const sweep = (t) => {
    for (const [key, entry] of sessions) if (entry.expiresAt <= t) sessions.delete(key);
  };

  /** Require exactly one Origin header equal to the configured origin. X-Forwarded-* is ignored. */
  function assertWriteOrigin(request) {
    const value = request?.headers?.origin;
    if (typeof value !== 'string' || value !== allowedOrigin) fail('origin_denied', 'Origin not allowed.');
  }

  async function create(request) {
    assertWriteOrigin(request);
    let principal;
    try {
      // Only the server-side callback's result is trusted; request body/header roles are ignored.
      principal = toPrincipal(await authenticate(request));
    } catch {
      fail('auth_failed', 'Authentication failed.');
    }
    const t = readClock(ttlMs); // guarantees expiresAt = t + ttlMs is a safe integer
    // Rotation: drop any prior session presented on this login.
    try {
      sessions.delete(digest(readToken(request.headers.cookie)));
    } catch {
      // No valid prior session cookie; nothing to rotate.
    }
    sweep(t);
    if (sessions.size >= maxSessions) fail('capacity_reached', 'Session capacity reached.');
    const token = randomBytes(32).toString('base64url');
    sessions.set(digest(token), { principal, expiresAt: t + ttlMs });
    return {
      setCookie: `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; ${COOKIE_ATTRS}`,
      principal: copyPrincipal(principal),
    };
  }

  async function resolve(cookieHeader) {
    const key = digest(readToken(cookieHeader));
    const entry = sessions.get(key);
    if (!entry) fail('unknown_session', 'Unknown session.');
    if (entry.expiresAt <= readClock()) {
      sessions.delete(key);
      fail('session_expired', 'Session expired.');
    }
    return copyPrincipal(entry.principal);
  }

  /** Idempotent logout; caller must have applied assertWriteOrigin. */
  async function revoke(cookieHeader) {
    sessions.delete(digest(readToken(cookieHeader)));
    return { setCookie: `${SESSION_COOKIE}=; Max-Age=0; ${COOKIE_ATTRS}` };
  }

  return Object.freeze({ assertWriteOrigin, create, resolve, revoke });
}
