// PV1-SVC-01 regression: SVC mock responses come from the shared portal.v1 bundle.
// These checks fail if a fixture byte drifts from the bundle, if a mock starts claiming real
// provenance, or if the loader hands a caller mutable access to the cached document.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLE_KIND, DEFAULT_CONTRACT_DIR, loadMockResponses, readMockResponse, readMockVariant,
} from "./mock-responses.mjs";

const RESOURCES = ["projects", "tasks", "settings", "supervision", "usage"];

async function withContractCopy(run) {
  const directory = await mkdtemp(join(tmpdir(), "portal-mock-"));
  try {
    await cp(DEFAULT_CONTRACT_DIR, directory, { recursive: true });
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function editBundle(directory, edit) {
  const path = join(directory, "mock-responses.v1.json");
  const bundle = JSON.parse(await readFile(path, "utf8"));
  edit(bundle);
  await writeFile(path, JSON.stringify(bundle, null, 2) + "\n");
  return bundle;
}

// Point a temp bundle entry at the fixture bytes on disk so only the content can fail review.
async function repin(directory, resource) {
  const bytes = await readFile(join(directory, `fixtures/synthetic/${resource}.response.json`));
  await editBundle(directory, (bundle) => {
    bundle.resources[resource].bytes = bytes.length;
    bundle.resources[resource].sha256 = createHash("sha256").update(bytes).digest("hex");
  });
}

test("PV1-SVC-01: the bundle serves every synthetic read response", async () => {
  const bundle = await loadMockResponses();
  assert.equal(BUNDLE_KIND, "portal_v1_mock_responses");
  assert.equal(bundle.contractVersion, "portal.v1");
  assert.deepEqual(Object.keys(bundle.resources).sort(), [...RESOURCES].sort());

  assert.equal(bundle.provenance.source, "synthetic:fixture");
  assert.equal(bundle.provenance.mode, "synthetic");
  assert.equal(bundle.provenance.authorization, "none");
  assert.equal(bundle.provenance.observed_at, null);
  assert.equal(bundle.provenance.read_only, true);

  for (const resource of RESOURCES) {
    const entry = bundle.resources[resource];
    assert.match(entry.path, /^fixtures\/synthetic\/.+\.response\.json$/);
    assert.equal(entry.document.resource, resource);
    assert.equal(entry.document.contract_version, "portal.v1");
    assert.deepEqual(entry.document.provenance, bundle.provenance);
    assert.doesNotMatch(JSON.stringify(entry.document.provenance), /postgresql:oms/);
  }
});

test("PV1-SVC-01: readMockResponse returns one verified, independent document", async () => {
  const settings = await readMockResponse("settings");
  assert.equal(settings.resource, "settings");
  assert.match(settings.generated_at, /^\d{4}-\d{2}-\d{2}T/);

  const tools = settings.tools;
  settings.provenance.source = "postgresql:oms";
  delete settings.tools;
  const again = await readMockResponse("settings");
  assert.equal(again.provenance.source, "synthetic:fixture");
  assert.deepEqual(again.tools, tools);

  const supervision = await readMockResponse("supervision");
  assert.ok(Array.isArray(supervision.items));
  const usage = await readMockResponse("usage");
  assert.ok(Array.isArray(usage.observations));

  await assert.rejects(readMockResponse("snapshot"), /Unknown mock resource/);
});

test("DATA-FIX-01 D4: the variant serves an unavailable total without inventing one", async () => {
  const bundle = await loadMockResponses();
  assert.deepEqual(Object.keys(bundle.variants), ["projects-unavailable-total"]);
  const entry = bundle.variants["projects-unavailable-total"];
  assert.equal(entry.resource, "projects");
  assert.deepEqual(entry.document.counts, { total: null, basis: "unavailable" });

  const document = await readMockVariant("projects-unavailable-total");
  document.counts = { total: 2, basis: "scoped_rows" };
  const again = await readMockVariant("projects-unavailable-total");
  assert.deepEqual(again.counts, { total: null, basis: "unavailable" });
  await assert.rejects(readMockVariant("unknown"), /Unknown mock variant/);
});

test("PV1-SVC-01: a fixture edited after the bundle was pinned is rejected", async () => {
  await withContractCopy(async (directory) => {
    const path = join(directory, "fixtures/synthetic/usage.response.json");
    await writeFile(path, (await readFile(path, "utf8")).replace("Synthetic", "Synthetic "));
    await assert.rejects(loadMockResponses({ contractDir: directory }), /bundle (size|hash)/);
  });
});

test("PV1-SVC-01: a mock that claims real provenance is rejected even when repinned", async () => {
  await withContractCopy(async (directory) => {
    const path = join(directory, "fixtures/synthetic/supervision.response.json");
    const file = JSON.parse(await readFile(path, "utf8"));
    file.document.provenance = {
      ...file.document.provenance,
      source: "postgresql:oms",
      mode: "snapshot",
      authorization: "trusted_operator_projection",
      observed_at: "2026-11-26T08:59:00Z",
    };
    await writeFile(path, JSON.stringify(file, null, 2) + "\n");
    await repin(directory, "supervision");
    await assert.rejects(loadMockResponses({ contractDir: directory }), /not a synthetic fixture source/);
  });
});

test("PV1-SVC-01: entries cannot point outside the contract directory", async () => {
  await withContractCopy(async (directory) => {
    await editBundle(directory, (bundle) => {
      bundle.resources.projects.path = "../../../tests/portal-api/fixtures/synthetic/escape.response.json";
    });
    await assert.rejects(loadMockResponses({ contractDir: directory }), /escapes the contract directory/);
  });
});
