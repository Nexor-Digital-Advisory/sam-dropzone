// Primitive validation shared by the DATA layer. No field name here is invented:
// identifiers and timestamps follow portal.v1 formats and the OMS baseline columns.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isUuid = (value) => typeof value === "string" && UUID_RE.test(value);

export function isDateTime(value) {
  return typeof value === "string" && DATE_TIME_RE.test(value) && Number.isFinite(Date.parse(value));
}

export function isDate(value) {
  return typeof value === "string" && DATE_RE.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function isNonEmptyString(value, max = 5000) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

export function isPositiveInteger(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 1 && value <= max;
}

export function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Normalised search text: strip diacritics and case-fold, so "Operación" matches "operacion". */
const COMBINING = /[\u0300-\u036f]/g;
export function normalizeText(value) {
  const text = String(value);
  return (text.normalize("NFD").replace(COMBINING, "")).trim().toLowerCase();
}

/** A clock reading must be a safe non-negative integer; anything else is a configuration fault. */
export function readClock(now) {
  let value;
  try {
    value = now();
  } catch {
    return null;
  }
  return isNonNegativeInteger(value) ? value : null;
}

const SECRET_KEY_RE = /(secret|token|password|passwd|credential|api[_-]?key|private[_-]?key|authorization)/i;

/** True when an object (recursively) carries a key that looks like credential material. */
export function containsSecretKey(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== "object") return false;
  for (const key of Object.keys(value)) {
    if (SECRET_KEY_RE.test(key)) return true;
    if (containsSecretKey(value[key], depth + 1)) return true;
  }
  return false;
}
