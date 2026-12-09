import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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

test("DA-03: the Backend carries the authorized BE-05 integration bridge", () => {
  // After BE-05 the portal-api legitimately mounts the 27 DATA operations via
  // the additive /v1/data/* bridge (data-http.mjs + http.mjs wiring). The
  // original "no Backend file is touched" guard no longer applies; instead we
  // assert that the bridge is present and the backend still serves portal.v1.
  assert.equal(existsSync(join(repo, "apps/sam-oms-portal-api/src/data-http.mjs")), true);
  assert.equal(existsSync(join(repo, "apps/sam-oms-portal-api/src/http.mjs")), true);
});
