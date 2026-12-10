import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { ACTOR, WS, BINDING } from '../../apps/sam-oms-portal-api/src/data-http.mjs';
import { createApp } from '../../apps/sam-oms-portal-api/src/http.mjs';
import { createSessionBoundary } from '../../apps/sam-oms-portal-api/src/session.mjs';
import { loadFixture } from '../../apps/sam-oms-portal-api/src/doubles.mjs';
import { createStore } from '../../apps/sam-oms-portal-api/src/store.mjs';

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });
const TOKEN = 'data-test-token-0000000000';

const session = createSessionBoundary({
  verifier: (token) => token === TOKEN
    ? { principal_id: ACTOR, workspace_id: WS, role: 'operator', expires_at: new Date(Date.now() + 3_600_000).toISOString() }
    : null,
});

const app = createApp({ store, session, log: () => {}, authorizeSource: async () => true });
const server = createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const auth = { authorization: `Bearer ${TOKEN}` };

test.after(() => new Promise((resolve) => server.close(resolve)));

async function get(path) { return fetch(`${base}${path}`, { headers: auth }); }
async function post(path, body) { return fetch(`${base}${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) }); }

test('informational.states is served without SQL', async () => {
  const r = await get('/v1/data/informational.states');
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.contract_version, 'portal.v1.1');
  assert.equal(b.operation, 'data.informational.states');
  assert.deepEqual(b.data.vocabulary, ['confirmed', 'absent', 'unknown', 'unavailable', 'withheld']);
});

test('projects.list returns a portal-data.v1 envelope', async () => {
  const r = await get('/v1/data/projects.list?limit=2');
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.contract_version, 'portal.v1.1');
  assert.equal(b.operation, 'data.projects.list');
  assert.equal(b.provenance.source, 'synthetic:fixture');
  assert.equal(b.provenance.workspace_id, WS);
  assert.ok(Array.isArray(b.items));
});

test('projects.resolve by code', async () => {
  const r = await get('/v1/data/projects.resolve?code=ZZ-P1');
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.data.matched_by, 'code');
});

test('recovery.read (POST) returns refreshed', async () => {
  const r = await post('/v1/data/recovery.read', { resource: 'projects' });
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.state, 'refreshed');
  assert.equal(b.data.cache.stored, false);
});

test('all 27 operations route and return 200', async () => {
  const ops = [
    'identity.principal', 'authorization.scope', 'authorization.revocation',
    'informational.states', 'traceability.events',
    'directory.actors.list', 'directory.actors.get', 'directory.definition.get',
    'directory.deployments.list', 'directory.operations.get', 'directory.exceptions.list',
    'projects.list', 'projects.resolve', 'projects.detail',
    'work-items.list', 'work-items.resolve', 'work-items.detail',
    'blockers.list', 'blockers.resolve', 'blockers.detail', 'blockers.ownership', 'blockers.resolution',
    'references.list', 'references.detail', 'evidence.detail', 'references.open',
    'recovery.read',
  ];
  // Need ids for some ops; use known synthetic ids
  const idMap = {
    'directory.actors.get': '90000000-0000-4000-8000-00000000d001',
    'directory.definition.get': '90000000-0000-4000-8000-00000000d001',
    'directory.deployments.list': '90000000-0000-4000-8000-00000000d001',
    'directory.operations.get': '90000000-0000-4000-8000-00000000d001',
    'projects.detail': '90000000-0000-4000-8000-00000000a001',
    'work-items.resolve': '90000000-0000-4000-8000-00000000b001',
    'work-items.detail': '90000000-0000-4000-8000-00000000b001',
    'blockers.resolve': '90000000-0000-4000-8000-00000000c001',
    'blockers.detail': '90000000-0000-4000-8000-00000000c001',
    'blockers.ownership': '90000000-0000-4000-8000-00000000c001',
    'blockers.resolution': '90000000-0000-4000-8000-00000000c002',
    'references.detail': '90000000-0000-4000-8000-000000000701',
    'evidence.detail': '90000000-0000-4000-8000-000000000801',
    'references.open': '90000000-0000-4000-8000-000000000701',
  };
  for (const op of ops) {
    let path = `/v1/data/${op}`;
    if (op === 'projects.resolve') path += '?code=ZZ-P1';
    else if (op === 'work-items.list') path += '?project_id=90000000-0000-4000-8000-00000000a001';
    else if (idMap[op]) path += `?id=${idMap[op]}`;
    else if (op === 'traceability.events') path += '?work_item_id=90000000-0000-4000-8000-00000000b001';
    else if (op === 'recovery.read') {
      const r = await post('/v1/data/recovery.read', { resource: 'projects' });
      assert.equal(r.status, 200, op);
      continue;
    }
    const r = op === 'references.open' ? await get(path) : await get(path);
    assert.equal(r.status, 200, `${op}: ${r.status} ${await r.clone().text()}`);
    const b = await r.json();
    assert.equal(b.contract_version, 'portal.v1.1', op);
  }
});

test('published path /v1/data/projects returns 200', async () => {
  const r = await get('/v1/data/projects?limit=1');
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.contract_version, 'portal.v1.1');
  assert.equal(b.operation, 'data.projects.list');
});

test('unknown operation returns 404', async () => {
  const r = await get('/v1/data/nonexistent.operation');
  assert.equal(r.status, 404);
});

test('conflicting identifiers are rejected', async () => {
  const r = await get('/v1/data/blockers/90000000-0000-4000-8000-00000000c001?work_item_id=90000000-0000-4000-8000-00000000b001');
  assert.equal(r.status, 400);
});

test('revocation accepts published parameters', async () => {
  const r = await get('/v1/data/authorization/revocations/check?workspace_id=78ef26f0-c058-4db0-aa72-8fc375f92e14&resource_type=projects&resource_id=90000000-0000-4000-8000-00000000a001');
  assert.equal(r.status, 200);
});

test('deployments and operations reflect DEP-1 for agent d001', async () => {
  const d = await get('/v1/data/directory/actors/90000000-0000-4000-8000-00000000d001/deployments');
  assert.equal(d.status, 200);
  const db = await d.json();
  assert.ok(db.items.length >= 1);
  const o = await get('/v1/data/directory/actors/90000000-0000-4000-8000-00000000d001/operations');
  assert.equal(o.status, 200);
  const ob = await o.json();
  assert.equal(ob.data.declared_status.state, 'confirmed');
});
