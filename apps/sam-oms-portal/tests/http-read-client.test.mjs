import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createPortalReadClient, PortalReadError } from '../src/http-read-client.mjs';

// Synthetic fixtures only; they describe no real workspace, session or project.
const WS = '90000000-0000-4000-8000-000000000010';
const provenance = () => ({
  source: 'synthetic:fixture',
  contract_version: 'portal.v1',
  mode: 'synthetic',
  authorization: 'none',
  scope: { label: 'Synthetic fixture scope; no real workspace or session', workspace_id: WS },
  observed_at: null,
  read_only: true,
});
const pagination = (returned) => ({
  limit: 50,
  returned,
  has_more: false,
  next_cursor: null,
  order: 'updated_at_desc_id_asc',
});

const projectsFixture = () => ({
  contract_version: 'portal.v1',
  resource: 'projects',
  generated_at: '2026-11-26T09:00:00Z',
  provenance: provenance(),
  pagination: pagination(1),
  counts: { total: 1, basis: 'scoped_rows' },
  truncated: false,
  items: [
    {
      id: '90000000-0000-4000-8000-000000000101',
      workspace_id: WS,
      portfolio_id: null,
      code: 'PRJ-DEMO-A',
      name: 'Fictional portal project',
      objective: 'Synthetic fixture text; it describes no real project.',
      status: 'active',
      priority: 'high',
      owner_principal_id: null,
      owner_label: 'Fictional owner label',
      target_date: '2026-12-31',
      updated_at: '2026-11-26T08:40:00Z',
    },
  ],
});

// Unknown total: must be preserved as-is, never coerced to 0.
const tasksFixture = () => ({
  contract_version: 'portal.v1',
  resource: 'tasks',
  generated_at: '2026-11-26T09:00:00Z',
  provenance: provenance(),
  pagination: pagination(1),
  counts: { total: null, basis: 'unknown' },
  truncated: true,
  items: [
    {
      id: '90000000-0000-4000-8000-000000000202',
      workspace_id: WS,
      project_id: null,
      code: 'TSK-STANDALONE',
      title: 'Fictional standalone research item',
      status: 'blocked',
      priority: 'normal',
      work_type: 'research',
      owner_id: null,
      owner_label: null,
      target_at: null,
      updated_at: '2026-11-26T08:30:00Z',
    },
  ],
});

const respond = (body, { status = 200, type = 'application/json' } = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': type },
  });

function fakeFetch(makeResponse) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return makeResponse();
  };
  return { fetchImpl, calls };
}

function assertReadOnlyInit(init) {
  assert.equal(init.method, 'GET');
  assert.equal(init.mode, 'same-origin');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { Accept: 'application/json' });
  assert.ok(init.signal instanceof AbortSignal);
}

const isKind = (kind) => (err) => err instanceof PortalReadError && err.kind === kind;

test('listProjects GETs relative /v1/projects and returns the envelope unmodified', async () => {
  const { fetchImpl, calls } = fakeFetch(() => respond(projectsFixture()));
  const client = createPortalReadClient({ fetchImpl });

  const result = await client.listProjects();

  assert.deepEqual(result, projectsFixture());
  assert.equal(result.provenance.mode, 'synthetic');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/v1/projects');
  assertReadOnlyInit(calls[0].init);
});

test('listTasks encodes filters, omits nulls, and preserves unknown totals', async () => {
  const { fetchImpl, calls } = fakeFetch(() => respond(tasksFixture()));
  const client = createPortalReadClient({ fetchImpl });

  const result = await client.listTasks({
    workspace_id: WS,
    project_id: null,
    status: 'in_progress',
    priority: 'high',
    limit: 25,
    cursor: 'a b&c=d/é',
  });

  const url = new URL(calls[0].url, 'http://placeholder.invalid');
  assert.equal(url.pathname, '/v1/tasks');
  assert.equal(url.searchParams.get('cursor'), 'a b&c=d/é');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.has('project_id'), false);
  assert.ok(!calls[0].url.includes(' ') && !calls[0].url.includes('&c=d'));
  assertReadOnlyInit(calls[0].init);

  assert.deepEqual(result, tasksFixture());
  assert.equal(result.counts.total, null);
});

test('rejects unknown query keys and invalid limit/cursor locally without fetching', async () => {
  const { fetchImpl, calls } = fakeFetch(() => respond(projectsFixture()));
  const client = createPortalReadClient({ fetchImpl });

  for (const bad of [{ actor: 'x' }, { roles: ['admin'] }, { credentials: 'include' }, { project_id: WS }]) {
    await assert.rejects(client.listProjects(bad), isKind('invalid_query'));
  }
  await assert.rejects(client.listTasks({ authorization: 'Bearer x' }), isKind('invalid_query'));
  for (const limit of [0, 201, 1.5, '10']) {
    await assert.rejects(client.listTasks({ limit }), isKind('invalid_query'));
  }
  await assert.rejects(client.listTasks({ cursor: 'x'.repeat(513) }), isKind('invalid_query'));
  assert.equal(calls.length, 0);
});

test('rejects unsupported client options such as base URL or headers', () => {
  const fetchImpl = async () => respond(projectsFixture());
  for (const extra of [{ baseUrl: 'https://example.invalid' }, { headers: {} }, { token: 'x' }]) {
    assert.throws(() => createPortalReadClient({ fetchImpl, ...extra }), TypeError);
  }
  assert.throws(() => createPortalReadClient({ fetchImpl, timeoutMs: 0 }), TypeError);
});

test('401 and 403 are classified once with no retry and no body echo', async () => {
  for (const [status, kind] of [[401, 'unauthenticated'], [403, 'forbidden']]) {
    const { fetchImpl, calls } = fakeFetch(() => respond({ secret: 'leak-me' }, { status }));
    const client = createPortalReadClient({ fetchImpl });
    await assert.rejects(client.listProjects(), (err) => {
      assert.ok(isKind(kind)(err));
      assert.equal(err.status, status);
      assert.ok(!err.message.includes('leak-me'));
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('server errors and network failures use safe messages', async () => {
  const html = '<html><pre>Traceback: stack secret</pre></html>';
  const server = createPortalReadClient({
    fetchImpl: async () => respond(html, { status: 500, type: 'text/html' }),
  });
  await assert.rejects(server.listTasks(), (err) => {
    assert.ok(isKind('server')(err));
    assert.ok(!err.message.includes('Traceback') && !err.message.includes('<'));
    return true;
  });

  const offline = createPortalReadClient({
    fetchImpl: async () => {
      throw new TypeError('connect ECONNREFUSED /v1/tasks?token=secret');
    },
  });
  await assert.rejects(offline.listTasks(), (err) => {
    assert.ok(isKind('network')(err));
    assert.ok(!err.message.includes('secret') && !err.message.includes('/v1'));
    return true;
  });
});

test('malformed, non-JSON, or wrong-resource success responses are rejected', async () => {
  const cases = [
    () => respond('<html>not json</html>', { type: 'text/html' }),
    () => respond('{not json'),
    () => respond(tasksFixture()), // wrong resource for listProjects
    () => respond({ ...projectsFixture(), contract_version: 'portal.v2' }),
    () => respond({ ...projectsFixture(), items: {} }),
    () => respond({ ...projectsFixture(), counts: undefined }),
  ];
  for (const make of cases) {
    const client = createPortalReadClient({ fetchImpl: async () => make() });
    await assert.rejects(client.listProjects(), isKind('malformed'));
  }
});

test('content-type must be the full JSON media type, not a lookalike', async () => {
  for (const type of ['application/json-seq', 'application/jsonp', 'application/json5', 'text/json']) {
    const client = createPortalReadClient({ fetchImpl: async () => respond(projectsFixture(), { type }) });
    await assert.rejects(client.listProjects(), isKind('malformed'));
  }
  const ok = createPortalReadClient({
    fetchImpl: async () => respond(projectsFixture(), { type: 'Application/Problem+JSON; charset=utf-8' }),
  });
  assert.deepEqual(await ok.listProjects(), projectsFixture());
});

test('content-type rejects combined media types and unterminated quotes but allows quoted commas', async () => {
  const bad = [
    'application/json; charset=utf-8, text/html',
    'application/json, text/html',
    'application/json; charset="utf-8',
    'application/json; charset="a\\"',
    'application/json; charset',
  ];
  for (const type of bad) {
    const client = createPortalReadClient({ fetchImpl: async () => respond(projectsFixture(), { type }) });
    await assert.rejects(client.listProjects(), isKind('malformed'), type);
  }
  const ok = createPortalReadClient({
    fetchImpl: async () =>
      respond(projectsFixture(), { type: 'application/json; charset=utf-8; note="a, b \\"c\\""' }),
  });
  assert.deepEqual(await ok.listProjects(), projectsFixture());
});

test('aborts the request after the configured timeout', async () => {
  let signal;
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => {
      signal = init.signal;
      init.signal.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      );
    });
  const client = createPortalReadClient({ fetchImpl, timeoutMs: 20 });

  const started = Date.now();
  await assert.rejects(client.listProjects(), isKind('timeout'));
  assert.equal(signal.aborted, true);
  assert.ok(Date.now() - started < 2000);
});
