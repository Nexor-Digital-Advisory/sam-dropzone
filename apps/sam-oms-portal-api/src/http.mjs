import { randomUUID } from 'node:crypto';

import {
  CONTRACT,
  CONTRACT_VERSION,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  assertEmittable,
  defFor,
  isDeclaredReadResource,
  isResource,
} from './contract.mjs';
import {
  HttpError,
  forbiddenActorField,
  invalidRequest,
  methodNotAllowed,
  notFound,
  outOfScope,
  rateLimited,
  unavailable,
  unknownField,
} from './errors.mjs';
import { createSessionBoundary } from './session.mjs';
import { createDataBridge, operationFromPath, parseDataParams, dispatchData, BINDING as DEFAULT_BINDING } from './data-http.mjs';
import { DataError } from '../../sam-portal-data/src/errors.mjs';
import { publicResponse } from '../../sam-portal-data/src/public-contract.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

/** Hard cap on anything a client may send as a body. Reads take none at all. */
const MAX_BODY_BYTES = 16 * 1024;

/** Query parameters this build defines. Anything else is `unknown_field`. */
const ALLOWED_PARAMS = new Set(['limit', 'cursor', 'status', 'priority', 'project_id']);

/** Query parameters admitted on the `/v1/data/*` surface. */
const DATA_ALLOWED_PARAMS = new Set([
  'limit', 'cursor', 'id', 'code', 'source', 'resource', 'project_id', 'projectId', 'work_item_id',
  'workspace_id', 'resource_type', 'resource_id',
]);

/** Names a client may not use to scope a read itself. The contract resolves the
 * acting identity and its scope server-side, so these are refused, not ignored:
 * silently dropping them would let a caller believe it had narrowed the read. */
const ACTOR_PARAMS = new Set([
  'actor',
  'actor_id',
  'approver',
  'approver_id',
  'authority',
  'authority_ref',
  'capacity',
  'principal',
  'principal_id',
  'role',
  'roles',
  'scope',
  'session',
  'session_id',
  'sub',
  'tenant',
  'user',
  'user_id',
  'workspace',
  'workspace_id',
]);

/** Rejects unknown and identity-bearing query parameters before any read. */
function assertDataQuery(params, operation = null) {
  const seen = new Set();
  const revocation = operation === 'data.authorization.revocation';
  for (const name of params.keys()) {
    if (seen.has(name)) throw invalidRequest(name, 'Query parameter is repeated.');
    seen.add(name);
    const lower = name.toLowerCase();
    if (ACTOR_PARAMS.has(lower) && !(revocation && (lower === 'workspace_id'))) throw forbiddenActorField(name);
    if (!DATA_ALLOWED_PARAMS.has(name)) throw unknownField(name);
  }
}

function assertQuery(params) {
  const seen = new Set();
  for (const name of params.keys()) {
    // A parameter given twice is ambiguous: the server cannot know which
    // value the caller meant, so the request is rejected rather than
    // silently taking the first one.
    if (seen.has(name)) throw invalidRequest(name, 'Query parameter is repeated.');
    seen.add(name);
    if (ACTOR_PARAMS.has(name.toLowerCase())) throw forbiddenActorField(name);
    if (!ALLOWED_PARAMS.has(name)) throw unknownField(name);
  }
}

function parseOptionalEnum(params, name, allowed) {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (raw === 'null') return null;
  if (!allowed.includes(raw)) {
    throw invalidRequest(name, `${name} must be one of: ${allowed.join(', ')}, null.`);
  }
  return raw;
}

function parseOptionalUuid(params, name) {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (raw === 'null') return null;
  if (!UUID.test(raw)) throw invalidRequest(name, `${name} must be a UUID or null.`);
  return raw;
}

function parseLimit(params) {
  const raw = params.get('limit');
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^[1-9][0-9]{0,3}$/.test(raw)) {
    throw invalidRequest('limit', `limit must be an integer between 1 and ${MAX_LIMIT}.`);
  }
  const limit = Number(raw);
  if (limit > MAX_LIMIT) throw invalidRequest('limit', `limit must be an integer between 1 and ${MAX_LIMIT}.`);
  return limit;
}

function normalizePath(pathname) {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

/**
 * Fixed-window budget per principal. Sized for a single operator, not for a
 * public API: when it is exhausted the answer is `rate_limited` + Retry-After,
 * never a queue.
 */
function createBudget({ limit, windowMs, clock }) {
  const buckets = new Map();
  const prune = (now) => {
    for (const [key, bucket] of buckets) if (now - bucket.start >= windowMs) buckets.delete(key);
  };
  return (key) => {
    const now = clock();
    if (buckets.size > 512) prune(now);
    const bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      buckets.set(key, { start: now, count: 1 });
      return null;
    }
    bucket.count += 1;
    return bucket.count > limit ? (bucket.start + windowMs - now) / 1000 : null;
  };
}

/**
 * GET-only HTTP boundary speaking `portal.v1`.
 *
 * Order of enforcement, deliberately: body shape, then session, then budget,
 * then method, then resource. Unknown paths never tell an anonymous caller
 * whether the path existed. Documents are validated against the published
 * contract immediately before they are written, and a document that fails for
 * any reason other than the reported provenance deltas becomes a `500 internal`
 * instead of reaching a client.
 *
 * The workspace used to filter reads comes from the verified session only.
 * `session` defaults to the closed boundary: with no provider configured every
 * `/v1` request is `401 unauthenticated`.
 */
function mapDataError(error) {
  switch (error.code) {
    case 'not_authorized':
    case 'revoked':
      return error.code === 'revoked' ? unauthenticated('Session is not valid.') : outOfScope('Requested scope is not available to this session.');
    case 'not_found':
      return notFound('Resource not found.');
    case 'invalid_query':
    case 'invalid_reference':
      return invalidRequest(null, 'The request is not valid.');
    case 'unavailable':
      return unavailable('The data source is unavailable.');
    case 'conflict':
      return new HttpError({ status: 409, code: 'conflict', message: 'The request conflicts with the current state.' });
    default:
      return new HttpError({ status: 500, code: 'internal', message: 'Request failed.' });
  }
}

export function createApp({
  store,
  dataSource = null,
  session = createSessionBoundary({}),
  rateLimit = { limit: 60, windowMs: 60_000 },
  log = () => {},
  now = () => new Date(),
  newRequestId = randomUUID,
  query = null,
  bindingId = null,
  authorizeSource = null,
}) {
  const spend = createBudget({ limit: rateLimit.limit, windowMs: rateLimit.windowMs, clock: () => now().getTime() });
  const resolvedBinding = bindingId ?? DEFAULT_BINDING;

  /** Resolve the DATA source for a verified session. An injected `dataSource`
   * (object with `.read`) is honoured as-is for compatibility; otherwise a
   * per-request source is built from the trusted session. */
  const resolveData = (held) => {
    if (dataSource && typeof dataSource.read === 'function') return dataSource;
    if (typeof dataSource === 'function') return dataSource(held);
    return createDataBridge({
      query: typeof query === 'function' ? query : null,
      session: { principalId: held.principal_id, workspaceId: held.workspace_id, bindingId: resolvedBinding },
      authorizeSource: typeof authorizeSource === 'function' ? authorizeSource : null,
      now,
    });
  };

  const errorDocument = (error, requestId) => ({
    contract_version: CONTRACT_VERSION,
    error: {
      code: error.code,
      message: error.message,
      field: error.field,
      retryable: error.retryable,
      request_id: requestId,
    },
  });

  return async function handle(req, res) {
    const startedAt = now().getTime();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && UUID.test(incoming) ? incoming : newRequestId();
    let status = 200;
    let code = 'ok';
    let route = 'unmatched';
    let payload;

    try {
      const url = new URL(req.url ?? '/', 'http://portal.invalid');
      const pathname = normalizePath(url.pathname);
      const segments = pathname.split('/').filter(Boolean);

      if (pathname === '/healthz') {
        route = 'healthz';
        if (req.method !== 'GET') throw methodNotAllowed();
        // Operational, outside the data contract: no resource, no scope, no
        // contract-shaped body. It claims nothing about data or identity.
        payload = {
          status: 'ok',
          contract_version: CONTRACT_VERSION,
          contract_status: CONTRACT['x-sam'].status,
          read_only: true,
          accepted_production: false,
          // Operational rotation state, like the issuer's health document. It
          // says nothing about data or identity and lets the rotation script
          // confirm that this process loaded the expected keys.
          ...(session.key_count > 0
            ? {
                key_rotation: session.key_count > 1 ? 'dual' : 'single',
                accepted_keys: session.key_count,
              }
            : {}),
        };
      } else if (segments.length >= 2 && segments[0] === 'v1') {
        route = 'v1';
        // Reads take no body. Refuse it before authentication so an oversized
        // upload is rejected without any of it being buffered or parsed.
        const declared = Number(req.headers['content-length'] ?? 0);
        const isDataRecovery = segments[1] === 'data' && segments.slice(2).join('.').replace(/\.+/g, '.') === 'recovery.read';
        if (!isDataRecovery && (
          req.headers['transfer-encoding'] !== undefined ||
          (Number.isFinite(declared) && declared > 0) ||
          declared > MAX_BODY_BYTES
        )) {
          throw invalidRequest(null, 'Request bodies are not accepted.');
        }

        const held = session.authenticate(req.headers.authorization);
        const retryAfter = spend(held.principal_id);
        if (retryAfter !== null) throw rateLimited(retryAfter);

        if (segments[1] !== 'data' && req.method !== 'GET') throw methodNotAllowed();

        if (segments[1] !== 'data') assertQuery(url.searchParams);

        // DATA operations mount under /v1/data/* and are additive to portal.v1.
        if (segments[1] === 'data') {
          route = 'v1/data';
          if (req.method !== 'GET' && !(segments.join('.').includes('recovery'))) {
            // recovery.read is POST per spec; allow POST for it.
          }
          const opSegments = segments.slice(2);
          const operation = operationFromPath(opSegments);
          assertDataQuery(url.searchParams, operation);
          const params = parseDataParams(url, opSegments);
          // recovery.read is the only POST operation.
          if (operation === 'data.recovery.read' && req.method === 'POST') {
            // fall through
          } else if (req.method !== 'GET') {
            throw methodNotAllowed();
          }
          let body = null;
          if (req.method === 'POST') {
            // Read a small JSON body for recovery.read (resource, workspace_id).
            // Cap the body at MAX_BODY_BYTES and reject chunked transfer up front.
            if (req.headers['transfer-encoding'] !== undefined) throw invalidRequest(null, 'Request body is too large.');
            const chunks = [];
            let total = 0;
            for await (const chunk of req) {
              total += chunk.length;
              if (total > MAX_BODY_BYTES) throw new HttpError({ status: 413, code: 'payload_too_large', message: 'Request body is too large.', retryable: false });
              chunks.push(chunk);
            }
            const raw = Buffer.concat(chunks).toString('utf8');
            if (raw) {
              try { body = JSON.parse(raw); } catch { throw invalidRequest(null, 'Invalid JSON body.'); }
            }
            if (body && typeof body === 'object') {
              if (body.resource) params.resource = body.resource;
              if (body.workspace_id) params.workspace_id = body.workspace_id;
            }
          }
          const data = resolveData(held);
          const envelope = await dispatchData(data, operation, params);
          payload = publicResponse(envelope);
        } else {

        const resource = segments[1];
        if (segments.length !== 2) throw notFound('Resource not found.');
        if (!isResource(resource)) {
          // A resource the contract names as a *read* but this build does not
          // serve is `unavailable` (503, retryable), not `not_found`: it
          // exists, and saying otherwise would be false. Write targets and
          // unknown names are not reads, so they stay 404.
          if (isDeclaredReadResource(resource)) {
            throw unavailable(`${resource} is declared by the contract and not served by this build.`);
          }
          throw notFound('Resource not found.');
        }
        route = `v1/${resource}`;
        const limit = parseLimit(url.searchParams);
        const cursor = url.searchParams.get('cursor') ?? undefined;
        const generatedAt = now().toISOString();
        const workspaceId = held.workspace_id;
        const filters = {};
        if (resource === 'projects') {
          filters.status = parseOptionalEnum(
            url.searchParams,
            'status',
            CONTRACT.$defs.projectsQuery.properties.status.enum.filter((value) => value !== null),
          );
          filters.priority = parseOptionalEnum(
            url.searchParams,
            'priority',
            CONTRACT.$defs.projectsQuery.properties.priority.enum.filter((value) => value !== null),
          );
        } else if (resource === 'tasks') {
          filters.status = parseOptionalEnum(
            url.searchParams,
            'status',
            CONTRACT.$defs.tasksQuery.properties.status.enum.filter((value) => value !== null),
          );
          filters.priority = parseOptionalEnum(
            url.searchParams,
            'priority',
            CONTRACT.$defs.tasksQuery.properties.priority.enum.filter((value) => value !== null),
          );
          filters.projectId = parseOptionalUuid(url.searchParams, 'project_id');
        }
        const document = store.document(resource, {
          limit,
          cursor,
          generatedAt,
          workspaceId,
          status: filters.status,
          priority: filters.priority,
          projectId: filters.projectId,
        });
        payload = assertEmittable(document, defFor(resource, 'response'));
        }
      } else {
        if (req.method !== 'GET') throw methodNotAllowed();
        throw notFound();
      }
    } catch (error) {
      if (error instanceof DataError) error = mapDataError(error);
      if (error instanceof HttpError) {
        status = error.status;
        code = error.code;
        payload = errorDocument(error, requestId);
        for (const [header, value] of Object.entries(error.headers)) res.setHeader(header, value);
      } else {
        // Logged by name only. A contract violation is a defect in this
        // service, not a client error, and its detail stays server-side.
        log({
          request_id: requestId,
          event: error?.name === 'ContractViolation' ? 'contract_violation' : 'unhandled_error',
          error_name: error?.name ?? 'UnknownError',
          errors: error?.errors?.length ?? undefined,
          route,
        });
        status = 500;
        code = 'internal';
        payload = errorDocument(
          new HttpError({ status: 500, code: 'internal', message: 'Request failed.' }),
          requestId,
        );
      }
    }

    for (const [header, value] of Object.entries(SAFE_HEADERS)) res.setHeader(header, value);
    res.setHeader('x-request-id', requestId);
    res.statusCode = status;
    res.end(JSON.stringify(payload));
    log({
      event: 'request',
      request_id: requestId,
      method: req.method,
      route,
      status,
      code,
      duration_ms: now().getTime() - startedAt,
    });
  };
}
