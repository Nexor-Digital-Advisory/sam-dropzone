import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { canConsume, compareContracts, reachableDefs, summarizeContract } from "../src/compatibility.mjs";
import { buildOperationsDocument, OPERATIONS } from "../src/contract-spec.mjs";
import { loadContracts, readContractAt, REVISIONS } from "../src/revisions.mjs";

const contracts = loadContracts();
const [gateway, pinned] = contracts;
const report = await readFile(new URL("../../../docs/data/contract-compatibility.md", import.meta.url), "utf8");
const SHARED = ["projects.list", "tasks.list", "settings.catalog", "supervision.overview"];

test("f1bc37e payloads validate under d5492fd for every shared operation", () => {
  for (const operation of SHARED) {
    const verdict = canConsume({ producer: gateway.contract, consumer: pinned.contract, operation });
    assert.equal(verdict.consumable, true, `${operation}: ${JSON.stringify(verdict.detail)}`);
    assert.equal(verdict.reason, "compatible");
  }
});

test("d5492fd may emit values that f1bc37e rejects", () => {
  for (const operation of SHARED) {
    const verdict = canConsume({ producer: pinned.contract, consumer: gateway.contract, operation });
    assert.equal(verdict.consumable, false, `${operation} cannot be assumed backward compatible`);
    assert.equal(verdict.reason, "required_field_or_enum_removed");
    const provenance = verdict.detail.find((entry) => entry.definition === "provenance");
    assert.ok(provenance, "the provenance definition is the blocking difference");
    assert.ok(provenance.enum_removed.some((value) => value.includes("synthetic")), "synthetic provenance is the new value");
  }
});

test("neither portal.v1 revision declares a DATA operation", () => {
  const dataOps = new Set(OPERATIONS.map((operation) => operation.wire_id));
  for (const revision of [gateway, pinned]) {
    const summary = summarizeContract(revision.contract);
    assert.equal(summary.operations.length, 10);
    assert.equal(summary.operations.some((operation) => dataOps.has(operation.id)), false,
      `${revision.label} must not claim a DATA operation it does not declare`);
    assert.equal(summary.resources.length, 15);
  }
  const document = buildOperationsDocument();
  assert.equal(document.operations.length, 27);
  assert.equal(document.operations.every((operation) => operation.id.startsWith("data.")), true);
});

test("the compatibility report is derived from the same revisions", () => {
  assert.equal(REVISIONS.length, 2);
  assert.equal(readContractAt(REVISIONS[1].commit).$id, pinned.contract.$id);
  for (const operation of SHARED) assert.ok(report.includes(`\`${operation}\``), `${operation} appears in the report`);
  assert.match(report, /19 superficies/);
  assert.match(report, /27 operaciones/);
  assert.match(report, /A→B: compatible; B→A: required_field_or_enum_removed/);
});

test("the diff only walks definitions reachable from the response", () => {
  const names = reachableDefs(pinned.contract, "projectsResponse");
  assert.ok(names.includes("project"));
  assert.ok(names.includes("provenance"));
  assert.ok(names.includes("counts"));
  assert.equal(names.includes("settingsPlatform"), false, "an unrelated definition is not dragged in");

  const diff = compareContracts(gateway.contract, pinned.contract);
  assert.equal(diff.defs.project.unchanged, true, "the project entity keeps its shape");
  assert.equal(diff.defs.task.unchanged, true, "the task entity keeps its shape");
  assert.equal(diff.defs.provenance.unchanged, false);
  assert.equal(diff.operations_added.length, 0);
  assert.equal(diff.defs.provenance.breaking_for_previous_producer, false, "a widening is not a break for the older producer");
});
