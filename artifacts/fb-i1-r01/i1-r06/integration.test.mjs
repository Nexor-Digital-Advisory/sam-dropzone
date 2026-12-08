/**
 * FB-I1-R06 — banco aislado Backend–DATA.
 *
 * Monta el gateway de `d56383e` SIN modificarlo sobre un snapshot de DATA y lo
 * consulta por HTTP real (servidor efímero en 127.0.0.1:0). No toca el remoto,
 * ni el contrato, ni el pin: importa los módulos publicados tal cual.
 *
 *   cd /workspace && node --test artifacts/fb-i1-r01/i1-r06/integration.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DECLARED_ABSENCES,
  createAuthorizedDataSource,
  loadSnapshotFile,
  provenanceOf,
  toStoreInput,
} from './data-source.mjs';

/**
 * Localiza el gateway en las dos disposiciones reales: la raíz del repositorio
 * restaurado (`apps/...`) y la copia de trabajo de la VPS (`SAM/apps/...`).
 * Sin esto el banco solo funcionaba en una de las dos.
 */
function findGatewaySource(start) {
  let dir = start;
  for (let depth = 0; depth < 6; depth += 1) {
    for (const rel of ['apps/sam-oms-portal-api/src', 'SAM/apps/sam-oms-portal-api/src']) {
      const candidate = resolve(dir, rel);
      if (existsSync(join(candidate, 'store.mjs'))) return candidate;
    }
    dir = dirname(dir);
  }
  throw new Error('portal gateway source not found from the test location');
}

const SRC = findGatewaySource(dirname(fileURLToPath(import.meta.url)));
const { createStore } = await import(`${SRC}/store.mjs`);
const { createApp } = await import(`${SRC}/http.mjs`);
const { createSessionBoundary, issueSignedSession } = await import(`${SRC}/session.mjs`);
const { assertEmittable } = await import(`${SRC}/contract.mjs`);

const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/data-snapshot.synthetic.json');
const SECRET = 'i1-r06-integration-secret-not-a-credential';
const PRINCIPAL = '3f7d2b90-1c58-4a6e-9d33-8e5b7c1a2001';
const OTHER_WORKSPACE = '5b0f3c1e-9a44-4d7f-8b21-6c2ad0f4e099';

const snapshot = loadSnapshotFile(FIXTURE);
const { rows, provenance } = toStoreInput(snapshot);
const store = createStore({ rows, provenance });

async function serve({ workspaceId = snapshot.scope.workspace_id } = {}) {
  const session = createSessionBoundary({ secret: SECRET });
  const { token } = issueSignedSession({ secret: SECRET, principalId: PRINCIPAL, workspaceId });
  const server = createServer(createApp({ store, session }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { get, close: () => server.close() };
}

test('la frontera proyecta el snapshot sin inventar campos', () => {
  assert.equal(rows.projects.length, 2);
  assert.equal(rows.tasks.length, 3);
  for (const project of rows.projects) {
    assert.equal(project.portfolio_id, DECLARED_ABSENCES.portfolio_id);
    assert.equal(project.objective, DECLARED_ABSENCES.objective);
    assert.equal(project.owner_principal_id, DECLARED_ABSENCES.owner_principal_id);
  }
  assert.deepEqual(provenance, provenanceOf(snapshot));
  assert.equal(provenance.source, 'postgresql:oms');
  assert.equal(provenance.observed_at, snapshot.captured_at);
});

test('projects.list se sirve desde el snapshot y valida contra portal.v1', async () => {
  const { get, close } = await serve();
  try {
    const { status, body } = await get('/v1/projects');
    assert.equal(status, 200);
    assert.equal(body.provenance.source, 'postgresql:oms');
    assert.equal(body.provenance.mode, 'snapshot');
    assert.equal(body.provenance.authorization, 'trusted_operator_projection');
    assert.equal(body.provenance.observed_at, snapshot.captured_at);
    assert.doesNotThrow(() => assertEmittable(body, 'projectsResponse'));
    for (const item of body.items) assert.equal(item.workspace_id, snapshot.scope.workspace_id);
    assert.equal(body.items[0].updated_at >= body.items[1].updated_at, true);
  } finally {
    close();
  }
});

test('supervision.overview se calcula sobre el snapshot y valida contra portal.v1', async () => {
  const { get, close } = await serve();
  try {
    const { status, body } = await get('/v1/supervision');
    assert.equal(status, 200);
    assert.doesNotThrow(() => assertEmittable(body, 'supervisionResponse'));
    const categories = body.items.map((item) => item.category);
    assert.deepEqual(categories, ['blocked_project', 'blocked_task', 'overdue_task']);
    assert.equal(body.summary.project_count, 2);
    assert.equal(body.summary.blocked_task_count, 1);
    assert.equal(body.summary.basis, 'scoped_rows');
  } finally {
    close();
  }
});

test('una sesión de otro ámbito no ve el snapshot', async () => {
  const { get, close } = await serve({ workspaceId: OTHER_WORKSPACE });
  try {
    const { status, body } = await get('/v1/projects');
    assert.equal(status, 403);
    assert.equal(body.error.code, 'out_of_scope');
  } finally {
    close();
  }
});

test('el banco no inventa rutas por ítem (B-P2-05 sigue abierto)', async () => {
  const { get, close } = await serve();
  try {
    const { status, body } = await get(`/v1/projects/${rows.projects[0].id}`);
    assert.equal(status, 404);
    assert.equal(body.error.code, 'not_found');
  } finally {
    close();
  }
});

test('gate I1-R06: no existe lector autorizado de OMS', () => {
  assert.throws(() => createAuthorizedDataSource(), { code: 'authorized_reader_absent' });
});

test('deuda declarada: counts.basis sigue en "unavailable" con snapshot real', async () => {
  // El snapshot SÍ es una observación de OMS, pero `store.mjs` (d56383e)
  // mantiene `counts.total = null` y `basis = "unavailable"` de forma
  // incondicional. Si Backend lo corrige, esta prueba falla a propósito y hay
  // que actualizarla junto con el cambio.
  const { get, close } = await serve();
  try {
    const { body } = await get('/v1/projects');
    assert.equal(body.counts.basis, 'unavailable');
    assert.equal(body.counts.total, null);
  } finally {
    close();
  }
});
