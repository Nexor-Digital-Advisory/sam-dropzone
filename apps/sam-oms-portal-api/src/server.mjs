import { createServer } from 'node:http';

import { loadFixture } from './doubles.mjs';
import { createApp } from './http.mjs';
import { createRevocationRegistry } from './revocation.mjs';
import { createSessionBoundary } from './session.mjs';
import { createStore } from './store.mjs';

/** Bind to the private interface only. Defaults to loopback, never 0.0.0.0. */
const HOST = process.env.PORTAL_API_HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORTAL_API_PORT ?? 8787);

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

/** Single-operator budget. Both values are optional; the defaults are safe. */
const RATE_LIMIT = Number(process.env.PORTAL_API_RATE_LIMIT ?? 60);
const RATE_WINDOW_MS = Number(process.env.PORTAL_API_RATE_WINDOW_MS ?? 60_000);

/**
 * File the selective revocation list is kept in. Optional: without it the list
 * lives in this process only, and `revoke-session.mjs` cannot reach the service.
 * The file holds session identifiers and principals, never tokens or secrets.
 */
const REVOCATIONS_PATH = process.env.PORTAL_API_REVOCATIONS;

const { rows, provenance } = loadFixture();
const store = createStore({ rows, provenance });
const revoked = createRevocationRegistry({ path: REVOCATIONS_PATH ?? null });
const session = createSessionBoundary({
  secret: SESSION_SECRET,
  previousSecret: SESSION_SECRET_PREVIOUS,
  revoked,
});
const app = createApp({
  store,
  session,
  rateLimit: { limit: RATE_LIMIT, windowMs: RATE_WINDOW_MS },
  log: (entry) => console.log(JSON.stringify(entry)),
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
