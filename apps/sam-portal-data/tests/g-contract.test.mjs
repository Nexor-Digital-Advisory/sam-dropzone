import test from "node:test";
import assert from "node:assert/strict";

import { loadPinnedFixtures } from "../src/fixtures.mjs";
import { requireEnvelope } from "../src/envelope.mjs";
import { IDS } from "./support/synthetic.mjs";

const fixtures = await loadPinnedFixtures();
const invalidDocument = (error) => error.code === "invalid_document";

test("the pinned portal.v1 pair verifies against its declared digests", () => {
  assert.equal(fixtures.pin.contract, "portal.v1");
  assert.equal(fixtures.pin.commit, "f1bc37e7b259f5f5e7337d0ac8e921018bf0e547");
  assert.equal(fixtures.verified, true);
  assert.equal(fixtures.digests.length, 2);
  for (const entry of fixtures.digests) {
    assert.equal(entry.ok, true, `${entry.file} digest`);
    assert.match(entry.actual, /^[0-9a-f]{64}$/);
  }
});

test("the pinned envelopes satisfy the portal.v1 shape", () => {
  const projects = requireEnvelope(fixtures.projects, "projects");
  assert.equal(projects.workspaceId, IDS.WS1);
  assert.equal(projects.complete, true);
  assert.equal(projects.document.items.length, 2);

  const tasks = requireEnvelope(fixtures.tasks, "tasks");
  assert.equal(tasks.workspaceId, IDS.WS1);
  assert.equal(tasks.complete, true);
  assert.equal(tasks.document.items.length, 2);
});

test("a mutated envelope is rejected instead of projected", () => {
  const clone = () => structuredClone(fixtures.projects);

  const version = clone();
  version.document.contract_version = "portal.v2";
  assert.throws(() => requireEnvelope(version, "projects"), invalidDocument);

  const counts = clone();
  counts.document.counts.total = 3;
  assert.throws(() => requireEnvelope(counts, "projects"), invalidDocument);

  const observed = clone();
  observed.document.provenance.observed_at = null;
  assert.throws(() => requireEnvelope(observed, "projects"), invalidDocument, "a synthetic fixture cannot claim an observation");

  const scope = clone();
  scope.document.items[0].workspace_id = IDS.WS2;
  assert.throws(() => requireEnvelope(scope, "projects"), invalidDocument);

  const extra = clone();
  extra.document.items[0].owner_email = "someone@example.test";
  assert.throws(() => requireEnvelope(extra, "projects"), invalidDocument);

  const pagination = clone();
  pagination.document.pagination.returned = 1;
  assert.throws(() => requireEnvelope(pagination, "projects"), invalidDocument);

  const tasks = structuredClone(fixtures.tasks);
  tasks.document.items[0].description = "smuggled";
  assert.throws(() => requireEnvelope(tasks, "tasks"), invalidDocument, "portal.v1 carries no task description");

  const wrongResource = clone();
  assert.throws(() => requireEnvelope(wrongResource, "tasks"), invalidDocument);
});
