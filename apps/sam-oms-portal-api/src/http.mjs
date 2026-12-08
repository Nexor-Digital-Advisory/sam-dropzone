import { randomUUID } from 'node:crypto';

import {
  CONTRACT,
  CONTRACT_VERSION,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  assertEmittable,
  defFor,
  isDeclaredResource,
  isResource,
} from './contract.mjs';
import {
  HttpError,
  forbiddenActorField,
  invalidRequest,
  methodNotAllowed,
  notFound,
  rateLimited,
  unavailable,
  unknownField,
} from './errors.mjs';
import { createSessionBoundary } from './session.mjs';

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
const ALLOWED_PARAMS = new Set(['limit', 'cursor']);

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
function assertQuery(params) {
  for (const name of params.keys()) {
    if (ACTOR_PARAMS.has(name.toLowerCase())) throw forbiddenActorField(name);
    if (!ALLOWED_PARAMS.has(name)) throw unknownField(name);
  }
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
export function createApp({
  store,
  session = createSessionBoundary({}),
  rateLimit = { limit: 60, windowMs: 60_000 },
  log = () => {},
  now = () => new Date(),
  newRequestId = randomUUID,
}) {
  const spend = createBudget({ limit: rateLimit.limit, windowMs: rateLimit.windowMs, clock: () => now().getTime() });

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

  return function handle(req, res) {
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
        if (
          req.headers['transfer-encoding'] !== undefined ||
          (Number.isFinite(declared) && declared > 0) ||
          declared > MAX_BODY_BYTES
        ) {
          throw invalidRequest(null, 'Request bodies are not accepted.');
        }

        const held = session.authenticate(req.headers.authorization);
        const retryAfter = spend(held.principal_id);
        if (retryAfter !== null) throw rateLimited(retryAfter);

        if (req.method !== 'GET') throw methodNotAllowed();

        assertQuery(url.searchParams);

        const resource = segments[1];
        if (segments.length !== 2) throw notFound('Resource not found.');
        if (!isResource(resource)) {
          // A resource the contract names but this build does not serve is
          // `unavailable` (503, retryable), not `not_found`: it exists, and
          // saying otherwise would be false.
          if (isDeclaredResource(resource)) {
            throw unavailable(`${resource} is declared by the contract and not served by this build.`);
          }
          throw notFound('Resource not found.');
        }
        route = `v1/${resource}`;
        const document = store.document(resource, {
          limit: parseLimit(url.searchParams),
          cursor: url.searchParams.get('cursor') ?? undefined,
          generatedAt: now().toISOString(),
          workspaceId: held.workspace_id,
        });
        payload = assertEmittable(document, defFor(resource, 'response'));
      } else {
        if (req.method !== 'GET') throw methodNotAllowed();
        throw notFound();
      }
    } catch (error) {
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
      request_id: requestId,
      method: req.method,
      route,
      status,
      code,
      duration_ms: now().getTime() - startedAt,
    });
  };
}
