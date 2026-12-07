import { CONTRACT, DEFAULT_LIMIT, MAX_LIMIT, PAGE_ORDER, isResource } from './contract.mjs';
import { invalidRequest, notFound, outOfScope } from './errors.mjs';

const encodeCursor = (row, resource) =>
  Buffer.from(JSON.stringify({ r: resource, u: row.updated_at, i: row.id }), 'utf8').toString('base64url');

function decodeCursor(cursor, resource) {
  const reject = () => invalidRequest('cursor', 'Cursor is not valid for this resource.');
  if (typeof cursor !== 'string' || cursor.length === 0) throw reject();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw reject();
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.r !== resource ||
    typeof parsed.u !== 'string' ||
    typeof parsed.i !== 'string'
  ) {
    throw reject();
  }
  return parsed;
}

/** Contract order: `updated_at desc, id asc` (x-sam.pagination.order). */
function inContractOrder(rows) {
  return [...rows].sort((a, b) => {
    if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

/**
 * Read store over projected rows.
 *
 * It paginates and orders; it never joins, enriches or writes. When the HTTP
 * layer passes the workspace derived from the session, the collection is
 * filtered to that workspace only — the caller never names the scope itself.
 * A workspace this store holds no rows for is `out_of_scope`, not an empty page.
 */
export function createStore({ rows, provenance }) {
  const collections = Object.fromEntries(
    Object.entries(rows).map(([resource, list]) => {
      if (!isResource(resource)) throw new TypeError(`Resource not in this story: ${resource}`);
      const ordered = inContractOrder(list);
      const seen = new Set();
      for (const row of ordered) {
        if (seen.has(row.id)) throw new TypeError(`Duplicate identifier in ${resource}`);
        seen.add(row.id);
      }
      return [resource, ordered];
    }),
  );

  const workspaces = new Set(
    Object.values(rows)
      .flat()
      .map((row) => row.workspace_id),
  );

  const visible = (resource, workspaceId) =>
    workspaceId === undefined
      ? collections[resource]
      : collections[resource].filter((row) => row.workspace_id === workspaceId);

  const page = (resource, { limit, cursor, workspaceId }) => {
    const ordered = visible(resource, workspaceId);
    let start = 0;
    if (cursor !== undefined) {
      const key = decodeCursor(cursor, resource);
      start = ordered.findIndex((row) => row.updated_at === key.u && row.id === key.i) + 1;
      if (start === 0) throw invalidRequest('cursor', 'Cursor is not valid for this resource.');
    }
    const items = ordered.slice(start, start + limit);
    const hasMore = start + items.length < ordered.length;
    const last = items.at(-1);
    return {
      items,
      total: ordered.length,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeCursor(last, resource) : null,
    };
  };

  return Object.freeze({
    resources: () => Object.keys(collections),
    provenance: () => structuredClone(provenance),
    limits: Object.freeze({ default: DEFAULT_LIMIT, max: MAX_LIMIT, order: PAGE_ORDER }),
    /** One `portal.v1` collection document for `resource`. */
    document(resource, { limit, cursor, generatedAt, workspaceId }) {
      if (!isResource(resource)) throw notFound('Resource not found.');
      if (workspaceId !== undefined && !workspaces.has(workspaceId)) throw outOfScope();
      const { items, total, has_more, next_cursor } = page(resource, { limit, cursor, workspaceId });
      return {
        contract_version: CONTRACT['x-sam'].contract_version,
        resource,
        generated_at: generatedAt,
        provenance: structuredClone(provenance),
        pagination: { limit, returned: items.length, has_more, next_cursor, order: PAGE_ORDER },
        // Synthetic rows are not a measurement of an OMS collection: no total
        // is claimed and the basis says so. `total` above only drives pagination.
        counts: { total: null, basis: 'unavailable' },
        truncated: has_more,
        items: structuredClone(items),
      };
    },
  });
}
