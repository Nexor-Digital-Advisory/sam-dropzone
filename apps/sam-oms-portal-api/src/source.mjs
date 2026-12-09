/** Integration seam for a DATA-produced snapshot. */
import { CONTRACT_VERSION, validateDocument } from './contract.mjs';
import { readFileSync } from 'node:fs';

const TOP_LEVEL_KEYS = Object.freeze(['contract_version', 'provenance', 'projects', 'tasks']);
const ROW_DEFS = Object.freeze({ projects: 'project', tasks: 'task' });

function reject(message) {
  throw new TypeError(message);
}

function requireArray(value, name) {
  if (!Array.isArray(value)) reject(`${name} must be an array.`);
  return value;
}

function validateRows(collection, resource) {
  const rows = requireArray(collection, resource);
  const defName = ROW_DEFS[resource];
  const seen = new Set();
  const result = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      reject(`${resource} row must be an object.`);
    }
    const errors = validateDocument(row, defName);
    if (errors.length > 0) {
      reject(`${resource} row does not satisfy the contract: ${errors.join('; ')}`);
    }
    if (seen.has(row.id)) {
      reject(`${resource} contains a duplicate id: ${row.id}`);
    }
    seen.add(row.id);
    result.push(structuredClone(row));
  }
  return Object.freeze(result);
}

export function createSnapshotSource(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    reject('Snapshot must be a JSON object.');
  }
  const unexpected = Object.keys(document).filter((key) => !TOP_LEVEL_KEYS.includes(key));
  if (unexpected.length > 0) {
    reject(`Snapshot has unsupported top-level fields: ${unexpected.join(', ')}`);
  }
  if (document.contract_version !== CONTRACT_VERSION) {
    reject(`Snapshot contract_version must be ${CONTRACT_VERSION} (got ${JSON.stringify(document.contract_version)}).`);
  }
  const provenanceErrors = validateDocument(document.provenance, 'provenance');
  if (provenanceErrors.length > 0) {
    reject(`Snapshot provenance does not satisfy the contract: ${provenanceErrors.join('; ')}`);
  }
  const rows = Object.freeze({
    projects: validateRows(document.projects, 'projects'),
    tasks: validateRows(document.tasks, 'tasks'),
  });
  return Object.freeze({ rows, provenance: structuredClone(document.provenance) });
}

export function loadSnapshot(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new TypeError(`Snapshot file is not readable: ${path}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TypeError('Snapshot file is not valid JSON.');
  }
  return createSnapshotSource(parsed);
}
