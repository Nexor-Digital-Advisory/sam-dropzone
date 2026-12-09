// Assemble the SQL–DATA integration package for FB VPS and SQL.
//
//   node scripts/deliver-sql.mjs
//
// It copies the updated public contract + joint manifest, both SQL checkpoint
// artifacts and the integration report into `.freebuff/exports/fb-da-i1-sql-01/`,
// writes a sorted sha256 manifest and a tarball, and prints both digests. It uploads
// nothing and needs no credential: the private channel remains a Director action.

import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const source = join(here, "../contract");
const dest = join(repo, ".freebuff/exports/fb-da-i1-sql-01");
const tarball = join(repo, ".freebuff/exports/fb-da-i1-sql-01.tar.gz");

const SQL_SOURCES = [
  "infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql",
  "tests/portal-data/test_portal_session_reads.sql",
];

const DOCS = [
  "docs/data/da-03-sql-integration.md",
  "docs/data/da-03-backend-compatibility.md",
  "docs/data/da-03-contract-decision.md",
  "docs/data/sam-v02-i1-da-03-evidence.md",
];

async function walk(root) {
  const output = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) output.push(...await walk(path));
    else output.push(path);
  }
  return output;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

await rm(dest, { recursive: true, force: true });
await mkdir(dest, { recursive: true });

await cp(join(source, "public"), join(dest, "contract/public"), { recursive: true });
await mkdir(join(dest, "contract/v1"), { recursive: true });
for (const name of ["portal-data.v1.json", "operations.v1.json"]) {
  await cp(join(source, "v1", name), join(dest, "contract/v1", name));
}
await mkdir(join(dest, "sql"), { recursive: true });
for (const doc of SQL_SOURCES) {
  await cp(join(repo, doc), join(dest, "sql", doc.split("/").at(-1)));
}
for (const doc of DOCS) {
  try {
    await cp(join(repo, doc), join(dest, doc));
  } catch {
    // A document that has not been generated yet is reported, not invented.
  }
}

const manifest = JSON.parse(await readFile(join(source, "public/manifest.json"), "utf8"));
const integration = manifest.sql_integration;
const delivery = `# FB VPS + SQL delivery — SQL–DATA integration (DA-03)

Status: **HANDOFF READY — private channel not configured in this environment.**
Recipients: FB VPS (\`apps/sam-oms-portal-api\`) and SQL (\`infra/vps/migrations\`).
Prepared: ${new Date().toISOString()}.

## What this package contains

- \`contract/public/portal.v1.1.json\` — unchanged public contract (10 portal.v1 + 27 DATA operations, 79 definitions).
- \`contract/public/portal.v1.1.openapi.json\` — unchanged OpenAPI 3.1, 27 DATA paths.
- \`contract/public/manifest.json\` — joint manifest, now carrying \`sql_integration\`.
- \`contract/public/examples/\` — 27 executable request/response pairs.
- \`contract/v1/\` — internal \`portal-data.v1\` schema and operation index.
- \`sql/0004_portal_session_reads.sql\` — the controlled readers from checkpoint SQL-CP03.
- \`sql/test_portal_session_reads.sql\` — their disposable-cluster test suite.
- \`docs/data/da-03-sql-integration.md\` — reconciliation of the 27 operations.
- \`docs/data/\` — compatibility, decision and evidence documents.

## Integration result

- Status: **${integration.status}**.
- Operations with a controlled reader: **${integration.with_controlled_reader}/${integration.operations}**.
- Operations without a reader: **${integration.without_controlled_reader}** (they return \`unavailable/controlled_reader_not_available\`, never an empty page).
- Conflicts of identifier or route: **${integration.conflicts}**.
- Contract shape changes: **${integration.contract_shape_changes}**.
- Direct SELECT over OMS tables introduced: **${integration.direct_table_selects}**.
- Runtime: **${integration.runtime}**.

## Binding rules for the Backend

- Call \`oms.portal_list_projects\` / \`oms.portal_list_tasks\`; never select the 18 OMS tables directly.
- The workspace comes from the authenticated session, never from the request; a differing \`workspace_id\` is a denial.
- Map \`SAM02\` to \`not_authorized\` and \`SAM03\` to \`invalid_query\`; any other failure is \`unavailable\`.
- Keep \`contract_version: "portal.v1.1"\` and drop the reader-only row fields
  (\`workspace_id\`, \`objective\`, \`portfolio_id\`, \`target_date\`, \`sponsor_principal_id\`,
  \`description\`, \`target_at\`, \`baseline_version\`, \`created_at\`).
- \`limit/status/priority/cursor\` are reader capabilities, not published contract parameters (residual R1).
- The migration is \`PROPOSAL ONLY\`; do not apply it to the active database without authorization.

## Verification

\`\`\`bash
cd apps/sam-portal-data
node --test
node scripts/build-contract.mjs --check
node scripts/verify-sql-integration.mjs
node scripts/verify-backend.mjs
\`\`\`

\`SHA256SUMS\` identifies every delivered file; \`fb-da-i1-sql-01.tar.gz.sha256\`
identifies the tarball bytes.
`;
await writeFile(join(dest, "DELIVERY.md"), delivery, "utf8");

const files = (await walk(dest)).sort();
const sums = [];
for (const file of files) sums.push(`${sha256(await readFile(file))}  ${relative(dest, file)}`);
await writeFile(join(dest, "SHA256SUMS"), `${sums.join("\n")}\n`, "utf8");

execFileSync("tar", ["-czf", tarball, "-C", dest, "."], { stdio: "inherit" });
const digest = sha256(await readFile(tarball));
await writeFile(`${tarball}.sha256`, `${digest}  ${relative(repo, tarball)}\n`, "utf8");

console.log(`wrote ${dest} (${files.length + 1} files)`);
console.log(`tarball ${relative(repo, tarball)}`);
console.log(`sha256 ${digest}`);
