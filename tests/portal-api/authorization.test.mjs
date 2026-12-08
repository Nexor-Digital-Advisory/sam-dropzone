/**
 * BE-01 / BE-02 / BE-03 / BE-04 — identidad, ámbito, revocación y disponibilidad.
 *
 * Cada caso afirma una conducta observable del transporte, no una intención:
 * cabecera, código de error, y ausencia del dato cuando corresponde.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createApp } from '../../apps/sam-oms-portal-api/src/http.mjs';
import { createRevocationRegistry } from '../../apps/sam-oms-portal-api/src/revocation.mjs';
import { createSessionBoundary, issueSignedSession, verifySignedSessionDetailed } from '../../apps/sam-oms-portal-api/src/session.mjs';
import { createStore } from '../../apps/sam-oms-portal-api/src/store.mjs';
import { SYNTHETIC_WORKSPACE_ID, loadFixture } from '../../apps/sam-oms-portal-api/src/doubles.mjs';

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });

const SECRET = 'authorization-suite-secret-0123456789';
const PRINCIPAL = '90000000-0000-4000-8000-0000000000a1';
const OTHER_PRINCIPAL = '90000000-0000-4000-8000-0000000000a2';
const OTHER_WORKSPACE = '00000000-0000-4000-8000-0000000000ff';

async function serve({ revoked = null, clock = () => Date.now() } = {}) {
  const session = createSessionBoundary({ secret: SECRET, revoked, clock });
  // `now` must return a Date (the app calls getTime/toISOString); `clock` in
  // this suite returns milliseconds so the revocation instants are deterministic.
  const server = createServer(
    createApp({ store, session, rateLimit: { limit: 10_000, windowMs: 60_000 }, now: () => new Date(clock()) }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  const request = async (path, { token, method = 'GET' } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: JSON.parse(text), text };
  };

  const issue = ({ principalId = PRINCIPAL, workspaceId = SYNTHETIC_WORKSPACE_ID, ttlSeconds = 3600, sessionId } = {}) =>
    issueSignedSession({ secret: SECRET, principalId, workspaceId, ttlSeconds, clock, sessionId });

  // `close()` alone waits for keep-alive sockets that fetch leaves open.
  return {
    request,
    issue,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/* ---------------------------------------------------------------- BE-01 */

test('BE-01: a request may not name the acting identity or its scope', async () => {
  const { request, issue, close } = await serve();
  const { token } = issue();
  try {
    const names = ['actor', 'principal_id', 'role', 'workspace_id', 'scope', 'session', 'authority_ref', 'approver'];
    for (const name of names) {
      const { status, body } = await request(`/v1/projects?${name}=${SYNTHETIC_WORKSPACE_ID}`, { token });
      assert.equal(status, 400, name);
      assert.equal(body.error.code, 'forbidden_actor_field', name);
      assert.equal(body.error.field, name, name);
      assert.equal(body.error.retryable, false, name);
    }
  } finally {
    close();
  }
});

test('BE-01: the actor field is refused before any data is assembled', async () => {
  const { request, issue, close } = await serve();
  const { token } = issue();
  try {
    const { body, text } = await request(`/v1/projects?workspace_id=${OTHER_WORKSPACE}`, { token });
    assert.equal(body.error.code, 'forbidden_actor_field');
    // The error document is the whole body: no rows, no pagination, no provenance.
    assert.equal(text.includes('"items"'), false);
    assert.equal(text.includes('"pagination"'), false);
    assert.equal(text.includes('"provenance"'), false);
  } finally {
    close();
  }
});

test('BE-01: an unknown query parameter is refused instead of ignored', async () => {
  const { request, issue, close } = await serve();
  const { token } = issue();
  try {
    const { status, body } = await request('/v1/tasks?filter=all', { token });
    assert.equal(status, 400);
    assert.equal(body.error.code, 'unknown_field');
    assert.equal(body.error.field, 'filter');
  } finally {
    close();
  }
});

/* ---------------------------------------------------------------- BE-02 */

test('BE-02: the scope comes from the session and cannot be widened by the request', async () => {
  const { request, issue, close } = await serve();
  const mine = issue();
  const other = issue({ workspaceId: OTHER_WORKSPACE });
  try {
    const own = await request('/v1/projects', { token: mine.token });
    assert.equal(own.status, 200);
    for (const item of own.body.items) assert.equal(item.workspace_id, SYNTHETIC_WORKSPACE_ID);

    // A valid session whose scope holds no rows is out_of_scope, never an empty page.
    const foreign = await request('/v1/projects', { token: other.token });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.error.code, 'out_of_scope');
    assert.equal(foreign.text.includes('"items"'), false);
  } finally {
    close();
  }
});

test('BE-02: an unknown resource is 404 and a declared-but-unserved one is 503', async () => {
  const { request, issue, close } = await serve();
  const { token } = issue();
  try {
    const unknown = await request('/v1/agents', { token });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'not_found');

    // settings.catalog is declared by the contract and not implemented: the
    // honest answer is unavailable, not "it does not exist".
    const declared = await request('/v1/settings', { token });
    assert.equal(declared.status, 503);
    assert.equal(declared.body.error.code, 'unavailable');
    assert.equal(declared.body.error.retryable, true);
    assert.equal(declared.body.error.field, null);
    assert.ok(declared.body.error.message.length <= 300);
    assert.equal(declared.text.includes('"items"'), false);
  } finally {
    close();
  }
});

test('BE-02: mechanically valid requests keep working (no over-blocking)', async () => {
  const { request, issue, close } = await serve();
  const { token } = issue();
  try {
    const paged = await request('/v1/tasks?limit=2', { token });
    assert.equal(paged.status, 200);
    assert.equal(paged.body.pagination.limit, 2);

    const cursored = await request(`/v1/tasks?cursor=${encodeURIComponent(paged.body.pagination.next_cursor ?? '')}`, { token });
    assert.ok([200, 400].includes(cursored.status));

    const health = await request('/healthz');
    assert.equal(health.status, 200);
  } finally {
    close();
  }
});

/* ---------------------------------------------------------------- BE-03 */

test('BE-03: a revoked session stops working on the very next request', async () => {
  const revoked = createRevocationRegistry();
  const { request, issue, close } = await serve({ revoked });
  const mine = issue();
  try {
    const before = await request('/v1/projects', { token: mine.token });
    assert.equal(before.status, 200);

    assert.equal(revoked.revokeSession(mine.session_id, { reason: 'operator-request' }), true);

    const after = await request('/v1/projects', { token: mine.token });
    assert.equal(after.status, 401);
    assert.equal(after.body.error.code, 'unauthenticated');
    assert.equal(after.text.includes('"items"'), false);
  } finally {
    close();
  }
});

test('BE-03: revocation is per session; other sessions of the same principal keep working', async () => {
  const revoked = createRevocationRegistry();
  const { request, issue, close } = await serve({ revoked });
  const first = issue();
  const second = issue();
  try {
    revoked.revokeSession(first.session_id);
    assert.equal((await request('/v1/projects', { token: first.token })).status, 401);
    assert.equal((await request('/v1/projects', { token: second.token })).status, 200);
  } finally {
    close();
  }
});

test('BE-03: principal revocation kills earlier sessions and spares later ones', async () => {
  const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
  let now = NOW;
  const clock = () => now;
  const revoked = createRevocationRegistry({ clock });
  const { request, issue, close } = await serve({ revoked, clock });
  try {
    const old = issue();
    assert.equal((await request('/v1/projects', { token: old.token })).status, 200);

    now += 1000;
    revoked.revokePrincipal(PRINCIPAL, { at: now });

    assert.equal((await request('/v1/projects', { token: old.token })).status, 401);

    now += 1000;
    const fresh = issue();
    assert.equal((await request('/v1/projects', { token: fresh.token })).status, 200);

    // Another principal is untouched.
    const other = issue({ principalId: OTHER_PRINCIPAL });
    assert.equal((await request('/v1/projects', { token: other.token })).status, 200);
  } finally {
    close();
  }
});

test('BE-03: a revoked session is indistinguishable from a forged one', async () => {
  const revoked = createRevocationRegistry();
  const { request, issue, close } = await serve({ revoked });
  const mine = issue();
  try {
    const forged = await request('/v1/projects', { token: `${mine.token.slice(0, -3)}AAA` });
    revoked.revokeSession(mine.session_id);
    const revokedResponse = await request('/v1/projects', { token: mine.token });

    assert.equal(forged.status, revokedResponse.status);
    assert.deepEqual(forged.body.error.code, revokedResponse.body.error.code);
    assert.deepEqual(forged.body.error.message, revokedResponse.body.error.message);
    assert.deepEqual(forged.body.error.retryable, revokedResponse.body.error.retryable);
  } finally {
    close();
  }
});

test('BE-03: revoking is idempotent and keeps the first instant', async () => {
  const revoked = createRevocationRegistry();
  const first = revoked.revokeSession('session-a', { at: Date.UTC(2026, 11, 8, 10, 0, 0), reason: 'first' });
  const second = revoked.revokeSession('session-a', { at: Date.UTC(2026, 11, 8, 11, 0, 0), reason: 'second' });
  assert.equal(first, true);
  assert.equal(revoked.isRevoked({ session_id: 'session-a' }), true);
  assert.equal(second, false);
  const entry = revoked.entries().find((e) => e.id === 'session-a');
  assert.equal(entry.revoked_at, '2026-12-08T10:00:00.000Z');
  assert.equal(entry.reason, 'first');
});

test('BE-03: the audit view lists what was revoked and never the token', async () => {
  const revoked = createRevocationRegistry();
  const { token, session_id: sessionId } = issueSignedSession({
    secret: SECRET,
    principalId: PRINCIPAL,
    workspaceId: SYNTHETIC_WORKSPACE_ID,
  });
  revoked.revokeSession(sessionId, { reason: 'incident' });
  revoked.revokePrincipal(PRINCIPAL, { reason: 'offboarding' });

  const serialised = JSON.stringify(revoked.entries());
  assert.equal(serialised.includes(token), false);
  assert.equal(serialised.includes('authorization-suite-secret'), false);
  assert.equal(serialised.includes('incident'), true);
  assert.equal(serialised.includes(sessionId), true);
});

test('BE-03: a legacy token without an identifier is accepted but not individually revocable', () => {
  const revoked = createRevocationRegistry();
  // A token minted before this change carries no `jti`. It stays valid until it
  // expires or its signing key is rotated, and principal revocation still binds
  // it through `iat`.
  const claims = {
    sub: PRINCIPAL,
    workspace_id: SYNTHETIC_WORKSPACE_ID,
    role: 'operator',
    iat: Math.floor(Date.UTC(2026, 11, 8, 10, 0, 0) / 1000),
    exp: Math.floor(Date.UTC(2026, 11, 8, 11, 0, 0) / 1000),
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SECRET).update(`portal.v1.${payload}`, 'utf8').digest('base64url');
  const legacy = `${payload}.${signature}`;

  const verified = verifySignedSessionDetailed(legacy, { secret: SECRET, clock: () => Date.UTC(2026, 11, 8, 10, 30, 0) });
  assert.notEqual(verified, null);
  assert.equal(verified.claims.jti, undefined);
  assert.equal(revoked.isRevoked({ principal_id: PRINCIPAL, issued_at: claims.iat }), false);

  revoked.revokePrincipal(PRINCIPAL, { at: Date.UTC(2026, 11, 8, 10, 15, 0) });
  assert.equal(revoked.isRevoked({ principal_id: PRINCIPAL, issued_at: claims.iat }), true);
  assert.equal(revoked.isRevoked({ principal_id: PRINCIPAL, issued_at: null }), true);
  assert.equal(revoked.isRevoked({ principal_id: OTHER_PRINCIPAL, issued_at: 1 }), false);
  assert.throws(() => revoked.revokeSession(''), TypeError);
});

test('BE-03: a full registry refuses instead of silently forgetting a revocation', () => {
  const revoked = createRevocationRegistry({ limit: 2 });
  revoked.revokeSession('a');
  revoked.revokeSession('b');
  assert.throws(() => revoked.revokeSession('c'), RangeError);
  assert.equal(revoked.isRevoked({ session_id: 'a' }), true);
  assert.deepEqual(revoked.size(), { sessions: 2, principals: 0 });
});

/* ------------------------------------------- BE-03 · persistencia y CLI */

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../apps/sam-oms-portal-api/src');
const revocationFile = () => join(mkdtempSync(join(tmpdir(), 'portal-revocation-')), 'revocations.json');

test('BE-03: a revocation survives a restart through the persisted file', () => {
  const path = revocationFile();
  const before = createRevocationRegistry({ path });
  assert.equal(before.revokeSession('session-restart', { reason: 'restart-test' }), true);
  assert.equal(before.revokePrincipal(PRINCIPAL, { reason: 'restart-test' }), true);

  // A new process would construct a new registry: it must still refuse.
  const after = createRevocationRegistry({ path });
  assert.equal(after.isRevoked({ session_id: 'session-restart' }), true);
  assert.equal(after.isRevoked({ principal_id: PRINCIPAL, issued_at: 1 }), true);
  assert.deepEqual(after.size(), { sessions: 1, principals: 1 });
});

test('BE-03: a revoke made by the CLI is picked up by the running service', async () => {
  const path = revocationFile();
  const revoked = createRevocationRegistry({ path });
  const { request, issue, close } = await serve({ revoked });
  const mine = issue();
  try {
    assert.equal((await request('/v1/projects', { token: mine.token })).status, 200);

    const output = execFileSync(
      process.execPath,
      [join(SRC_DIR, 'revoke-session.mjs'), '--session', mine.session_id, '--reason', 'cli-test'],
      { env: { ...process.env, PORTAL_API_REVOCATIONS: path }, encoding: 'utf8' },
    );
    const result = JSON.parse(output);
    assert.equal(result.revoked, true);
    assert.equal(result.kind, 'session');

    assert.equal((await request('/v1/projects', { token: mine.token })).status, 401);
  } finally {
    close();
  }
});

test('BE-03: the persisted registry holds identifiers, not tokens or secrets', () => {
  const path = revocationFile();
  const revoked = createRevocationRegistry({ path });
  const { token, session_id: sessionId } = issueSignedSession({
    secret: SECRET,
    principalId: PRINCIPAL,
    workspaceId: SYNTHETIC_WORKSPACE_ID,
  });
  revoked.revokeSession(sessionId, { reason: 'inspect' });

  const stored = readFileSync(path, 'utf8');
  assert.equal(stored.includes(token), false);
  assert.equal(stored.includes(SECRET), false);
  assert.equal(stored.includes(sessionId), true);
  assert.equal(statSync(path).mode & 0o077, 0, 'the registry must not be world or group readable');
});

test('BE-03: a corrupt registry refuses to start instead of meaning "nobody revoked"', () => {
  const path = revocationFile();
  writeFileSync(path, '{ this is not json');
  assert.throws(() => createRevocationRegistry({ path }), /not readable JSON/);
});

/* ---------------------------------------------------------------- BE-04 */

test('BE-04: absence, unavailability and rejection carry different codes', async () => {
  const { request, issue, close } = await serve();
  const { token } = issue();
  try {
    const missing = await request('/v1/tasks/00000000-0000-4000-8000-000000000000', { token });
    const unavailableResource = await request('/v1/settings', { token });
    const rejected = await request('/v1/projects?limit=0', { token });
    const anonymous = await request('/v1/projects');

    assert.equal(missing.body.error.code, 'not_found');
    assert.equal(unavailableResource.body.error.code, 'unavailable');
    assert.equal(rejected.body.error.code, 'invalid_request');
    assert.equal(anonymous.body.error.code, 'unauthenticated');

    const codes = new Set([missing, unavailableResource, rejected, anonymous].map((r) => r.body.error.code));
    assert.equal(codes.size, 4);
  } finally {
    close();
  }
});

test('BE-04: no response leaks a secret, a stack or a host path', async () => {
  const revoked = createRevocationRegistry();
  const { request, issue, close } = await serve({ revoked });
  const { token, session_id: sessionId } = issue();
  revoked.revokeSession(sessionId);
  try {
    for (const pathname of ['/v1/projects', '/v1/settings', '/v1/agents', '/v1/projects?workspace_id=x']) {
      const { text } = await request(pathname, { token });
      for (const forbidden of ['SECRET', 'at Object.', '/workspace', '/app/', 'postgres', 'sql']) {
        assert.equal(text.toLowerCase().includes(forbidden.toLowerCase()), false, `${pathname} → ${forbidden}`);
      }
    }
  } finally {
    close();
  }
});
