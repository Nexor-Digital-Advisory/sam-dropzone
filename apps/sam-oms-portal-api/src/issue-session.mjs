#!/usr/bin/env node
/**
 * Mints a signed `portal.v1` session token for the private operator surface.
 *
 * This is the issuer, not the service: run it on the trusted host that holds
 * `PORTAL_API_SESSION_SECRET`. The token is printed to stdout and nothing else;
 * the secret is read from the environment and never echoed.
 *
 *   PORTAL_API_SESSION_SECRET=... node src/issue-session.mjs \
 *     --principal <uuid> --workspace <uuid> [--role operator] [--ttl 3600] [--json]
 *
 * Exit codes: 2 usage, 1 missing/invalid configuration, 0 success.
 */
import { issueSignedSession } from './session.mjs';

const USAGE =
  'usage: node src/issue-session.mjs --principal <uuid> --workspace <uuid> ' +
  '[--role operator] [--ttl 3600] [--json]';

function parseArgs(argv) {
  const options = { role: 'operator', ttl: 3600, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`missing value for ${arg}`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--principal':
        options.principal = value();
        break;
      case '--workspace':
        options.workspace = value();
        break;
      case '--role':
        options.role = value();
        break;
      case '--ttl':
        options.ttl = value();
        break;
      case '--json':
        options.json = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.principal || !options.workspace) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  const ttlSeconds = /^[1-9][0-9]{0,4}$/.test(String(options.ttl)) ? Number(options.ttl) : NaN;

  let issued;
  try {
    issued = issueSignedSession({
      secret: process.env.PORTAL_API_SESSION_SECRET,
      principalId: options.principal,
      workspaceId: options.workspace,
      role: options.role,
      ttlSeconds,
    });
  } catch (error) {
    process.stderr.write(`cannot issue session: ${error.message}\n`);
    return 1;
  }

  process.stdout.write(
    options.json
      ? `${JSON.stringify({ token: issued.token, ...issued.session }, null, 2)}\n`
      : `${issued.token}\n`,
  );
  return 0;
}

process.exitCode = main();
