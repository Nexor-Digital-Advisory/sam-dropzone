// Verify the SQL–DATA integration and write its report.
//
//   node scripts/verify-sql-integration.mjs
//
// It reads the SQL checkpoint artifacts, reconciles the 27 DATA operations against the
// controlled readers, and publishes `docs/data/da-03-sql-integration.md`. No database
// connection, no credential and no direct table read: the executable proof is the
// node:test suite `tests/t-sql-readers.test.mjs`.

import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { reconcileSqlReaders, renderSqlIntegrationReport } from "../src/sql-readers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const reportPath = join(repo, "docs/data/da-03-sql-integration.md");

const SOURCES = [
  "infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql",
  "tests/portal-data/test_portal_session_reads.sql",
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const digests = {};
for (const source of SOURCES) {
  digests[source] = sha256(await readFile(join(repo, source)));
}

const report = reconcileSqlReaders({ digests });
await writeFile(reportPath, renderSqlIntegrationReport(report), "utf8");

console.log(`sql–data: ${report.status}`);
console.log(`operations: ${report.with_controlled_reader}/${report.operations} with a controlled reader`);
console.log(`conflicts: ${report.conflicts}, contract shape changes: ${report.contract_shape_changes}`);
console.log(`report: docs/data/da-03-sql-integration.md`);

const failures = [];
if (report.conflicts !== 0) failures.push("identifier or route conflict");
if (report.contract_shape_changes !== 0) failures.push("contract shape changed");
if (report.direct_table_selects !== 0) failures.push("direct table select introduced");
if (report.with_controlled_reader === 0) failures.push("no controlled reader bound");
if (report.readers.some((reader) => reader.sha256 === null)) failures.push("reader source not hashed");
if (failures.length > 0) {
  console.error(`sql–data integration failed: ${failures.join("; ")}`);
  process.exit(1);
}
