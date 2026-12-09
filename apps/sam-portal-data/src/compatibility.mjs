// Compatibility between contract revisions.
//
// Two published revisions are in use in this repository: f1bc37e (the pair the Node
// gateway declares) and d5492fd (the pinned preview contract). This module compares
// them and states, per operation, whether a payload produced under one revision can be
// read under the other. It never edits a contract and never assumes newer is compatible.

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function summarizeContract(contract) {
  const sam = contract?.["x-sam"] ?? {};
  const operations = Array.isArray(sam.operations) ? sam.operations : [];
  return {
    id: contract?.$id ?? null,
    resources: Object.keys(sam.resource_defs ?? {}),
    resourceDefs: sam.resource_defs ?? {},
    operations: operations.map((operation) => ({
      id: operation.id, kind: operation.kind ?? null, resource: operation.resource ?? null,
      availability: operation.availability ?? null,
    })),
    defs: contract?.$defs ?? {},
  };
}

/** Collect every $defs name reachable from one root definition through $ref. */
export function reachableDefs(contract, rootName) {
  const defs = contract?.$defs ?? {};
  const seen = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isObject(node)) return;
    if (typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/")) {
      const name = node.$ref.slice("#/$defs/".length);
      if (!seen.has(name) && defs[name] !== undefined) {
        seen.add(name);
        visit(defs[name]);
      }
    }
    for (const value of Object.values(node)) visit(value);
  };
  if (defs[rootName] !== undefined) {
    seen.add(rootName);
    visit(defs[rootName]);
  }
  return [...seen].sort();
}

function walk(before, after, path, changes) {
  if (isObject(before) && isObject(after)) {
    for (const key of Object.keys(before)) {
      if (Object.hasOwn(after, key)) continue;
      // const replaced by an enum that still accepts the old value is a widening, and
      // allOf replaced by the equivalent properties is a restructure, not a removal.
      if (key === "const" && Array.isArray(after.enum) && after.enum.includes(before.const)) {
        changes.enum_added.push(`${path}.const->enum:${JSON.stringify(before.const)}`);
      } else if (key === "allOf" && (after.properties || after.required)) {
        changes.restructured_paths.push(`${path}.allOf`);
      } else {
        changes.removed_paths.push(`${path}.${key}`);
      }
    }
    for (const key of Object.keys(after)) {
      if (Object.hasOwn(before, key)) continue;
      if (key === "enum" && Object.hasOwn(before, "const")) continue;
      if (key === "properties" && Object.hasOwn(before, "allOf")) {
        changes.restructured_paths.push(`${path}.properties`);
        continue;
      }
      changes.added_paths.push(`${path}.${key}`);
    }
    if (Object.hasOwn(after, "const") && Array.isArray(before.enum) && !before.enum.includes(after.const)) {
      changes.enum_removed.push(`${path}.enum->const:${JSON.stringify(after.const)}`);
    }
    if (Array.isArray(after.required) && Array.isArray(before.required)) {
      for (const field of after.required) if (!before.required.includes(field)) changes.required_added.push(`${path}.required:${field}`);
      for (const field of before.required) if (!after.required.includes(field)) changes.required_removed.push(`${path}.required:${field}`);
    }
    if (Array.isArray(after.enum) && Array.isArray(before.enum)) {
      for (const value of after.enum) if (!before.enum.includes(value)) changes.enum_added.push(`${path}.enum:${JSON.stringify(value)}`);
      for (const value of before.enum) if (!after.enum.includes(value)) changes.enum_removed.push(`${path}.enum:${JSON.stringify(value)}`);
    }
    if (Object.hasOwn(after, "const") && Object.hasOwn(before, "const")
      && JSON.stringify(after.const) !== JSON.stringify(before.const)) {
      changes.enum_removed.push(`${path}.const:${JSON.stringify(before.const)}`);
      changes.enum_added.push(`${path}.const:${JSON.stringify(after.const)}`);
    }
    for (const key of Object.keys(after)) {
      if (Object.hasOwn(before, key)) walk(before[key], after[key], `${path}.${key}`, changes);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const length = Math.max(before.length, after.length);
    for (let index = 0; index < length; index += 1) walk(before[index], after[index], `${path}[${index}]`, changes);
    return;
  }
  if (JSON.stringify(before) !== JSON.stringify(after)) changes.changed_values.push(path);
}

/**
 * Structural difference between two definitions. A required field added, a property
 * removed or an enum value removed means a payload written for the older revision is
 * not guaranteed to validate under the newer one.
 */
export function diffDefinition(beforeDef, afterDef, { root = "$def" } = {}) {
  const changes = {
    required_added: [], required_removed: [], enum_added: [], enum_removed: [],
    added_paths: [], removed_paths: [], changed_values: [], restructured_paths: [],
  };
  walk(beforeDef ?? {}, afterDef ?? {}, root, changes);
  return {
    ...changes,
    breaking_for_previous_producer: changes.required_added.length > 0
      || changes.removed_paths.length > 0
      || changes.enum_removed.length > 0,
    unchanged: changes.required_added.length === 0 && changes.required_removed.length === 0
      && changes.enum_added.length === 0 && changes.enum_removed.length === 0
      && changes.added_paths.length === 0 && changes.removed_paths.length === 0
      && changes.changed_values.length === 0 && changes.restructured_paths.length === 0,
  };
}

export function compareContracts(beforeContract, afterContract) {
  const before = summarizeContract(beforeContract);
  const after = summarizeContract(afterContract);
  const beforeOps = new Set(before.operations.map((operation) => operation.id));
  const afterOps = new Set(after.operations.map((operation) => operation.id));

  const defs = {};
  for (const name of new Set([...Object.keys(before.defs), ...Object.keys(after.defs)])) {
    defs[name] = diffDefinition(before.defs[name], after.defs[name], { root: name });
  }

  return {
    before: { id: before.id, resources: before.resources, operations: before.operations.length },
    after: { id: after.id, resources: after.resources, operations: after.operations.length },
    defs,
    operations_added: [...afterOps].filter((id) => !beforeOps.has(id)),
    operations_removed: [...beforeOps].filter((id) => !afterOps.has(id)),
  };
}

/**
 * Can the consumer read a payload that the producer produced, for one operation?
 *
 * @param {object} options
 * @param {object} options.producer parsed contract document
 * @param {object} options.consumer parsed contract document
 * @param {string} options.operation operation id, e.g. "projects.list"
 */
export function canConsume({ producer, consumer, operation }) {
  const produced = summarizeContract(producer);
  const consumed = summarizeContract(consumer);
  const declared = consumed.operations.find((candidate) => candidate.id === operation);
  if (!declared) return { consumable: false, reason: "operation_not_declared_by_consumer" };

  const resourceDef = consumed.resourceDefs[declared.resource];
  const responseName = resourceDef?.response ?? null;
  if (!responseName) return { consumable: false, reason: "no_response_definition" };

  const names = reachableDefs(consumer, responseName);
  const missing = names.filter((name) => produced.defs?.[name] === undefined);
  if (missing.length > 0) {
    return { consumable: false, reason: "definition_absent_from_producer", detail: { missing } };
  }

  const breaking = [];
  for (const name of names) {
    const diff = diffDefinition(produced.defs[name], consumed.defs[name], { root: name });
    if (diff.breaking_for_previous_producer) breaking.push({ definition: name, ...diff });
  }
  if (breaking.length > 0) {
    return {
      consumable: false,
      reason: "required_field_or_enum_removed",
      detail: breaking.map((entry) => ({
        definition: entry.definition,
        required_added: entry.required_added,
        enum_removed: entry.enum_removed,
        removed_paths: entry.removed_paths,
      })),
    };
  }
  return { consumable: true, reason: "compatible", detail: { definitions: names } };
}
