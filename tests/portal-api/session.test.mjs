import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  createSessionBoundary,
  issueSignedSession,
  verifySignedSession,
} from '../../apps/sam-oms-portal-api/src/session.mjs';

const SECRET = 'test-secret-for-the-session-boundary';
const WORKSPACE_ID = '2f0a5f5e-3b4a-4b8a-9a5e-0d1c2b3a4f50';
const PRINCIPAL_ID = '90000000-0000-4000-8000-000000000001';
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const clock = () => NOW;

const b64url = (value) => Buffer.from(value, 'utf8').toString('base64url');

function mint(claims, { secret = SECRET, tamper = false } = {}) {
  const payload = b64url(JSON.stringify(claims));
  const signature = createHmac('sha256', secret).update(`portal.v1.${payload}`, 'utf8').digest('base64url');
  const flipped = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  return `${payload}.${tamper ? flipped : signature}`;
}

const claims = (overrides = {}) => ({
  sub: PRINCIPAL_ID,
  workspace_id: WORKSPACE_ID,
  role: 'operator',
  iat: Math.floor(NOW / 1000),
  exp: Math.floor(NOW / 1000) + 3600,
  ...overrides,
});

test('a well-formed, correctly signed session is accepted', () => {
  const session = verifySignedSession(mint(claims()), { secret: SECRET, clock });
  assert.deepEqual(session, {
    principal_id: PRINCIPAL_ID,
    workspace_id: WORKSPACE_ID,
    role: 'operator',
    expires_at: new Date((Math.floor(NOW / 1000) + 3600) * 1000).toISOString(),
  });
  assert.equal(Object.isFrozen(session), true);
});

test('a tampered signature, a foreign secret and junk are all rejected', () => {
  assert.equal(verifySignedSession(mint(claims(), { tamper: true }), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint(claims(), { secret: 'another-secret-entirely-1234' }), { secret: SECRET, clock }), null);
  for (const token of ['', 'a.b', 'not-a-token', '.', `${b64url('{}')}.`, 'x'.repeat(5000)]) {
    assert.equal(verifySignedSession(token, { secret: SECRET, clock }), null, token.slice(0, 20));
  }
});

test('expired, future and over-long sessions are rejected', () => {
  const nowSeconds = Math.floor(NOW / 1000);
  assert.equal(verifySignedSession(mint(claims({ exp: nowSeconds - 1 })), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint(claims({ exp: nowSeconds + 13 * 3600 })), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint(claims({ exp: 'soon' })), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint(claims({ iat: nowSeconds + 3600 })), { secret: SECRET, clock }), null);
});

test('claims that are not a real scope are rejected', () => {
  assert.equal(verifySignedSession(mint(claims({ workspace_id: 'demo' })), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint(claims({ sub: 'nobody' })), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint(claims({ role: '' })), { secret: SECRET, clock }), null);
  assert.equal(verifySignedSession(mint({ exp: Math.floor(NOW / 1000) + 60 }), { secret: SECRET, clock }), null);
});

test('a short secret is treated as no secret at all', () => {
  assert.equal(verifySignedSession(mint(claims(), { secret: 'short' }), { secret: 'short', clock }), null);
});

test('the boundary is closed without a provider and demands a bearer token', () => {
  const closed = createSessionBoundary({});
  assert.equal(closed.configured, false);
  assert.throws(() => closed.authenticate(`Bearer ${mint(claims())}`), (error) => {
    assert.equal(error.code, 'unauthenticated');
    assert.equal(error.status, 401);
    return true;
  });

  const open = createSessionBoundary({ secret: SECRET, clock });
  assert.equal(open.configured, true);
  assert.equal(open.authenticate(`Bearer ${mint(claims())}`).workspace_id, WORKSPACE_ID);
  for (const header of [undefined, null, '', 'Bearer', `Bearer ${mint(claims())} extra`, 'Basic abc']) {
    assert.throws(() => open.authenticate(header), (error) => error.code === 'unauthenticated');
  }
});

test('an issued session verifies under the same secret and no other', () => {
  const { token, session } = issueSignedSession({
    secret: SECRET,
    principalId: PRINCIPAL_ID,
    workspaceId: WORKSPACE_ID,
    clock,
  });
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(session, {
    principal_id: PRINCIPAL_ID,
    workspace_id: WORKSPACE_ID,
    role: 'operator',
    expires_at: new Date((Math.floor(NOW / 1000) + 3600) * 1000).toISOString(),
  });
  assert.equal(verifySignedSession(token, { secret: SECRET, clock }).workspace_id, WORKSPACE_ID);
  assert.equal(verifySignedSession(token, { secret: 'another-secret-entirely-1234', clock }), null);
  assert.equal(token.includes(SECRET), false);
  assert.equal(Object.isFrozen(session), true);
});

test('the issuer refuses what the verifier would reject', () => {
  const base = { secret: SECRET, principalId: PRINCIPAL_ID, workspaceId: WORKSPACE_ID, clock };
  assert.throws(() => issueSignedSession({ ...base, secret: 'short' }), TypeError);
  assert.throws(() => issueSignedSession({ ...base, principalId: 'nobody' }), TypeError);
  assert.throws(() => issueSignedSession({ ...base, workspaceId: 'demo' }), TypeError);
  assert.throws(() => issueSignedSession({ ...base, role: '' }), TypeError);
  assert.throws(() => issueSignedSession({ ...base, ttlSeconds: 0 }), TypeError);
  assert.throws(() => issueSignedSession({ ...base, ttlSeconds: 12 * 3600 + 1 }), TypeError);
  assert.throws(() => issueSignedSession({ ...base, ttlSeconds: 1.5 }), TypeError);

  const short = issueSignedSession({ ...base, ttlSeconds: 60 });
  assert.equal(verifySignedSession(short.token, { secret: SECRET, clock }).expires_at, new Date((Math.floor(NOW / 1000) + 60) * 1000).toISOString());
});

test('an injected verifier replaces the signed-token check', () => {
  const boundary = createSessionBoundary({
    verifier: (token) => (token === 'injected-token-value' ? { principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID } : null),
  });
  assert.equal(boundary.authenticate('Bearer injected-token-value').workspace_id, WORKSPACE_ID);
  assert.throws(() => boundary.authenticate('Bearer other-token-value'), (error) => error.code === 'unauthenticated');
});
