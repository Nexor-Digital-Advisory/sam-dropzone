/**
 * Verification for BE-P2-01..10.
 *
 *   node --test docs/FB-BE-CAM01/phase-2/verify-phase2.test.mjs
 *
 * These are integrity tests over the trace artifact, not product tests. They
 * prove: the 224 AC were all extracted, none invented, none dropped, every AC
 * maps to a surface/unit/gap/owner, and the committed matrix is reproducible.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { build } from './build-matrix.mjs';
import { SURFACES, UNIT_BY_HU } from './mapping.mjs';

const HERE = import.meta.dirname;
const corpus = JSON.parse(readFileSync(path.join(HERE, 'acs-corpus.json'), 'utf8'));
const committed = JSON.parse(readFileSync(path.join(HERE, 'trace-matrix.json'), 'utf8'));

/** Counts transcribed from DEL-065 §2 master register, read 2026-12-06. */
const REGISTER = {
  'DEL-046': ['HU-03-01', 11],
  'DEL-047': ['HU-03-02', 10],
  'DEL-048': ['HU-03-03', 10],
  'DEL-049': ['HU-03-04', 11],
  'DEL-050': ['HU-03-05', 12],
  'DEL-051': ['HU-03-06', 11],
  'DEL-052': ['HU-04-03', 13],
  'DEL-053': ['HU-05-02', 12],
  'DEL-054': ['HU-05-03', 14],
  'DEL-055': ['HU-08-01', 12],
  'DEL-056': ['HU-08-02', 11],
  'DEL-057': ['HU-08-03', 13],
  'DEL-058': ['HU-08-04', 12],
  'DEL-059': ['HU-08-05', 13],
  'DEL-060': ['HU-09-01', 11],
  'DEL-061': ['HU-09-02', 12],
  'DEL-062': ['HU-09-03', 12],
  'DEL-063': ['HU-09-04', 12],
  'DEL-064': ['HU-10-01', 12],
};

test('19 specs, 224 AC, unique identifiers, counts equal the DEL-065 register', () => {
  assert.equal(corpus.specs.length, 19);
  assert.equal(corpus.acs.length, 224);
  assert.equal(new Set(corpus.acs.map((a) => a.id)).size, 224);

  for (const [spec, [hu, count]] of Object.entries(REGISTER)) {
    const rows = corpus.acs.filter((a) => a.spec === spec);
    assert.equal(rows.length, count, `${spec} expected ${count} AC`);
    assert.equal(new Set(rows.map((a) => a.hu)).size, 1, `${spec} must map to one HU`);
    assert.equal(rows[0].hu, hu, `${spec} HU mismatch`);
    assert.equal(corpus.specs.find((s) => s.spec === spec).acs, count);
  }

  assert.equal(Object.values(REGISTER).reduce((n, [, c]) => n + c, 0), 224);
});

test('epic totals match the proposed-AC baseline 65/39/61/47/12', () => {
  const count = (prefix) => corpus.acs.filter((a) => a.hu.startsWith(prefix)).length;
  assert.equal(count('HU-03'), 65);
  assert.equal(count('HU-04'), 13);
  assert.equal(count('HU-05'), 26);
  assert.equal(count('HU-08'), 61);
  assert.equal(count('HU-09'), 47);
  assert.equal(count('HU-10'), 12);
});

test('every AC is mapped to a unit, surface, gap, owner and testability', () => {
  for (const row of committed.rows) {
    assert.equal(row.id, corpus.acs.find((a) => a.id === row.id)?.id, `${row.id} not in corpus`);
    assert.ok(row.unit, `${row.id} unit`);
    assert.ok(row.surface, `${row.id} surface`);
    assert.match(row.gap, /^G-\d{2}/, `${row.id} gap id`);
    assert.ok(row.owner && row.module && row.reuse && row.dependency, `${row.id} fields`);
    assert.ok(['DIRECT', 'CONDITIONAL', 'BLOCKED'].includes(row.testability), `${row.id} testability`);
    assert.ok(
      ['POSITIVE', 'AUTHZ', 'UNAVAILABLE', 'EMPTY_CONFIRMED', 'UNKNOWN', 'HISTORICAL', 'COVERAGE', 'RELATION', 'PROVENANCE', 'READ_ONLY'].includes(
        row.class,
      ),
      `${row.id} class`,
    );
  }
});

test('all 19 HU and the nine analytical units are covered; BE-P2-10 is the matrix itself', () => {
  const hus = new Set(committed.rows.map((r) => r.hu));
  assert.deepEqual([...hus].sort(), Object.keys(SURFACES).sort());
  assert.equal(hus.size, 19);

  const units = new Set(committed.rows.map((r) => r.unit));
  for (let i = 1; i <= 9; i += 1) assert.ok(units.has(`BE-P2-0${i}`), `BE-P2-0${i} has no AC`);
  assert.equal(units.size, 9);
  for (const hu of Object.keys(SURFACES)) assert.ok(UNIT_BY_HU[hu], `${hu} has no unit`);
});

test('no AC is mapped twice and none is invented by the generator', () => {
  const ids = committed.rows.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), corpus.acs.map((a) => a.id).sort());
});

test('committed artifact is reproducible from corpus + mapping', () => {
  assert.deepEqual(build(), committed);
});

test('honesty guard: no AC is scored DIRECT against the reference SHA', () => {
  // WP01 exposes only GET /v1/{projects,tasks} collections with synthetic
  // doubles. There is no detail route, no catalog, no blocker/evidence/
  // recovery surface, so no proposed AC can be demonstrated end-to-end today.
  const direct = committed.rows.filter((r) => r.testability === 'DIRECT');
  assert.deepEqual(direct, []);
  assert.equal(committed.summary.by_testability.BLOCKED, 197);
  assert.equal(committed.summary.by_testability.CONDITIONAL, 27);
});
