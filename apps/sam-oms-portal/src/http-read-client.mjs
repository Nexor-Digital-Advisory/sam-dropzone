// Read-only HTTP transport for portal.v1 projects/tasks envelopes.
// Pure transport: returns the server envelope unmodified. Query filters are
// requests only; the backend must derive and enforce authenticated scope.

const BASE_KEYS = ['workspace_id', 'status', 'priority', 'limit', 'cursor'];

const RESOURCES = Object.freeze({
  projects: { path: '/v1/projects', keys: new Set(BASE_KEYS) },
  tasks: { path: '/v1/tasks', keys: new Set([...BASE_KEYS, 'project_id']) },
});

const ALLOWED_OPTIONS = new Set(['fetchImpl', 'timeoutMs']);
const MAX_TIMEOUT_MS = 60000;
// The whole header value must be application/json or application/*+json plus
// optional ";" parameters (name=token or name="quoted-string"). Anchored at both
// ends, so lookalikes (application/json-seq), combined media types
// ("application/json, text/html") and unterminated quotes are rejected, while
// commas inside a quoted parameter value remain legal.
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED = '"(?:[\\t \\x21\\x23-\\x5B\\x5D-\\x7E\\x80-\\xFF]|\\\\[\\t \\x21-\\x7E\\x80-\\xFF])*"';
const OWS = '[ \\t]*';
const JSON_CONTENT_TYPE = new RegExp(
  `^application/(?:${TOKEN}\\+)?json(?:${OWS};${OWS}${TOKEN}=(?:${TOKEN}|${QUOTED}))*${OWS}$`,
  'i',
);

export class PortalReadError extends Error {
  constructor(kind, message, status = null) {
    super(message);
    this.name = 'PortalReadError';
    this.kind = kind;
    this.status = status;
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const invalidQuery = (message) => new PortalReadError('invalid_query', message);
const malformed = () =>
  new PortalReadError('malformed', 'The portal service returned an unexpected response.');
const timeout = () =>
  new PortalReadError('timeout', 'The portal request timed out. Try again.');

function buildSearch(resource, query) {
  if (!isPlainObject(query)) throw invalidQuery('Query must be a plain object.');
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (!RESOURCES[resource].keys.has(key)) {
      throw invalidQuery('Query contains an unsupported parameter.');
    }
    if (value === undefined || value === null) continue;
    if (key === 'limit') {
      if (!Number.isInteger(value) || value < 1 || value > 200) {
        throw invalidQuery('limit must be an integer from 1 to 200.');
      }
    } else if (typeof value !== 'string' || value === '') {
      throw invalidQuery('Query values must be non-empty strings.');
    } else if (key === 'cursor' && value.length > 512) {
      throw invalidQuery('cursor must be at most 512 characters.');
    }
    params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `?${search}` : '';
}

function statusError(status) {
  if (status === 401) {
    return new PortalReadError('unauthenticated', 'Sign-in is required to read portal data.', status);
  }
  if (status === 403) {
    return new PortalReadError('forbidden', 'You do not have access to this portal data.', status);
  }
  if (status >= 500) {
    return new PortalReadError('server', 'The portal service is unavailable. Try again later.', status);
  }
  return new PortalReadError('http', 'The portal service rejected the request.', status);
}

// Minimal envelope shape check; full JSON Schema validation lives elsewhere.
function isEnvelope(body, resource) {
  return (
    isPlainObject(body) &&
    body.contract_version === 'portal.v1' &&
    body.resource === resource &&
    typeof body.generated_at === 'string' &&
    isPlainObject(body.provenance) &&
    isPlainObject(body.pagination) &&
    isPlainObject(body.counts) &&
    typeof body.truncated === 'boolean' &&
    Array.isArray(body.items) &&
    body.items.every(isPlainObject)
  );
}

export function createPortalReadClient(options = {}) {
  if (!isPlainObject(options) || Object.keys(options).some((key) => !ALLOWED_OPTIONS.has(key))) {
    throw new TypeError('Only fetchImpl and timeoutMs options are supported.');
  }
  const { fetchImpl = globalThis.fetch, timeoutMs = 10000 } = options;
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be greater than 0 and at most ${MAX_TIMEOUT_MS}.`);
  }
  const fetchFn = fetchImpl; // called unbound to avoid "Illegal invocation" in browsers

  async function read(resource, query) {
    const url = RESOURCES[resource].path + buildSearch(resource, query);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      let response;
      try {
        response = await fetchFn(url, {
          method: 'GET',
          mode: 'same-origin', // block cross-origin targets, e.g. via a hostile <base href>
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
      } catch {
        throw timedOut
          ? timeout()
          : new PortalReadError('network', 'The portal service could not be reached.');
      }

      if (!response || typeof response.status !== 'number') throw malformed();
      if (!response.ok) throw statusError(response.status);

      const contentType = response.headers?.get?.('content-type') ?? '';
      if (!JSON_CONTENT_TYPE.test(contentType)) throw malformed();

      let body;
      try {
        body = JSON.parse(await response.text());
      } catch {
        throw timedOut ? timeout() : malformed();
      }
      if (!isEnvelope(body, resource)) throw malformed();
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    listProjects: (query = {}) => read('projects', query),
    listTasks: (query = {}) => read('tasks', query),
  });
}
