import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CONTRACT_VERSION, validateDocument } from '../../apps/sam-oms-portal-api/src/contract.mjs';
import { SYNTHETIC_WORKSPACE_ID } from '../../apps/sam-oms-portal-api/src/doubles.mjs';
import { createApp } from '../../apps/sam-oms-portal-api/src/http.mjs';
import { createSessionBoundary } from '../../apps/sam-oms-portal-api/src/session.mjs';
import { createStore } from '../../apps/sam-oms-portal-api/src/store.mjs';
import { createSnapshotSource, loadSnapshot } from '../../apps/sam-oms-portal-api/src/source.mjs';

const WORKSPACE_A = '2f0a5f5e-3b4a-4b8a-9a5e-0d1c2b3a4f50';
const WORKSPACE_B = '00000000-0000-4000-8000-0000000000ff';

const realProvenance = (workspaceId = null) => ({
  source: 'postgresql:oms',
  contract_version: 'portal.v1',
  mode: 'snapshot',
  authorization: 'trusted_operator_projection',
  scope: { label: 'operator projection', workspace_id: workspaceId },
  observed_at: '2026-12-08T10:00:00Z',
  read_only: true,
});

const projectRow = (overrides = {}) => ({
  id: '11111111-2222-4333-8444-555555555555',
  workspace_id: WORKSPACE_A,
  portfolio_id: null,
  code: 'P-01',
  name: 'Project one',
  objective: 'objective',
  status: 'active',
  priority: 'normal',
  owner_principal_id: null,
  owner_label: 'owner',
  target_date: null,
  updated_at: '2026-12-01T10:00:00Z',
  ...overrides,
});

const taskRow = (overrides = {}) => ({
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  workspace_id: WORKSPACE_A,
  project_id: '11111111-2222-4333-8444-555555555555',
  code: 'T-01',
  title: 'Task one',
  status: 'planned',
  priority: 'normal',
  work_type: 'task',
  owner_id: null,
  owner_label: 'owner',
  target_at: null,
  updated_at: '2026-12-02T10:00:00Z',
  ...overrides,
});

test('source: a contract-shaped snapshot is accepted and served', async () => {
  const source = createSnapshotSource({
    contract_version: CONTRACT_VERSION,
    provenance: realProvenance(WORKSPACE_A),
    projects: [projectRow()],
    tasks: [taskRow()],
  });

  assert.equal(source.rows.projects.length, 1);
  assert.equal(source.rows.tasks.length, 1);

  const store = createStore({ rows: source.rows, provenance: source.provenance });
  const session = createSessionBoundary({ verifier: (t) => (t === 'tok-0000000000000000' ? { principal_id: '90000000-0000-4000-8000-000000000001', workspace_id: WORKSPACE_A, role: 'operator', expires_at: '2099-01-01T00:00:00Z' } : null) });
  const app = createApp({ store, session, log: () => {} });
  const { createServer } = await import('node:http');
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${url}/v1/projects`, { headers: { authorization: 'Bearer tok-0000000000000000' } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].id, '11111111-2222-4333-8444-555555555555');
    assert.equal(body.provenance.source, 'postgresql:oms');
    assert.equal(body.provenance.mode, 'snapshot');
    // A real snapshot carries no provenance deltas.
    assert.deepEqual(validateDocument(body, 'projectsResponse'), []);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('source: snapshot rejects a wrong contract version', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: 'portal.v9',
        provenance: realProvenance(),
        projects: [],
        tasks: [],
      }),
    /contract_version/,
  );
});

test('source: snapshot rejects synthetic provenance (not a DATA claim)', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: CONTRACT_VERSION,
        provenance: {
          source: 'synthetic:fixture',
          contract_version: 'portal.v1',
          mode: 'synthetic',
          authorization: 'none',
          scope: { label: 'x', workspace_id: WORKSPACE_A },
          observed_at: null,
          read_only: true,
        },
        projects: [],
        tasks: [],
      }),
    /provenance/,
  );
});

test('source: snapshot rejects unsupported top-level fields', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: CONTRACT_VERSION,
        provenance: realProvenance(),
        projects: [],
        tasks: [],
        secret: 'x',
      }),
    /unsupported top-level fields/,
  );
});

test('source: snapshot rejects a row that breaks the contract', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: CONTRACT_VERSION,
        provenance: realProvenance(),
        projects: [projectRow({ status: 'in_progress' })],
        tasks: [],
      }),
    /does not satisfy/,
  );
});

test('source: snapshot rejects a row with an extra field', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: CONTRACT_VERSION,
        provenance: realProvenance(),
        projects: [projectRow({ leaked: 'x' })],
        tasks: [],
      }),
    /does not satisfy/,
  );
});

test('source: snapshot rejects duplicate ids', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: CONTRACT_VERSION,
        provenance: realProvenance(),
        projects: [projectRow(), projectRow()],
        tasks: [],
      }),
    /duplicate id/,
  );
});

test('source: snapshot rejects non-array collections', () => {
  assert.throws(
    () =>
      createSnapshotSource({
        contract_version: CONTRACT_VERSION,
        provenance: realProvenance(),
        projects: 'nope',
        tasks: [],
      }),
    /must be an array/,
  );
});

test('source: loadSnapshot reads and validates a file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snap-'));
  const file = join(dir, 'snapshot.json');
  writeFileSync(
    file,
    JSON.stringify({
      contract_version: CONTRACT_VERSION,
      provenance: realProvenance(WORKSPACE_A),
      projects: [projectRow()],
      tasks: [],
    }),
  );
  const source = loadSnapshot(file);
  assert.equal(source.rows.projects.length, 1);
});

test('source: loadSnapshot fails cleanly on missing or invalid files', () => {
  assert.throws(() => loadSnapshot('/tmp/does-not-exist-snapshot.json'), /not readable/);
  const dir = mkdtempSync(join(tmpdir(), 'snap-'));
  const file = join(dir, 'bad.json');
  writeFileSync(file, '{not json');
  assert.throws(() => loadSnapshot(file), /not valid JSON/);
});

test('source: a snapshot spanning two workspaces scopes reads by session', async () => {
  const source = createSnapshotSource({
    contract_version: CONTRACT_VERSION,
    provenance: realProvenance(null),
    projects: [projectRow({ workspace_id: WORKSPACE_A }), projectRow({ id: '22222222-2222-4333-8444-555555555555', workspace_id: WORKSPACE_B, code: 'P-02', name: 'Project two' })],
    tasks: [],
  });
  const store = createStore({ rows: source.rows, provenance: source.provenance });
  const session = createSessionBoundary({ verifier: (t) => (t === 'tok-0000000000000000' ? { principal_id: '90000000-0000-4000-8000-000000000001', workspace_id: WORKSPACE_B, role: 'operator', expires_at: '2099-01-01T00:00:00Z' } : null) });
  const app = createApp({ store, session, log: () => {} });
  const { createServer } = await import('node:http');
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${url}/v1/projects`, { headers: { authorization: 'Bearer tok-0000000000000000' } });
    const body = await response.json();
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].workspace_id, WORKSPACE_B);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
