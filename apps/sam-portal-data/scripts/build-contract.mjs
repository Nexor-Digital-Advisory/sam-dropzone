// Build the published DATA contract, the single public contract and its examples.
//
//   node scripts/build-contract.mjs           write contract/v1/**, contract/public/**
//   node scripts/build-contract.mjs --check   fail when a committed file is stale
//
// Internal artifacts (contract/v1): portal-data.v1 JSON Schema + operation index.
// Public artifacts (contract/public): portal.v1.1 JSON Schema, OpenAPI 3.1, executable
// request/response examples and a sha256 manifest. Every response example is produced
// by the real readers over the pinned synthetic pair and synthetic OMS-shaped rows, then
// validated against the schema it is published with.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildOperationsDocument, buildSchema, OPERATIONS, SAMPLE_REQUESTS } from "../src/contract-spec.mjs";
import {
  buildOpenApi, buildPublicContract, buildPublicManifest, publicResponse, toJson,
} from "../src/public-contract.mjs";
import { reconcileI1Reader } from "../src/i1-reader.mjs";
import { VIEWS } from "../src/contract-view.mjs";
import { loadPinnedFixtures } from "../src/fixtures.mjs";
import { validate } from "../src/schema.mjs";
import { createProjectReader } from "../src/projects.mjs";
import { createWorkItemReader } from "../src/work-items.mjs";
import { createDirectoryReader } from "../src/directory.mjs";
import { createBlockerReader } from "../src/blockers.mjs";
import { createReferenceReader } from "../src/references.mjs";
import { createEventReader } from "../src/events.mjs";
import { createRecoveryReader } from "../src/recovery.mjs";
import {
  IDS, NOW, accessFor, agents, assessments, blockerActions, blockerRows, deployments,
  documents, eventRows, evidenceRows, outcomes, principals, principalFor, taskRow, versions,
} from "../tests/support/synthetic.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const internalDir = join(here, "../contract/v1");
const internalExamplesDir = join(internalDir, "examples");
const publicDir = join(here, "../contract/public");
const publicExamplesDir = join(publicDir, "examples");
const check = process.argv.includes("--check");
const GENERATED_AT = "2026-12-08T00:00:00Z";

const fixtures = await loadPinnedFixtures();
const principal = principalFor();
const access = accessFor();

const workItems = [
  ...fixtures.tasks.document.items,
  taskRow({ id: IDS.TASK_WS2, workspaceId: IDS.WS2, projectId: null, title: "Other workspace item" }),
];

const projectReader = createProjectReader({ envelope: fixtures.projects, access, now: () => NOW });
const workItemReader = createWorkItemReader({
  envelope: fixtures.tasks, access, projects: fixtures.projects, now: () => NOW,
});
const directoryReader = createDirectoryReader({
  principals, agents, deployments, assessments, access, workspaceId: IDS.WS1, now: () => NOW,
});
const blockerReader = createBlockerReader({
  blockers: blockerRows(), workItems, projects: fixtures.projects.document.items,
  relations: [{ source_work_item_id: IDS.TASK_A, target_work_item_id: IDS.TASK_B, relation_type: "blocks" }],
  actions: blockerActions, principals, access, workspaceId: IDS.WS1, now: () => NOW,
});
const referenceReader = createReferenceReader({
  documents, versions, evidence: evidenceRows, outcomes, principals, access,
  workspaceId: IDS.WS1, authorizations: { canOpen: () => true }, now: () => NOW,
});
const eventReader = createEventReader({ events: eventRows(), principals, workItems });
const recoveryReader = createRecoveryReader({
  access,
  sources: {
    projects: { read: async () => ({ ...fixtures.projects.document, generated_at: fixtures.projects.document.generated_at }) },
    tasks: { read: async () => fixtures.tasks.document },
  },
  now: () => NOW,
});

const results = {
  "identity.principal": principal,
  "authorization.scope": access.filterRows(principal, fixtures.projects.document.items, {
    workspace_id: IDS.WS1, resource_type: "projects",
  }),
  "authorization.revocation": access.authorize(principal, {
    workspace_id: IDS.WS1, resource_type: "projects", resource_id: IDS.PROJECT_A,
  }),
  "informational.states": null,
  "traceability.events": eventReader.forSubject(principal, { work_item_id: IDS.TASK_A }),
  "directory.actors.list": directoryReader.list(principal),
  "directory.actors.get": directoryReader.resolve(principal, { agent_profile_id: IDS.AGENT_PROFILE }),
  "directory.definition.get": directoryReader.definitionState(IDS.AGENT_PROFILE),
  "directory.deployments.list": directoryReader.deployments(principal, IDS.AGENT_PROFILE),
  "directory.operations.get": directoryReader.situation(principal, IDS.AGENT_PROFILE),
  "directory.exceptions.list": directoryReader.exceptions(principal),
  "projects.list": projectReader.list(principal),
  "projects.resolve": projectReader.resolve(principal, { code: "PRJ-DEMO-A" }),
  "projects.detail": projectReader.detail(principal, IDS.PROJECT_A, {
    tasks: fixtures.tasks, blockers: blockerRows(),
  }),
  "work-items.list": workItemReader.list(principal),
  "work-items.resolve": workItemReader.resolve(principal, { id: IDS.TASK_A }),
  "work-items.detail": workItemReader.detail(principal, IDS.TASK_A),
  "blockers.list": blockerReader.list(principal),
  "blockers.resolve": blockerReader.resolve(principal, { id: IDS.BLOCKER_1 }),
  "blockers.detail": blockerReader.detail(principal, IDS.BLOCKER_1),
  "blockers.ownership": blockerReader.ownership(principal, IDS.BLOCKER_1),
  "blockers.resolution": blockerReader.resolution(principal, IDS.BLOCKER_2),
  "references.list": referenceReader.forElement(principal, { project_id: IDS.PROJECT_A, work_item_id: IDS.TASK_A }),
  "references.detail": referenceReader.provenance(principal, IDS.DOC_1),
  "evidence.detail": referenceReader.evidentiaryValue(principal, IDS.EVIDENCE_1),
  "references.open": referenceReader.resolveOriginal(principal, IDS.DOC_1),
  "recovery.read": await recoveryReader.recover(principal, { resource: "projects", workspace_id: IDS.WS1 }),
};

const internalSchema = buildSchema();
const operationsDocument = buildOperationsDocument();
const files = new Map();
const responses = new Map();

if (!check) {
  await rm(internalExamplesDir, { recursive: true, force: true });
  await rm(publicExamplesDir, { recursive: true, force: true });
}
files.set("portal-data.v1.json", toJson(internalSchema));
files.set("operations.v1.json", toJson(operationsDocument));

const publicBuilt = buildPublicContract({ internal: internalSchema });
const publicSchema = publicBuilt.document;
const openapi = buildOpenApi(publicSchema);
const publicFiles = new Map();
publicFiles.set("portal.v1.1.json", toJson(publicSchema));
publicFiles.set("portal.v1.1.openapi.json", toJson(openapi));

const failures = [];
for (const operation of OPERATIONS) {
  const view = VIEWS[operation.id];
  if (typeof view !== "function") {
    failures.push(`${operation.id}: no view`);
    continue;
  }
  let response;
  try {
    response = view(results[operation.id], { generatedAt: GENERATED_AT, workspaceId: IDS.WS1 });
  } catch (error) {
    failures.push(`${operation.id}: ${error.message}`);
    continue;
  }
  const verdict = validate(response, internalSchema.$defs[operation.response_def], internalSchema);
  if (!verdict.valid) {
    failures.push(`${operation.wire_id}: ${verdict.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    continue;
  }
  responses.set(operation.id, response);
  files.set(join("examples", `${operation.wire_id}.request.json`), toJson(SAMPLE_REQUESTS[operation.id]));
  files.set(join("examples", `${operation.wire_id}.response.json`), toJson(response));

  // The same reader output, published under the public revision and validated against
  // the public schema definition generated from the same source.
  const published = publicResponse(response);
  const publicName = publicBuilt.schemaNameOf(operation);
  const publicVerdict = validate(published, publicSchema.$defs[publicName], publicSchema);
  if (!publicVerdict.valid) {
    failures.push(`public ${operation.wire_id}: ${publicVerdict.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    continue;
  }
  publicFiles.set(join("examples", `${operation.wire_id}.request.json`), toJson(SAMPLE_REQUESTS[operation.id]));
  publicFiles.set(join("examples", `${operation.wire_id}.response.json`), toJson(published));
}
// The delivered SQL artifacts are hashed from disk so the manifest names exactly the
// bytes the integration was reconciled against. They are committed under the proposals
// tree, never applied: the migration stays proposal-only.
const SQL_SOURCES = [
  "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.up.sql",
  "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.down.sql",
  "infra/vps/migrations/proposals/portal-v1/i1-read/interfaces.candidate.json",
  "infra/vps/migrations/proposals/portal-v1/i1-read/reader.mjs",
  "infra/vps/migrations/proposals/portal-v1/i1-read/resources.mjs",
];
const sqlDigests = {};
for (const relative of SQL_SOURCES) {
  sqlDigests[relative] = createHash("sha256").update(await readFile(join(repo, relative))).digest("hex");
}
const sqlReport = reconcileI1Reader({ digests: sqlDigests });
const sqlIntegration = {
  status: sqlReport.status,
  contract: sqlReport.contract,
  internal_contract: sqlReport.internal_contract,
  operations: sqlReport.operations,
  with_controlled_reader: sqlReport.with_controlled_reader,
  bound_by_design: sqlReport.bound_by_design,
  without_controlled_reader: sqlReport.without_controlled_reader,
  compatible: sqlReport.compatible,
  compatible_with_declared_unknowns: sqlReport.compatible_with_declared_unknowns,
  conflicts: sqlReport.conflicts,
  contract_shape_changes: sqlReport.contract_shape_changes,
  direct_table_selects: sqlReport.direct_table_selects,
  reader: { ...sqlReport.reader, candidate_status: sqlReport.reader.sha256 === null ? "not_verified" : "delivered_and_verified" },
  sources: SQL_SOURCES.map((path) => ({ path, sha256: sqlDigests[path] })),
  operations_table: sqlReport.rows.map((row) => ({
    operation: row.operation,
    da: row.da,
    resource: row.reader ? row.reader.resource : null,
    status: row.status,
    verdict: row.verdict,
  })),
  resolved: sqlReport.resolved,
  residuals: sqlReport.residuals,
  legacy: {
    status: "superseded",
    adapter: "apps/sam-portal-data/src/sql-readers.mjs",
    tests: "apps/sam-portal-data/tests/t-sql-readers.test.mjs",
    report: "docs/data/da-03-sql-integration.md",
    source: "infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql",
    note: "The two portal_list_* readers of SQL-CP03 were proposal-only and are superseded by oms.portal_i1_read, which aborts if they exist. Kept for traceability, not bound by the adapter.",
  },
  adapter: "apps/sam-portal-data/src/i1-reader.mjs",
  tests: ["apps/sam-portal-data/tests/u-i1-reader.test.mjs", "apps/sam-portal-data/tests/t-sql-readers.test.mjs"],
  report: "docs/data/da-04-i1-integration.md",
  runtime: "NOT RUN in this clone — no PostgreSQL server, reader role or integration_binding; the isolated run is the TEL checkpoint",
};
publicFiles.set("manifest.json", toJson(buildPublicManifest(publicFiles, sqlIntegration)));

if (failures.length > 0) {
  console.error(`contract examples failed (${failures.length}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

const stale = [];
for (const [root, entries] of [[internalDir, files], [publicDir, publicFiles]]) {
  for (const [name, content] of entries) {
    const path = join(root, name);
    if (check) {
      let existing = null;
      try {
        existing = await readFile(path, "utf8");
      } catch {
        existing = null;
      }
      if (existing !== content) stale.push(join(root, name).slice(here.length + 1));
      continue;
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }
}

const total = files.size + publicFiles.size;
if (check) {
  if (stale.length > 0) {
    console.error(`stale contract artifacts (${stale.length}): ${stale.join(", ")}`);
    process.exit(1);
  }
  console.log(`contract artifacts current: ${total} files, ${OPERATIONS.length} operations validated`);
  console.log(`public contract: portal.v1.1, ${Object.keys(publicSchema.$defs).length} definitions, ${Object.keys(openapi.paths).length} paths`);
} else {
  console.log(`wrote ${total} files under ${internalDir} and ${publicDir} (${OPERATIONS.length} operations)`);
  console.log(`public contract: portal.v1.1, ${Object.keys(publicSchema.$defs).length} definitions, ${Object.keys(openapi.paths).length} paths`);
}
