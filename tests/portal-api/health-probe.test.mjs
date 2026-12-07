import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  VerificationError,
  defaultHealthUrls,
  expectedFor,
  probeHealth,
  verifyHealth,
} from '../../apps/sam-oms-portal-api/src/health-probe.mjs';

const URLS = { gateway: 'http://gateway.test/healthz', issuer: 'http://issuer.test/healthz' };

/** Serves one canned response per request from `handler(body)`. */
async function serve(handler) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    const { status = 200, body = '', delayMs = 0 } = handler(request) ?? {};
    const send = () => {
      if (response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    };
    if (delayMs) setTimeout(send, delayMs);
    else send();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/healthz`,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

test('defaultHealthUrls points at loopback and honours overrides', () => {
  assert.deepEqual(defaultHealthUrls({}), {
    gateway: 'http://127.0.0.1:8787/healthz',
    issuer: 'http://127.0.0.1:8788/healthz',
  });
  assert.deepEqual(
    defaultHealthUrls({
      PORTAL_API_PORT: '9001',
      PORTAL_API_ISSUER_PORT: '9002',
      PORTAL_API_GATEWAY_HEALTH_URL: 'http://10.0.0.5:9001/healthz',
    }),
    { gateway: 'http://10.0.0.5:9001/healthz', issuer: 'http://127.0.0.1:9002/healthz' },
  );
});

test('expectedFor states what each role must report', () => {
  assert.deepEqual(expectedFor('gateway', 'dual'), { key_rotation: 'dual', accepted_keys: 2 });
  assert.deepEqual(expectedFor('gateway', 'single'), { key_rotation: 'single', accepted_keys: 1 });
  assert.deepEqual(expectedFor('issuer', 'dual'), { key_rotation: 'dual', issuing: true });
});

test('probeHealth reads a live JSON document and asks for JSON', async (t) => {
  const server = await serve(() => ({
    body: JSON.stringify({ status: 'ok', key_rotation: 'single', accepted_keys: 1 }),
  }));
  t.after(server.close);

  const body = await probeHealth(server.url);
  assert.deepEqual(body, { status: 'ok', key_rotation: 'single', accepted_keys: 1 });
  assert.equal(server.seen.length, 1);
  assert.equal(server.seen[0].headers.accept, 'application/json');
});

test('probeHealth throws on non-2xx', async (t) => {
  const server = await serve(() => ({ status: 503, body: '{"status":"starting"}' }));
  t.after(server.close);

  await assert.rejects(probeHealth(server.url), /HTTP 503/);
});

test('probeHealth aborts a hanging request after timeoutMs', async (t) => {
  const server = await serve(() => ({ body: '{}', delayMs: 5_000 }));
  t.after(server.close);

  const started = Date.now();
  await assert.rejects(probeHealth(server.url, { timeoutMs: 100 }), (error) => {
    assert.equal(error.name, 'TimeoutError');
    return true;
  });
  assert.ok(Date.now() - started < 2_000, 'the probe should not wait for the server');
});

test('probeHealth reports transport failures as-is', async () => {
  await assert.rejects(probeHealth('http://127.0.0.1:1/healthz', { timeoutMs: 500 }), /fetch failed|ECONNREFUSED/);
});

test('verifyHealth returns state for each role without waiting', async () => {
  const slept = [];
  const probed = [];
  const verified = await verifyHealth({
    roles: ['gateway', 'issuer'],
    units: { gateway: 'portal-api', issuer: 'portal-api-issuer' },
    rotation: 'dual',
    healthUrls: URLS,
    sleep: async (ms) => slept.push(ms),
    probe: async (url) => {
      probed.push(url);
      return url === URLS.gateway
        ? { key_rotation: 'dual', accepted_keys: 2 }
        : { key_rotation: 'dual', issuing: true };
    },
  });

  assert.deepEqual(probed, [URLS.gateway, URLS.issuer]);
  assert.deepEqual(slept, []);
  assert.deepEqual(verified, [
    { role: 'gateway', unit: 'portal-api', url: URLS.gateway, key_rotation: 'dual', accepted_keys: 2 },
    { role: 'issuer', unit: 'portal-api-issuer', url: URLS.issuer, key_rotation: 'dual', accepted_keys: null },
  ]);
});

test('verifyHealth retries a slow start and spaces attempts by delayMs', async () => {
  const slept = [];
  let calls = 0;
  const verified = await verifyHealth({
    roles: ['gateway'],
    units: { gateway: 'portal-api' },
    rotation: 'single',
    healthUrls: URLS,
    attempts: 4,
    delayMs: 25,
    sleep: async (ms) => slept.push(ms),
    probe: async () => {
      calls += 1;
      if (calls < 3) throw new Error('connect ECONNREFUSED');
      return { key_rotation: 'single', accepted_keys: 1 };
    },
  });

  assert.equal(calls, 3);
  assert.deepEqual(slept, [25, 25]);
  assert.equal(verified[0].key_rotation, 'single');
});

test('verifyHealth fails with the last mismatch after exhausting attempts', async () => {
  const slept = [];
  await assert.rejects(
    verifyHealth({
      roles: ['gateway'],
      units: { gateway: 'portal-api' },
      rotation: 'dual',
      healthUrls: URLS,
      attempts: 3,
      delayMs: 10,
      sleep: async (ms) => slept.push(ms),
      probe: async () => ({ key_rotation: 'single', accepted_keys: 1 }),
    }),
    (error) => {
      assert.ok(error instanceof VerificationError);
      assert.equal(error.role, 'gateway');
      assert.equal(error.url, URLS.gateway);
      assert.match(error.message, /verification failed for gateway/);
      assert.match(error.detail, /key_rotation is "single", expected "dual"/);
      return true;
    },
  );
  assert.deepEqual(slept, [10, 10], 'sleeps between attempts only');
});

test('verifyHealth rejects an issuer that is not issuing', async () => {
  await assert.rejects(
    verifyHealth({
      roles: ['issuer'],
      units: {},
      rotation: 'dual',
      healthUrls: URLS,
      attempts: 2,
      sleep: async () => {},
      probe: async () => ({ key_rotation: 'dual', issuing: false }),
    }),
    /issuing is false, expected true/,
  );
});
