/**
 * Health probes for the portal services, reused by the rotation runbook and by
 * any other caller that needs to confirm a service came up with the expected
 * keys.
 *
 * Two layers:
 *   - `probeHealth(url)`: one HTTP GET against `/healthz`, parsed as JSON.
 *   - `verifyHealth(...)`: the retry loop that compares the document against
 *     what a role must report (`key_rotation`, plus `accepted_keys` for the
 *     gateway and `issuing` for the issuer) and throws `VerificationError`
 *     with the last observed mismatch.
 *
 * Nothing here reads or prints secrets: the health documents carry state only.
 */

/** Attempts and spacing used after a restart, tolerant of slow starts. */
export const VERIFY_ATTEMPTS = 20;
export const VERIFY_DELAY_MS = 250;
export const VERIFY_TIMEOUT_MS = 2_000;

export class VerificationError extends Error {
  constructor(role, url, detail) {
    super(`verification failed for ${role} (${url}): ${detail}`);
    this.name = 'VerificationError';
    this.role = role;
    this.url = url;
    this.detail = detail;
  }
}

/** Loopback is right for the default binds; override when listening elsewhere. */
export function defaultHealthUrls(env = process.env) {
  return {
    gateway: env.PORTAL_API_GATEWAY_HEALTH_URL ?? `http://127.0.0.1:${env.PORTAL_API_PORT ?? 8787}/healthz`,
    issuer: env.PORTAL_API_ISSUER_HEALTH_URL ?? `http://127.0.0.1:${env.PORTAL_API_ISSUER_PORT ?? 8788}/healthz`,
  };
}

/** Reads a health document; throws on transport errors or non-2xx. */
export async function probeHealth(url, { timeoutMs = VERIFY_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** What each role must report once it is serving the rotated env. */
export function expectedFor(role, rotation) {
  return role === 'gateway'
    ? { key_rotation: rotation, accepted_keys: rotation === 'dual' ? 2 : 1 }
    : { key_rotation: rotation, issuing: true };
}

/**
 * Polls each role until its health document matches `rotation`, retrying up to
 * `attempts` times every `delayMs`. Returns one entry per verified role,
 * carrying state only (no secrets).
 */
export async function verifyHealth({
  roles,
  units = {},
  rotation,
  healthUrls,
  probe = probeHealth,
  attempts = VERIFY_ATTEMPTS,
  delayMs = VERIFY_DELAY_MS,
  sleep,
}) {
  const verified = [];
  for (const role of roles) {
    const url = healthUrls[role];
    const expected = expectedFor(role, rotation);
    let detail = 'no response';
    let held = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const body = await probe(url);
        const mismatch = Object.entries(expected).find(([key, value]) => body?.[key] !== value);
        if (!mismatch) {
          held = body;
          break;
        }
        const [key, value] = mismatch;
        detail = `${key} is ${JSON.stringify(body?.[key])}, expected ${JSON.stringify(value)}`;
      } catch (error) {
        detail = error?.message ?? String(error);
      }
      if (attempt < attempts) await sleep(delayMs);
    }

    if (!held) throw new VerificationError(role, url, detail);
    verified.push({
      role,
      unit: units[role] ?? null,
      url,
      key_rotation: held.key_rotation,
      accepted_keys: held.accepted_keys ?? null,
    });
  }
  return verified;
}
