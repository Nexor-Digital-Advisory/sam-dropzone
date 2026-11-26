// PV1-UI-05 regression: work items keep the contract's work type and placement.
// The list must be filterable by work type, keep a standalone item visible, and never
// claim a project link the fixture does not carry.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { filterTasks, taskPlacement, workTypeLabel } from "../src/model.mjs";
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

test("PV1-UI-05: work types are shown as readable labels", () => {
  assert.equal(workTypeLabel("in_progress"), "In progress");
  assert.equal(workTypeLabel("research"), "Research");
  assert.equal(workTypeLabel(null), "");
  assert.equal(workTypeLabel("  "), "");
});
