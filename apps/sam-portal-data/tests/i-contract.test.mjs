import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

import { OPERATIONS, OPERATION_COUNT, SURFACES, buildSchema } from "../src/contract-spec.mjs";
import { validate } from "../src/schema.mjs";
import { ownerOf, displayableOwner } from "../src/owner.mjs";
import { countsFor, countDescriptor, COVERAGE } from "../src/coverage.mjs";
import { containsSecretKey } from "../src/validate.mjs";

const here = new URL("../", import.meta.url);
const readJson = async (relative) => JSON.parse(await readFile(new URL(relative, here), "utf8"));
const schema = buildSchema();

test("the DATA contract publishes 19 surfaces and one schema per operation", () => {
  assert.equal(SURFACES.length, 19);
  assert.equal(OPERATION_COUNT, 27);
  assert.equal(new Set(OPERATIONS.map((operation) => operation.wire_id)).size, 27, "wire ids are unique");
  for (const operation of OPERATIONS) {
    assert.equal(typeof schema.$defs[operation.response_def], "object", `${operation.wire_id} has a response schema`);
    assert.equal(SURFACES.some((surface) => surface.id === operation.surface), true, `${operation.wire_id} belongs to a surface`);
    assert.match(operation.wire_id, /^data\./, "every operation is namespaced away from portal.v1");
  }
  // owner and coverage are cross-cutting schemas, not operations.
  const crossCutting = new Set(["owner", "coverage"]);
  for (const surface of SURFACES) {
    const hasOperation = OPERATIONS.some((operation) => operation.surface === surface.id);
    assert.equal(hasOperation || crossCutting.has(surface.id), true, `${surface.id} has an operation or is cross-cutting`);
    assert.equal(surface.stories.length > 0, true, `${surface.id} cites its stories`);
  }
  const stories = new Set(SURFACES.flatMap((surface) => surface.stories));
  assert.equal(stories.size, 27, "the 19 surfaces cover the 27 stories");
});

test("every published example validates against its operation schema", async () => {
  // Scan for credential values, not for the word "secret" in a withholding reason.
  const credential = /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|super-secret-value|-----BEGIN [A-Z ]*PRIVATE KEY)/;
  let checked = 0;
  for (const operation of OPERATIONS) {
    const response = await readJson(`contract/v1/examples/${operation.wire_id}.response.json`);
    const verdict = validate(response, schema.$defs[operation.response_def], schema);
    assert.equal(verdict.valid, true, `${operation.wire_id}: ${verdict.errors.map((error) => `${error.path} ${error.message}`).join("; ")}`);
    assert.equal(response.contract_version, "portal-data.v1");
    assert.equal(response.operation, operation.wire_id);
    assert.equal(JSON.stringify(response).match(credential), null, `${operation.wire_id} carries no credential material`);
    const request = await readJson(`contract/v1/examples/${operation.wire_id}.request.json`);
    assert.equal(typeof request, "object");
    checked += 1;
  }
  assert.equal(checked, 27);
});

test("the committed contract artifacts are current with the readers", () => {
  const output = execFileSync(process.execPath, ["scripts/build-contract.mjs", "--check"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  });
  assert.match(output, /contract artifacts current: 113 files, 27 operations validated/);
  assert.match(output, /public contract: portal\.v1\.1, 79 definitions, 27 paths/);
});

test("DEF-01: the owner schema rejects every collapsed representation", () => {
  const ownerSchema = schema.$defs.owner;
  const check = (value) => validate(value, ownerSchema, schema).valid;

  assert.equal(check(ownerOf({ state: "confirmed_named", ref: "90000000-0000-4000-8000-000000000501", label: "Named", label_authorized: true })), true);
  assert.equal(check(ownerOf({ state: "confirmed_unnamed", ref: "90000000-0000-4000-8000-000000000501" })), true);
  assert.equal(check(ownerOf({ state: "absence_confirmed", evidence_ref: "oms.blocker.owner_id" })), true);
  assert.equal(check(ownerOf({ state: "unknown" })), true);

  assert.equal(check({ ...ownerOf({ state: "unknown" }), state: "absence_confirmed" }), false, "absence without evidence is invalid");
  assert.equal(check({ ...ownerOf({ state: "confirmed_named", ref: "90000000-0000-4000-8000-000000000501", label: "Named", label_authorized: false }) }), false,
    "a label that is not authorized cannot be published");
  assert.equal(check({ ...ownerOf({ state: "confirmed_named", ref: "90000000-0000-4000-8000-000000000501", label: "Named", label_authorized: true }), label: null }), false,
    "a named owner needs a label");
  assert.equal(check({ ...ownerOf({ state: "unknown" }), ref: "90000000-0000-4000-8000-000000000501" }), false,
    "an indeterminate owner carries no reference");
  assert.equal(ownerOf({ state: "unknown" }).executor_used_as_owner, false);
});

test("DEF-01: an unauthorized label degrades instead of leaking", () => {
  const hidden = displayableOwner(ownerOf({
    state: "confirmed_named", ref: "90000000-0000-4000-8000-000000000501", label: "Secret Name", label_authorized: false,
  }));
  assert.equal(hidden.state, "confirmed_unnamed");
  assert.equal(hidden.label, null);
  assert.equal(hidden.ref, "90000000-0000-4000-8000-000000000501");
});

test("DEF-02: a definitive total is impossible unless coverage is complete", () => {
  assert.deepEqual({ ...countsFor({ coverage: COVERAGE.COMPLETE, total: 0 }) }, { total: 0, basis: "scoped_rows" });
  assert.deepEqual({ ...countsFor({ coverage: COVERAGE.PARTIAL, total: 7 }) }, { total: null, basis: "unknown" });
  assert.deepEqual({ ...countsFor({ coverage: COVERAGE.PARTIAL, total: 7, accreditedTotal: 12 }) }, { total: 12, basis: "accredited_total" });
  assert.deepEqual({ ...countsFor({ coverage: COVERAGE.UNAVAILABLE }) }, { total: null, basis: "unavailable" });
  assert.deepEqual({ ...countsFor({ coverage: COVERAGE.UNKNOWN }) }, { total: null, basis: "unknown" });
  assert.throws(() => countsFor({ coverage: COVERAGE.COMPLETE }), { code: "invalid_document" }, "complete coverage needs a measured total");

  const partial = countDescriptor({ coverage: COVERAGE.PARTIAL, total: 7 });
  assert.equal(partial.kind, "at_least");
  assert.equal(partial.floor, 7);
  assert.equal(partial.total, null);
  assert.equal(countDescriptor({ coverage: COVERAGE.COMPLETE, total: 0 }).kind, "exact");
});

test("the schema validator fails closed on an unknown keyword", () => {
  const verdict = validate("value", { type: "string", bogusKeyword: true });
  assert.equal(verdict.valid, false);
  assert.match(verdict.errors[0].message, /unknown schema keyword/);
});
