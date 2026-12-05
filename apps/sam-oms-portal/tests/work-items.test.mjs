// PV1-UI-05 regression: work items keep the contract's work type and placement.
// The list must be filterable by work type, keep a standalone item visible, and never
// claim a project link the fixture does not carry.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { filterTasks, changeFeed, taskPlacement, workTypeLabel } from "../src/model.mjs";
import { normalizeContractFixtures } from "../src/contract-fixtures.mjs";

const base = new URL("../data/contract-v1/", import.meta.url);
const readJson = async (name) => JSON.parse(await readFile(new URL(name, base), "utf8"));
const pin = await readJson("pin.json");
const model = normalizeContractFixtures({
  pin,
  projects: await readJson("projects.response.json"),
  tasks: await readJson("tasks.response.json"),
});

test("PV1-UI-05: the work-type filter narrows the contract rows without losing the standalone item", () => {
  assert.equal(filterTasks(model).length, 2);
  assert.deepEqual(filterTasks(model, { workType: "research" }).map((task) => task.code), ["TSK-STANDALONE"]);
  assert.deepEqual(filterTasks(model, { workType: "task" }).map((task) => task.projectId), [model.projects[0].id]);
  assert.equal(filterTasks(model, { workType: "epic" }).length, 0);
  assert.equal(filterTasks(model, { workType: "research", priority: "normal" }).length, 1);
  assert.equal(filterTasks(model, { workType: "research", status: "in_progress" }).length, 0);
});

test("PV1-UI-05: placement never invents a project link", () => {
  const linked = model.tasks.find((task) => task.projectId);
  const standalone = model.tasks.find((task) => task.code === "TSK-STANDALONE");
  assert.equal(taskPlacement(model, linked), model.projects[0].name);
  assert.equal(taskPlacement(model, standalone, { contractSample: true }), "Standalone work item · TSK-STANDALONE");
  assert.equal(taskPlacement(model, standalone), "No linked project");
  assert.equal(taskPlacement(model, { projectId: "missing" }), "Project not included (missing)");
});

test("PV1-UI-05: a field the contract omits is not searchable as text", () => {
  assert.equal(model.tasks.every((task) => task.description === null), true);
  for (const query of ["null", "undefined"]) assert.equal(filterTasks(model, { query }).length, 0);
  assert.equal(filterTasks(model, { query: "description" }).length, 0);
  assert.deepEqual(filterTasks(model, { query: model.tasks[0].title }).map((task) => task.id), [model.tasks[0].id]);
});

test("PV1-UI-05: an empty change feed gets an empty state instead of a blank panel", async () => {
  assert.deepEqual(changeFeed(model), []);
  const ordered = [{ occurredAt: "2026-01-02T09:00:00Z" }, { occurredAt: "2026-01-05T09:00:00Z" }, { occurredAt: "2026-01-01T09:00:00Z" }];
  assert.deepEqual(changeFeed({ changes: ordered }, 2).map((row) => row.occurredAt), ["2026-01-05T09:00:00Z", "2026-01-02T09:00:00Z"]);
  const source = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(source, /recentChanges\.length[\s\S]{0,200}emptyState\(/);
});

test("PV1-UI-05: work types are shown as readable labels", () => {
  assert.equal(workTypeLabel("in_progress"), "In progress");
  assert.equal(workTypeLabel("research"), "Research");
  assert.equal(workTypeLabel(null), "");
  assert.equal(workTypeLabel("  "), "");
});
