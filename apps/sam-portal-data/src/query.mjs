// Query pipeline shared by every reader: validate, filter, search, order, page.
// Ordering follows portal.v1 `updated_at_desc_id_asc`; a cursor is an opaque base64url
// JSON pair validated on decode, so a caller cannot inject a predicate.

import { fail } from "./errors.mjs";
import { isNonEmptyString, isPlainObject, isPositiveInteger, isUuid, normalizeText } from "./validate.mjs";

export const ORDER = "updated_at_desc_id_asc";
const MAX_CURSOR_LENGTH = 512;
const CURSOR_RE = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ updated_at: row.updated_at, id: row.id }), "utf8").toString("base64url");
}

export function decodeCursor(cursor) {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH || !CURSOR_RE.test(cursor)) {
    fail("invalid_query", { reason: "invalid_cursor" });
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    fail("invalid_query", { reason: "invalid_cursor" });
  }
  if (!isPlainObject(parsed) || Object.keys(parsed).sort().join(",") !== "id,updated_at") {
    fail("invalid_query", { reason: "invalid_cursor" });
  }
  if (!isUuid(parsed.id) || typeof parsed.updated_at !== "string" || !Number.isFinite(Date.parse(parsed.updated_at))) {
    fail("invalid_query", { reason: "invalid_cursor" });
  }
  return Object.freeze({ updated_at: parsed.updated_at, id: parsed.id });
}

function compareRows(a, b) {
  if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function afterCursor(row, cursor) {
  if (row.updated_at !== cursor.updated_at) return row.updated_at < cursor.updated_at;
  return row.id > cursor.id;
}

/**
 * @param {object} options
 * @param {string[]} options.filters   equality filters accepted from the caller
 * @param {string[]} options.searchable fields matched by `q` (already-projected strings)
 * @param {number} options.defaultLimit
 * @param {number} options.maxLimit
 */
export function createQuery({
  filters = [],
  searchable = [],
  defaultLimit = 50,
  maxLimit = 200,
} = {}) {
  if (!Array.isArray(filters) || !Array.isArray(searchable)) throw new TypeError("Invalid query configuration.");
  if (!isPositiveInteger(defaultLimit, maxLimit) || !isPositiveInteger(maxLimit, 200)) {
    throw new TypeError("Invalid query limits.");
  }
  const allowed = new Set([...filters, "limit", "cursor", ...(searchable.length ? ["q"] : [])]);

  function parse(raw = {}) {
    if (!isPlainObject(raw)) fail("invalid_query", { reason: "query_not_object" });
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) fail("invalid_query", { reason: "unsupported_filter" });
    }
    const parsed = { limit: defaultLimit, cursor: null, q: null, equals: Object.create(null) };
    if (raw.limit !== undefined && raw.limit !== null) {
      if (!isPositiveInteger(raw.limit, maxLimit)) fail("invalid_query", { reason: "invalid_limit" });
      parsed.limit = raw.limit;
    }
    if (raw.cursor !== undefined && raw.cursor !== null) parsed.cursor = decodeCursor(raw.cursor);
    if (raw.q !== undefined && raw.q !== null) {
      if (typeof raw.q !== "string" || raw.q.length > 128) fail("invalid_query", { reason: "invalid_search" });
      parsed.q = raw.q;
    }
    for (const field of filters) {
      const value = raw[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string" || value.length === 0 || value.length > 120) {
        fail("invalid_query", { reason: "invalid_filter" });
      }
      parsed.equals[field] = value;
    }
    return Object.freeze(parsed);
  }

  function run(rows, raw = {}) {
    if (!Array.isArray(rows)) fail("invalid_query", { reason: "rows_not_array" });
    const parsed = parse(raw);
    const terms = parsed.q ? normalizeText(parsed.q).split(/\s+/).filter(Boolean) : [];

    const matched = [];
    outer: for (const row of rows) {
      for (const [field, value] of Object.entries(parsed.equals)) {
        if (row[field] !== value) continue outer;
      }
      if (terms.length > 0) {
        let text = null;
        for (const term of terms) {
          if (text === null) {
            const parts = [];
            for (const field of searchable) {
              const value = row[field];
              if (typeof value === "string" && value.length > 0) parts.push(value);
            }
            text = normalizeText(parts.join(" "));
          }
          if (!text.includes(term)) continue outer;
        }
      }
      matched.push(row);
    }

    matched.sort(compareRows);

    let start = 0;
    if (parsed.cursor) {
      // Rows are ordered updated_at desc; resume strictly after the cursor pair.
      start = matched.findIndex((row) => afterCursor(row, parsed.cursor));
      if (start === -1) start = matched.length;
    }
    const page = matched.slice(start, start + parsed.limit);
    const hasMore = start + page.length < matched.length;

    return Object.freeze({
      items: Object.freeze(page),
      // The full authorized match set, before paging: aggregates must not be computed
      // from a single page.
      matched: Object.freeze(matched),
      pagination: Object.freeze({
        limit: parsed.limit,
        returned: page.length,
        has_more: hasMore,
        next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
        order: ORDER,
      }),
      // The total is measured after authorization and filters, never before.
      counts: Object.freeze({ total: matched.length, basis: "scoped_rows" }),
      applied: Object.freeze({ ...parsed.equals, q: parsed.q }),
    });
  }

  return Object.freeze({ parse, run, allowed: Object.freeze([...allowed]) });
}

/** Rebuild a portal.v1 pagination block for a page of projected rows. */
export function pageOf(rows, { limit = 50 } = {}) {
  if (!Array.isArray(rows)) throw new TypeError("pageOf needs rows.");
  const page = rows.slice(0, limit);
  const hasMore = rows.length > page.length;
  return Object.freeze({
    items: page,
    pagination: Object.freeze({
      limit,
      returned: page.length,
      has_more: hasMore,
      next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
      order: ORDER,
    }),
  });
}

/** Keep only the requested fields; used to keep projections minimal. */
export function pick(row, fields) {
  const out = {};
  for (const field of fields) if (Object.hasOwn(row, field)) out[field] = row[field];
  return out;
}

export { isNonEmptyString };
