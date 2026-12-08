#!/usr/bin/env node
/**
 * Selective revocation, from outside the service process.
 *
 *   PORTAL_API_REVOCATIONS=/etc/sam/portal-api-revocations.json \
 *   node src/revoke-session.mjs --session <jti> --reason "operator request"
 *
 *   ... --principal <uuid>            revokes every session issued before now
 *   ... --list                        prints the audit view
 *
 * Why a CLI and a file: the running service cannot be reached from here, and
 * adding an admin endpoint would widen the HTTP surface beyond the contract.
 * The file is the shared medium; the service polls its mtime on each request.
 *
 * It never prints a token, a secret or a hash: only identifiers and instants.
 */
import { createRevocationRegistry } from './revocation.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const has = (name) => argv.includes(`--${name}`);

const path = process.env.PORTAL_API_REVOCATIONS;
if (!path) {
  console.error('PORTAL_API_REVOCATIONS is required: without it the registry is process-local and this CLI cannot reach the service.');
  process.exit(2);
}

const registry = createRevocationRegistry({ path });
const reason = flag('reason') ?? 'operator';

const print = (payload) => console.log(JSON.stringify(payload, null, 2));

if (has('list')) {
  print({ registry: path, entries: registry.entries(), counts: registry.size() });
  process.exit(0);
}

const sessionId = flag('session');
const principalId = flag('principal');

if (!sessionId && !principalId) {
  console.error('Nothing to do: pass --session <jti> or --principal <uuid> (or --list).');
  process.exit(2);
}

if (sessionId && principalId) {
  console.error('Refusing to do both: revoking one session and a whole principal in a single run hides which one took effect.');
  process.exit(2);
}

try {
  if (sessionId) {
    const revoked = registry.revokeSession(sessionId, { reason, expiresAt: flag('expires-at') ?? null });
    print({ revoked, kind: 'session', id: sessionId, reason, counts: registry.size() });
  } else {
    if (!UUID.test(principalId)) {
      console.error('--principal must be a UUID.');
      process.exit(2);
    }
    const revoked = registry.revokePrincipal(principalId, { reason });
    print({ revoked, kind: 'principal', id: principalId, reason, counts: registry.size() });
  }
} catch (error) {
  console.error(`${error.name}: ${error.message}`);
  process.exit(1);
}
