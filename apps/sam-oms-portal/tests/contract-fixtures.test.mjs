// PV1-UI-04 regression: the projects and work-item views read the pinned portal.v1 fixtures.
// These checks fail if the fixture bytes drift from the recorded pin, if the envelope stops
// declaring a read-only portal.v1 projection, or if sample data is presented as accepted.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createContractFixtureAdapter, normalizeContractFixtures, provenanceSummary } from "../src/contract-fixtures.mjs";
import { portalSummary, projectSummary } from "../src/model.mjs";

const base = new URL("../data/contract-v1/", import.meta.url);
const readFileBuffer = (name) => readFile(new URL(name, base));
const readJson = async (name) => JSON.parse(await readFileBuffer(name));
const pin = await readJson("pin.json");
const projects = await readJson("projects.response.json");
const tasks = await readJson("tasks.response.json");

test("PV1-UI-04: the DATA candidate is pinned by commit, not by a moving branch", async () => {
  assert.match(pin.commit, /^[0-9a-f]{40}$/);
  assert.equal(pin.contract, "portal.v1");
  assert.equal(pin.branch, "sam/freebuff/data/pv1-oms-008-note");
  assert.match(pin.commit, /^d5492fdef2ab563595fcfac0aea4eefdb22486c0$/);
  assert.equal(pin.schema_sha256, "00ab8d0a7311becc9df20a207d11b7fa20ef50778d08d7923c6060760861a9ea");
  assert.equal(pin.validator_sha256, "07c61ac065c4255e238c3e42a400e2203e16f149b14b99765437369af1659f4f");
  assert.equal(pin.ledger_sha256, "e4d2bdcf816c6381da05559dcb93502668876d13e35a4dbefacf8096a278c344");
  assert.match(pin.status, /provisional/);

  for (const [name, sha256] of Object.entries(pin.fixtures)) {
    const actual = createHash("sha256").update(await readFileBuffer(name)).digest("hex");
    assert.equal(actual, sha256, `${name} no longer matches the pinned fixture bytes`);
  }

  const historical = pin.history.find((entry) => entry.commit === "f1bc37e7b259f5f5e7337d0ac8e921018bf0e547");
  assert.ok(historical, "the earlier pinned fixture hashes stay recorded");
  assert.equal(historical.fixtures["projects.response.json"], "748eb94636c93fa878f12081843d65797918468e502ba3a84d59c2cdf9561b12");
});

test("PV1-UI-06: pin.schema_sha256 is the contract bytes at the pinned commit", async (t) => {
  // The same commit also records the validator and ledger bytes; a repin must move all three together.
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const git = promisify(execFile);
  const commitPresent = await git("git", ["rev-parse", "--verify", `${pin.commit}^{commit}`], { cwd: repoRoot })
    .then(() => true, () => false);
  if (!commitPresent) {
    t.skip(`pinned commit ${pin.commit} is absent from this clone; fetch origin/${pin.branch} to compare the schema hash`);
    return;
  }

  const recorded = [
    ["schema", pin.schema, pin.schema_sha256],
    ["validator", pin.validator, pin.validator_sha256],
    ["ledger", pin.ledger, pin.ledger_sha256],
  ];
  for (const [label, path, expected] of recorded) {
    const { stdout: bytes } = await git("git", ["show", `${pin.commit}:${path}`], {
      cwd: repoRoot,
      encoding: "buffer",
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      expected,
      `pin.${label}_sha256 does not match ${path} at ${pin.commit}`,
    );
  }
});

test("PV1-UI-04: fixtures are complete, read-only portal.v1 sample responses", () => {
  const model = normalizeContractFixtures({ pin, projects, tasks });
  assert.equal(model.meta.mode, "contract-fixture");
  assert.equal(model.meta.acceptedProduction, false);
  assert.equal(model.meta.readOnly, true);
  assert.equal(model.meta.contract.commit, pin.commit);
  assert.deepEqual(model.meta.counts, { projects: 2, tasks: 2 });

  assert.deepEqual(model.meta.provenance, {
    source: "synthetic:fixture",
    mode: "synthetic",
    authorization: "none",
    observedAt: null,
    scopeLabel: "Synthetic fixture scope; no real workspace or session",
    workspaceId: "90000000-0000-4000-8000-000000000010",
    readOnly: true,
  });

  for (const document of [projects.document, tasks.document]) {
    assert.equal(document.contract_version, "portal.v1");
    assert.equal(document.provenance.read_only, true);
    assert.equal(document.provenance.source, "synthetic:fixture");
    assert.equal(document.provenance.mode, "synthetic");
    assert.equal(document.provenance.authorization, "none");
    assert.equal(document.provenance.observed_at, null);
    assert.equal(document.counts.total, document.items.length);
    assert.equal(document.pagination.has_more, false);
  }

  const rejects = (edit) => assert.throws(() => normalizeContractFixtures({ pin, projects: edit(projects), tasks }));
  rejects((file) => ({ ...file, document: { ...file.document, contract_version: "portal.v2" } }));
  rejects((file) => ({ ...file, document: { ...file.document, provenance: { ...file.document.provenance, read_only: false } } }));
  rejects((file) => ({ ...file, document: { ...file.document, counts: { ...file.document.counts, total: 3 } } }));
  rejects((file) => ({
    ...file,
    document: { ...file.document, pagination: { ...file.document.pagination, has_more: true } },
  }));
  rejects((file) => ({ ...file, document: { ...file.document, provenance: { ...file.document.provenance, mode: "snapshot" } } }));
  rejects((file) => ({ ...file, document: { ...file.document, provenance: { ...file.document.provenance, authorization: "trusted_operator_projection" } } }));
  rejects((file) => ({ ...file, document: { ...file.document, provenance: { ...file.document.provenance, observed_at: "2026-11-26T08:59:00Z" } } }));
  assert.throws(() => normalizeContractFixtures({ pin: { ...pin, commit: "main" }, projects, tasks }));
  assert.throws(() => normalizeContractFixtures({
    pin,
    projects,
    tasks: {
      ...tasks,
      document: {
        ...tasks.document,
        provenance: {
          ...tasks.document.provenance,
          source: "postgresql:oms",
          mode: "snapshot",
          authorization: "trusted_operator_projection",
          observed_at: "2026-11-26T08:59:00Z",
        },
      },
    },
  }), /different provenance/);
});

test("PV1-DATA-FIX-01: counts.total null is accepted only with basis unavailable", () => {
  const unavailable = (file) => ({
    ...file,
    document: { ...file.document, counts: { total: null, basis: "unavailable" } },
  });
  const model = normalizeContractFixtures({ pin, projects: unavailable(projects), tasks: unavailable(tasks) });
  assert.deepEqual(model.meta.counts, { projects: null, tasks: null });
  assert.deepEqual(model.meta.countBasis, { projects: "unavailable", tasks: "unavailable" });

  const rejects = (edit) => assert.throws(() => normalizeContractFixtures({ pin, projects: edit(projects), tasks }));
  rejects((file) => ({ ...file, document: { ...file.document, counts: { total: 2, basis: "unavailable" } } }));
  rejects((file) => ({ ...file, document: { ...file.document, counts: { total: null, basis: "scoped_rows" } } }));
  rejects((file) => ({ ...file, document: { ...file.document, counts: { total: null, basis: "scope_total" } } }));
  rejects((file) => ({ ...file, document: { ...file.document, counts: { total: null, basis: "unavailable" }, truncated: true } }));
});

test("PV1-DATA-FIX-01: an unavailable total is never rendered as a number", async () => {
  const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(app, /basis unavailable/);
  assert.match(app, /countBasis\.(projects|tasks)/);
  assert.match(app, /snapshot\.meta\.counts\.tasks \?\? "total unavailable"/);
  assert.doesNotMatch(app, /\$\{snapshot\.meta\.counts\.projects\} projects and/);
});

test("PV1-DATA-FIX-01: preview labels come from the fixture provenance", async () => {
  const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(app, /provenanceSummary\(snapshot\.meta\.provenance\)/);
  assert.match(app, /info\.values/);
  assert.doesNotMatch(app, /"◈ Preview · contract sample"/);
  assert.doesNotMatch(app, /"DETAIL · CONTRACT SAMPLE/);
  assert.doesNotMatch(app, /"Contract sample · no OMS connection"/);

  const info = provenanceSummary(normalizeContractFixtures({ pin, projects, tasks }).meta.provenance);
  assert.equal(info.synthetic, true);
  assert.equal(info.badge, "Synthetic fixture");
  assert.equal(info.dataMode, "Synthetic · read only");
  assert.match(info.values, /synthetic:fixture/);
  assert.match(info.values, /mode synthetic/);
  assert.match(info.values, /authorization none/);
  assert.match(info.values, /observed_at none/);
  assert.doesNotMatch(info.values, /postgresql:oms/);
  assert.match(info.observation, /No observation time/);

  const declared = provenanceSummary({
    source: "postgresql:oms",
    mode: "snapshot",
    authorization: "trusted_operator_projection",
    observedAt: "2026-11-26T08:59:00Z",
  });
  assert.equal(declared.synthetic, false);
  assert.equal(declared.dataMode, "Snapshot · read only");
  assert.match(declared.values, /postgresql:oms/);
});

test("R-UI-03: an absent collection is unavailable and only an included collection can be zero", () => {
  const model = normalizeContractFixtures({ pin, projects, tasks });
  assert.deepEqual(model.meta.collections, {
    projects: "included", tasks: "included", agents: "not_included",
    approvals: "not_included", communications: "not_included", changes: "not_included",
  });
  assert.equal(portalSummary(model).pendingDecisions, null, "the pinned fixture proves no decision count");
  assert.equal(projectSummary(model, model.projects[0].id).pendingDecisions, null);

  const declared = { ...model, meta: { ...model.meta, collections: { ...model.meta.collections, approvals: "included" } } };
  assert.equal(portalSummary(declared).pendingDecisions, 0, "an included but empty collection is a measured zero");
  assert.equal(projectSummary(declared, model.projects[0].id).pendingDecisions, 0);

  const decision = { id: "00000000-0000-4000-8000-0000000000aa", type: "approval", status: "pending", projectId: model.projects[0].id };
  const withDecision = { ...declared, approvals: [decision] };
  assert.equal(portalSummary(withDecision).pendingDecisions, 1);
  assert.equal(projectSummary(withDecision, model.projects[0].id).pendingDecisions, 1);
});

test("R-UI-03: the preview labels missing attention data as unavailable, not zero", async () => {
  const app = await readFile(new URL("../src/app.mjs", import.meta.url), "utf8");
  assert.match(app, /Unavailable · decisions not included/);
  assert.match(app, /Attention data not included/);
  assert.match(app, /Approvals not included/);
  assert.match(app, /decisions not included/);
  assert.match(app, /collectionUnavailable\(snapshot, "approvals"\)/);
});

test("PV1-UI-04: contract gaps stay unknown and the adapter only reads", async () => {
  const model = normalizeContractFixtures({ pin, projects, tasks });
  assert.deepEqual(model.projects.map((project) => project.code), ["PRJ-DEMO-A", "PRJ-DEMO-B"]);
  assert.deepEqual(model.projects.map((project) => project.status), ["active", "blocked"]);
  assert.equal(model.projects[1].summary, null, "an empty objective is unknown, not invented");

  const standalone = model.tasks.find((task) => task.code === "TSK-STANDALONE");
  assert.equal(standalone.projectId, null);
  assert.equal(standalone.workType, "research");
  assert.equal(standalone.dependencies, null);
  assert.equal(standalone.description, null);

  const adapter = createContractFixtureAdapter({ loadFixtures: async () => model });
  const loaded = await adapter.request();
  assert.equal(loaded.meta.mode, "contract-fixture");
  loaded.projects[0].name = "changed by caller";
  assert.equal((await adapter.request()).projects[0].name, model.projects[0].name);
  assert.deepEqual(await adapter.request({ resource: "tasks", id: model.tasks[0].id }), model.tasks[0]);
  await assert.rejects(adapter.request({ method: "POST" }));
  await assert.rejects(adapter.request({ resource: "settings" }));
});
