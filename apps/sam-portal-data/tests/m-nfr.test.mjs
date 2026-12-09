import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { loadPinnedFixtures } from "../src/fixtures.mjs";
import { createBlockerReader } from "../src/blockers.mjs";
import { createProjectReader } from "../src/projects.mjs";
import { IDS, NOW, accessFor, blockerRows, principalFor } from "./support/synthetic.mjs";

// Block C ratified these measurement boundaries: 1,000 synthetic blockers, list with 3
// work links per blocker, 5 concurrent sessions, 10 warmups and 100 measured requests,
// p95 <= 2 s for the first permitted result. This host is not the pinned environment, so
// a pass here is a measurement, not a certification.
const WARMUPS = 10;
const MEASURED = 100;
const BUDGET_MS = 2000;

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

function syntheticBlockers(count) {
  const clean = blockerRows().filter((row) => row.work_item_id === IDS.TASK_A || row.work_item_id === IDS.TASK_B);
  return Array.from({ length: count }, (_, index) => ({
    ...clean[index % clean.length],
    id: `90000000-0000-4000-8000-${String(0x1000000 + index).padStart(12, "0")}`,
  }));
}

const fixtures = await loadPinnedFixtures();
const access = accessFor();
const principal = principalFor();
const workItems = [...fixtures.tasks.document.items];

function blockerReader(blockers) {
  return createBlockerReader({
    blockers, workItems, projects: fixtures.projects.document.items,
    relations: [
      { source_work_item_id: IDS.TASK_A, target_work_item_id: IDS.TASK_B, relation_type: "blocks" },
      { source_work_item_id: IDS.TASK_A, target_work_item_id: IDS.PROJECT_A, relation_type: "depends_on" },
      { source_work_item_id: IDS.TASK_B, target_work_item_id: IDS.TASK_A, relation_type: "blocks" },
    ],
    actions: [], principals: [], access, workspaceId: IDS.WS1, now: () => NOW,
  });
}

test("1,000 blockers: first permitted list page meets the Block C p95 boundary on this host", () => {
  const reader = blockerReader(syntheticBlockers(1000));
  for (let index = 0; index < WARMUPS; index += 1) reader.list(principal, { limit: 25 });

  const samples = [];
  for (let index = 0; index < MEASURED; index += 1) {
    const started = performance.now();
    const page = reader.list(principal, { limit: 25 });
    samples.push(performance.now() - started);
    assert.equal(page.items.length, 25);
    assert.equal(page.counts.total, 1000);
  }
  const p50 = percentile(samples, 0.5);
  const p95 = percentile(samples, 0.95);
  const max = Math.max(...samples);
  console.log(`# NFR Block C list p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms n=${MEASURED} budget=${BUDGET_MS}ms`);
  assert.ok(p95 < BUDGET_MS, `p95 ${p95.toFixed(1)}ms exceeds the ${BUDGET_MS}ms boundary`);
});

test("20,000 project rows: scoped list with filters stays inside the same boundary", () => {
  const items = Array.from({ length: 20_000 }, (_, index) => ({
    ...fixtures.projects.document.items[index % fixtures.projects.document.items.length],
    id: `90000000-0000-4000-8000-${String(0x2000000 + index).padStart(12, "0")}`,
    code: `PRJ-SYNTH-${index}`,
    updated_at: `2026-11-${String((index % 28) + 1).padStart(2, "0")}T08:00:00Z`,
  }));
  const reader = createProjectReader({
    envelope: {
      ...fixtures.projects,
      document: {
        ...fixtures.projects.document,
        items,
        counts: { total: items.length, basis: "scoped_rows" },
        pagination: { ...fixtures.projects.document.pagination, returned: items.length, has_more: false, next_cursor: null },
      },
    },
    access, now: () => NOW,
  });
  for (let index = 0; index < 5; index += 1) reader.list(principal, { limit: 50 });
  const samples = [];
  for (let index = 0; index < 20; index += 1) {
    const started = performance.now();
    const page = reader.list(principal, { status: "active", limit: 50 });
    samples.push(performance.now() - started);
    assert.equal(page.items.length, 50);
  }
  const p95 = percentile(samples, 0.95);
  console.log(`# NFR project list p95=${p95.toFixed(1)}ms n=20 rows=20000 budget=${BUDGET_MS}ms`);
  assert.ok(p95 < BUDGET_MS);
});
