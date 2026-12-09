import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  CONTRACT,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  assertEmittable,
  defFor,
  unacknowledged,
  validateDocument,
} from '../../apps/sam-oms-portal-api/src/contract.mjs';
import { SYNTHETIC_WORKSPACE_ID, loadFixture } from '../../apps/sam-oms-portal-api/src/doubles.mjs';
import { createApp } from '../../apps/sam-oms-portal-api/src/http.mjs';
import { createSessionBoundary } from '../../apps/sam-oms-portal-api/src/session.mjs';
import { createStore } from '../../apps/sam-oms-portal-api/src/store.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ERROR_KEYS = ['code', 'field', 'message', 'request_id', 'retryable'];

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });
const logs = [];

const WORKSPACE_ID = SYNTHETIC_WORKSPACE_ID;
const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';
const PRINCIPAL_ID = '90000000-0000-4000-8000-000000000001';
const SESSION_TOKEN = 'test-session-token-0001';

/** Fake transport: the HTTP layer never mints or decodes sessions itself. */
const sessionFor = (workspaceId) =>
  createSessionBoundary({
    verifier: (token) =>
      token === SESSION_TOKEN
        ? {
            principal_id: PRINCIPAL_ID,
            workspace_id: workspaceId,
            role: 'operator',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }
        : null,
  });

async function listening(app) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const app = createApp({ store, session: sessionFor(WORKSPACE_ID), log: (entry) => logs.push(entry) });
const target = await listening(app);

test.after(() => target.close());

const get = (pathname, init = {}) =>
  fetch(`${target.url}${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${SESSION_TOKEN}`, ...(init.headers ?? {}) },
  });

test('healthz is operational and claims nothing about data or identity', async () => {
  const response = await get('/healthz');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-request-id').length, 36);
  const body = await response.json();
  assert.deepEqual(body, {
    status: 'ok',
    contract_version: 'portal.v1',
    contract_status: CONTRACT['x-sam'].status,
    read_only: true,
    accepted_production: false,
  });
  assert.equal(body.resource, undefined);
});

test('healthz reports rotation state when a signing secret is loaded', async () => {
  const session = createSessionBoundary({ secret: 's'.repeat(32), previousSecret: 'p'.repeat(32) });
  const rotation = await listening(createApp({ store, session }));
  try {
    const body = await (await fetch(`${rotation.url}/healthz`)).json();
    assert.equal(body.key_rotation, 'dual');
    assert.equal(body.accepted_keys, 2);
    assert.equal(JSON.stringify(body).includes('s'.repeat(32)), false);
    assert.equal(JSON.stringify(body).includes('p'.repeat(32)), false);
  } finally {
    await rotation.close();
  }
});

test('GET /v1/projects serves a contract-shaped page with the contract defaults', async () => {
  const response = await get('/v1/projects');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();

  assert.deepEqual(Object.keys(body).sort(), [...CONTRACT.$defs.projectsResponse.required].sort());
  assert.equal(body.resource, 'projects');
  assert.equal(body.pagination.limit, DEFAULT_LIMIT);
  assert.equal(body.pagination.order, 'updated_at_desc_id_asc');
  assert.equal(body.pagination.has_more, false);
  assert.equal(body.pagination.next_cursor, null);
  assert.equal(body.counts.basis, 'unavailable');
  assert.equal(body.counts.total, null);
  assert.equal(body.truncated, false);
  // Four reported provenance deltas: source, mode, authorization, observed_at.
  assert.deepEqual(validateDocument(body, 'projectsResponse').length, 4);
  assert.deepEqual(unacknowledged(validateDocument(body, defFor('projects'))), []);
  assert.equal(Number.isFinite(Date.parse(body.generated_at)), true);
});

test('tasks page keeps the contract order and every nullable field', async () => {
  const body = await (await get('/v1/tasks')).json();
  assert.equal(body.resource, 'tasks');
  assert.deepEqual(unacknowledged(validateDocument(body, 'tasksResponse')), []);
  for (let index = 1; index < body.items.length; index += 1) {
    const previous = body.items[index - 1];
    const current = body.items[index];
    assert.ok(
      previous.updated_at > current.updated_at ||
        (previous.updated_at === current.updated_at && previous.id < current.id),
      'updated_at desc, id asc',
    );
  }
});

test('pagination walks the whole collection once, cursor bound to its resource', async () => {
  const seen = [];
  let path = '/v1/projects?limit=2';
  let pages = 0;
  for (;;) {
    const body = await (await get(path)).json();
    pages += 1;
    assert.equal(body.pagination.returned, body.items.length);
    assert.ok(body.pagination.limit <= MAX_LIMIT);
    assert.equal(body.counts.total, null);
    assert.equal(body.truncated, body.pagination.has_more);
    seen.push(...body.items.map((item) => item.id));
    if (!body.pagination.has_more) break;
    path = `/v1/projects?limit=2&cursor=${encodeURIComponent(body.pagination.next_cursor)}`;
    assert.ok(pages < 10, 'pagination terminates');
  }
  assert.equal(pages, Math.ceil(rows.projects.length / 2));
  assert.equal(new Set(seen).size, rows.projects.length);
  assert.equal(seen.length, rows.projects.length);

  const first = await (await get('/v1/projects?limit=1')).json();
  const crossResource = await get(`/v1/tasks?cursor=${encodeURIComponent(first.pagination.next_cursor)}`);
  assert.equal(crossResource.status, 400);
  const body = await crossResource.json();
  assert.equal(body.error.code, 'invalid_request');
  assert.equal(body.error.field, 'cursor');
});

test('a rejected limit is a contract error, never a partial page', async () => {
  for (const limit of ['0', String(MAX_LIMIT + 1), 'abc', '1.5', '-2', '']) {
    const response = await get(`/v1/projects?limit=${limit}`);
    assert.equal(response.status, 400, `limit=${limit}`);
    const body = await response.json();
    assert.deepEqual(Object.keys(body.error).sort(), ERROR_KEYS);
    assert.equal(body.error.code, 'invalid_request');
    assert.equal(body.error.field, 'limit');
    assert.equal(body.error.retryable, false);
    assert.match(body.error.request_id, UUID);
    assert.ok(body.error.message.length <= 300);
    assert.deepEqual(unacknowledged(validateDocument(body, 'errorResponse')), []);
  }
});

test('the maximum page size is accepted and the body stays bounded', async () => {
  const body = await (await get(`/v1/projects?limit=${MAX_LIMIT}`)).json();
  assert.equal(body.pagination.limit, MAX_LIMIT);
  assert.equal(body.items.length, Math.min(rows.projects.length, MAX_LIMIT));
});

test('an unreadable cursor is rejected with the same closed error shape', async () => {
  for (const cursor of ['not-a-cursor', 'e30', '']) {
    const response = await get(`/v1/projects?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(response.status, 400, `cursor=${cursor}`);
    const body = await response.json();
    assert.equal(body.error.code, 'invalid_request');
    assert.equal(body.error.field, 'cursor');
  }
});

test('unknown resources and paths are 404 not_found', async () => {
  for (const pathname of ['/v1/agents', '/v1/snapshot', '/v1', '/nothing', '/v1/projects/extra']) {
    const response = await get(pathname);
    assert.equal(response.status, 404, pathname);
    const body = await response.json();
    assert.equal(body.contract_version, 'portal.v1');
    assert.equal(body.error.code, 'not_found');
    assert.equal(body.error.field, null);
    assert.equal(body.error.retryable, false);
  }
});

test('every non-GET method is 405 with Allow: GET and no body read', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
    // No body: a body is refused earlier (400) and has its own test.
    const response = await fetch(`${target.url}/v1/projects`, {
      method,
      headers: { authorization: `Bearer ${SESSION_TOKEN}` },
    });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET');
    if (method === 'HEAD') continue;
    const body = await response.json();
    assert.equal(body.error.code, 'invalid_request');
    assert.equal(body.error.retryable, false);
    assert.deepEqual(unacknowledged(validateDocument(body, 'errorResponse')), []);
  }
});

test('a client request id is echoed only when it is a UUID', async () => {
  const provided = '90000000-0000-4000-8000-000000000777';
  const echoed = await fetch(`${target.url}/v1/tasks`, {
    headers: { authorization: `Bearer ${SESSION_TOKEN}`, 'x-request-id': provided },
  });
  assert.equal(echoed.headers.get('x-request-id'), provided);
  assert.match((await echoed.json()).generated_at, /^\d{4}-\d{2}-\d{2}T/);

  const replaced = await fetch(`${target.url}/v1/tasks`, {
    headers: { authorization: `Bearer ${SESSION_TOKEN}`, 'x-request-id': 'not a uuid' },
  });
  assert.notEqual(replaced.headers.get('x-request-id'), 'not a uuid');
  assert.match(replaced.headers.get('x-request-id'), UUID);
});

test('a document that breaks the contract becomes 500 internal without leaking', async () => {
  const brokenStore = {
    resources: () => ['projects'],
    provenance: () => store.provenance(),
    limits: store.limits,
    document: (resource, options) => ({ ...store.document(resource, options), leaked_field: 'x' }),
  };
  const brokenLogs = [];
  const broken = await listening(
    createApp({
      store: brokenStore,
      session: sessionFor(WORKSPACE_ID),
      log: (entry) => brokenLogs.push(entry),
    }),
  );
  try {
    const response = await fetch(`${broken.url}/v1/projects`, {
      headers: { authorization: `Bearer ${SESSION_TOKEN}` },
    });
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.equal(text.includes('leaked_field'), false);
    assert.equal(text.includes('ContractViolation'), false);
    assert.equal(text.includes('document.'), false);
    const body = JSON.parse(text);
    assert.deepEqual(Object.keys(body.error).sort(), ERROR_KEYS);
    assert.equal(body.error.code, 'internal');
    assert.equal(body.error.message, 'Request failed.');
    assert.equal(body.error.retryable, false);
    assert.equal(brokenLogs.some((entry) => entry.event === 'contract_violation'), true);
  } finally {
    await broken.close();
  }
});

test('assertEmittable refuses unaccounted violations but allows the reported deltas', () => {
  const document = store.document('projects', {
    limit: DEFAULT_LIMIT,
    generatedAt: '2026-11-26T10:00:00.000Z',
  });
  assert.equal(assertEmittable(document, 'projectsResponse'), document);
  assert.throws(() => assertEmittable({ ...document, items: 'nope' }, 'projectsResponse'), /does not satisfy/);
});

test('the service exposes no write surface', () => {
  for (const name of Object.keys(store)) {
    assert.equal(/write|create|update|delete|insert|patch|put/i.test(name), false, `store.${name}`);
  }
  assert.equal(store.resources().every((resource) => defFor(resource, 'response') !== null), true);
});

test('anonymous reads are denied with the closed contract error shape', async () => {
  for (const pathname of ['/v1/projects', '/v1/tasks', '/v1/agents']) {
    const response = await fetch(`${target.url}${pathname}`);
    assert.equal(response.status, 401, pathname);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer realm="portal.v1"');
    const body = await response.json();
    assert.deepEqual(Object.keys(body.error).sort(), ERROR_KEYS);
    assert.equal(body.error.code, 'unauthenticated');
    assert.equal(body.error.retryable, false);
    assert.match(body.error.request_id, UUID);
    assert.deepEqual(unacknowledged(validateDocument(body, 'errorResponse')), []);
  }
});

test('an invalid token is unauthenticated, not out_of_scope', async () => {
  for (const header of ['Bearer wrong-token-000000000', 'Basic abc', 'bearer test-session-token-0001', '', undefined]) {
    const response = await fetch(`${target.url}/v1/projects`, {
      headers: header === undefined ? {} : { authorization: header },
    });
    assert.equal(response.status, 401, String(header));
    assert.equal((await response.json()).error.code, 'unauthenticated');
  }
});

test('healthz stays public and reveals nothing about identity', async () => {
  const response = await fetch(`${target.url}/healthz`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.auth, undefined);
  assert.equal(body.session, undefined);
});

test('a session outside the data workspace is out_of_scope', async () => {
  const other = await listening(
    createApp({
      store,
      session: sessionFor(OTHER_WORKSPACE_ID),
      log: () => {},
    }),
  );
  try {
    const response = await fetch(`${other.url}/v1/projects`, {
      headers: { authorization: `Bearer ${SESSION_TOKEN}` },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.error.code, 'out_of_scope');
    assert.equal(body.error.retryable, false);
    assert.deepEqual(unacknowledged(validateDocument(body, 'errorResponse')), []);
  } finally {
    await other.close();
  }
});

test('reads are filtered by the workspace derived from the session', async () => {
  const split = {
    projects: rows.projects.map((row, index) => ({
      ...row,
      workspace_id: index === 0 ? OTHER_WORKSPACE_ID : WORKSPACE_ID,
    })),
    tasks: rows.tasks.map((row, index) => ({
      ...row,
      workspace_id: index === 0 ? OTHER_WORKSPACE_ID : WORKSPACE_ID,
    })),
  };
  const splitStore = createStore({ rows: split, provenance });
  const other = await listening(
    createApp({ store: splitStore, session: sessionFor(OTHER_WORKSPACE_ID), log: () => {} }),
  );
  try {
    const body = await (
      await fetch(`${other.url}/v1/projects`, { headers: { authorization: `Bearer ${SESSION_TOKEN}` } })
    ).json();
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].workspace_id, OTHER_WORKSPACE_ID);
    assert.equal(body.pagination.has_more, false);
    assert.equal(body.counts.total, null);
  } finally {
    await other.close();
  }
});

test('the budget answers rate_limited with Retry-After, per principal', async () => {
  const limited = await listening(
    createApp({
      store,
      session: sessionFor(WORKSPACE_ID),
      rateLimit: { limit: 1, windowMs: 60_000 },
      log: () => {},
    }),
  );
  try {
    const first = await fetch(`${limited.url}/v1/tasks`, { headers: { authorization: `Bearer ${SESSION_TOKEN}` } });
    assert.equal(first.status, 200);
    const second = await fetch(`${limited.url}/v1/tasks`, { headers: { authorization: `Bearer ${SESSION_TOKEN}` } });
    assert.equal(second.status, 429);
    assert.match(second.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
    const body = await second.json();
    assert.equal(body.error.code, 'rate_limited');
    assert.equal(body.error.retryable, true);
    assert.deepEqual(unacknowledged(validateDocument(body, 'errorResponse')), []);
  } finally {
    await limited.close();
  }
});

test('a request body is refused before anything is read or parsed', async () => {
  const response = await fetch(`${target.url}/v1/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SESSION_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'proposed write' }),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, 'invalid_request');
  assert.equal(body.error.message, 'Request bodies are not accepted.');
});

test('with no session provider every read is closed, not anonymous', async () => {
  const closed = await listening(createApp({ store, log: () => {} }));
  try {
    const response = await fetch(`${closed.url}/v1/projects`, {
      headers: { authorization: `Bearer ${SESSION_TOKEN}` },
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'unauthenticated');
    const health = await fetch(`${closed.url}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await closed.close();
  }
});

test('logs carry correlation, route, status and timing only', async () => {
  logs.length = 0;
  await get('/v1/projects?limit=1');
  await get('/v1/agents');
  assert.equal(logs.length, 2);
  for (const entry of logs) {
    assert.deepEqual(
      Object.keys(entry).sort(),
      ['code', 'duration_ms', 'event', 'method', 'request_id', 'route', 'status'],
    );
    assert.equal(Number.isInteger(entry.status), true);
    assert.equal(Number.isInteger(entry.duration_ms), true);
  }
});
