/** Contract-driven surface for the portal read gateway.
 *
 * The contract is DATA, not code. `contract/v1/portal-contract.v1.json` is a
 * byte-identical, hash-pinned copy of DATA's published candidate
 * (commit f1bc37e7b259f5f5e7337d0ac8e921018bf0e547, `contract-manifest.v1.json`
 * records every sha256). Nothing here restates a field list, enum or limit:
 * they are read from that document, so this service cannot drift from it
 * without failing its own tests.
 *
 * The validator below is a faithful port of DATA's `validate_contract.py`
 * (same traversal, same rule subset, same error strings). It is a consumer of
 * the published rules, not a second contract.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const VENDORED = path.join(import.meta.dirname, '..', 'contract', 'v1');

/** Explicit, versioned, hash-verified reference to the contractual document.
 *
 * There is no silent fallback to an in-repository copy: the contract is
 * consumed exclusively from the vendored, hash-pinned copy that ships with
 * this story. Its bytes are re-checked against `contract-manifest.v1.json`
 * at load time; a mismatch (or a missing file) fails startup instead of
 * serving a document that drifted from the pinned candidate. */
export const PIN = JSON.parse(readFileSync(path.join(VENDORED, 'PIN.json'), 'utf8'));
export const MANIFEST = JSON.parse(readFileSync(path.join(VENDORED, 'contract-manifest.v1.json'), 'utf8'));

const CONTRACT_PATH = path.join(VENDORED, 'portal-contract.v1.json');
const contractBytes = readFileSync(CONTRACT_PATH);
const contractSha256 = createHash('sha256').update(contractBytes).digest('hex');
if (contractSha256 !== MANIFEST.contract.sha256) {
  throw new Error(
    `Contract hash mismatch: ${contractSha256} !== ${MANIFEST.contract.sha256} (portal-contract.v1.json).`,
  );
}
export const CONTRACT = JSON.parse(contractBytes.toString('utf8'));
export const CONTRACT_VERSION = CONTRACT['x-sam'].contract_version;

/** Limits and order come from the contract's own pagination block. */
export const PAGINATION = CONTRACT['x-sam'].pagination;
export const DEFAULT_LIMIT = PAGINATION.default_limit;
export const MAX_LIMIT = PAGINATION.page_limit_max;
export const PAGE_ORDER = CONTRACT.$defs.pagination.properties.order.enum[0];

/** Read operations the contract declares as `snapshot_available`.
 *
 * This is the authority for what the gateway may serve: an operation that is
 * absent from this list (`settings.catalog`, the writes) stays unavailable
 * rather than being approximated, and a new snapshot read is picked up without
 * editing a second hardcoded list here. */
export const SNAPSHOT_READ_OPERATIONS = Object.freeze(
  CONTRACT['x-sam'].operations.filter((op) => op.kind === 'read' && op.availability === 'snapshot_available'),
);

/** Resources this story projects: every `snapshot_available` read whose
 * response document the contract actually defines. Everything else stays
 * absent rather than being approximated. */
export const RESOURCES = Object.freeze([
  ...new Set(SNAPSHOT_READ_OPERATIONS.map((op) => op.resource)),
].filter((name) => defFor(name, 'response') !== null));

/** True when the resource's contract document is a cursor-paginated collection.
 * `supervision.overview` is a summary document with no pagination block, so it
 * is built by a different projector even though it is read the same way. */
export const isCollectionResource = (name) => {
  const defName = defFor(name, 'response');
  return defName !== null && Object.hasOwn(CONTRACT.$defs[defName].properties ?? {}, 'pagination');
};

export const isResource = (name) => RESOURCES.includes(name);

/** Every resource the contract names in an operation, including the ones this
 * build does not serve (`settings`, and every write target). Used to separate
 * `404 not_found` (the contract has no such resource) from `503 unavailable`
 * (it does, this deployment cannot answer). */
export const DECLARED_RESOURCES = Object.freeze([
  ...new Set(CONTRACT['x-sam'].operations.map((op) => op.resource).filter(Boolean)),
]);

export const isDeclaredResource = (name) => DECLARED_RESOURCES.includes(name);

/** Declared resources that are *reads*. A write target (`project_create`, ...)
 * is never an unavailable read: it is simply not part of this read surface.
 * Only `settings.catalog` (a proposed read) is reported as `unavailable`.
 * This keeps "declared but not served" from implying a retryable read that
 * does not exist. */
export const DECLARED_READ_RESOURCES = Object.freeze(
  CONTRACT['x-sam'].operations
    .filter((op) => op.kind === 'read')
    .map((op) => op.resource)
    .filter(Boolean),
);

export const isDeclaredReadResource = (name) => DECLARED_READ_RESOURCES.includes(name);

/** Definition name for `{resource, kind}`, or null when the contract has none. */
export function defFor(resource, kind = 'response') {
  const kinds = CONTRACT['x-sam'].resource_defs[resource];
  if (!kinds || !Object.hasOwn(kinds, kind)) return null;
  return kinds[kind];
}

const REF_PREFIX = '#/$defs/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T/;

function isType(value, expected) {
  switch (expected) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    default:
      throw new TypeError(`Unsupported schema type: ${expected}`);
  }
}

function validFormat(value, name) {
  if (name === 'uuid') return UUID.test(value);
  if (name === 'date') {
    if (!DATE.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }
  if (name === 'date-time') {
    if (!DATE_TIME.test(value)) return false;
    return Number.isFinite(Date.parse(value)) && /(Z|[+-]\d{2}:\d{2})$/.test(value);
  }
  throw new TypeError(`Unsupported schema format: ${name}`);
}

/** Structural errors for a document, as `path: message` strings.
 * Field VALUES are never echoed, mirroring DATA's validator. */
export function validateDocument(document, defName) {
  const rule = CONTRACT.$defs[defName];
  if (!rule) throw new TypeError(`Unknown contract definition: ${defName}`);
  const errors = [];

  const visit = (value, node, at) => {
    if (Object.hasOwn(node, '$ref')) {
      const ref = node.$ref;
      if (!ref.startsWith(REF_PREFIX)) throw new TypeError('Only local definition references are supported');
      const target = CONTRACT.$defs[ref.slice(REF_PREFIX.length)];
      if (!target) throw new TypeError(`Unknown $ref: ${ref}`);
      visit(value, target, at);
      return;
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.some((candidate) => isType(value, candidate))) {
        errors.push(`${at}: invalid type`);
        return;
      }
    }
    if (Object.hasOwn(node, 'const') && (typeof value !== typeof node.const || value !== node.const)) {
      errors.push(`${at}: unexpected constant`);
    }
    if (Array.isArray(node.enum) && !node.enum.includes(value)) {
      errors.push(`${at}: unsupported value`);
    }
    if (isType(value, 'object')) {
      const properties = node.properties ?? {};
      for (const key of node.required ?? []) {
        if (!Object.hasOwn(value, key)) errors.push(`${at}.${key}: required field missing`);
      }
      if (node.additionalProperties === false) {
        const unexpected = Object.keys(value).filter((key) => !Object.hasOwn(properties, key)).sort();
        if (unexpected.length > 0) errors.push(`${at}: unexpected field (${unexpected.join(', ')})`);
      }
      if (node.minProperties !== undefined && Object.keys(value).length < node.minProperties) {
        errors.push(`${at}: fewer than ${node.minProperties} fields`);
      }
      for (const [key, child] of Object.entries(properties)) {
        if (Object.hasOwn(value, key)) visit(value[key], child, `${at}.${key}`);
      }
    }
    if (Array.isArray(value)) {
      if (node.maxItems !== undefined && value.length > node.maxItems) errors.push(`${at}: row limit exceeded`);
      if (node.minItems !== undefined && value.length < node.minItems) errors.push(`${at}: too few items`);
      if (node.items) value.forEach((child, index) => visit(child, node.items, `${at}[${index}]`));
    }
    if (typeof value === 'string') {
      if (node.minLength !== undefined && value.length < node.minLength) errors.push(`${at}: text too short`);
      if (node.maxLength !== undefined && value.length > node.maxLength) errors.push(`${at}: text length exceeded`);
      if (node.format !== undefined && !validFormat(value, node.format)) errors.push(`${at}: invalid ${node.format}`);
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      if (node.minimum !== undefined && value < node.minimum) errors.push(`${at}: value below minimum`);
      if (node.maximum !== undefined && value > node.maximum) errors.push(`${at}: value above maximum`);
    }
  };

  visit(document, rule, 'document');
  return errors;
}

/**
 * Deliberate, reported deltas between this double and the candidate.
 *
 * `$defs.provenance` pins `source` to `const "postgresql:oms"` and `mode` to
 * `["snapshot","live"]`, offers only `server_authorized_scope` /
 * `trusted_operator_projection` for `authorization`, and requires
 * `observed_at` as `date-time`. A synthetic service can truthfully claim none
 * of those, and claiming them would assert a PostgreSQL read, an observation
 * and an authorized scope that do not exist. The four fields therefore carry
 * explicit synthetic values and are reported to DATA as contract deltas instead
 * of being papered over.
 *
 * D1-D3 were declared in the 2026-11-30 handoff. D4 is the consequence of the
 * instruction to serve the mock with `observed_at=null`: the pinned contract
 * has no way to say "nothing was observed". `counts.total=null` with
 * `basis=unavailable` needed no delta: the contract already allows it.
 */
export const PROVENANCE_DELTAS = Object.freeze([
  Object.freeze({ id: 'D1', field: 'provenance.source', error: 'document.provenance.source: unexpected constant', reason: 'candidate pins source to postgresql:oms' }),
  Object.freeze({ id: 'D2', field: 'provenance.mode', error: 'document.provenance.mode: unsupported value', reason: 'candidate allows snapshot|live only; instruction fixes synthetic' }),
  Object.freeze({ id: 'D3', field: 'provenance.authorization', error: 'document.provenance.authorization: unsupported value', reason: 'no truthful value without a server-derived session; instruction fixes none' }),
  Object.freeze({ id: 'D4', field: 'provenance.observed_at', error: 'document.provenance.observed_at: invalid type', reason: 'candidate requires date-time; instruction fixes null (nothing observed)' }),
]);

const ACKNOWLEDGED = new Set(PROVENANCE_DELTAS.map((delta) => delta.error));

/** Errors that are NOT the three reported deltas. */
export const unacknowledged = (errors) => errors.filter((error) => !ACKNOWLEDGED.has(error));

/** Throws unless the only structural errors are the reported deltas.
 * The service refuses to emit a document it cannot account for. */
export function assertEmittable(document, defName) {
  const remaining = unacknowledged(validateDocument(document, defName));
  if (remaining.length > 0) {
    const error = new Error('Document does not satisfy the contract.');
    error.name = 'ContractViolation';
    error.errors = remaining;
    throw error;
  }
  return document;
}
