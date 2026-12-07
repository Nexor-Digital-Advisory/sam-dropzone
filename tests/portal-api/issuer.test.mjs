import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createIssuerApp,
  isAllowedAddress,
  parseAllowedIps,
} from '../../apps/sam-oms-portal-api/src/issuer.mjs';
import { createSessionBoundary, verifySignedSession } from '../../apps/sam-oms-portal-api/src/session.mjs';

const SIGNING_SECRET = 'issuer-signing-secret-1234567890';
const PREVIOUS_SECRET = 'previous-signing-secret-abcdefghij';
const ISSUER_TOKEN = 'issuer-caller-token-9876543210';
const WORKSPACE_ID = '03153a0e-1643-542f-b9c4-7186c15ffea3';
const PRINCIPAL_ID = '90000000-0000-4000-8000-000000000010';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

async function start(options = {}) {
  const app = createIssuerApp({
    signingSecret: SIGNING_SECRET,
    issuerToken: ISSUER_TOKEN,
    now: () => new Date(NOW),
    log: () => {},
    ...options,
  });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    app,
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const post = (base, body, { token = ISSUER_TOKEN, headers = {} } = {}) =>
  fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('the issuer refuses to be constructed without both secrets', () => {
  assert.throws(() => createIssuerApp({ issuerToken: ISSUER_TOKEN }), /SESSION_SECRET/);
  assert.throws(
    () => createIssuerApp({ signingSecret: 'short', issuerToken: ISSUER_TOKEN }),
    /SESSION_SECRET/,
  );
  assert.throws(() => createIssuerApp({ signingSecret: SIGNING_SECRET }), /ISSUER_TOKEN/);
  assert.throws(
    () => createIssuerApp({ signingSecret: SIGNING_SECRET, issuerToken: 'short' }),
    /ISSUER_TOKEN/,
  );
});

test('healthz reports rotation state and no secret material', async (t) => {
  const single = await start();
  t.after(() => single.close());
  const response = await fetch(`${single.base}/healthz`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.service, 'portal.v1-issuer');
  assert.equal(body.key_rotation, 'single');
  assert.equal(JSON.stringify(body).includes(SIGNING_SECRET), false);
  assert.equal(JSON.stringify(body).includes(ISSUER_TOKEN), false);

  const dual = await start({ previousSecret: PREVIOUS_SECRET });
  t.after(() => dual.close());
  assert.equal((await (await fetch(`${dual.base}/healthz`)).json()).key_rotation, 'dual');
});

test('anonymous and wrongly credentialed calls cannot mint a session', async (t) => {
  const { base, close } = await start();
  t.after(() => close());

  const anonymous = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID }),
  });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'unauthenticated');

  const wrong = await post(base, { principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID }, { token: 'wrong-caller-token-123456' });
  assert.equal(wrong.status, 401);
});

test('a valid request mints a token scoped to exactly one operator and workspace', async (t) => {
  const { base, close } = await start();
  t.after(() => close());

  const response = await post(base, {
    principal_id: PRINCIPAL_ID,
    workspace_id: WORKSPACE_ID,
    role: 'operator',
    ttl_seconds: 900,
  });
  const body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(body.principal_id, PRINCIPAL_ID);
  assert.equal(body.workspace_id, WORKSPACE_ID);
  assert.equal(body.role, 'operator');
  assert.equal(body.expires_at, new Date((Math.floor(NOW / 1000) + 900) * 1000).toISOString());
  assert.equal(body.token.includes(SIGNING_SECRET), false);

  const session = verifySignedSession(body.token, { secret: SIGNING_SECRET, clock: () => NOW });
  assert.equal(session.principal_id, PRINCIPAL_ID);
  assert.equal(session.workspace_id, WORKSPACE_ID);

  const boundary = createSessionBoundary({ secret: SIGNING_SECRET, clock: () => NOW });
  assert.equal(boundary.authenticate(`Bearer ${body.token}`).workspace_id, WORKSPACE_ID);
});

test('malformed input is rejected before signing', async (t) => {
  const { base, close } = await start();
  t.after(() => close());

  const cases = [
    [{ workspace_id: WORKSPACE_ID }, 400],
    [{ principal_id: PRINCIPAL_ID }, 400],
    [{ principal_id: 'nobody', workspace_id: WORKSPACE_ID }, 400],
    [{ principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID, extra: true }, 400],
    [{ principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID, ttl_seconds: 0 }, 400],
    [{ principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID, ttl_seconds: 43_201 }, 400],
    ['{not json', 400],
    ['a'.repeat(5000), 400],
  ];
  for (const [body, status] of cases) {
    const response = await post(base, body);
    assert.equal(response.status, status, JSON.stringify(body));
    assert.equal((await response.json()).error.code, 'invalid_request');
  }

  const wrongType = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ISSUER_TOKEN}`, 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);
});

test('methods, unknown routes and query parameters are refused', async (t) => {
  const { base, close } = await start();
  t.after(() => close());

  const get = await fetch(`${base}/v1/sessions`, {
    headers: { authorization: `Bearer ${ISSUER_TOKEN}` },
  });
  assert.equal(get.status, 405);

  const healthPost = await fetch(`${base}/healthz`, { method: 'POST' });
  assert.equal(healthPost.status, 405);

  const unknown = await fetch(`${base}/v1/other`, {
    headers: { authorization: `Bearer ${ISSUER_TOKEN}` },
  });
  assert.equal(unknown.status, 404);

  const query = await post(`${base}/v1/sessions?workspace=${WORKSPACE_ID}`, {
    principal_id: PRINCIPAL_ID,
    workspace_id: WORKSPACE_ID,
  });
  assert.equal(query.status, 400);
});

test('the issuer budget is per caller address and answers 429 with Retry-After', async (t) => {
  const { base, close } = await start({ rateLimit: { limit: 2, windowMs: 60_000 } });
  t.after(() => close());
  const body = { principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID };

  assert.equal((await post(base, body)).status, 201);
  assert.equal((await post(base, body)).status, 201);
  const limited = await post(base, body);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'rate_limited');
  assert.equal(limited.headers.get('retry-after'), '60');
});

test('callers outside the allowlist are refused before any credential is checked', async (t) => {
  assert.deepEqual([...parseAllowedIps('')], ['127.0.0.1', '::1']);
  assert.deepEqual([...parseAllowedIps('10.1.2.3, 10.1.2.4')], ['10.1.2.3', '10.1.2.4']);
  assert.equal(isAllowedAddress('::ffff:127.0.0.1', parseAllowedIps('')), true);
  assert.equal(isAllowedAddress('10.9.9.9', parseAllowedIps('10.1.2.3')), false);

  const { base, close } = await start({ allowedIps: ['10.1.2.3'] });
  t.after(() => close());

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 403);
  assert.equal((await health.json()).error.code, 'ip_not_allowed');

  const mint = await post(base, { principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID });
  assert.equal(mint.status, 403);
});

test('the allowlist matches IPv4 and IPv6 CIDR ranges and rejects malformed rules', async (t) => {
  const v4 = parseAllowedIps('10.0.0.0/8');
  assert.equal(isAllowedAddress('10.1.2.3', v4), true);
  assert.equal(isAllowedAddress('10.255.255.255', v4), true);
  assert.equal(isAllowedAddress('11.0.0.1', v4), false);
  assert.equal(isAllowedAddress('::ffff:10.1.2.3', v4), true);
  assert.equal(isAllowedAddress('2001:db8::1', v4), false);

  const v6 = parseAllowedIps('2001:db8::/32, ::1/128');
  assert.equal(isAllowedAddress('2001:db8::1', v6), true);
  assert.equal(isAllowedAddress('2001:db9::1', v6), false);
  assert.equal(isAllowedAddress('::1', v6), true);

  assert.equal(isAllowedAddress('10.9.9.9', parseAllowedIps('0.0.0.0/0')), true);
  assert.throws(() => parseAllowedIps('10.0.0.0/33'), /prefix/);
  assert.throws(() => parseAllowedIps('not-an-ip'), /invalid IP or CIDR/);
  assert.throws(() => parseAllowedIps('10.0.0.0/8/1'), /invalid CIDR/);
  assert.throws(
    () => createIssuerApp({ signingSecret: SIGNING_SECRET, issuerToken: ISSUER_TOKEN, allowedIps: ['10.0.0.0/33'] }),
    /prefix/,
  );

  const range = await start({ allowedIps: ['127.0.0.0/8'] });
  t.after(() => range.close());
  assert.equal((await fetch(`${range.base}/healthz`)).status, 200);

  const outside = await start({ allowedIps: ['10.0.0.0/8'] });
  t.after(() => outside.close());
  assert.equal((await fetch(`${outside.base}/healthz`)).status, 403);
});

test('the allowlist file reloads without a restart and keeps the last good list', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-allow-'));
  const file = join(dir, 'allowlist.txt');
  writeFileSync(file, '10.0.0.0/8\n');
  const { app, base, close } = await start({ allowedIpsFile: file });
  t.after(() => close());

  assert.equal(app.allowedIpCount(), 1);
  assert.equal((await fetch(`${base}/healthz`)).status, 403);

  const bump = (offset) => {
    const future = new Date(Date.now() + offset * 1000);
    utimesSync(file, future, future);
  };

  // A CIDR rule allows loopback: the next request sees it without restarting.
  writeFileSync(file, '127.0.0.0/8\n::1\n');
  bump(10);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal(app.allowedIpCount(), 2);

  // Invalid new content is rejected explicitly and the previous list survives.
  writeFileSync(file, '10.0.0.0/99\n');
  bump(20);
  const rejected = app.reloadAllowlist();
  assert.equal(rejected.reloaded, false);
  assert.match(rejected.error, /prefix/);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);

  // Deleting the file also keeps the last good list instead of opening up.
  unlinkSync(file);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal(app.allowedIpCount(), 2);

  // A fresh, blocking list applies again.
  writeFileSync(file, '10.0.0.0/8');
  bump(30);
  assert.equal((await fetch(`${base}/healthz`)).status, 403);
});

test('an unusable allowlist file stops the issuer at startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-allow-'));
  const file = join(dir, 'allowlist.txt');
  writeFileSync(file, 'not-an-ip');
  assert.throws(
    () => createIssuerApp({ signingSecret: SIGNING_SECRET, issuerToken: ISSUER_TOKEN, allowedIpsFile: file }),
    /ALLOWED_IPS_FILE/,
  );
  assert.throws(
    () =>
      createIssuerApp({
        signingSecret: SIGNING_SECRET,
        issuerToken: ISSUER_TOKEN,
        allowedIpsFile: join(dir, 'missing.txt'),
      }),
    /ALLOWED_IPS_FILE/,
  );
});

test('during rotation the old key still verifies but new tokens use the current key', async (t) => {
  const { base, close } = await start({ previousSecret: PREVIOUS_SECRET });
  t.after(() => close());

  // Signed by hand the way the pre-rotation issuer did.
  const payload = Buffer.from(
    JSON.stringify({
      sub: PRINCIPAL_ID,
      workspace_id: WORKSPACE_ID,
      role: 'operator',
      iat: Math.floor(NOW / 1000),
      exp: Math.floor(NOW / 1000) + 600,
    }),
  ).toString('base64url');
  const oldSignature = createHmac('sha256', PREVIOUS_SECRET).update(`portal.v1.${payload}`).digest('base64url');
  const oldToken = `${payload}.${oldSignature}`;

  const rotating = createSessionBoundary({
    secret: SIGNING_SECRET,
    previousSecret: PREVIOUS_SECRET,
    clock: () => NOW,
  });
  assert.equal(rotating.key_count, 2);
  assert.equal(rotating.authenticate(`Bearer ${oldToken}`).workspace_id, WORKSPACE_ID);

  const afterDrop = createSessionBoundary({ secret: SIGNING_SECRET, clock: () => NOW });
  assert.equal(afterDrop.key_count, 1);
  assert.throws(() => afterDrop.authenticate(`Bearer ${oldToken}`), (error) => error.code === 'unauthenticated');

  const issued = await (await post(base, { principal_id: PRINCIPAL_ID, workspace_id: WORKSPACE_ID })).json();
  assert.equal(verifySignedSession(issued.token, { secret: SIGNING_SECRET, clock: () => NOW }).role, 'operator');
  assert.equal(verifySignedSession(issued.token, { secret: PREVIOUS_SECRET, clock: () => NOW }), null);
});
