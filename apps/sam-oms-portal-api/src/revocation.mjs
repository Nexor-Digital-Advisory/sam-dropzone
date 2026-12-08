/**
 * Selective revocation for `portal.v1` sessions.
 *
 * Two things can be revoked, and they are deliberately different:
 *
 * 1. **One session** (`jti`): that token stops being accepted immediately, on
 *    the next request. Nothing else changes.
 * 2. **A principal**: every session *issued before* the revocation instant is
 *    rejected; sessions issued afterwards are not. That is what makes
 *    "re-issue after revoking" possible without a second mechanism.
 *
 * The registry is consulted by `createSessionBoundary` on **every** request, so
 * a token never becomes valid again by reuse, caching or retry. It is not a
 * replacement for rotating the signing key, which invalidates everything at
 * once.
 *
 * Limits, stated rather than implied:
 * - Without `path` the registry is in memory only: a restart forgets every
 *   revocation. With `path` it is file-backed and shared by the service and the
 *   CLI, which is what makes "revoke now, from another process" work.
 * - A token minted without `jti` (older issuer) cannot be revoked individually;
 *   it is still bound by principal revocation when it carries `iat`.
 * - Pruning only drops entries whose session has already expired, because an
 *   expired token is refused by the verifier anyway. When the cap is reached
 *   with live entries, the revoke fails loudly instead of forgetting one.
 * - Cross-process visibility is by file mtime: a revoke made by another process
 *   is picked up on the next request, not pushed. That is a poll, not a race:
 *   the file is replaced atomically, so a reader sees either the old or the new
 *   complete document.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EMPTY = Object.freeze({ sessions: {}, principals: {} });

export function createRevocationRegistry({ limit = 4096, clock = () => Date.now(), path = null } = {}) {
  /** sessionId -> { revoked_at, expires_at, reason } */
  const sessions = new Map();
  /** principalId -> { revoked_at, reason } with `revoked_at` in epoch seconds */
  const principals = new Map();

  const prune = () => {
    const now = clock();
    for (const [id, entry] of sessions) {
      if (entry.expires_at !== null && Date.parse(entry.expires_at) <= now) sessions.delete(id);
    }
  };

  /* ------------------------------------------------------- persistence */
  const applyDocument = (document) => {
    sessions.clear();
    principals.clear();
    for (const entry of Object.values(document.sessions ?? {})) sessions.set(entry.id, entry);
    for (const entry of Object.values(document.principals ?? {})) principals.set(entry.id, entry);
  };

  const load = ({ strict }) => {
    let raw;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      applyDocument(JSON.parse(raw));
    } catch (error) {
      // A corrupt file must never be read as "nothing was revoked".
      if (strict) throw new Error(`Revocation registry is not readable JSON: ${path}`);
      throw error;
    }
  };

  const persist = () => {
    if (!path) return;
    const document = { version: 1, sessions: {}, principals: {} };
    for (const [id, entry] of sessions) document.sessions[id] = { id, ...entry };
    for (const [id, entry] of principals) document.principals[id] = { id, ...entry };
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    // Replace in one step: another process sees the old document or the new one.
    renameSync(temporary, path);
  };

  /**
   * Picks up a revoke made by another process (the CLI).
   *
   * The whole small file is re-read instead of comparing mtimes: two writes can
   * land inside the same millisecond, and a missed revoke is not an acceptable
   * failure mode for this check. Reading a few kilobytes per request is the
   * cheaper of the two mistakes.
   *
   * A file that disappeared after being loaded keeps the last known state: since
   * every entry is a revocation, falling back to "nothing revoked" would undo it.
   */
  const refresh = () => {
    if (!path) return;
    try {
      load({ strict: false });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  };

  if (path) load({ strict: true });

  const capacityGuard = () => {
    prune();
    if (sessions.size + principals.size >= limit) {
      throw new RangeError(
        'Revocation registry is full of live entries; persist and reset it instead of dropping a revocation.',
      );
    }
  };

  return Object.freeze({
    /**
     * Revokes a single session. Idempotent: revoking twice keeps the first
     * instant, so the audit trail says when it actually took effect.
     *
     * @param {string} sessionId  the token's `jti`
     * @param {{ expiresAt?: string|null, reason?: string, at?: number }} [options]
     */
    revokeSession(sessionId, { expiresAt = null, reason = 'operator', at = clock() } = {}) {
      if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) {
        throw new TypeError('sessionId must be a non-empty string of at most 128 characters.');
      }
      if (sessions.has(sessionId)) return false;
      capacityGuard();
      sessions.set(sessionId, {
        revoked_at: new Date(at).toISOString(),
        expires_at: expiresAt,
        reason: String(reason).slice(0, 120),
      });
      persist();
      return true;
    },

    /**
     * Revokes every session of a principal issued at or before `at`.
     * Repeating it keeps the earliest instant, which is the strictest reading.
     */
    revokePrincipal(principalId, { reason = 'operator', at = clock() } = {}) {
      if (!UUID.test(String(principalId))) throw new TypeError('principalId must be a UUID.');
      const instant = Math.floor(at / 1000);
      const previous = principals.get(principalId);
      if (previous && previous.revoked_at <= instant) return false;
      principals.set(principalId, {
        revoked_at: instant,
        recorded_at: new Date(at).toISOString(),
        reason: String(reason).slice(0, 120),
      });
      persist();
      return true;
    },

    /**
     * The single question the session boundary asks. It must stay cheap: it is
     * on the path of every request.
     *
     * A session with no `issued_at` that belongs to a revoked principal is
     * refused: when the instant is unknown, the safe answer is denial.
     */
    isRevoked({ session_id: sessionId = null, principal_id: principalId = null, issued_at: issuedAt = null } = {}) {
      refresh();
      if (sessionId !== null && sessions.has(sessionId)) return true;
      if (principalId !== null && principals.has(principalId)) {
        const revokedAt = principals.get(principalId).revoked_at;
        if (issuedAt === null || issuedAt === undefined) return true;
        if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) return true;
        return issuedAt <= revokedAt;
      }
      return false;
    },

    /** Audit view: what was revoked, when, and why. No token and no secret. */
    entries() {
      refresh();
      return Object.freeze([
        ...[...sessions].map(([id, entry]) => ({
          kind: 'session',
          id,
          revoked_at: entry.revoked_at,
          expires_at: entry.expires_at,
          reason: entry.reason,
        })),
        ...[...principals].map(([id, entry]) => ({
          kind: 'principal',
          id,
          revoked_at: new Date(entry.revoked_at * 1000).toISOString(),
          expires_at: null,
          reason: entry.reason,
        })),
      ]);
    },

    size() {
      refresh();
      return { sessions: sessions.size, principals: principals.size };
    },

    /** Where the registry is persisted, or null while it is in memory only. */
    storage() {
      return path;
    },
  });
}
