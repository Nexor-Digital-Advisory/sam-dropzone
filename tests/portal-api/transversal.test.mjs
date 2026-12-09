import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';

import { SYNTHETIC_WORKSPACE_ID, loadFixture } from '../../apps/sam-oms-portal-api/src/doubles.mjs';
import { createApp } from '../../apps/sam-oms-portal-api/src/http.mjs';
import { createSessionBoundary, issueSignedSession, verifySignedSession } from '../../apps/sam-oms-portal-api/src/session.mjs';
import { readServerConfig } from '../../apps/sam-oms-portal-api/src/config.mjs';
import { createStore } from '../../apps/sam-oms-portal-api/src/store.mjs';

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });
const SECRET = 'transversal-suite-secret-0123456789';
const WORKSPACE_ID = SYNTHETIC_WORKSPACE_ID;
const PRINCIPAL = '90000000-0000-4000-8000-0000000000a1';
const SESSION_TOKEN = 'transversal-token-0001';

function sessionFor(workspaceId) {
  return createSessionBoundary({
    verifier: (token) =>
      token === SESSION_TOKEN
        ? { principal_id: PRINCIPAL, workspace_id: workspaceId, role: 'operator', expires_at: new Date(Date.now() + 3_600_000).toISOString() }
        : null,
  });
}

async function listening(app) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('transversal: a repeated query parameter is rejected as ambiguous', async () => {
  const app = createApp({ store, session: sessionFor(WORKSPACE_ID), log: () => {} });
  const target = await listening(app);
  try {
    for (const name of ['limit', 'cursor']) {
      const response = await fetch(`${target.url}/v1/projects?${name}=1&${name}=2`, {
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
      });
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.error.code, 'invalid_request');
      assert.equal(body.error.field, name);
    }
  } finally {
    await target.close();
  }
});

test('transversal: write targets stay 404 while a declared read stays 503', async () => {
  const app = createApp({ store, session: sessionFor(WORKSPACE_ID), log: () => {} });
  const target = await listening(app);
  try {
    for (const pathname of ['/v1/project_create', '/v1/task_create', '/v1/project_update']) {
      const response = await fetch(`${target.url}${pathname}`, { headers: { authorization: `Bearer ${SESSION_TOKEN}` } });
      assert.equal(response.status, 404, pathname);
      assert.equal((await response.json()).error.code, 'not_found', pathname);
    }
    const settings = await fetch(`${target.url}/v1/settings`, { headers: { authorization: `Bearer ${SESSION_TOKEN}` } });
    assert.equal(settings.status, 503);
    assert.equal((await settings.json()).error.code, 'unavailable');
  } finally {
    await target.close();
  }
});

test('transversal: request log keeps its allowlisted keys and an event name', async () => {
  const logs = [];
  const app = createApp({ store, session: sessionFor(WORKSPACE_ID), log: (entry) => logs.push(entry) });
  const target = await listening(app);
  try {
    await fetch(`${target.url}/v1/projects?limit=1`, { headers: { authorization: `Bearer ${SESSION_TOKEN}` } });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, 'request');
    assert.deepEqual(Object.keys(logs[0]).sort(), ['code', 'duration_ms', 'event', 'method', 'request_id', 'route', 'status']);
  } finally {
    await target.close();
  }
});

test('transversal: nbf is honoured and expired early tokens are refused', () => {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const clock = () => now;
  const secret = SECRET;
  const base = {
    sub: PRINCIPAL,
    workspace_id: WORKSPACE_ID,
    role: 'operator',
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + 3600,
  };

  const mint = (claims) => {
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const signature = createHmac('sha256', secret).update(`portal.v1.${payload}`, 'utf8').digest('base64url');
    return `${payload}.${signature}`;
  };

  const early = mint({ ...base, nbf: Math.floor(now / 1000) + 3600 });
  assert.equal(verifySignedSession(early, { secret, clock }), null);

  const active = mint({ ...base, nbf: Math.floor(now / 1000) - 10 });
  assert.ok(verifySignedSession(active, { secret, clock }));

  const futureNbf = mint({ ...base, nbf: Math.floor(now / 1000) + 300 });
  assert.equal(verifySignedSession(futureNbf, { secret, clock }), null);

  // non-integer exp/iat are rejected
  const badExp = mint({ ...base, exp: Math.floor(now / 1000) + 3600.5 });
  assert.equal(verifySignedSession(badExp, { secret, clock }), null);
});

test('transversal: server config rejects malformed values and keeps safe defaults', () => {
  const cfg = readServerConfig({});
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 8787);
  assert.equal(cfg.rateLimit, 60);
  assert.equal(cfg.rateWindowMs, 60_000);
  assert.equal(cfg.revocationsPath, null);
  assert.equal(cfg.snapshotPath, null);

  assert.throws(() => readServerConfig({ PORTAL_API_PORT: 'abc' }), TypeError);
  assert.throws(() => readServerConfig({ PORTAL_API_PORT: '0' }), TypeError);
  assert.throws(() => readServerConfig({ PORTAL_API_RATE_LIMIT: '0' }), TypeError);
  assert.throws(() => readServerConfig({ PORTAL_API_RATE_WINDOW_MS: '500' }), TypeError);
  assert.throws(() => readServerConfig({ PORTAL_API_HOST: '' }), TypeError);

  const custom = readServerConfig({
    PORTAL_API_HOST: '0.0.0.0',
    PORTAL_API_PORT: '9000',
    PORTAL_API_RATE_LIMIT: '120',
    PORTAL_API_RATE_WINDOW_MS: '120000',
    PORTAL_API_REVOCATIONS: '/tmp/rev.json',
    PORTAL_API_SNAPSHOT: '/tmp/snap.json',
  });
  assert.equal(custom.port, 9000);
  assert.equal(custom.rateLimit, 120);
  assert.equal(custom.revocationsPath, '/tmp/rev.json');
  assert.equal(custom.snapshotPath, '/tmp/snap.json');
});
