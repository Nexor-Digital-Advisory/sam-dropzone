import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  CONTRACT,
  CONTRACT_VERSION,
  DEFAULT_LIMIT,
  MANIFEST,
  MAX_LIMIT,
  PAGE_ORDER,
  PIN,
  PROVENANCE_DELTAS,
  RESOURCES,
  SNAPSHOT_READ_OPERATIONS,
  defFor,
  isCollectionResource,
  unacknowledged,
  validateDocument,
} from '../../apps/sam-oms-portal-api/src/contract.mjs';
import { createProvenance, loadFixture, SYNTHETIC_SCOPE_LABEL, SYNTHETIC_WORKSPACE_ID } from '../../apps/sam-oms-portal-api/src/doubles.mjs';
import { createStore } from '../../apps/sam-oms-portal-api/src/store.mjs';

const VENDORED = path.join(import.meta.dirname, '..', '..', 'apps', 'sam-oms-portal-api', 'contract', 'v1');
const rootRelative = (p) => p.replace('contracts/portal/v1/', '');

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const VENDOREDFILES = [
  MANIFEST.contract,
  MANIFEST.expectations,
  ...MANIFEST.fixtures.filter((entry) =>
    ['fixtures/valid/projects.response.json', 'fixtures/valid/tasks.response.json', 'fixtures/valid/error.response.json',
      'fixtures/invalid/project-unknown-field.response.json', 'fixtures/invalid/project-bad-uuid.response.json',
      'fixtures/invalid/tasks-missing-provenance.response.json', 'fixtures/invalid/task-bad-status.response.json',
      'fixtures/invalid/task-secret.response.json'].includes(rootRelative(entry.path)),
  ),
];

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });
const now = () => new Date('2026-11-26T10:00:00.000Z');
const documentFor = (resource, options = {}) =>
  store.document(resource, { limit: DEFAULT_LIMIT, generatedAt: now().toISOString(), ...options });

test('vendored copies are byte-identical to the pinned DATA candidate', () => {
  assert.equal(PIN.contract_version, 'portal.v1');
  assert.equal(PIN.source_commit, 'f1bc37e7b259f5f5e7337d0ac8e921018bf0e547');
  // The newer compatible candidate is recorded so the handoff names it exactly,
  // but its bytes are deliberately not adopted: DATA asked consumers not to
  // repin silently, and its delta is metadata-only.
  assert.equal(PIN.compatible_candidate.source_commit, '508d78a2d5cf4532cce13216adcd00ac78b744bf');
  assert.equal(
    PIN.compatible_candidate.contract_sha256,
    '53f13e51125ec55d88d0a0fc0e671399daf244e9e8cd23d09eef3c33e3963242',
  );
  assert.notEqual(PIN.compatible_candidate.contract_sha256, MANIFEST.contract.sha256);
  assert.equal(MANIFEST.contract_version, 'portal.v1');
  assert.equal(VENDOREDFILES.length, 10);
  for (const entry of VENDOREDFILES) {
    const bytes = readFileSync(path.join(VENDORED, rootRelative(entry.path)));
    assert.equal(bytes.length, entry.bytes, `${entry.path} byte length`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `${entry.path} sha256`);
  }
});

test('the served contract is the candidate, read as data', () => {
  assert.equal(CONTRACT_VERSION, CONTRACT['x-sam'].contract_version);
  assert.equal(CONTRACT['x-sam'].status, 'READY FOR REVIEW');
  assert.equal(DEFAULT_LIMIT, 50);
  assert.equal(MAX_LIMIT, 200);
  assert.equal(PAGE_ORDER, 'updated_at_desc_id_asc');
  assert.deepEqual([...RESOURCES], ['projects', 'tasks', 'supervision']);
  assert.deepEqual(
    SNAPSHOT_READ_OPERATIONS.map((op) => op.id),
    ['projects.list', 'tasks.list', 'supervision.overview'],
  );
  assert.equal(isCollectionResource('projects'), true);
  assert.equal(isCollectionResource('supervision'), false);
  assert.equal(defFor('supervision', 'response'), 'supervisionResponse');
  assert.equal(isCollectionResource('settings'), false);
  assert.equal(defFor('projects', 'response'), 'projectsResponse');
  assert.equal(defFor('tasks', 'response'), 'tasksResponse');
  assert.equal(defFor('agents', 'response'), null);
});

test('every canonical valid fixture passes the ported validator', () => {
  const valid = VENDOREDFILES.filter((entry) => entry.path.includes('/valid/'));
  assert.equal(valid.length, 3);
  for (const entry of valid) {
    const wrapper = readJson(path.join(VENDORED, rootRelative(entry.path)));
    const defName = defFor(wrapper.fixture.resource, wrapper.fixture.kind);
    assert.ok(defName, `${entry.path} maps to a definition`);
    assert.deepEqual(validateDocument(wrapper.document, defName), [], entry.path);
  }
});

test("every vendored canonical invalid fixture fails with DATA's expected messages", () => {
  const expectations = readJson(path.join(VENDORED, 'fixtures', 'expectations.v1.json'));
  const vendoredInvalid = VENDOREDFILES.filter((entry) => entry.path.includes('/invalid/'));
  assert.equal(vendoredInvalid.length, 5);
  let checked = 0;
  for (const entry of vendoredInvalid) {
    const expectation = expectations.fixtures.find((item) => item.path === rootRelative(entry.path));
    assert.ok(expectation, `expectation present for ${entry.path}`);
    assert.equal(expectation.expect, 'invalid');
    const wrapper = readJson(path.join(VENDORED, rootRelative(entry.path)));
    const defName = defFor(wrapper.fixture.resource, wrapper.fixture.kind);
    const errors = validateDocument(wrapper.document, defName);
    assert.ok(errors.length > 0, `${entry.path} must be rejected`);
    for (const expected of expectation.contains) {
      assert.ok(
        errors.some((error) => error.includes(expected)),
        `${entry.path}: expected "${expected}" in ${JSON.stringify(errors)}`,
      );
      checked += 1;
    }
  }
  assert.ok(checked >= 5, `checked ${checked} expectations`);
});

test('the validator is not weakened: it rejects undocumented extras and shapes', () => {
  const base = documentFor('projects');
  const withExtra = { ...base, extra: true };
  assert.ok(validateDocument(withExtra, 'projectsResponse').includes('document: unexpected field (extra)'));

  const badProvenance = structuredClone(base);
  delete badProvenance.provenance.scope;
  assert.ok(
    validateDocument(badProvenance, 'projectsResponse').includes('document.provenance.scope: required field missing'),
  );

  const badItem = structuredClone(base);
  badItem.items[0].status = 'in_progress';
  assert.ok(validateDocument(badItem, 'projectsResponse').includes('document.items[0].status: unsupported value'));
});

test('emitted documents differ from the candidate ONLY in the four reported provenance deltas', () => {
  assert.equal(PROVENANCE_DELTAS.length, 4);
  assert.deepEqual(
    PROVENANCE_DELTAS.map((delta) => delta.id),
    ['D1', 'D2', 'D3', 'D4'],
  );
  for (const resource of ['projects', 'tasks']) {
    const document = documentFor(resource);
    const errors = validateDocument(document, defFor(resource, 'response'));
    assert.deepEqual(errors, PROVENANCE_DELTAS.map((delta) => delta.error));
    assert.deepEqual(unacknowledged(errors), []);
  }
});

test('no field of the emitted provenance claims an OMS source or an authorized session', () => {
  const document = documentFor('projects');
  const { provenance: emitted } = document;
  assert.notEqual(emitted.source, CONTRACT.$defs.provenance.properties.source.const);
  assert.ok(!CONTRACT.$defs.provenance.properties.mode.enum.includes(emitted.mode));
  assert.ok(!CONTRACT.$defs.provenance.properties.authorization.enum.includes(emitted.authorization));
  assert.equal(emitted.source, 'synthetic:fixture');
  assert.equal(emitted.read_only, true);
  assert.equal(emitted.scope.label, SYNTHETIC_SCOPE_LABEL);
  assert.equal(emitted.scope.workspace_id, SYNTHETIC_WORKSPACE_ID);
  assert.equal(emitted.mode, 'synthetic');
  assert.equal(emitted.authorization, 'none');
  assert.equal(emitted.observed_at, null);
  assert.equal(createProvenance().mode, 'synthetic');
});

test('response documents carry exactly the contract envelope', () => {
  const required = CONTRACT.$defs.projectsResponse.required;
  for (const resource of ['projects', 'tasks']) {
    const document = documentFor(resource);
    assert.deepEqual(Object.keys(document).sort(), [...required].sort());
    assert.equal(document.contract_version, 'portal.v1');
    assert.equal(document.resource, resource);
    assert.equal(document.provenance.contract_version, 'portal.v1');
    assert.deepEqual(Object.keys(document.pagination).sort(), [...CONTRACT.$defs.pagination.required].sort());
    assert.deepEqual(Object.keys(document.counts).sort(), [...CONTRACT.$defs.counts.required].sort());
  }
});

test('projected rows use the contract vocabulary and keep every nullable field explicit', () => {
  const project = documentFor('projects').items[0];
  assert.deepEqual(Object.keys(project).sort(), [...CONTRACT.$defs.project.required].sort());
  assert.equal(project.portfolio_id, null);
  assert.equal(project.owner_principal_id, null);
  assert.equal(project.target_date, null);

  const task = documentFor('tasks').items[0];
  assert.deepEqual(Object.keys(task).sort(), [...CONTRACT.$defs.task.required].sort());
  assert.equal(task.owner_id, null);
  assert.ok(CONTRACT.$defs.task.properties.work_type.enum.includes(task.work_type));
});

test('the fixture is the only data source and it stays fictional', () => {
  for (const resource of ['projects', 'tasks']) {
    for (const row of documentFor(resource).items) {
      assert.equal(row.workspace_id, SYNTHETIC_WORKSPACE_ID);
    }
  }
  // `observed_at` is null on purpose: synthetic rows were never observed.
  assert.equal(provenance.observed_at, null);
  assert.equal(documentFor('projects').counts.basis, 'unavailable');
});
