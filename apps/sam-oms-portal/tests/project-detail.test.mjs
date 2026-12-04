// PV1-UI-04 follow-up: project filters, View all and the project detail dialog.
// These checks use the pinned fixture bytes only; no OMS call is made.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { filterProjects } from "../src/projects.mjs";
import { normalizeContractFixtures } from "../src/contract-fixtures.mjs";

const base = new URL("../data/contract-v1/", import.meta.url);
const readJson = async (name) => JSON.parse(await readFile(new URL(name, base), "utf8"));
const pin = await readJson("pin.json");
const projects = await readJson("projects.response.json");
const tasks = await readJson("tasks.response.json");
const model = normalizeContractFixtures({ pin, projects, tasks });

test("project filters combine search, status and priority without inventing rows", () => {
  assert.equal(filterProjects(model.projects).length, 2);
  assert.deepEqual(filterProjects(model.projects, { status: "blocked" }).map((row) => row.code), ["PRJ-DEMO-B"]);
  assert.equal(filterProjects(model.projects, { priority: "high" })[0].code, "PRJ-DEMO-A");
  assert.equal(filterProjects(model.projects, { query: "fictional portal" }).length, 1);
  assert.equal(filterProjects(model.projects, { query: "no such project" }).length, 0);
  assert.equal(filterProjects(model.projects, { status: "completed" }).length, 0, "an absent status is empty, not fabricated");
});

test("a filtered project list keeps the complete-page count basis", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(html, /<dialog id="project-dialog" aria-labelledby="project-dialog-title"/);
  assert.match(html, /id="project-detail"/);
  assert.match(app, /View all projects/);
  assert.match(app, /Basis: \$\{projectBasis === "scoped_rows"/);
  assert.match(app, /scoped_rows · complete fixture page/);
  assert.match(app, /Not included in the portal\.v1 project document/);
  assert.match(app, /projectDialogReturnFocus/);
});

test("project detail stays keyboard reachable and closes back to the trigger", async () => {
  const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(app, /#project-dialog"\)\.showModal\(\)/);
  assert.match(app, /title\.focus\(\)/);
  assert.match(app, /projectDialogReturnFocus\?\.isConnected/);
  assert.doesNotMatch(app, /#project-dialog[\s\S]{0,200}aria-hidden="true"/);
});

test("the contract sample exposes no project phase, health or planned progress", async () => {
  const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(app, /Health, planned progress and portfolio detail are not part of the portal\.v1 project document/);
  assert.doesNotMatch(app, /phase: row\.phase/, "the fixture mapper must not invent a phase");
});
