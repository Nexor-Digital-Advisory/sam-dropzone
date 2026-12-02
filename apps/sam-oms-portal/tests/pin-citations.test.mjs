// Revalidates the hashes cited in the P6-05 PR summary against the pinned commit.
// The summary is an export artifact and is absent from clean clones, so the
// positive check skips there; the drift control needs only the pinned commit.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { citationRows, declaredPin, verifyCitations } from "../src/pin-citations.mjs";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const pin = JSON.parse(
  await readFile(path.join(repoRoot, "apps/sam-oms-portal/data/contract-v1/pin.json"), "utf8"),
);
const summaryPath =
  process.env.PORTAL_PR_SUMMARY ??
  path.join(repoRoot, ".freebuff/exports/p6-05/p6-05-pr8-update.md");

const show = async (commit, citedPath) => {
  const { stdout } = await run("git", ["-C", repoRoot, "show", `${commit}:${citedPath}`], {
    encoding: "buffer",
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
};

async function pinnedCommitPresent() {
  return run("git", ["-C", repoRoot, "rev-parse", "--verify", `${pin.commit}^{commit}`])
    .then(() => true, () => false);
}

test("pin citations: the PR summary cites the pinned bytes", async (t) => {
  const summary = await readFile(summaryPath, "utf8").catch(() => null);
  if (summary === null) {
    t.skip("PR summary artifact is absent; nothing to revalidate");
    return;
  }
  if (!(await pinnedCommitPresent())) {
    t.skip(`pinned commit ${pin.commit} is absent from this clone`);
    return;
  }

  const errors = await verifyCitations({ summary, pinCommit: pin.commit, show });
  assert.deepEqual(errors, []);
  assert.equal(declaredPin(summary), pin.commit);
  assert.ok(citationRows(summary).length > 0, "the summary cites at least one file hash");
});

test("pin citations: a drifted hash or pin is reported", async (t) => {
  if (!(await pinnedCommitPresent())) {
    t.skip(`pinned commit ${pin.commit} is absent from this clone`);
    return;
  }

  const zeros = "0".repeat(64);
  const drifted = [
    `**Pin: \`${pin.commit}\`**`,
    "",
    "| File | Bytes | SHA-256 |",
    "|---|---:|---|",
    `| \`portal-contract.v1.json\` | 1 | \`${zeros}\` |`,
  ].join("\n");

  const hashErrors = await verifyCitations({ summary: drifted, pinCommit: pin.commit, show });
  assert.ok(
    hashErrors.some((error) => error.includes("portal-contract.v1.json") && error.includes(zeros)),
    hashErrors.join("\n"),
  );

  const otherPin = drifted.replace(pin.commit, "1".repeat(40));
  const pinErrors = await verifyCitations({ summary: otherPin, pinCommit: pin.commit, show });
  assert.ok(
    pinErrors.some((error) => error.includes("summary pins") && error.includes(pin.commit)),
    pinErrors.join("\n"),
  );
});
