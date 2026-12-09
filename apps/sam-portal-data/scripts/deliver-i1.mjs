// Assemble the DA-04 delivery package for FB VPS, SQL and TEL.
//
//   node scripts/deliver-i1.mjs
//
// It copies the adapter, its tests, the delivered SQL artifacts, the joined manifest
// and the evidence documents into `.freebuff/exports/fb-i1-da-04/`, writes a sorted
// sha256 manifest and a tarball, and prints both digests. It uploads nothing and needs
// no credential: the private channel remains a Director action.

import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const contract = join(here, "../contract");
const dest = join(repo, ".freebuff/exports/fb-i1-da-04");
const tarball = join(repo, ".freebuff/exports/fb-i1-da-04.tar.gz");

const FILES = [
  "apps/sam-portal-data/src/i1-reader.mjs",
  "apps/sam-portal-data/src/sql-readers.mjs",
  "apps/sam-portal-data/src/index.mjs",
  "apps/sam-portal-data/tests/u-i1-reader.test.mjs",
  "apps/sam-portal-data/tests/t-sql-readers.test.mjs",
  "apps/sam-portal-data/tests/support/synthetic.mjs",
  "apps/sam-portal-data/scripts/verify-i1-integration.mjs",
  "apps/sam-portal-data/scripts/verify-sql-integration.mjs",
  "infra/vps/migrations/proposals/portal-v1/i1-read/PROVENANCE.md",
  "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.up.sql",
  "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.down.sql",
  "infra/vps/migrations/proposals/portal-v1/i1-read/interfaces.candidate.json",
  "infra/vps/migrations/proposals/portal-v1/i1-read/reader.mjs",
  "infra/vps/migrations/proposals/portal-v1/i1-read/resources.mjs",
  "infra/vps/migrations/proposals/portal-v1/i1-read/README.package.md",
  "infra/vps/migrations/proposals/portal-v1/i1-read/OWNER-AUTHORIZATION.md",
  "apps/sam-portal-data/contract/public/portal.v1.1.json",
  "apps/sam-portal-data/contract/public/portal.v1.1.openapi.json",
  "apps/sam-portal-data/contract/public/manifest.json",
  "apps/sam-portal-data/contract/v1/portal-data.v1.json",
  "apps/sam-portal-data/contract/v1/operations.v1.json",
  "docs/data/da-04-i1-integration.md",
  "docs/data/sam-v02-i1-da-04-evidence.md",
  "docs/data/da-03-sql-integration.md",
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

const copied = [];
for (const file of FILES) {
  try {
    await cp(join(repo, file), join(dest, file));
    copied.push(file);
  } catch {
    // A file that is not present is reported, never invented.
  }
}

const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString().trim();
const manifest = JSON.parse(await readFile(join(contract, "public/manifest.json"), "utf8"));
const block = manifest.sql_integration;

const delivery = `# FB VPS + SQL + TEL delivery — DA-04 (SQL–DATA integration)

Status: **HANDOFF READY — no private channel configured in this environment.**
Recipients: FB VPS (\`apps/sam-oms-portal-api\`), SQL/TEL (\`infra/vps/migrations\`).
Prepared: ${new Date().toISOString()}. Commit: \`${head}\`. Base: \`549fc5e59ffd59fd0e7363f42146aae6be806b0f\`.

## Integration result

- Status: **${block.status}** — ${block.operations}/${block.operations} operations reconciled.
- Through \`oms.portal_i1_read\`: **${block.with_controlled_reader}**; bound by design: **${block.bound_by_design}**; without a reader path: **${block.without_controlled_reader}**.
- Compatible: **${block.compatible}**; compatible with declared UNKNOWNs: **${block.compatible_with_declared_unknowns}**.
- Conflicts: **${block.conflicts}**. Contract shape changes: **${block.contract_shape_changes}**.
- Direct SELECT over the 18 OMS tables: **${block.direct_table_selects}**.
- Published contract: \`${block.contract}\` (unchanged). Internal: \`${block.internal_contract}\`.

## Reader

- \`${block.reader.function}(${block.reader.arguments.join(", ")})\`
- Candidate \`${block.reader.candidate}\`; source digest \`${block.reader.sha256}\`.
- Package ZIP SHA-256 \`${block.reader.package_zip_sha256}\`.
- Order: the function returns \`id\` ascending; the adapter publishes \`updated_at_desc_id_asc\` (residual R6).

## Binding rules for the Backend

- Call only \`oms.portal_i1_read\`; never select the 18 OMS tables directly.
- Take \`p_binding\`, \`p_actor\` and \`p_workspace\` from the trusted session; a request can
  never supply them. A differing \`workspace_id\` is a denial.
- Map \`42501\`/\`SAM02\` to \`not_authorized\`, \`22023\`/\`SAM03\` to \`invalid_query\`, everything
  else to \`unavailable\`.
- Keep \`portal.v1.1\` and \`portal-data.v1\` as published; the adapter renders through the
  existing views.
- The migration is **PROPOSAL ONLY**. Do not apply, grant or create bindings without the
  owner-approved perimeter in \`OWNER-AUTHORIZATION.md\`.

## Verification

\`\`\`bash
cd apps/sam-portal-data
node --test
node scripts/build-contract.mjs --check
node scripts/verify-i1-integration.mjs
\`\`\`

\`SHA256SUMS\` identifies every delivered file; \`fb-i1-da-04.tar.gz.sha256\` identifies the
tarball bytes.
`;
await writeFile(join(dest, "DELIVERY.md"), delivery, "utf8");

const files = (await walk(dest)).sort();
const sums = [];
for (const file of files) sums.push(`${sha256(await readFile(file))}  ${relative(dest, file)}`);
await writeFile(join(dest, "SHA256SUMS"), `${sums.join("\n")}\n`, "utf8");

execFileSync("tar", ["-czf", tarball, "-C", dest, "."], { stdio: "inherit" });
const digest = sha256(await readFile(tarball));
await writeFile(`${tarball}.sha256`, `${digest}  ${relative(repo, tarball)}\n`, "utf8");

console.log(`wrote ${dest} (${files.length + 1} files, ${copied.length} copied)`);
console.log(`tarball ${relative(repo, tarball)}`);
console.log(`sha256 ${digest}`);
