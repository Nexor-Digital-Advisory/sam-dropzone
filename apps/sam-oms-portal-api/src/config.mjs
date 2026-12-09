/** Configuration parsed from the environment, without side effects.\n *
 * Centralising it here keeps `server.mjs` free of silent defaults: a
 * malformed value (a port that is not a number, a rate limit of zero) is
 * rejected at startup instead of turning the service into an open or
 * non-functional one. Nothing here reads or writes secrets.
 */
const OPTIONAL = (value) =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;

const INTEGER = (name, value, { min, max }) => {
  if (value === undefined || value === null || value === '') return null;
  if (!/^-?[0-9]+$/.test(String(value))) {
    throw new TypeError(`${name} must be an integer (got ${JSON.stringify(String(value)).slice(0, 40)}).`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError(`${name} is out of range.`);
  }
  if (parsed < min || parsed > max) {
    throw new TypeError(`${name} must be between ${min} and ${max} (got ${parsed}).`);
  }
  return parsed;
};

const HOST = (value) => {
  if (value === undefined || value === null) return '127.0.0.1';
  if (value === '') throw new TypeError('PORTAL_API_HOST must be a non-empty hostname of at most 255 characters.');
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 255) {
    throw new TypeError('PORTAL_API_HOST must be a non-empty hostname of at most 255 characters.');
  }
  return value.trim();
};

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Readonly<object>}
 */
export function readServerConfig(env = process.env) {
  const host = HOST(env.PORTAL_API_HOST);
  const port = INTEGER('PORTAL_API_PORT', env.PORTAL_API_PORT, { min: 1, max: 65535 }) ?? 8787;
  const rateLimit =
    INTEGER('PORTAL_API_RATE_LIMIT', env.PORTAL_API_RATE_LIMIT, { min: 1, max: 100000 }) ?? 60;
  const rateWindowMs =
    INTEGER('PORTAL_API_RATE_WINDOW_MS', env.PORTAL_API_RATE_WINDOW_MS, { min: 1000, max: 86_400_000 }) ??
    60_000;
  const revocationsPath = OPTIONAL(env.PORTAL_API_REVOCATIONS);
  const snapshotPath = OPTIONAL(env.PORTAL_API_SNAPSHOT);

  return Object.freeze({
    host,
    port,
    rateLimit,
    rateWindowMs,
    revocationsPath,
    snapshotPath,
  });
}
