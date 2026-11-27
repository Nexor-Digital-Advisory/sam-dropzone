/* Shared portal.v1 mock-response loader for SVC mocks (PV1-SVC-01, DATA-FIX-01).
   SVC is not present in this checkout, so this module gives the service a dependency-free way
   to serve the same generated responses the portal previews: it reads the bundle, re-checks every
   byte and hash, and refuses anything that is not a truthful synthetic fixture. Only Node builtins
   are used, no package.json or network access is required, and nothing here can write. */

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLE_KIND = "portal_v1_mock_responses";
export const BUNDLE_VERSION = "1.0";
export const DEFAULT_CONTRACT_DIR = fileURLToPath(new URL("../../contracts/portal/v1/", import.meta.url));
export const BUNDLE_FILE = "mock-responses.v1.json";

const ENVELOPE_FIELDS = ["contract_version", "resource", "generated_at", "provenance", "truncated"];

function fail(message) {
  throw new TypeError(message);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Order-independent JSON comparison without pulling in a dependency. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function sameJson(left, right) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function requireSyntheticProvenance(provenance, label) {
  if (!provenance || typeof provenance !== "object") fail(`${label} declares no provenance.`);
  if (provenance.source !== "synthetic:fixture") fail(`${label} is not a synthetic fixture source.`);
  if (provenance.mode !== "synthetic") fail(`${label} must declare mode=synthetic.`);
  if (provenance.authorization !== "none") fail(`${label} must declare authorization=none.`);
  if (provenance.observed_at !== null) fail(`${label} must not claim an observation time.`);
  if (provenance.read_only !== true) fail(`${label} must declare read_only=true.`);
  if (provenance.contract_version !== "portal.v1") fail(`${label} has another contract version.`);
  if (!provenance.scope || typeof provenance.scope.label !== "string" || !provenance.scope.label.trim()) {
    fail(`${label} has no scope label.`);
  }
  return provenance;
}

function requireEntryPath(contractDir, entry, label) {
  if (typeof entry.path !== "string" || !entry.path.endsWith(".response.json")) {
    fail(`The ${label} bundle entry does not name a response fixture.`);
  }
  const absolute = resolve(contractDir, entry.path);
  if (!absolute.startsWith(resolve(contractDir) + sep)) fail(`The ${label} bundle entry escapes the contract directory.`);
  if (!entry.path.includes("/synthetic/")) fail(`The ${label} bundle entry is not a synthetic fixture.`);
  return absolute;
}

async function readJsonFile(path, label) {
  const bytes = await readFile(path);
  try {
    return { bytes, json: JSON.parse(bytes.toString("utf8")) };
  } catch {
    return fail(`${label} is not valid JSON.`);
  }
}

async function verifyEntry(directory, resource, entry, provenance) {
  const label = `${resource}`;
  if (typeof entry.def !== "string" || !entry.def.trim()) fail(`The ${label} bundle entry names no contract def.`);
  const path = requireEntryPath(directory, entry, label);
  const { bytes, json: file } = await readJsonFile(path, `The ${label} mock fixture`);

  if (bytes.length !== entry.bytes) fail(`The ${label} fixture no longer matches the bundle size.`);
  if (sha256(bytes) !== entry.sha256) fail(`The ${label} fixture no longer matches the bundle hash.`);

  const document = file?.document;
  if (!document || typeof document !== "object") fail(`The ${label} fixture has no document envelope.`);
  if (document.contract_version !== "portal.v1") fail(`The ${label} fixture has another contract version.`);
  if (document.resource !== resource) fail(`The ${label} fixture declares another resource.`);
  if (typeof document.generated_at !== "string" || Number.isNaN(Date.parse(document.generated_at))) {
    fail(`The ${label} fixture has no valid generated_at.`);
  }
  requireSyntheticProvenance(document.provenance, `The ${label} fixture provenance`);
  if (!sameJson(document.provenance, provenance)) fail(`The ${label} fixture provenance differs from the bundle provenance.`);
  // Payload shapes differ per resource (rows, catalog sections, aggregates), so only require
  // that the envelope still carries payload the caller can serve.
  const payload = Object.keys(document).filter((key) => !ENVELOPE_FIELDS.includes(key));
  if (payload.length === 0) fail(`The ${label} fixture carries no payload.`);

  return Object.freeze({ def: entry.def, path: entry.path, document: Object.freeze(document) });
}

/**
 * Load and verify the shared mock bundle.
 *
 * Returns the declared provenance plus one frozen portal.v1 document per resource, and the
 * named variants (for example `projects-unavailable-total`, the counts representation for a
 * mock with no authorized total). Serving code should hand out `readMockResponse()` /
 * `readMockVariant()` so a caller cannot mutate the cached payload.
 */
export async function loadMockResponses({ contractDir = DEFAULT_CONTRACT_DIR } = {}) {
  const directory = resolve(contractDir);
  const { json: bundle } = await readJsonFile(join(directory, BUNDLE_FILE), "The portal.v1 mock bundle");

  if (bundle.kind !== BUNDLE_KIND) fail("The portal.v1 mock bundle has an unexpected kind.");
  if (bundle.bundle_version !== BUNDLE_VERSION) fail(`Unsupported mock bundle version ${bundle.bundle_version}.`);
  if (bundle.contract_version !== "portal.v1") fail("The portal.v1 mock bundle has another contract version.");
  const provenance = requireSyntheticProvenance(bundle.provenance, "The mock bundle provenance");

  const entries = bundle.resources;
  if (!entries || typeof entries !== "object" || Object.keys(entries).length === 0) {
    fail("The portal.v1 mock bundle lists no resources.");
  }

  const resources = {};
  for (const [resource, entry] of Object.entries(entries)) {
    resources[resource] = await verifyEntry(directory, resource, entry, provenance);
  }

  const variants = {};
  for (const [name, entry] of Object.entries(bundle.variants ?? {})) {
    if (Object.hasOwn(resources, name)) fail(`The ${name} variant reuses a resource name.`);
    if (typeof entry?.resource !== "string" || !entry.resource.trim()) fail(`The ${name} variant names no resource.`);
    if (!Object.hasOwn(resources, entry.resource)) fail(`The ${name} variant names an unlisted resource.`);
    variants[name] = Object.freeze({
      resource: entry.resource,
      ...(await verifyEntry(directory, entry.resource, entry, provenance)),
    });
  }

  return Object.freeze({
    contractVersion: bundle.contract_version,
    provenance: Object.freeze({ ...provenance }),
    resources: Object.freeze(resources),
    variants: Object.freeze(variants),
  });
}

/** One verified document per call; the caller gets a copy and cannot disturb the cache. */
export async function readMockResponse(resource, options = {}) {
  const bundle = await loadMockResponses(options);
  const entry = bundle.resources[resource];
  if (!entry) {
    fail(`Unknown mock resource ${JSON.stringify(resource)}; the bundle serves ${Object.keys(bundle.resources).join(", ")}.`);
  }
  return structuredClone(entry.document);
}

/** One verified named variant; used for representations such as an unavailable total. */
export async function readMockVariant(name, options = {}) {
  const bundle = await loadMockResponses(options);
  const entry = bundle.variants[name];
  if (!entry) {
    fail(`Unknown mock variant ${JSON.stringify(name)}; the bundle declares ${Object.keys(bundle.variants).join(", ")}.`);
  }
  return structuredClone(entry.document);
}
