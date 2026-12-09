import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeBackend, renderBackendReport } from "../src/backend-compatibility.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");

test("DA-03: the 27 DATA operations are compatible with the Node.js Backend", () => {
  const analysis = analyzeBackend({ root: repo });
  assert.equal(analysis.decision, "compatible_additive");
  assert.equal(analysis.backend_contract, "portal.v1");
  assert.equal(analysis.rows.length, 27);
  assert.equal(analysis.data_operations_served_as_data, 0, "the backend does not claim a data.* route");
  assert.equal(analysis.data_operations_with_backend_source, 2, "projects and tasks have a portal.v1 source composition");
  assert.deepEqual(analysis.conflicts, [], "no identifier or route is taken over");
  assert.equal(analysis.rows.every((row) => row.path.startsWith("/v1/data/")), true);
  assert.equal(analysis.rows.every((row) => row.backend_route === null), true);

  const report = renderBackendReport(analysis);
  assert.match(report, /compatible_additive/);
  assert.match(report, /0\/27/);
  assert.match(report, /2\/27/);
  assert.match(report, /inspección estática/);
});

test("DA-03: the compatibility check reads the Backend without modifying it", () => {
  const status = execFileSync("git", ["status", "--porcelain", "apps/sam-oms-portal-api"], {
    cwd: repo, encoding: "utf8",
  }).trim();
  assert.equal(status, "", "no Backend file is touched by this package");
});
