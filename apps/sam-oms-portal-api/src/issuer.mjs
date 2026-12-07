/**
 * Private operator entry point that mints `portal.v1` sessions per operator.
 *
 * This is not the read gateway and it is not a public login: it is the trusted
 * surface on the private host, intended for the operator console or a proxy
 * that has already identified the operator. It is **closed by default** — the
 * app refuses to be constructed without both a signing secret and an issuer
 * token, so it can never run as an anonymous token factory.
 *
 *   POST /v1/sessions
 *   Authorization: Bearer <PORTAL_API_ISSUER_TOKEN>
 *   { "principal_id": "<uuid>", "workspace_id": "<uuid>",
 *     "role": "operator", "ttl_seconds": 3600 }
 *   -> 201 { token, token_type, principal_id, workspace_id, role, expires_at }
 *
 * Tokens are always signed with the current secret. The issuer reports rotation
 * state but never accepts or prints any secret.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

import { issueSignedSession } from './session.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEARER = /^Bearer ([A-Za-z0-9._~-]{16,4096})$/;
const MAX_BODY_BYTES = 4 * 1024;
const MIN_TOKEN_LENGTH = 16;
const ALLOWED_FIELDS = new Set(['principal_id', 'workspace_id', 'role', 'ttl_seconds']);

const LOOPBACK = Object.freeze(['127.0.0.1', '::1']);

/** `::ffff:127.0.0.1` and `127.0.0.1` are the same caller. */
function normalizeAddress(address) {
  return String(address ?? '').trim().replace(/^::ffff:/i, '');
}

const IPV4_ALL = (1n << 32n) - 1n;
const IPV6_ALL = (1n << 128n) - 1n;

function parseIpv4(text) {
  const parts = String(text).split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function parseIpv6(text) {
  let value = String(text);
  if (!value.includes(':')) return null;

  // Embedded IPv4 tail (`::ffff:192.0.2.1` becomes two hex groups).
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (tail.includes('.')) {
    const ipv4 = parseIpv4(tail);
    if (ipv4 === null) return null;
    value = `${value.slice(0, lastColon + 1)}${(ipv4 >>> 16).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (part) => (part === '' ? [] : part.split(':'));
  const head = groupsOf(halves[0]);
  const rest = halves.length === 2 ? groupsOf(halves[1]) : [];
  if (![...head, ...rest].every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;

  let groups;
  if (halves.length === 2) {
    if (head.length + rest.length > 7) return null;
    groups = [...head, ...Array(8 - head.length - rest.length).fill('0'), ...rest];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }

  return groups.reduce((acc, group) => (acc << 16n) | BigInt(parseInt(group, 16)), 0n);
}

function parseAddress(text) {
  const ipv4 = parseIpv4(text);
  if (ipv4 !== null) return { family: 4, value: BigInt(ipv4), bits: 32 };
  const ipv6 = parseIpv6(text);
  if (ipv6 !== null) return { family: 6, value: ipv6, bits: 128 };
  return null;
}

/** Parses an exact address or a CIDR rule; throws on anything malformed. */
function parseRule(entry) {
  const raw = String(entry ?? '').trim();
  if (!raw) throw new Error('empty IP entry');
  const slash = raw.indexOf('/');
  if (slash !== -1 && raw.indexOf('/', slash + 1) !== -1) throw new Error(`invalid CIDR: ${raw}`);

  const base = normalizeAddress(slash === -1 ? raw : raw.slice(0, slash));
  const prefixRaw = slash === -1 ? null : raw.slice(slash + 1).trim();
  const address = parseAddress(base);
  if (!address) throw new Error(`invalid IP or CIDR: ${raw}`);

  const prefix = prefixRaw === null ? address.bits : Number(prefixRaw);
  if (prefixRaw !== null && !/^\d{1,3}$/.test(prefixRaw)) throw new Error(`invalid CIDR prefix: ${raw}`);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > address.bits) {
    throw new Error(`invalid CIDR prefix: ${raw}`);
  }

  const all = address.bits === 32 ? IPV4_ALL : IPV6_ALL;
  const mask = prefix === 0 ? 0n : (all << BigInt(address.bits - prefix)) & all;
  return { ...address, mask, canonical: slash === -1 ? base : `${base}/${prefix}` };
}

/**
 * Parses `PORTAL_API_ISSUER_ALLOWED_IPS`: comma-separated exact addresses or
 * CIDR rules (`10.0.0.0/8`, `2001:db8::/32`). Empty or missing means loopback
 * only: there is no wildcard and no silent "allow everything". A malformed
 * rule throws, so the issuer refuses to start instead of running with an
 * allowlist it cannot evaluate.
 */
export function parseAllowedIps(value) {
  const entries = String(value ?? '')
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return Object.freeze([...LOOPBACK]);
  const canonical = entries.map((entry) => parseRule(entry).canonical);
  return Object.freeze([...new Set(canonical)]);
}

export function isAllowedAddress(address, allowedIps) {
  const target = parseAddress(normalizeAddress(address));
  if (!target) return false;
  return allowedIps.some((entry) => {
    let rule;
    try {
      rule = parseRule(entry);
    } catch {
      return false;
    }
    return rule.family === target.family && (target.value & rule.mask) === (rule.value & rule.mask);
  });
}

const SAFE_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

const digest = (value) => createHash('sha256').update(String(value), 'utf8').digest();

function tokenMatches(presented, expected) {
  return timingSafeEqual(digest(presented), digest(expected));
}

function createBudget({ limit, windowMs, clock }) {
  const buckets = new Map();
  return (key) => {
    const now = clock();
    const bucket = buckets.get(key);
    if (buckets.size > 256) {
      for (const [existing, held] of buckets) if (now - held.start >= windowMs) buckets.delete(existing);
    }
    if (!bucket || now - bucket.start >= windowMs) {
      buckets.set(key, { start: now, count: 1 });
      return null;
    }
    bucket.count += 1;
    return bucket.count > limit ? (bucket.start + windowMs - now) / 1000 : null;
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      // After the cap is hit the rest is drained but not buffered, so the 400
      // can still be written on a healthy socket.
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish({ error: 'too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ text: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => finish({ error: 'unreadable' }));
  });
}

class IssuerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {object} options
 * @param {string} options.signingSecret  current `portal.v1` secret (>=16).
 * @param {string} [options.previousSecret] accepted only for verification
 *   elsewhere; the issuer always signs with the current key.
 * @param {string} options.issuerToken    caller credential (>=16).
 * @param {string|string[]} [options.allowedIps] exact caller addresses or CIDR
 *   rules; defaults to loopback only.
 * @param {string} [options.allowedIpsFile] file with the allowlist. When set it
 *   wins over `allowedIps`, supports comma/newline separation and is reloaded
 *   automatically when its mtime/size changes (or on SIGHUP).
 * @param {{limit:number,windowMs:number}} [options.rateLimit]
 * @param {() => Date} [options.now]
 * @param {() => string} [options.newRequestId]
 * @param {(entry: object) => void} [options.log]
 */
export function createIssuerApp({
  signingSecret,
  previousSecret,
  issuerToken,
  allowedIps = LOOPBACK,
  allowedIpsFile,
  rateLimit = { limit: 30, windowMs: 60_000 },
  now = () => new Date(),
  newRequestId = randomUUID,
  log = () => {},
}) {
  if (typeof signingSecret !== 'string' || signingSecret.length < MIN_TOKEN_LENGTH) {
    throw new Error('PORTAL_API_SESSION_SECRET must be at least 16 characters.');
  }
  if (typeof issuerToken !== 'string' || issuerToken.length < MIN_TOKEN_LENGTH) {
    throw new Error('PORTAL_API_ISSUER_TOKEN must be at least 16 characters.');
  }

  const fingerprintOf = () => {
    try {
      const stats = statSync(allowedIpsFile);
      return `${stats.mtimeMs}:${stats.size}`;
    } catch {
      return null;
    }
  };
  const readRulesFromFile = () => parseAllowedIps(readFileSync(allowedIpsFile, 'utf8'));

  let permitted;
  let fingerprint = null;
  let rejectedFingerprint = null;
  if (allowedIpsFile) {
    try {
      permitted = readRulesFromFile();
      fingerprint = fingerprintOf();
    } catch (error) {
      throw new Error(`PORTAL_API_ISSUER_ALLOWED_IPS_FILE is unusable: ${error.message}`);
    }
  } else {
    permitted = parseAllowedIps(Array.isArray(allowedIps) ? allowedIps.join(',') : allowedIps);
  }

  /**
   * Swaps in a new allowlist when the file changed. An invalid or unreadable
   * file keeps the last known-good list (the issuer stays up and keeps
   * enforcing it) and is logged once per fingerprint, not per request.
   */
  const reloadAllowlist = (force = false) => {
    if (!allowedIpsFile) return { reloaded: false, rules: permitted.length };
    const current = fingerprintOf();
    if (!force && current === fingerprint) return { reloaded: false, rules: permitted.length };
    try {
      const next = readRulesFromFile();
      permitted = next;
      fingerprint = current;
      rejectedFingerprint = null;
      log({ event: 'allowlist_reloaded', rules: next.length });
      return { reloaded: true, rules: next.length };
    } catch (error) {
      if (force || rejectedFingerprint !== current) {
        log({
          event: 'allowlist_reload_rejected',
          reason: error.message,
          kept_rules: permitted.length,
        });
      }
      rejectedFingerprint = current;
      return { reloaded: false, rules: permitted.length, error: error.message };
    }
  };

  const spend = createBudget({ limit: rateLimit.limit, windowMs: rateLimit.windowMs, clock: () => now().getTime() });
  const keyCount = [signingSecret, previousSecret].filter(
    (value) => typeof value === 'string' && value.length >= MIN_TOKEN_LENGTH,
  ).length;

  const send = (res, status, payload, requestId) => {
    for (const [header, value] of Object.entries(SAFE_HEADERS)) res.setHeader(header, value);
    res.setHeader('x-request-id', requestId);
    res.statusCode = status;
    res.end(JSON.stringify(payload));
  };

  const error = (res, status, code, message, requestId, extra = {}) => {
    send(res, status, { error: { code, message, request_id: requestId, ...extra } }, requestId);
  };

  const handle = async function handle(req, res) {
    const startedAt = now().getTime();
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && UUID.test(incoming) ? incoming : newRequestId();
    let status = 200;
    let code = 'ok';
    let route = 'unmatched';
    let issued = null;

    try {
      // Cheap stat; only re-reads when the file actually changed.
      if (allowedIpsFile) reloadAllowlist(false);
      if (!isAllowedAddress(req.socket.remoteAddress, permitted)) {
        throw new IssuerError(403, 'ip_not_allowed', 'Caller address is not allowed.');
      }

      const url = new URL(req.url ?? '/', 'http://issuer.invalid');
      const pathname = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;

      if (pathname === '/healthz') {
        route = 'healthz';
        if (req.method !== 'GET') throw new IssuerError(405, 'method_not_allowed', 'Only GET is allowed.');
        send(
          res,
          200,
          {
            status: 'ok',
            service: 'portal.v1-issuer',
            issuing: true,
            key_rotation: keyCount > 1 ? 'dual' : 'single',
          },
          requestId,
        );
      } else if (pathname === '/v1/sessions') {
        route = 'v1/sessions';
        if (url.search !== '') throw new IssuerError(400, 'invalid_request', 'Query parameters are not accepted.');

        const match = BEARER.exec(String(req.headers.authorization ?? ''));
        if (!match || !tokenMatches(match[1], issuerToken)) {
          throw new IssuerError(401, 'unauthenticated', 'Issuer credential is required.');
        }
        const retryAfter = spend(req.socket.remoteAddress ?? 'unknown');
        if (retryAfter !== null) {
          throw new IssuerError(429, 'rate_limited', 'Issuer budget exhausted.');
        }
        if (req.method !== 'POST') throw new IssuerError(405, 'method_not_allowed', 'Only POST is allowed.');
        if (!/^application\/json(;|$)/i.test(String(req.headers['content-type'] ?? ''))) {
          throw new IssuerError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
        }

        const body = await readBody(req);
        if (body.error === 'too_large') throw new IssuerError(400, 'invalid_request', 'Request body is too large.');
        if (body.error) throw new IssuerError(400, 'invalid_request', 'Request body could not be read.');

        let input;
        try {
          input = JSON.parse(body.text ?? '');
        } catch {
          throw new IssuerError(400, 'invalid_request', 'Request body must be valid JSON.');
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          throw new IssuerError(400, 'invalid_request', 'Request body must be a JSON object.');
        }
        for (const field of Object.keys(input)) {
          if (!ALLOWED_FIELDS.has(field)) {
            throw new IssuerError(400, 'invalid_request', 'Unknown field in request body.');
          }
        }

        const principalId = input.principal_id;
        const workspaceId = input.workspace_id;
        if (!UUID.test(String(principalId)) || !UUID.test(String(workspaceId))) {
          throw new IssuerError(400, 'invalid_request', 'principal_id and workspace_id must be UUIDs.');
        }
        const role = input.role ?? 'operator';
        const ttlSeconds = input.ttl_seconds ?? 3600;
        if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 43_200) {
          throw new IssuerError(400, 'invalid_request', 'ttl_seconds must be an integer between 1 and 43200.');
        }

        const { token, session } = issueSignedSession({
          secret: signingSecret,
          principalId,
          workspaceId,
          role,
          ttlSeconds,
          clock: () => now().getTime(),
        });
        issued = { principal_id: session.principal_id, workspace_id: session.workspace_id };
        status = 201;
        send(
          res,
          201,
          { token, token_type: 'Bearer', ...session },
          requestId,
        );
      } else {
        throw new IssuerError(404, 'not_found', 'Route not found.');
      }
    } catch (caught) {
      if (caught instanceof IssuerError) {
        status = caught.status;
        code = caught.code;
        if (caught.code === 'method_not_allowed') res.setHeader('allow', 'GET, POST');
        if (caught.status === 429) res.setHeader('retry-after', '60');
        error(res, caught.status, caught.code, caught.message, requestId);
      } else {
        status = 500;
        code = 'internal';
        log({ request_id: requestId, event: 'issuer_error', error_name: caught?.name ?? 'UnknownError' });
        error(res, 500, 'internal', 'Request failed.', requestId);
      }
    }

    log({
      request_id: requestId,
      method: req.method,
      route,
      status,
      code,
      duration_ms: now().getTime() - startedAt,
      ...(issued ? { principal_id: issued.principal_id, workspace_id: issued.workspace_id } : {}),
    });
  };

  /** Forces a re-read from the file regardless of mtime (used by SIGHUP). */
  handle.reloadAllowlist = () => reloadAllowlist(true);
  handle.allowedIpCount = () => permitted.length;
  return handle;
}
