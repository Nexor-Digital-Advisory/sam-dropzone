// Load the pinned synthetic portal.v1 pair and verify it against data/contract-v1/pin.json.
// The pin is the preview's adopted revision (d5492fd); this module never adopts a new one
// and never fetches from the network.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export const DEFAULT_FIXTURE_DIR = new URL("../../sam-oms-portal/data/contract-v1/", import.meta.url);

const FIXTURE_FILES = Object.freeze({
  projects: "projects.response.json",
  tasks: "tasks.response.json",
});

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readJson(baseUrl, name) {
  const bytes = await readFile(new URL(name, baseUrl));
  return { bytes, value: JSON.parse(bytes.toString("utf8")) };
}

/**
 * @param {object} options { baseUrl }
 * @returns {{pin: object, projects: object, tasks: object, digests: Array}}
 */
export async function loadPinnedFixtures({ baseUrl = DEFAULT_FIXTURE_DIR } = {}) {
  const pinFile = await readJson(baseUrl, "pin.json");
  const pin = pinFile.value;
  if (pin.contract !== "portal.v1" || !/^[0-9a-f]{40}$/i.test(pin.commit ?? "")) {
    throw new TypeError("The contract pin is incomplete.");
  }
  const digests = [];
  const loaded = {};
  for (const [resource, name] of Object.entries(FIXTURE_FILES)) {
    const file = await readJson(baseUrl, name);
    const expected = pin.fixtures?.[name] ?? null;
    const actual = digest(file.bytes);
    digests.push(Object.freeze({ file: name, expected, actual, ok: expected === actual }));
    if (expected !== actual) throw new Error(`The pinned ${name} does not match its declared digest.`);
    loaded[resource] = file.value;
  }
  return Object.freeze({
    pin,
    projects: loaded.projects,
    tasks: loaded.tasks,
    digests: Object.freeze(digests),
    verified: true,
  });
}

export { FIXTURE_FILES };
