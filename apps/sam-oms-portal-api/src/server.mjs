import { createServer } from 'node:http';

import { readServerConfig } from './config.mjs';
import { loadFixture } from './doubles.mjs';
import { createApp } from './http.mjs';
import { createRevocationRegistry } from './revocation.mjs';
import { createSessionBoundary } from './session.mjs';
import { createStore } from './store.mjs';
import { loadSnapshot } from './source.mjs';

const CONFIG = readServerConfig(process.env);

/** Bind to the private interface only. Defaults to loopback, never 0.0.0.0. */
const HOST = CONFIG.host;
const PORT = CONFIG.port;

/**
 * Session signing secret. Absent or too short means the boundary stays closed:
 * `/v1` answers `401 unauthenticated` and `/healthz` keeps working. There is no
 * anonymous fallback and no generated secret — inventing one would make every
 * restart silently change the identity of the service.
 */
const SESSION_SECRET = process.env.PORTAL_API_SESSION_SECRET;

/**
 * Previous signing key, accepted only while a rotation is in flight: tokens
 * signed before the change keep working until the longest TTL expires. Empty
 * or short values are ignored, so dropping it revokes those tokens at once.
 */
const SESSION_SECRET_PREVIOUS = process.env.PORTAL_API_SESSION_SECRET_PREVIOUS;

/** Single-operator budget. Both values are validated in config.mjs. */
const RATE_LIMIT = CONFIG.rateLimit;
const RATE_WINDOW_MS = CONFIG.rateWindowMs;

/**
 * File the selective revocation list is kept in. Optional: without it the list
 * lives in this process only, and `revoke-session.mjs` cannot reach the service.
 * The file holds session identifiers and principals, never tokens or secrets.
 */
const REVOCATIONS_PATH = CONFIG.revocationsPath;

// Snapshot intake: when DATA delivers a projected snapshot, point
// PORTAL_API_SNAPSHOT at it and the same transport serves it. Without that
// variable the synthetic fixture remains the sole source, as before.
const SOURCE = CONFIG.snapshotPath
  ? { kind: 'snapshot', ...loadSnapshot(CONFIG.snapshotPath) }
  : { kind: 'synthetic', ...loadFixture() };
const { rows, provenance } = SOURCE;
const store = createStore({ rows, provenance });
const revoked = createRevocationRegistry({ path: REVOCATIONS_PATH ?? null });
const session = createSessionBoundary({
  secret: SESSION_SECRET,
  previousSecret: SESSION_SECRET_PREVIOUS,
  revoked,
});
const PERMISSION_FACT_KEYS = Object.freeze([
  "permission", "permission_fact", "permission_state", "permission_status",
  "access", "read_access", "read_permission", "canonical_access",
  "open_permission", "document_permission", "reference_permission",
]);
const PERMISSION_ARRAY_KEYS = Object.freeze([
  "permissions", "permission_facts", "permission_states", "acl", "access_list",
  "allowed_readers", "readers", "read_principals", "reader_principal_ids",
]);
const PERMISSION_ALLOWED_VALUES = new Set(["read", "allowed", "granted", "permit", "true", true]);

function hasPrincipalPermission(document, principalId) {
  // Principal-specific permission facts: a stored fact must exist and must state
  // an explicit read allowance. Workspace membership alone is never sufficient.
  // 1. Direct allow-lists of principals.
  const listKeys = ["allowed_principal_ids", "read_principal_ids", "reader_principal_ids", "authorized_principal_ids", "access_principal_ids"];
  for (const key of listKeys) {
    const value = document?.[key];
    if (Array.isArray(value)) {
      if (value.includes(principalId)) return true;
      // A present list that does not contain the principal is a denial, but we
      // still check other facts before concluding.
    }
  }
  // 2. Scalar permission facts on the document.
  for (const key of PERMISSION_FACT_KEYS) {
    const value = document?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && PERMISSION_ALLOWED_VALUES.has(value.toLowerCase())) {
      // A scalar fact counts when it is bound to this principal or to the document owner.
      if (document?.permission_principal_id === principalId || document?.principal_id === principalId || document?.owner_id === principalId || document?.reference_owner_id === principalId) {
        return true;
      }
    }
    if (value === true) {
      if (document?.permission_principal_id === principalId || document?.principal_id === principalId || document?.owner_id === principalId || document?.reference_owner_id === principalId) {
        return true;
      }
    }
  }
  // 3. Object/array permission facts keyed by principal.
  for (const key of PERMISSION_ARRAY_KEYS) {
    const value = document?.[key];
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (!entry || typeof entry !== "object") continue;
        const pid = entry.principal_id ?? entry.principalId ?? entry.actor_id ?? entry.actorId ?? entry.id ?? null;
        const perm = entry.permission ?? entry.permission_fact ?? entry.access ?? entry.state ?? entry.value ?? null;
        if (pid === principalId) {
          if (typeof perm === "string" && PERMISSION_ALLOWED_VALUES.has(perm.toLowerCase())) return true;
          if (perm === true) return true;
          return false;
        }
      }
    } else if (typeof value === "object") {
      const perm = value[principalId] ?? value[principalId?.toLowerCase?.()];
      if (perm !== undefined) {
        if (typeof perm === "string" && PERMISSION_ALLOWED_VALUES.has(perm.toLowerCase())) return true;
        if (perm === true) return true;
        return false;
      }
    }
  }
  // 4. Owner bindings (specific document ownership).
  if (typeof document.owner_id === "string" && document.owner_id === principalId) return true;
  if (typeof document.reference_owner_id === "string" && document.reference_owner_id === principalId) return true;
  // 5. Deny by default: no authoritative permission fact available.
  return false;
}

const authorizeSource = async ({ sessionHandle, document }) => {
  if (!sessionHandle || !document) return false;
  const principalId = sessionHandle.principalId ?? sessionHandle.principal_id ?? sessionHandle.actorId ?? null;
  if (!principalId) return false;
  const workspaceId = sessionHandle.workspaceId ?? sessionHandle.workspace_id ?? null;
  // Workspace scope is still required, but it is never sufficient on its own.
  if (workspaceId && typeof document.workspace_id === "string" && document.workspace_id !== workspaceId) {
    return false;
  }
  return hasPrincipalPermission(document, principalId);
};
const app = createApp({
  store,
  session,
  rateLimit: { limit: RATE_LIMIT, windowMs: RATE_WINDOW_MS },
  log: (entry) => console.log(JSON.stringify(entry)),
  authorizeSource,
});
const server = createServer(app);

/** Bounded requests: short header/body timers and a hard concurrency ceiling.
 * A body is never read, so the body timer exists only to cut stalled clients. */
server.headersTimeout = 8_000;
server.requestTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 50;
server.maxConnections = 64;

server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify({
      event: 'listening',
      host: HOST,
      port: PORT,
      resources: store.resources(),
      data_source: SOURCE.kind,
      mode: provenance.mode,
      auth: session.configured ? 'session_required' : 'closed',
      key_rotation: session.key_count > 1 ? 'dual' : 'single',
      accepted_keys: session.key_count,
      revocations: revoked.size(),
      revocations_persisted: revoked.storage() !== null,
      rate_limit: { limit: RATE_LIMIT, window_ms: RATE_WINDOW_MS },
    }),
  );
});

const shutdown = (signal) => {
  console.log(JSON.stringify({ event: 'shutdown', signal }));
  server.close(() => process.exit(0));
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
