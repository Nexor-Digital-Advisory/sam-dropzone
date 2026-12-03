/**
 * Focused HTTP harness for the `portal.v1` read service.
 *
 * It starts the real `createApp` HTTP boundary over an ephemeral loopback
 * port, with synthetic fixture rows and signed sessions minted in-process.
 * Nothing here touches a database, a deployment, production write endpoints
 * or a real credential.
 *
 * The service is read-only by design, so the write cases in
 * `http-contract.test.mjs` are reported as BLOCKED instead of simulated.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

import { assertEmittable, defFor } from '../../../apps/sam-oms-portal-api/src/contract.mjs';
import { SYNTHETIC_WORKSPACE_ID, loadFixture } from '../../../apps/sam-oms-portal-api/src/doubles.mjs';
import { createApp } from '../../../apps/sam-oms-portal-api/src/http.mjs';
import { createSessionBoundary, issueSignedSession } from '../../../apps/sam-oms-portal-api/src/session.mjs';
import { createStore } from '../../../apps/sam-oms-portal-api/src/store.mjs';

export const WORKSPACE_ID = SYNTHETIC_WORKSPACE_ID;
export const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';
export const PRINCIPAL_ID = '90000000-0000-4000-8000-000000000001';
export const PRINCIPAL_ID_OTHER = '90000000-0000-4000-8000-000000000002';

/** Fresh per process; never persisted, never shared with a real deployment. */
export const TEST_SECRET = randomBytes(32).toString('hex');

const { rows, provenance } = loadFixture();
export { rows, provenance };

export const ERROR_KEYS = ['code', 'field', 'message', 'request_id', 'retryable'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildStore(rowsOverride = rows) {
  return createStore({ rows: rowsOverride, provenance });
}

/**
 * Starts the real HTTP boundary.
 *
 * @param {object} [options]
 * @param {string} [options.workspaceId] workspace the session is scoped to
 * @param {object} [options.store] fixture-backed store (override for fault injection)
 * @param {(entry: object) => void} [options.log]
 * @param {{limit: number, windowMs: number}} [options.rateLimit]
 */
export async function startPeer({
  workspaceId = WORKSPACE_ID,
  store = buildStore(),
  log = () => {},
  rateLimit = { limit: 120, windowMs: 60_000 },
} = {}) {
  const session = createSessionBoundary({ secret: TEST_SECRET });
  const server = createServer(createApp({ store, session, log, rateLimit }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const token = ({ principalId = PRINCIPAL_ID, workspace = workspaceId, ttlSeconds = 3600, clock } = {}) =>
    issueSignedSession({
      secret: TEST_SECRET,
      principalId,
      workspaceId: workspace,
      ttlSeconds,
      ...(clock ? { clock } : {}),
    }).token;

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    token,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** One HTTP request; the body is read as text so leakage can be inspected. */
export async function request(peer, pathname, { token, method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(`${peer.url}${pathname}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** Asserts the closed contract error envelope and returns it. */
export function expectError(response, code) {
  if (response.json === undefined) {
    throw new Error(`Expected a JSON error body, got ${response.text.slice(0, 200)}`);
  }
  const body = response.json;
  if (!body.error) throw new Error('Missing error envelope.');
  const keys = Object.keys(body.error).sort();
  if (keys.join(',') !== [...ERROR_KEYS].sort().join(',')) {
    throw new Error(`Unexpected error keys: ${keys.join(',')}`);
  }
  if (body.error.code !== code) {
    throw new Error(`Expected error code ${code}, got ${body.error.code}`);
  }
  if (body.error.retryable !== false) {
    throw new Error(`Expected retryable=false for ${code}`);
  }
  if (!UUID.test(body.error.request_id)) {
    throw new Error(`Invalid request_id: ${body.error.request_id}`);
  }
  return body;
}

/** Validates an emitted document against the pinned contract. */
export function expectContractDocument(body, resource) {
  return assertEmittable(body, defFor(resource, 'response'));
}
