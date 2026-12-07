import { createServer } from 'node:http';

import { createIssuerApp } from './issuer.mjs';

/**
 * Private issuer entry point. Binds to loopback by default and refuses to
 * start without a signing secret and a caller credential: a half-configured
 * issuer would either mint unsigned tokens or mint them for anyone.
 */
const HOST = process.env.PORTAL_API_ISSUER_HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORTAL_API_ISSUER_PORT ?? 8788);
const SIGNING_SECRET = process.env.PORTAL_API_SESSION_SECRET;
const PREVIOUS_SECRET = process.env.PORTAL_API_SESSION_SECRET_PREVIOUS;
const ISSUER_TOKEN = process.env.PORTAL_API_ISSUER_TOKEN;
/** Exact caller addresses or CIDR rules; empty means loopback only. */
const ALLOWED_IPS = process.env.PORTAL_API_ISSUER_ALLOWED_IPS;
/** Optional file with the allowlist; reloaded on change and on SIGHUP. */
const ALLOWED_IPS_FILE = process.env.PORTAL_API_ISSUER_ALLOWED_IPS_FILE;
const RATE_LIMIT = Number(process.env.PORTAL_API_ISSUER_RATE_LIMIT ?? 30);
const RATE_WINDOW_MS = Number(process.env.PORTAL_API_ISSUER_RATE_WINDOW_MS ?? 60_000);

let app;
try {
  app = createIssuerApp({
    signingSecret: SIGNING_SECRET,
    previousSecret: PREVIOUS_SECRET,
    issuerToken: ISSUER_TOKEN,
    allowedIps: ALLOWED_IPS,
    allowedIpsFile: ALLOWED_IPS_FILE,
    rateLimit: { limit: RATE_LIMIT, windowMs: RATE_WINDOW_MS },
    log: (entry) => console.log(JSON.stringify(entry)),
  });
} catch (error) {
  console.error(JSON.stringify({ event: 'issuer_refused', reason: error.message }));
  process.exit(1);
}

const server = createServer(app);

server.headersTimeout = 8_000;
server.requestTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 50;
server.maxConnections = 32;

server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify({
      event: 'listening',
      service: 'portal.v1-issuer',
      host: HOST,
      port: PORT,
      key_rotation:
        typeof PREVIOUS_SECRET === 'string' && PREVIOUS_SECRET.length >= 16 ? 'dual' : 'single',
      allowed_ips: app.allowedIpCount(),
      allowlist_file: Boolean(ALLOWED_IPS_FILE),
      rate_limit: { limit: RATE_LIMIT, window_ms: RATE_WINDOW_MS },
    }),
  );
});

/** Explicit reload for operators editing the file in place. Never restarts. */
process.on('SIGHUP', () => {
  const result = app.reloadAllowlist();
  console.log(JSON.stringify({ event: 'allowlist_sighup', ...result }));
});

const shutdown = (signal) => {
  console.log(JSON.stringify({ event: 'shutdown', signal }));
  server.close(() => process.exit(0));
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
