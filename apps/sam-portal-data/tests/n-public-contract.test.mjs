import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { OPERATIONS, SURFACES, buildSchema } from "../src/contract-spec.mjs";
import {
  buildOpenApi, buildPublicContract, publicPath, PUBLIC_CONTRACT_VERSION, PUBLIC_ROUTE_PREFIX, sha256,
} from "../src/public-contract.mjs";
import { canConsume, diffDefinition } from "../src/compatibility.mjs";
import { readContractAt, REVISIONS } from "../src/revisions.mjs";
import { validate } from "../src/schema.mjs";

const here = new URL("../", import.meta.url);
const readJson = async (relative) => JSON.parse(await readFile(new URL(relative, here), "utf8"));

const baseline = readContractAt(REVISIONS.at(-1).commit);
const built = buildPublicContract({ baseline, internal: buildSchema() });
const contract = built.document;
const sam = contract["x-sam"];

test("portal.v1.1 is additive: every portal.v1 operation and definition is unchanged", () => {
  const original = baseline["x-sam"].operations;
  assert.equal(original.length, 10);
  for (const operation of original) {
    const published = sam.operations.filter((candidate) => candidate.id === operation.id);
    assert.equal(published.length, 1, `${operation.id} is declared exactly once`);
    assert.deepEqual(published[0], operation, `${operation.id} keeps its bytes`);
  }
  for (const name of Object.keys(baseline.$defs)) {
    assert.deepEqual(contract.$defs[name], baseline.$defs[name], `portal.v1 definition ${name} is unchanged`);
    assert.equal(diffDefinition(baseline.$defs[name], contract.$defs[name]).unchanged, true, `${name} has no structural drift`);
  }

  // A portal.v1 consumer can still read every pinned operation that declares a
  // response. The six write operations declare no response definition in portal.v1;
  // their compatibility is proven by the deep-equal operation entry above.
  const readable = original.filter((operation) => baseline["x-sam"].resource_defs[operation.resource]?.response);
  assert.equal(readable.length, 4);
  for (const operation of readable) {
    const verdict = canConsume({ producer: baseline, consumer: contract, operation: operation.id });
    assert.equal(verdict.consumable, true, `${operation.id}: ${verdict.reason}`);
  }
});

test("27 DATA operations are namespaced and routed under /v1/data without collisions", () => {
  const dataOperations = sam.operations.filter((operation) => operation.id.startsWith("data."));
  assert.equal(dataOperations.length, 27);
  assert.equal(new Set(dataOperations.map((operation) => operation.id)).size, 27);
  assert.equal(SURFACES.length, 19);

  const routes = new Set();
  for (const operation of dataOperations) {
    assert.equal(operation.path.startsWith(PUBLIC_ROUTE_PREFIX), true, `${operation.id} is namespaced on the wire`);
    assert.equal(operation.path.startsWith("/v1/data"), true);
    assert.equal(operation.response.startsWith("#/$defs/data_"), true, `${operation.id} uses a prefixed definition`);
    assert.equal(contract.$defs[operation.response.slice("#/$defs/".length)] !== undefined, true);
    assert.equal(contract.$defs[operation.response.slice("#/$defs/".length)].properties.contract_version.const, PUBLIC_CONTRACT_VERSION);
    const key = `${operation.method} ${operation.path}`;
    assert.equal(routes.has(key), false, `no duplicate route ${key}`);
    routes.add(key);
  }
  assert.equal(routes.size, 27);

  // Every original definition keeps its name; every added one is prefixed.
  const originalNames = new Set(Object.keys(baseline.$defs));
  for (const name of Object.keys(contract.$defs)) {
    assert.equal(originalNames.has(name) || name.startsWith("data_"), true, `${name} cannot shadow portal.v1`);
  }
});

test("OpenAPI 3.1 is generated from the public contract, not a second schema", () => {
  const openapi = buildOpenApi(contract);
  assert.equal(openapi.openapi, "3.1.0");
  assert.equal(Object.keys(openapi.paths).length, 27);
  assert.equal(Object.keys(openapi.components.schemas).length, Object.keys(contract.$defs).length);
  assert.equal(openapi["x-portal-operations"].length, 10);
  assert.equal(openapi["x-portal-operations"].every((operation) => operation.path === null), true,
    "portal.v1 declares no route and the generator does not invent one");

  for (const [path, entry] of Object.entries(openapi.paths)) {
    assert.equal(path.startsWith(PUBLIC_ROUTE_PREFIX), true);
    for (const [method, operation] of Object.entries(entry)) {
      assert.notEqual(method, "parameters");
      const ref = operation.responses["200"].content["application/json"].schema.$ref;
      const name = ref.slice("#/components/schemas/".length);
      assert.ok(openapi.components.schemas[name], `${path} ${ref} resolves`);
      assert.equal(ref.includes("$defs"), false);
    }
  }
});

test("every public example validates against portal.v1.1 and declares the public revision", async () => {
  const manifest = await readJson("contract/public/manifest.json");
  assert.equal(manifest.contract, PUBLIC_CONTRACT_VERSION);
  assert.equal(manifest.counts.operations, 27);
  assert.equal(manifest.counts.surfaces, 19);

  for (const operation of OPERATIONS) {
    const response = await readJson(`contract/public/examples/${operation.wire_id}.response.json`);
    const name = sam.data_resource_defs[operation.wire_id].response.slice("#/$defs/".length);
    const verdict = validate(response, contract.$defs[name], contract);
    assert.equal(verdict.valid, true, `${operation.wire_id}: ${verdict.errors.map((error) => `${error.path} ${error.message}`).join("; ")}`);
    assert.equal(response.contract_version, "portal.v1.1");
    assert.equal(response.operation, operation.wire_id);
    const request = await readJson(`contract/public/examples/${operation.wire_id}.request.json`);
    assert.equal(typeof request, "object");
  }
});

test("the compatibility decision and the four D-I1 completions are recorded", () => {
  assert.equal(sam.contract_version, "portal.v1.1");
  assert.equal(sam.compatibility.decision, "portal.v1.1");
  assert.equal(sam.compatibility.additive, true);
  assert.deepEqual(sam.compatibility.breaking_changes, []);
  assert.equal(sam.compatibility.original_operations_unchanged, true);
  assert.equal(sam.compatibility.original_definitions_unchanged, true);
  assert.equal(sam.compatibility.original_definitions, Object.keys(baseline.$defs).length);

  assert.equal(sam.invariants.new_project_owner.id, "def-01.new-project-owner.v1");
  assert.equal(sam.invariants.new_project_owner.owner_source, "verified_requesting_user");
  assert.equal(sam.policies.recovery_read.id, "def-02.bounded-recovery.v1");
  assert.equal(sam.policies.recovery_read.max_recovery_reads, 1);
  assert.equal(sam.policies.source_opening.id, "hu-09-04.simplified-opening.v1");
  assert.equal(sam.definition_rubric.id, "definition-rubric.v1");
  assert.equal(sam.definition_rubric.rules.automated_scoring, false);
});

test("the manifest hashes match the committed public artifacts", async () => {
  const manifest = await readJson("contract/public/manifest.json");
  const names = Object.keys(manifest.files).sort();
  assert.equal(names.length, 56, "27 request + 27 response + contract + openapi");
  for (const name of names) {
    const content = await readFile(new URL(`contract/public/${name}`, here), "utf8");
    assert.equal(sha256(content), manifest.files[name], `${name} digest`);
  }
  assert.equal(Object.hasOwn(manifest.files, "manifest.json"), false);
});

test("public paths never collide with the pinned portal.v1 logical operations", () => {
  assert.equal(publicPath("/v1/projects"), "/v1/data/projects");
  assert.throws(() => publicPath("/api/v1/projects"), /must start with \/v1/);
  const portalIds = new Set(baseline["x-sam"].operations.map((operation) => operation.id));
  assert.equal([...portalIds].some((id) => id.startsWith("data.")), false);
});
