/* Revalidation of the hashes a pin summary cites (P6-05 PR body).
   The summary is an export artifact, so this module only parses it and compares
   each cited row with the bytes supplied by the caller. Tests can therefore run
   offline and skip when the artifact is absent, and the standalone CLI shares
   exactly the same rules instead of duplicating the parser. */

import { createHash } from "node:crypto";

const ROW = /^\|\s*`([^`]+)`\s*\|\s*([\d,]+)\s*\|\s*`([0-9a-f]{64})`\s*\|$/gm;
const PIN = /\*\*Pin:\s*`([0-9a-f]{40})`/;

export function citationRows(summary) {
  return [...summary.matchAll(ROW)].map(([, citedPath, bytes, sha256]) => ({
    path: citedPath,
    bytes: Number(bytes.replaceAll(",", "")),
    sha256,
  }));
}

export function declaredPin(summary) {
  return summary.match(PIN)?.[1] ?? null;
}

async function readPinned(show, commit, citedPath) {
  const candidates = citedPath.startsWith("contracts/")
    ? [citedPath]
    : [citedPath, `contracts/portal/v1/${citedPath}`];
  let lastError;
  for (const candidate of candidates) {
    try {
      return await show(commit, candidate);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `cannot resolve ${citedPath} at ${commit}` +
      (lastError ? ` (${String(lastError.message).split("\n")[0]})` : ""),
  );
}

export async function verifyCitations({ summary, pinCommit, show }) {
  const errors = [];
  const declared = declaredPin(summary);
  if (!declared) {
    errors.push("summary does not name a 40-character pin");
  } else if (declared !== pinCommit) {
    errors.push(`summary pins ${declared} but pin.json records ${pinCommit}`);
  }

  const rows = citationRows(summary);
  if (rows.length === 0) errors.push("summary cites no file hashes");

  for (const row of rows) {
    try {
      const bytes = await readPinned(show, pinCommit, row.path);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== row.bytes) {
        errors.push(
          `${row.path}: ${bytes.length} bytes at ${pinCommit.slice(0, 12)} but the summary says ${row.bytes}`,
        );
      }
      if (actual !== row.sha256) {
        errors.push(
          `${row.path}: sha256 ${actual} at ${pinCommit.slice(0, 12)} but the summary says ${row.sha256}`,
        );
      }
    } catch (error) {
      errors.push(error.message);
    }
  }

  return errors;
}
