// PV1-UI-05: work-items table, five-row continuation, work type and honest contract gaps.
// Fixtures only; no OMS call, no write.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pageWorkItems, isOverdue, ownerText, WORK_ITEM_PAGE_SIZE } from "../src/work-items.mjs";
import { normalizeContractFixtures } from "../src/contract-fixtures.mjs";
import { filterTasks, STATUS, taskPlacement, workTypeLabel } from "../src/model.mjs";

const base = new URL("../data/contract-v1/", import.meta.url);
const readJson = async (name) => JSON.parse(await readFile(new URL(name, base), "utf8"));
const pin = await readJson("pin.json");
const projects = await readJson("projects.response.json");
const tasks = await readJson("tasks.response.json");
const model = normalizeContractFixtures({ pin, projects, tasks });
const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

test("the table declares exactly the seven requested columns", () => {
  assert.match(app, /\["Work item", "Project", "Status", "Priority", "Owner", "Target", "Updated"\]/);
  assert.match(app, /cell\.scope = "col"/);
  assert.match(app, /el\("caption", "sr-only"/);
  assert.match(app, /"table-scroll"/, "the table scrolls inside its own component");
});

test("the first page holds five rows and continuation is deliberate", () => {
  assert.equal(WORK_ITEM_PAGE_SIZE, 5);
  const rows = Array.from({ length: 7 }, (_, index) => ({ id: String(index) }));
  const first = pageWorkItems(rows);
  assert.equal(first.rows.length, 5);
  assert.equal(first.remaining, 2);
  const second = pageWorkItems(rows, 10);
  assert.equal(second.rows.length, 7);
  assert.equal(second.remaining, 0);
  assert.equal(pageWorkItems([], 5).remaining, 0);
  assert.match(app, /Show 5 more/);
  assert.match(app, /End of this fixture page\./);
});

test("blocked work stays discoverable and project context is preserved", () => {
  const blocked = filterTasks(model, { status: "blocked" });
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].title, "Fictional standalone research item");
  const projectId = model.tasks[0].projectId;
  const scoped = filterTasks(model, { projectId });
  assert.equal(scoped.length, 1);
  assert.ok(scoped.every((task) => task.projectId === projectId));
  assert.match(app, /Project filter:/);
  assert.match(app, /context preserved/);
});

test("status tabs and overdue state are labelled in text, not colour alone", () => {
  for (const status of ["in_progress", "blocked", "done", "cancelled", "archived"]) {
    assert.ok(STATUS[status]?.label, `${status} needs an English label`);
  }
  assert.equal(isOverdue("2026-01-01T00:00:00Z", Date.parse("2026-06-01T00:00:00Z")), true);
  assert.equal(isOverdue("2026-12-01T00:00:00Z", Date.parse("2026-06-01T00:00:00Z")), false);
  assert.equal(isOverdue(null), false);
  assert.match(app, /"Overdue"/);
  assert.match(app, /status-tab/);
  assert.match(app, /aria-pressed/);
});

test("unknown owner, phase, assignment, dependencies and evidence stay explicit", () => {
  assert.equal(ownerText(null), "Unknown — no owner recorded");
  assert.equal(ownerText("Fictional agent label"), "Fictional agent label");
  assert.match(app, /Not part of the portal\.v1 task document — unknown, not unassigned/);
  assert.match(app, /Dependencies are not part of the portal\.v1 task document; absence is unknown, not none\./);
  assert.match(app, /Evidence is not part of the portal\.v1 task document; absence is unknown, not none\./);
  assert.match(app, /No My tasks or My team scope is available from a fixture/);
});

test("the navigation names the Work items view and keeps the dialog keyboard path", () => {
  assert.match(html, /data-view="tasks"[\s\S]*?Work items</);
  assert.match(html, /href="#tasks">Work items</);
  assert.match(html, /<dialog id="task-dialog" aria-labelledby="task-dialog-title"/);
  assert.match(app, /dialog\.showModal\(\)/);
  assert.match(app, /title\.focus\(\)/);
});

test("the work-items view offers no write control", () => {
  const viewSource = app.slice(app.indexOf("function contractWorkItemsView"), app.indexOf("function agentsView"));
  assert.doesNotMatch(viewSource, /method:\s*"(POST|PUT|PATCH|DELETE)"/);
  assert.doesNotMatch(viewSource, /type="submit"|contenteditable/);
});

test("PV1-UI-05: the work-type filter narrows the contract rows without losing the standalone item", () => {
  assert.equal(filterTasks(model).length, 2);
  assert.deepEqual(filterTasks(model, { workType: "research" }).map((task) => task.code), ["TSK-STANDALONE"]);
  assert.deepEqual(filterTasks(model, { workType: "task" }).map((task) => task.projectId), [model.projects[0].id]);
  assert.equal(filterTasks(model, { workType: "epic" }).length, 0);
  assert.equal(filterTasks(model, { workType: "research", priority: "normal" }).length, 1);
  assert.equal(filterTasks(model, { workType: "research", status: "in_progress" }).length, 0);
  assert.match(app, /selectField\("Work type", "work-item-type"/);
});

test("PV1-UI-05: placement never invents a project link", () => {
  const linked = model.tasks.find((task) => task.projectId);
  const standalone = model.tasks.find((task) => task.code === "TSK-STANDALONE");
  assert.equal(taskPlacement(model, linked), model.projects[0].name);
  assert.equal(taskPlacement(model, standalone, { contractSample: true }), "Standalone work item · TSK-STANDALONE");
  assert.equal(taskPlacement(model, standalone), "No linked project");
  assert.equal(taskPlacement(model, { projectId: "missing" }), "Project not included (missing)");
  assert.match(app, /taskPlacement\(snapshot, task, \{ contractSample: true \}\)/);
});

test("R-UI-04: Clear filters keeps the project scope and All projects clears URL and scope", () => {
  assert.match(app, /function clearTaskFilters\(filters\) \{\n  return \{ \.\.\.filters, query: "", status: "all", priority: "all", workType: "all" \};/);
  assert.equal((app.match(/taskFilters = clearTaskFilters\(taskFilters\)/g) ?? []).length, 2, "both task views keep the project when clearing filters");
  assert.match(app, /function syncProjectScope\(projectId\)/);
  assert.match(app, /projectId === "all" \? "#tasks" : `#tasks\?project=\$\{encodeURIComponent\(projectId\)\}`/);
  assert.match(app, /history\.replaceState\(null, "", hash\)/);
  assert.match(app, /select\.value = keepsProject \? projectId : "all"/);
  assert.match(app, /selectField\("Project", "work-item-project", projectOptions\(\), taskFilters\.projectId, \(value\) => \{ taskFilters\.projectId = value; syncProjectScope\(value\); workItemsVisible = 5; update\(\); \}\)/);
});

test("PV1-UI-05: work types are shown as readable labels", () => {
  assert.equal(workTypeLabel("in_progress"), "In progress");
  assert.equal(workTypeLabel("research"), "Research");
  assert.equal(workTypeLabel(null), "");
  assert.equal(workTypeLabel("  "), "");
  assert.match(app, /workTypeLabel\(task\.workType\)/);
});
