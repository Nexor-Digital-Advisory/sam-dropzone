// Single public reference contract: portal.v1.1 = portal.v1 + the 27 DATA operations.
//
// The merge is additive by construction:
//   - the pinned portal.v1 document is copied, and its 10 operations and every original
//     $defs entry keep their bytes;
//   - DATA definitions are renamed with a `data_` prefix, so no name can collide;
//   - DATA operations keep the `data.*` namespace and move under `/v1/data`, so no
//     existing route or operation id is taken over;
//   - response envelopes of DATA operations declare `portal.v1.1`.
//
// OpenAPI 3.1 and the public examples are generated from this same document, so there
// is one source for schemas, paths and examples. `portal-data.v1` remains the internal
// module schema and is not a competing public API.

import { createHash } from "node:crypto";

import { CONTRACT_VERSION, OPERATIONS, SURFACES, buildSchema, PORTAL_PIN, OMS_BASELINE } from "./contract-spec.mjs";
import { readContractAt, REVISIONS } from "./revisions.mjs";
import { CREATION_OWNER_RULE } from "./creation-invariant.mjs";
import { RECOVERY_POLICY } from "./recovery-read.mjs";
import { DEFINITION_RUBRIC } from "./definition-rubric.mjs";
import { OPENING_POLICY } from "./open-policy.mjs";

export const PUBLIC_CONTRACT_VERSION = "portal.v1.1";
export const PUBLIC_CONTRACT_ID = "urn:sam:portal:contract:1.1";
export const PUBLIC_ROUTE_PREFIX = "/v1/data";
export const PUBLIC_BASELINE = Object.freeze({
  contract: "portal.v1",
  commit: PORTAL_PIN.commit,
  schema_sha256: PORTAL_PIN.schema_sha256,
  label: "d5492fd",
});

export const PUBLIC_STATUS = "CANDIDATE — TPO-selected portal.v1.1 (D-I1-04); adoption requires the compatibility tests and candidate manifest, not yet a ratified execution baseline";

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Deterministic JSON, used for artifacts and digests. */
export function toJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Rename a DATA definition so it cannot collide with a portal.v1 definition. */
export function publicDefinitionName(name) {
  return name.startsWith("response_data_")
    ? `data_response_${name.slice("response_data_".length)}`
    : `data_${name}`;
}

function renameDefinitions(schema) {
  const map = new Map(Object.keys(schema.$defs).map((name) => [name, publicDefinitionName(name)]));
  const rewrite = (node) => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (node === null || typeof node !== "object") return node;
    if (typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/")) {
      const target = node.$ref.slice("#/$defs/".length);
      const renamed = map.get(target) ?? target;
      return { ...node, $ref: `#/$defs/${renamed}` };
    }
    const output = {};
    for (const [key, value] of Object.entries(node)) output[key] = rewrite(value);
    return output;
  };
  const defs = {};
  for (const [name, definition] of Object.entries(schema.$defs)) {
    defs[map.get(name)] = rewrite(definition);
  }
  return { schema: { ...rewrite(schema), $defs: defs }, map };
}

export function publicPath(path) {
  if (typeof path !== "string" || !path.startsWith("/v1")) {
    throw new TypeError(`A DATA path must start with /v1: ${path}`);
  }
  return `${PUBLIC_ROUTE_PREFIX}${path.slice("/v1".length)}`;
}

/** The wire response of a DATA operation under the public contract. */
export function publicResponse(response) {
  if (!response?.operation?.startsWith?.("data.")) {
    throw new TypeError("Only DATA operations are published under portal.v1.1.");
  }
  return { ...response, contract_version: PUBLIC_CONTRACT_VERSION };
}

function portalBaseline() {
  const revision = REVISIONS.find((entry) => entry.contract === PORTAL_PIN.contract && entry.commit === PORTAL_PIN.commit)
    ?? REVISIONS.at(-1);
  return readContractAt(revision.commit);
}

function dataOperations(internalSchema, map) {
  return OPERATIONS.map((operation) => Object.freeze({
    id: operation.wire_id,
    kind: "read",
    resource: `data.${operation.surface}`,
    surface: operation.surface,
    availability: operation.availability,
    backed_by: "apps/sam-portal-data",
    implemented_by: operation.surface === "portal.v1" || operation.surface === "projects" || operation.surface === "work-items"
      ? "apps/sam-portal-data/src/projects.mjs|work-items.mjs"
      : "apps/sam-portal-data/src/*",
    scope_source: "server_derived_membership",
    blocked_by: operation.availability === "blocked_missing_rubric" || operation.availability === "blocked_missing_policy"
      ? operation.availability.replace("blocked_missing_", "missing_")
      : null,
    method: operation.method,
    path: publicPath(operation.path),
    request_parameters: Object.freeze([...operation.request]),
    response: `#/$defs/${map.get(operation.response_def)}`,
    errors: Object.freeze([...operation.errors]),
    example_request: `examples/${operation.wire_id}.request.json`,
    example_response: `examples/${operation.wire_id}.response.json`,
  }));
}

/**
 * Build the public contract from the pinned portal.v1 document and the internal DATA
 * schema. Pure: no file is written here.
 */
export function buildPublicContract({ baseline = null, internal = null } = {}) {
  const portal = clone(baseline ?? portalBaseline());
  const data = renameDefinitions(internal ?? buildSchema());
  const originalDefs = Object.keys(portal.$defs ?? {});
  const originalOperations = Array.isArray(portal["x-sam"]?.operations) ? portal["x-sam"].operations : [];

  // `renameDefinitions` already rewrote every $ref inside the DATA schema. Public DATA
  // responses declare the public revision, not the internal module one.
  for (const [name, definition] of Object.entries(data.schema.$defs)) {
    if (name.startsWith("data_response_")) {
      definition.properties.contract_version = { const: PUBLIC_CONTRACT_VERSION };
    }
  }

  const operations = dataOperations(data.schema, data.map);
  const document = {
    ...portal,
    $id: PUBLIC_CONTRACT_ID,
    title: "SAM Portal public contract v1.1",
    description: "Additive revision of portal.v1: the 10 pinned operations are unchanged and 27 DATA operations are added under the data.* namespace and /v1/data routes.",
    $defs: { ...(portal.$defs ?? {}), ...data.schema.$defs },
    "x-sam": {
      ...(portal["x-sam"] ?? {}),
      contract_version: PUBLIC_CONTRACT_VERSION,
      status: PUBLIC_STATUS,
      supersedes: `portal.v1 @ ${PUBLIC_BASELINE.commit}`,
      compatibility: {
        decision: "portal.v1.1",
        additive: true,
        original_operations: originalOperations.length,
        original_definitions: originalDefs.length,
        original_operations_unchanged: true,
        original_definitions_unchanged: true,
        added_operations: operations.length,
        namespaced_operation_prefix: "data.",
        route_prefix: PUBLIC_ROUTE_PREFIX,
        breaking_changes: [],
        reason: "A consumer of portal.v1 keeps every operation id, definition and route it already used. New operations are namespaced and new definitions prefixed, so no payload or route changes meaning.",
        compatibility_tests: "apps/sam-portal-data/tests/n-public-contract.test.mjs",
        internal_schema: CONTRACT_VERSION,
      },
      data_contract: {
        internal_schema: CONTRACT_VERSION,
        surfaces: SURFACES.length,
        operations: operations.length,
        stories: 27,
        acceptance_criteria: 306,
        examples: "contract/public/examples/",
        openapi: "portal.v1.1.openapi.json",
      },
      data_surfaces: SURFACES.map((surface) => ({
        id: surface.id,
        title: surface.title,
        stories: [...surface.stories],
        authority: surface.authority,
        availability: surface.availability,
        oms_tables: [...surface.oms],
        operations: operations.filter((operation) => operation.surface === surface.id).map((operation) => operation.id),
      })),
      data_resource_defs: Object.fromEntries(operations.map((operation) => [operation.id, {
        surface: operation.surface,
        response: operation.response,
      }])),
      operations: [...originalOperations, ...operations],
      invariants: {
        new_project_owner: CREATION_OWNER_RULE,
      },
      policies: {
        recovery_read: RECOVERY_POLICY,
        source_opening: OPENING_POLICY,
      },
      definition_rubric: DEFINITION_RUBRIC,
      provenance: {
        portal_baseline: PUBLIC_BASELINE,
        internal_schema: CONTRACT_VERSION,
        oms_baseline: OMS_BASELINE,
      },
    },
  };

  return Object.freeze({
    document,
    schemaNameOf: (operation) => data.map.get(operation.response_def),
    originalDefinitions: Object.freeze(originalDefs),
    originalOperations: Object.freeze(originalOperations.map((operation) => operation.id)),
  });
}

// ---------------------------------------------------------------------------
// OpenAPI 3.1
// ---------------------------------------------------------------------------

function toComponentsRefs(node) {
  if (Array.isArray(node)) return node.map(toComponentsRefs);
  if (node === null || typeof node !== "object") return node;
  if (typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/")) {
    return { ...node, $ref: `#/components/schemas/${node.$ref.slice("#/$defs/".length)}` };
  }
  const output = {};
  for (const [key, value] of Object.entries(node)) output[key] = toComponentsRefs(value);
  return output;
}

function parametersFor(operation) {
  const parameters = [];
  for (const name of operation.request_parameters ?? []) {
    const inPath = typeof operation.path === "string" && operation.path.includes(`{${name}}`);
    parameters.push({
      name,
      in: inPath ? "path" : "query",
      required: inPath,
      schema: /_id$/.test(name) || name === "id" ? { type: "string", format: "uuid" } : { type: "string" },
    });
  }
  return parameters;
}

/** Generate OpenAPI 3.1 from the public contract; no independent schema copy. */
export function buildOpenApi(contract) {
  const sam = contract["x-sam"];
  const operations = sam.operations.filter((operation) => operation.id.startsWith("data."));
  const paths = {};
  for (const operation of operations) {
    const method = (operation.method ?? "GET").toLowerCase();
    const entry = {
      operationId: operation.id.replace(/[^a-z0-9]+/gi, "_"),
      summary: `${operation.id} — ${operation.surface}`,
      tags: [operation.surface],
      parameters: parametersFor(operation),
      responses: {
        200: {
          description: "Contract response envelope.",
          content: { "application/json": { schema: { $ref: operation.response.replace("#/$defs/", "#/components/schemas/") } } },
        },
        default: {
          description: "Safe error envelope.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/errorResponse" } } },
        },
      },
      "x-sam-availability": operation.availability,
      "x-sam-authority": sam.data_resource_defs[operation.id]?.surface ?? operation.surface,
    };
    paths[operation.path] = { ...(paths[operation.path] ?? {}), [method]: entry };
  }

  return Object.freeze({
    openapi: "3.1.0",
    info: {
      title: "SAM Portal public contract",
      version: "1.1.0",
      summary: "portal.v1.1: the pinned portal.v1 operations plus 27 DATA read operations.",
      description: "Generated from contract/public/portal.v1.1.json. The 10 portal.v1 operations remain deployment-defined and are listed under x-portal-operations; only the 27 DATA operations have a published path.",
    },
    servers: [{ url: "/", description: "Deployment-defined base path; /api/v1 remains conditional (D-I1-04)." }],
    paths,
    components: {
      schemas: Object.fromEntries(Object.entries(contract.$defs).map(([name, definition]) => [name, toComponentsRefs(definition)])),
    },
    "x-portal-operations": sam.operations.filter((operation) => !operation.id.startsWith("data.")).map((operation) => ({
      id: operation.id, kind: operation.kind ?? null, resource: operation.resource ?? null,
      availability: operation.availability ?? null, path: null,
      note: "portal.v1 declares no route; the deployment owns it.",
    })),
    "x-sam-contract": {
      version: sam.contract_version,
      status: sam.status,
      compatibility: sam.compatibility,
      data_surfaces: sam.data_surfaces.map((surface) => ({ id: surface.id, operations: surface.operations })),
    },
    "x-sam-security": {
      authorization: "server_derived_session; no request body names the principal or workspace",
      read_only: true,
      scope: "authorized rows only, applied before counts, ordering, pagination and aggregates",
    },
  });
}

/** Manifest over the delivery artifacts: sorted relative paths and their sha256. */
export function buildPublicManifest(files, sqlIntegration = null) {
  const entries = [...files.entries()]
    .filter(([name]) => name !== "manifest.json")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const manifest = {
    contract: PUBLIC_CONTRACT_VERSION,
    status: PUBLIC_STATUS,
    baseline: PUBLIC_BASELINE,
    internal_schema: CONTRACT_VERSION,
    oms_baseline: OMS_BASELINE,
    openapi: "3.1.0",
    counts: {
      surfaces: SURFACES.length,
      operations: OPERATIONS.length,
      files: entries.length + 1,
      examples: entries.filter(([name]) => name.startsWith("examples/")).length,
    },
    files: Object.fromEntries(entries.map(([name, content]) => [name, sha256(content)])),
  };
  // The joint manifest records the SQL integration only when the verification produced
  // an accredited result: the caller passes that result, this function never invents it.
  if (sqlIntegration !== null) manifest.sql_integration = sqlIntegration;
  return Object.freeze(manifest);
}
