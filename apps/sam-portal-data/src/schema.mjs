// Minimal JSON Schema 2020-12 validator for the DATA contract.
//
// The contract is published as JSON Schema, but the package has no dependencies, so
// this module implements exactly the keywords the contract uses. It fails closed: an
// unknown keyword is reported instead of silently ignored, so a contract edit cannot
// weaken a check without the suite noticing.

const KNOWN = new Set([
  "$schema", "$id", "$ref", "$defs", "$comment", "title", "description",
  "type", "const", "enum", "required", "properties", "additionalProperties",
  "items", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum",
  "minLength", "maxLength", "pattern", "format", "oneOf", "anyOf", "default",
  "deprecated", "examples", "x-sam",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === "number") return actual === "number" || actual === "integer";
  return actual === expected;
}

function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let node = root;
  for (const part of ref.slice(2).split("/")) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, part)) return null;
    node = node[part];
  }
  return node;
}

function checkUnknownKeywords(schema, path, errors) {
  for (const keyword of Object.keys(schema)) {
    if (!KNOWN.has(keyword)) {
      errors.push({ path, message: `unknown schema keyword "${keyword}"` });
    }
  }
}

function validateNode(value, schema, root, path, errors) {
  if (schema === true) return;
  if (schema === false) {
    errors.push({ path, message: "no value is allowed here" });
    return;
  }
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    errors.push({ path, message: "invalid schema node" });
    return;
  }
  checkUnknownKeywords(schema, path, errors);

  if (schema.$ref !== undefined) {
    const target = resolveRef(schema.$ref, root);
    if (target === null) {
      errors.push({ path, message: `unresolvable $ref ${schema.$ref}` });
      return;
    }
    validateNode(value, target, root, path, errors);
    return;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push({ path, message: `expected ${types.join("|")}, got ${typeOf(value)}` });
      return;
    }
  }

  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push({ path, message: `expected constant ${JSON.stringify(schema.const)}` });
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    errors.push({ path, message: `value is not one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}` });
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({ path, message: `shorter than ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push({ path, message: `longer than ${schema.maxLength}` });
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push({ path, message: `does not match ${schema.pattern}` });
    }
    if (schema.format === "uuid" && !UUID_RE.test(value)) errors.push({ path, message: "not a uuid" });
    if (schema.format === "date-time" && (!DATE_TIME_RE.test(value) || !Number.isFinite(Date.parse(value)))) {
      errors.push({ path, message: "not an ISO date-time" });
    }
    if (schema.format === "uri" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) errors.push({ path, message: "not a uri" });
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `below ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `above ${schema.maximum}` });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push({ path, message: `not above ${schema.exclusiveMinimum}` });
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `fewer than ${schema.minItems} items` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `more than ${schema.maxItems} items` });
    if (schema.items !== undefined) {
      value.forEach((item, index) => validateNode(item, schema.items, root, `${path}[${index}]`, errors));
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value) && schema.properties !== undefined) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push({ path: `${path}.${key}`, message: "required property is missing" });
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        validateNode(child, properties[key], root, `${path}.${key}`, errors);
        continue;
      }
      if (schema.additionalProperties === false) {
        errors.push({ path: `${path}.${key}`, message: "property is not declared by the contract" });
      } else if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === "object") {
        validateNode(child, schema.additionalProperties, root, `${path}.${key}`, errors);
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter((option) => validate(value, option, root).valid);
    if (matched.length !== 1) {
      errors.push({ path, message: `expected exactly one oneOf branch, matched ${matched.length}` });
    }
  }

  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((option) => validate(value, option, root).valid)) {
    errors.push({ path, message: "no anyOf branch matched" });
  }
}

/**
 * @param {*} value
 * @param {object} schema JSON Schema node
 * @param {object} root document root used to resolve local $refs
 * @returns {{valid: boolean, errors: Array<{path: string, message: string}>}}
 */
export function validate(value, schema, root = schema) {
  const errors = [];
  validateNode(value, schema, root, "$", errors);
  return { valid: errors.length === 0, errors };
}

export function assertValid(value, schema, label = "document", root = schema) {
  const result = validate(value, schema, root);
  if (!result.valid) {
    const detail = result.errors.map((error) => `${error.path}: ${error.message}`).join("; ");
    throw new TypeError(`${label} does not satisfy the DATA contract: ${detail}`);
  }
  return value;
}
