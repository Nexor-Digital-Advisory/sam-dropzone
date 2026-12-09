import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  CONTRACT,
  DEFAULT_LIMIT,
  PROVENANCE_DELTAS,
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
const SUPERVISION = 'supervisionResponse';

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });
const logs = [];

const WORKSPACE_ID = SYNTHETIC_WORKSPACE_ID;
const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';
const PRINCIPAL_ID = '90000000-0000-4000-8000-000000000001';
const SESSION_TOKEN = 'test-session-token-supervision';

const FIXED_NOW = new Date('2026-11-26T10:00:00.000Z');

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

const appFor = (workspaceId, clock = () => FIXED_NOW) =>
  createApp({ store, session: sessionFor(workspaceId), now: clock, log: (entry) => logs.push(entry) });

const target = await listening(appFor(WORKSPACE_ID));
const crossScope = await listening(appFor(OTHER_WORKSPACE_ID));

test.after(async () => {
  await target.close();
  await crossScope.close();
});

const get = (pathname, init = {}, base = target.url) =>
  fetch(`${base}${pathname}`, {
    ...init,
    headers: { authorization: `Bearer ${SESSION_TOKEN}`, ...(init.headers ?? {}) },
  });

const documentFor = (options = {}) =>
  store.document('supervision', {
    limit: DEFAULT_LIMIT,
    generatedAt: FIXED_NOW.toISOString(),
    ...options,
  });

test('supervision is served as a contract document, not approximated', async () => {
  const response = await get('/v1/supervision');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();

  assert.deepEqual(
    Object.keys(body).sort(),
    [...CONTRACT.$defs[SUPERVISION].required].sort(),
  );
  assert.equal(body.contract_version, 'portal.v1');
  assert.equal(body.resource, 'supervision');
  assert.equal(body.provenance.read_only, true);
  assert.deepEqual(
    Object.keys(body.summary).sort(),
    [...CONTRACT.$defs[SUPERVISION].properties.summary.required].sort(),
  );

  // The only structural deviation allowed to reach a client is the reported
  // provenance delta set. Anything else would be an invented document.
  const errors = validateDocument(body, SUPERVISION);
  assert.deepEqual(errors, PROVENANCE_DELTAS.map((delta) => delta.error));
  assert.deepEqual(unacknowledged(errors), []);
});

test('every attention row satisfies the contract attentionItem definition', () => {
  const document = documentFor();
  assert.ok(document.items.length > 0, 'the fixture has attention rows to project');
  for (const item of document.items) {
    assert.deepEqual(Object.keys(item).sort(), [...CONTRACT.$defs.attentionItem.required].sort());
    assert.match(item.id, UUID);
    assert.match(item.subject_id, UUID);
    assert.ok(item.project_id === null || UUID.test(item.project_id));
    assert.ok(CONTRACT.$defs.attentionItem.properties.category.enum.includes(item.category));
    assert.ok(CONTRACT.$defs.attentionItem.properties.subject_type.enum.includes(item.subject_type));
    // No priority is declared by the source rows, so none is invented.
    assert.equal(item.priority, null);
  }
});

test('attention rows are projected from the scoped rows, with blocked taking precedence', () => {
  const document = documentFor();
  const byCategory = (category) => document.items.filter((item) => item.category === category);

  assert.deepEqual(byCategory('blocked_project').map((item) => item.subject_type), ['project']);
  assert.deepEqual(byCategory('blocked_task').map((item) => item.subject_type), ['task']);
  assert.deepEqual(
    byCategory('pending_approval').map((item) => item.subject_type),
    ['project'],
  );

  // A blocked task is reported as blocked only, never also as overdue.
  const blockedTaskIds = new Set(byCategory('blocked_task').map((item) => item.subject_id));
  for (const item of byCategory('overdue_task')) assert.equal(blockedTaskIds.has(item.subject_id), false);

  // Open blockers need a source this story does not read: absent, not simulated.
  assert.equal(byCategory('open_blocker').length, 0);
});

test('summary counts are measured over the rows in the session scope', () => {
  const scopedProjects = rows.projects.filter((row) => row.workspace_id === WORKSPACE_ID);
  const scopedTasks = rows.tasks.filter((row) => row.workspace_id === WORKSPACE_ID);
  const { summary } = documentFor();

  assert.equal(summary.basis, 'scoped_rows');
  assert.equal(summary.project_count, scopedProjects.length);
  assert.equal(summary.active_project_count, scopedProjects.filter((row) => row.status === 'active').length);
  assert.equal(summary.task_in_progress_count, scopedTasks.filter((row) => row.status === 'in_progress').length);
  assert.equal(summary.blocked_task_count, scopedTasks.filter((row) => row.status === 'blocked').length);
  assert.equal(
    summary.pending_decision_count,
    scopedProjects.filter((row) => row.status === 'awaiting_approval').length +
      scopedTasks.filter((row) => ['awaiting_approval', 'awaiting_final_approval'].includes(row.status)).length,
  );
  for (const key of [
    'project_count',
    'active_project_count',
    'task_in_progress_count',
    'blocked_task_count',
    'pending_decision_count',
  ]) {
    assert.ok(Number.isInteger(summary[key]) && summary[key] >= 0, `${key} is a non-negative integer`);
  }
});

test('an overdue task is only emitted once its target is in the past', () => {
  // Two different clocks over the same rows: before and after the fixture targets.
  const before = documentFor({ generatedAt: '2026-11-01T00:00:00.000Z' });
  const after = documentFor({ generatedAt: '2026-12-01T00:00:00.000Z' });
  const overdue = (document) => document.items.filter((item) => item.category === 'overdue_task').length;
  assert.equal(overdue(before), 0);
  assert.ok(overdue(after) > 0);
});

test('the attention list is bounded by items_limit and reports truncation', () => {
  const full = documentFor();
  const limited = documentFor({ limit: 1 });
  assert.equal(limited.items_limit, 1);
  assert.equal(limited.items.length, 1);
  assert.equal(limited.truncated, full.items.length > 1);

  const unbounded = documentFor({ limit: 500 });
  const maximum = CONTRACT.$defs[SUPERVISION].properties.items_limit.maximum;
  assert.equal(unbounded.items_limit, maximum);
  assert.ok(unbounded.items.length <= maximum);
  assert.equal(unbounded.truncated, false);
});

test('two reads over the same rows emit the same attention sequence', () => {
  const first = documentFor();
  const second = documentFor();
  assert.deepEqual(
    first.items.map((item) => item.id),
    second.items.map((item) => item.id),
  );
});

test('supervision is behind the session boundary like every other read', async () => {
  const anonymous = await fetch(`${target.url}/v1/supervision`);
  assert.equal(anonymous.status, 401);
  const body = await anonymous.json();
  assert.equal(body.error.code, 'unauthenticated');
  assert.deepEqual(Object.keys(body.error).sort(), ERROR_KEYS);
  assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer realm="portal.v1"');

  const invalid = await get('/v1/supervision', { headers: { authorization: 'Bearer not-a-token' } });
  assert.equal(invalid.status, 401);
});

test('a session scoped to another workspace gets no supervision data', async () => {
  const response = await get('/v1/supervision', {}, crossScope.url);
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error.code, 'out_of_scope');
  assert.deepEqual(Object.keys(body.error).sort(), ERROR_KEYS);
  // No row, count or identifier from the other workspace leaks in the refusal.
  const serialised = JSON.stringify(body);
  assert.equal(serialised.includes(SYNTHETIC_WORKSPACE_ID), false);
  assert.equal(serialised.includes('summary'), false);
  assert.equal(serialised.includes('items'), false);
});

test('supervision rejects writes, bodies and malformed paging the same way', async () => {
  const post = await get('/v1/supervision', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');

  const withBody = await get('/v1/supervision', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ limit: 1 }),
  });
  assert.equal(withBody.status, 400);
  const bodyJson = await withBody.json();
  assert.equal(bodyJson.error.code, 'invalid_request');
  assert.equal(bodyJson.error.message, 'Request bodies are not accepted.');

  for (const bad of ['0', '-1', 'abc', '201', '1.5']) {
    const response = await get(`/v1/supervision?limit=${encodeURIComponent(bad)}`);
    assert.equal(response.status, 400, `limit=${bad}`);
    const payload = await response.json();
    assert.equal(payload.error.code, 'invalid_request');
    assert.equal(payload.error.field, 'limit');
  }
});

test('sub-resources and other unknown paths stay 404 without ports', async () => {
  for (const pathname of ['/v1/supervision/extra', '/v1/agents', '/v1/supervisionx']) {
    const response = await get(pathname);
    assert.equal(response.status, 404, pathname);
    const body = await response.json();
    assert.equal(body.error.code, 'not_found');
  }
});

test('the supervision response carries no secret, token or stack detail', async () => {
  const response = await get('/v1/supervision');
  const raw = await response.text();
  for (const needle of [SESSION_TOKEN, 'Bearer', 'postgres', 'password', 'at /workspace', '.mjs:']) {
    assert.equal(raw.includes(needle), false, `response must not contain ${needle}`);
  }
  const supervisionLogs = logs.filter((entry) => entry.route === 'v1/supervision');
  assert.ok(supervisionLogs.length > 0, 'served requests are logged');
  const allowed = new Set(['event', 'request_id', 'method', 'route', 'status', 'code', 'duration_ms']);
  for (const entry of supervisionLogs) {
    for (const key of Object.keys(entry)) assert.ok(allowed.has(key), `unexpected log field ${key}`);
    assert.equal(JSON.stringify(entry).includes(SESSION_TOKEN), false);
  }
});
