// Read-only OMS source for the portal API (story MVP-CC-OMS-SOURCE-01).
// `query` is a trusted, server-injected node-postgres-style callback bound to the
// service's separately admitted credential. Final human/workspace authorization is
// performed inside the fixed SQL functions. Database timeouts must be configured
// by the runtime deployment; this module does not cancel queries or retry.

const CONTRACT_VERSION = 'portal.v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_CURSOR_BYTES = 512;
const MAX_TEXT_FILTER = 64;

const SAFE_MESSAGES = Object.freeze({
  invalid_request: 'The request is not valid.',
  forbidden: 'Access to this workspace is not permitted.',
  invalid_query: 'The query was rejected.',
  unavailable: 'The OMS source is unavailable.',
  bad_result: 'The OMS source returned an unexpected result.',
});

export class OmsReadError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(SAFE_MESSAGES, code) ? code : 'unavailable';
    super(SAFE_MESSAGES[safe]);
    this.name = 'OmsReadError';
    this.code = safe;
  }
}

const SQL = Object.freeze({
  projects:
    'SELECT oms.portal_list_projects($1::uuid,$2::integer,$3::text,$4::text,$5::timestamptz,$6::uuid) AS result',
  tasks:
    'SELECT oms.portal_list_tasks($1::uuid,$2::uuid,$3::integer,$4::text,$5::text,$6::timestamptz,$7::uuid) AS result',
});

const ALLOWED_FILTERS = Object.freeze({
  projects: new Set(['status', 'priority', 'limit', 'cursor', 'workspace_id']),
  tasks: new Set(['status', 'priority', 'limit', 'cursor', 'workspace_id', 'project_id']),
});

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const reject = (code) => {
  throw new OmsReadError(code);
};

function isIsoTimestamp(v) {
  return typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v);
}

function parseLimit(value) {
  if (value === undefined || value === null) return 50;
  if (!Number.isInteger(value) || value < 1 || value > 200) reject('invalid_request');
  return value;
}

function parseTextFilter(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT_FILTER) reject('invalid_request');
  return value;
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null) return { updatedAt: null, id: null };
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > MAX_CURSOR_BYTES || !BASE64URL_RE.test(cursor)) {
    reject('invalid_request');
  }
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    reject('invalid_request');
  }
  if (!isPlainObject(decoded)) reject('invalid_request');
  const keys = Object.keys(decoded).sort().join(',');
  if (keys !== 'id,updated_at' || !isIsoTimestamp(decoded.updated_at) || !isUuid(decoded.id)) reject('invalid_request');
  return { updatedAt: decoded.updated_at, id: decoded.id };
}

function encodeCursor(raw) {
  if (!isPlainObject(raw) || !isIsoTimestamp(raw.updated_at) || !isUuid(raw.id)) reject('bad_result');
  const encoded = Buffer.from(JSON.stringify({ updated_at: raw.updated_at, id: raw.id }), 'utf8').toString('base64url');
  if (encoded.length > MAX_CURSOR_BYTES) reject('bad_result');
  return encoded;
}

function resolveWorkspace(session) {
  const workspaceId = session?.workspaceId;
  if (!isUuid(workspaceId)) reject('forbidden');
  return workspaceId;
}

function parseFilters(resource, workspaceId, filters) {
  if (!isPlainObject(filters)) reject('invalid_request');
  for (const key of Object.keys(filters)) {
    if (!ALLOWED_FILTERS[resource].has(key)) reject('invalid_request');
  }
  if (filters.workspace_id !== undefined && filters.workspace_id !== workspaceId) reject('forbidden');
  const parsed = {
    limit: parseLimit(filters.limit),
    status: parseTextFilter(filters.status),
    priority: parseTextFilter(filters.priority),
    cursor: decodeCursor(filters.cursor),
    projectId: null,
  };
  if (resource === 'tasks' && filters.project_id !== undefined && filters.project_id !== null) {
    if (!isUuid(filters.project_id)) reject('invalid_request');
    parsed.projectId = filters.project_id;
  }
  return parsed;
}

function buildValues(resource, workspaceId, f) {
  return resource === 'projects'
    ? [workspaceId, f.limit, f.status, f.priority, f.cursor.updatedAt, f.cursor.id]
    : [workspaceId, f.projectId, f.limit, f.status, f.priority, f.cursor.updatedAt, f.cursor.id];
}

function mapDbError(err) {
  if (err instanceof OmsReadError) return err;
  if (err?.code === 'SAM02') return new OmsReadError('forbidden');
  if (err?.code === 'SAM03') return new OmsReadError('invalid_query');
  return new OmsReadError('unavailable');
}

const nullable = (v) => (v === undefined ? null : v);

const PROJECTORS = Object.freeze({
  projects: (r) => ({
    id: r.id,
    workspace_id: r.workspace_id,
    portfolio_id: null,
    code: r.code,
    name: r.name,
    // portal.v1 requires a string (empty allowed); the DB column is nullable.
    objective: r.objective ?? '',
    status: r.status,
    priority: r.priority,
    owner_principal_id: nullable(r.owner_principal_id),
    owner_label: null,
    target_date: nullable(r.target_date),
    updated_at: r.updated_at,
  }),
  tasks: (r) => ({
    id: r.id,
    workspace_id: r.workspace_id,
    project_id: r.project_id,
    code: r.code,
    title: r.title,
    status: r.status,
    priority: r.priority,
    work_type: nullable(r.work_type),
    owner_id: nullable(r.owner_id),
    owner_label: null,
    target_at: nullable(r.target_at),
    updated_at: r.updated_at,
  }),
});

function checkResult(resource, workspaceId, output) {
  const rows = output?.rows;
  if (!Array.isArray(rows) || rows.length !== 1) reject('bad_result');
  const result = rows[0]?.result;
  if (!isPlainObject(result)) reject('bad_result');
  if (result.resource !== resource || result.workspace_id !== workspaceId) reject('bad_result');
  if (!Array.isArray(result.rows)) reject('bad_result');
  if (!Number.isInteger(result.total) || result.total < 0) reject('bad_result');
  if (typeof result.has_more !== 'boolean') reject('bad_result');
  for (const row of result.rows) {
    if (!isPlainObject(row) || row.workspace_id !== workspaceId || !isUuid(row.id)) reject('bad_result');
  }
  if (result.rows.length > result.total) reject('bad_result');
  const hasCursor = result.next_cursor !== null && result.next_cursor !== undefined;
  if (result.has_more !== hasCursor) reject('bad_result');
  return result;
}

export function createOmsReadSource({ query, validateDocument, now = () => new Date() } = {}) {
  if (typeof query !== 'function' || typeof validateDocument !== 'function') {
    throw new TypeError('createOmsReadSource requires query and validateDocument callbacks');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  async function list(resource, session, filters) {
    const workspaceId = resolveWorkspace(session);
    const parsed = parseFilters(resource, workspaceId, filters);

    let output;
    try {
      output = await query(SQL[resource], buildValues(resource, workspaceId, parsed));
    } catch (err) {
      throw mapDbError(err);
    }

    const result = checkResult(resource, workspaceId, output);
    const items = result.rows.map(PROJECTORS[resource]);
    const timestamp = now().toISOString();

    const envelope = {
      contract_version: CONTRACT_VERSION,
      resource,
      generated_at: timestamp,
      provenance: {
        source: 'postgresql:oms',
        contract_version: CONTRACT_VERSION,
        mode: 'live',
        authorization: 'server_authorized_scope',
        scope: { workspace_id: workspaceId, label: 'Authorized workspace' },
        observed_at: timestamp,
        read_only: true,
      },
      pagination: {
        limit: parsed.limit,
        returned: items.length,
        has_more: result.has_more,
        next_cursor: result.has_more ? encodeCursor(result.next_cursor) : null,
        order: 'updated_at_desc_id_asc',
      },
      counts: { total: result.total, basis: 'scoped_rows' },
      truncated: false,
      items,
    };

    let errors;
    try {
      errors = await validateDocument(envelope, `${resource}Response`);
    } catch {
      reject('bad_result');
    }
    if (!Array.isArray(errors) || errors.length !== 0) reject('bad_result');
    return envelope;
  }

  return Object.freeze({
    listProjects: (session, filters = {}) => list('projects', session, filters),
    listTasks: (session, filters = {}) => list('tasks', session, filters),
  });
}
