import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMockReadAdapter, validateFixture } from '../src/data.mjs';
import { normalizeSnapshot, readSnapshotFile, MAX_SNAPSHOT_BYTES } from '../src/snapshot.mjs';
import { filterTasks, portalSummary, safeHttpUrl } from '../src/model.mjs';

const fixture = JSON.parse(await readFile(new URL('../data/fixture.json', import.meta.url), 'utf8'));
test('default source is explicitly simulated and cannot accept a write', async () => {
  const adapter = createMockReadAdapter({ loadFixture: async () => structuredClone(fixture) });
  assert.equal((await adapter.request()).meta.mode, 'mock');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) await assert.rejects(adapter.request({ method }));
});
test('caller mutations do not change cached source data', async () => {
  const adapter = createMockReadAdapter({ loadFixture: async () => structuredClone(fixture) });
  const first = await adapter.request();
  first.tasks[0].title = 'changed by caller';
  assert.notEqual((await adapter.request()).tasks[0].title, first.tasks[0].title);
});
test('combined filters and unsafe URL denial', () => {
  validateFixture(fixture);
  const chosen = fixture.tasks[0];
  const matches = filterTasks(fixture, { projectId: chosen.projectId, priority: chosen.priority, status: chosen.status });
  assert.ok(matches.some(row => row.id === chosen.id));
  assert.ok(matches.every(row => row.projectId === chosen.projectId && row.priority === chosen.priority && row.status === chosen.status));
  for (const url of ['javascript:alert(1)', 'data:text/html,hello', 'https://user:password@example.com']) assert.equal(safeHttpUrl(url), null);
});
test('oversized or invalid local files are rejected before consumption', async () => {
  await assert.rejects(readSnapshotFile({size:MAX_SNAPSHOT_BYTES+1, text:async()=>{throw Error('must not read');}}));
  await assert.rejects(readSnapshotFile({size:8, text:async()=>'{bad'}));
});
const capturePath = process.env.SAM_PORTAL_TEST_SNAPSHOT;
test('operator snapshot keeps unknown health and no invented assignment', {skip:!capturePath}, async () => {
  const captured = JSON.parse(await readFile(capturePath, 'utf8'));
  const model = normalizeSnapshot(captured);
  assert.equal(model.meta.mode, 'snapshot');
  assert.equal(model.meta.acceptedProduction, false);
  assert.equal(portalSummary(model).total, captured.overview.task_count);
  assert.ok(model.agents.every(row=>row.health === 'unknown'));
  assert.ok(model.tasks.every(row=>row.agentId === null && row.assignmentKnown === false && row.evidence === null));
  assert.throws(()=>normalizeSnapshot({...captured, accepted_production:true}));
  assert.throws(()=>normalizeSnapshot({...captured, secret_ref:'forbidden-field'}));
  assert.equal(captured.overview.observed_healthy_agent_count, null);
});
