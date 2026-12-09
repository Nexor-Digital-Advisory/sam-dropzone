// Verify the DA-04 SQL–DATA integration and write its report.
//
//   node scripts/verify-i1-integration.mjs
//
// It hashes the delivered SQL artifacts from disk, reconciles the 27 DATA operations
// against `oms.portal_i1_read`, and writes `docs/data/da-04-i1-integration.md`.
// No database connection and no credential: the executable proof is the node:test
// suite `tests/u-i1-reader.test.mjs`, run against an in-process emulation of the
// function. The live PostgreSQL proof is the TEL checkpoint, not this script.

import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { reconcileI1Reader, renderI1IntegrationReport } from "../src/i1-reader.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const reportPath = join(repo, "docs/data/da-04-i1-integration.md");

const SOURCES = [
  "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.up.sql",
  "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.down.sql",
  "infra/vps/migrations/proposals/portal-v1/i1-read/interfaces.candidate.json",
  "infra/vps/migrations/proposals/portal-v1/i1-read/reader.mjs",
  "infra/vps/migrations/proposals/portal-v1/i1-read/resources.mjs",
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const digests = {};
for (const source of SOURCES) {
  digests[source] = sha256(await readFile(join(repo, source)));
}

const report = reconcileI1Reader({ digests });
await writeFile(reportPath, renderI1IntegrationReport(report), "utf8");

console.log(`sql–data: ${report.status}`);
console.log(`operations: ${report.operations}/${report.operations} reconciled (${report.with_controlled_reader} through the reader, ${report.bound_by_design} by design)`);
console.log(`compatible: ${report.compatible}, with declared unknowns: ${report.compatible_with_declared_unknowns}`);
console.log(`conflicts: ${report.conflicts}, contract shape changes: ${report.contract_shape_changes}, direct table selects: ${report.direct_table_selects}`);
console.log(`report: docs/data/da-04-i1-integration.md`);

const failures = [];
if (report.conflicts !== 0) failures.push("identifier or route conflict");
if (report.contract_shape_changes !== 0) failures.push("contract shape changed");
if (report.direct_table_selects !== 0) failures.push("direct table select introduced");
if (report.without_controlled_reader !== 0) failures.push("an operation has no reader path");
if (report.reader.sha256 === null) failures.push("reader source not hashed");
if (report.sources.length !== SOURCES.length) failures.push("a delivered source was not hashed");
if (failures.length > 0) {
  console.error(`sql–data integration failed: ${failures.join("; ")}`);
  process.exit(1);
}
