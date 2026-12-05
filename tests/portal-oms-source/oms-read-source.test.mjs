// Pure callback doubles only: no HTTP, no PostgreSQL. Passing these tests is not
// evidence of a live deployment or of the admitted SQL functions' behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOmsReadSource, OmsReadError } from '../../apps/sam-oms-portal-api/src/oms-read-source.mjs';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';
const TASK = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-11-27T12:00:00.000Z');
const session = Object.freeze({ workspaceId: WS, human: 'ignored', role: 'ignored' });

const projectRow = {
  id: PROJECT, workspace_id: WS, code: 'P-1', name: 'Portal', objective: null, status: 'active',
  priority: 'high', owner_principal_id: null, sponsor_principal_id: 'secret-sponsor', target_date: null,
  updated_at: '2026-11-20T10:00:00.000Z', created_at: '2026-11-01T10:00:00.000Z',
};
const taskRow = {
  id: TASK, workspace_id: WS, project_id: PROJECT, code: 'T-1', title: 'Wire source', description: 'internal',
  work_type: 'build', status: 'open', priority: 'medium', owner_id: null, target_at: null,
  baseline_version: 7, created_at: '2026-11-02T10:00:00.000Z', updated_at: '2026-11-21T10:00:00.000Z',
};

function resultOf(resource, rows, extra = {}) {
  return {
    rows: [{ result: { resource, workspace_id: WS, total: rows.length, rows, has_more: false, next_cursor: null, ...extra } }],
  };
}

function harness({ output, queryError, validator } = {}) {
  const calls = [];
  const validations = [];
  const query = async (text, values) => {
    calls.push({ text, values });
    if (queryError) throw queryError;
    return output;
  };
  // Default double is not the canonical schema validator; it only enforces the one
  // portal.v1 rule under test here: project objective must be a string.
  const validateDocument = validator ?? (async (doc, name) => {
    validations.push(name);
    if (name === 'projectsResponse' && doc.items.some((item) => typeof item.objective !== 'string')) {
      return [{ path: '/items/objective', message: 'objective must be a string' }];
    }
    return [];
  });
  const source = createOmsReadSource({ query, validateDocument, now: () => NOW });
  return { source, calls, validations };
}

const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
const isCode = (code) => (err) => err instanceof OmsReadError && err.code === code;

test('valid project and task projection', async () => {
  const p = harness({ output: resultOf('projects', [projectRow]) });
  const projects = await p.source.listProjects(session);
  assert.deepEqual(Object.keys(projects), [
    'contract_version', 'resource', 'generated_at', 'provenance', 'pagination', 'counts', 'truncated', 'items',
  ]);
  assert.equal(projects.generated_at, NOW.toISOString());
  assert.deepEqual(projects.provenance, {
    source: 'postgresql:oms', contract_version: 'portal.v1', mode: 'live',
    authorization: 'server_authorized_scope', scope: { workspace_id: WS, label: 'Authorized workspace' },
    observed_at: NOW.toISOString(), read_only: true,
  });
  assert.deepEqual(projects.pagination, {
    limit: 50, returned: 1, has_more: false, next_cursor: null, order: 'updated_at_desc_id_asc',
  });
  assert.deepEqual(projects.counts, { total: 1, basis: 'scoped_rows' });
  assert.equal(projects.truncated, false);
  assert.deepEqual(projects.items, [{
    id: PROJECT, workspace_id: WS, portfolio_id: null, code: 'P-1', name: 'Portal', objective: '',
    status: 'active', priority: 'high', owner_principal_id: null, owner_label: null, target_date: null,
    updated_at: '2026-11-20T10:00:00.000Z',
  }]);
  assert.deepEqual(p.validations, ['projectsResponse']);
  assert.equal(Object.isFrozen(p.source), true);

  const t = harness({ output: resultOf('tasks', [taskRow]) });
  const tasks = await t.source.listTasks(session);
  assert.deepEqual(tasks.items, [{
    id: TASK, workspace_id: WS, project_id: PROJECT, code: 'T-1', title: 'Wire source', status: 'open',
    priority: 'medium', work_type: 'build', owner_id: null, owner_label: null, target_at: null,
    updated_at: '2026-11-21T10:00:00.000Z',
  }]);
  assert.equal('description' in tasks.items[0], false);
  assert.equal('baseline_version' in tasks.items[0], false);
  assert.deepEqual(t.validations, ['tasksResponse']);

  assert.throws(() => createOmsReadSource({ query: async () => ({}) }), TypeError);
  assert.throws(() => createOmsReadSource({ validateDocument: async () => [] }), TypeError);
});

test('filters and cursor are passed as parameter values, never interpolated into SQL', async () => {
  const injection = "x'); DROP TABLE oms.projects; --";
  const cursorIn = { updated_at: '2026-11-19T00:00:00.000Z', id: PROJECT };
  const nextRaw = { updated_at: '2026-11-18T00:00:00.000Z', id: TASK };

  const p = harness({ output: resultOf('projects', [projectRow], { total: 5, has_more: true, next_cursor: nextRaw }) });
  const projects = await p.source.listProjects(session, {
    status: injection, priority: 'high', limit: 2, cursor: encode(cursorIn), workspace_id: WS,
  });
  assert.equal(p.calls.length, 1);
  assert.equal(
    p.calls[0].text,
    'SELECT oms.portal_list_projects($1::uuid,$2::integer,$3::text,$4::text,$5::timestamptz,$6::uuid) AS result',
  );
  assert.deepEqual(p.calls[0].values, [WS, 2, injection, 'high', cursorIn.updated_at, cursorIn.id]);
  assert.equal(p.calls[0].text.includes('DROP'), false);
  assert.equal(projects.pagination.next_cursor, encode(nextRaw));
  assert.equal(projects.pagination.has_more, true);

  const t = harness({ output: resultOf('tasks', [taskRow]) });
  await t.source.listTasks(session, { project_id: PROJECT, status: 'open' });
  assert.equal(
    t.calls[0].text,
    'SELECT oms.portal_list_tasks($1::uuid,$2::uuid,$3::integer,$4::text,$5::text,$6::timestamptz,$7::uuid) AS result',
  );
  assert.deepEqual(t.calls[0].values, [WS, PROJECT, 50, 'open', null, null, null]);
});

test('unsupported and cross-workspace input is denied before the database', async () => {
  const h = harness({ output: resultOf('projects', [projectRow]) });
  const bad = [
    [session, { sort: 'name' }, 'invalid_request'],
    [session, { human: 'someone-else' }, 'invalid_request'],
    [session, { project_id: PROJECT }, 'invalid_request'],
    [session, { workspace_id: OTHER_WS }, 'forbidden'],
    [session, { limit: 0 }, 'invalid_request'],
    [session, { limit: 201 }, 'invalid_request'],
    [session, { limit: '10' }, 'invalid_request'],
    [session, { cursor: 'not base64!' }, 'invalid_request'],
    [session, { cursor: 'A'.repeat(513) }, 'invalid_request'],
    [session, { cursor: encode({ updated_at: 'yesterday', id: PROJECT }) }, 'invalid_request'],
    [session, { cursor: encode({ updated_at: '2026-11-19T00:00:00Z', id: 'nope' }) }, 'invalid_request'],
    [session, { cursor: encode({ updated_at: '2026-11-19T00:00:00Z', id: PROJECT, x: 1 }) }, 'invalid_request'],
    [{ workspaceId: 'not-a-uuid' }, {}, 'forbidden'],
    [undefined, {}, 'forbidden'],
  ];
  for (const [s, filters, code] of bad) {
    await assert.rejects(h.source.listProjects(s, filters), isCode(code));
  }
  await assert.rejects(h.source.listTasks(session, { project_id: 'nope' }), isCode('invalid_request'));
  await assert.rejects(h.source.listTasks(session, { workspace_id: OTHER_WS }), isCode('forbidden'));
  assert.equal(h.calls.length, 0);
});

test('wrong returned resource, workspace, or row scope is denied', async () => {
  const cases = [
    resultOf('tasks', [projectRow]),
    resultOf('projects', [projectRow], { workspace_id: OTHER_WS }),
    resultOf('projects', [{ ...projectRow, workspace_id: OTHER_WS }]),
    resultOf('projects', [projectRow], { rows: 'nope' }),
    resultOf('projects', [projectRow], { total: -1 }),
    resultOf('projects', [projectRow], { total: 1.5 }),
    resultOf('projects', [projectRow], { has_more: 'false' }),
    resultOf('projects', [projectRow], { has_more: true, next_cursor: null }),
    resultOf('projects', [projectRow], { has_more: false, next_cursor: { updated_at: '2026-11-18T00:00:00Z', id: TASK } }),
    resultOf('projects', [projectRow], { has_more: true, next_cursor: { updated_at: 'bad', id: TASK } }),
    { rows: [] },
    {},
    undefined,
  ];
  for (const output of cases) {
    const h = harness({ output });
    await assert.rejects(h.source.listProjects(session), isCode('bad_result'));
    assert.deepEqual(h.validations, []);
  }
});

test('canonical validator failure is not suppressed', async () => {
  const validators = [
    async () => [{ path: '/provenance', message: 'provenance mismatch' }],
    async () => undefined,
    async () => true,
    () => [{ message: 'sync failure' }],
    async () => { throw new Error('validator exploded'); },
  ];
  for (const validator of validators) {
    const h = harness({ output: resultOf('projects', [projectRow]), validator });
    await assert.rejects(h.source.listProjects(session), (err) => {
      assert.ok(isCode('bad_result')(err));
      assert.equal(err.message.includes('provenance mismatch'), false);
      assert.equal(err.message.includes('exploded'), false);
      return true;
    });
  }
});

test('database errors use safe messages with no sample fallback', async () => {
  const raw = 'password authentication failed for postgres://svc:secret@db/oms SELECT * FROM oms.projects';
  const cases = [
    [Object.assign(new Error(raw), { code: 'SAM02' }), 'forbidden'],
    [Object.assign(new Error(raw), { code: 'SAM03' }), 'invalid_query'],
    [Object.assign(new Error(raw), { code: '57014' }), 'unavailable'],
    [new Error(raw), 'unavailable'],
  ];
  for (const [queryError, code] of cases) {
    const h = harness({ queryError });
    const err = await h.source.listTasks(session).then(
      () => assert.fail('expected rejection; no empty or sample result may be returned'),
      (e) => e,
    );
    assert.ok(isCode(code)(err));
    for (const leak of ['secret', 'postgres://', 'SELECT', 'password']) {
      assert.equal(err.message.includes(leak), false);
    }
    assert.equal(h.calls.length, 1, 'no retries');
    assert.deepEqual(h.validations, []);
  }
});
