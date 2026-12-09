// Contract revisions used by the compatibility analysis, read straight from git
// objects so no branch is checked out and no working-tree contract is touched.

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const PATH = "contracts/portal/v1/portal-contract.v1.json";

export const REVISIONS = Object.freeze([
  { commit: "f1bc37e7b259f5f5e7337d0ac8e921018bf0e547", label: "f1bc37e", consumer: "node-gateway" },
  { commit: "d5492fdef2ab563595fcfac0aea4eefdb22486c0", label: "d5492fd", consumer: "portal-preview (pinned)" },
]);

export function readContractAt(commit, path = PATH) {
  const raw = execFileSync("git", ["show", `${commit}:${path}`], {
    cwd: repo, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

export function loadContracts() {
  return REVISIONS.map((revision) => ({ ...revision, contract: readContractAt(revision.commit) }));
}
