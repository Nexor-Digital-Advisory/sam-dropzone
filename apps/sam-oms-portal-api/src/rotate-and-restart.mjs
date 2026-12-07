#!/usr/bin/env node
/**
 * Runs the rotation runbook in one step: rewrite the env atomically, restart
 * the gateway and then the issuer, and verify the services came up with the
 * expected keys.
 *
 * Order matters and is enforced here:
 *   1. `portal-api` (gateway) first: it loads current + previous and accepts
 *      both keys during the transition.
 *   2. `portal-api-issuer` second: only now does it start signing with the new
 *      key, which the gateway already knows.
 *
 * Failure handling:
 *   - If the **gateway** restart fails, nothing is running with the new file
 *     yet, so the env is rolled back to its previous bytes (or removed if the
 *     file did not exist) before exiting non-zero. The issuer is never touched.
 *   - If the **issuer** restart fails, the gateway is already serving with both
 *     keys; the new env is kept so a manual retry matches what the gateway
 *     loaded. The error says so.
 *   - If the post-restart verification fails, the rotation is live but not
 *     confirmed: the env is kept and the operator must inspect.
 *
 * `--action finalize` restarts only the gateway, because that is where the
 * retired key stops being accepted.
 *
 * Verification (on by default after a real restart) probes `/healthz` on each
 * restarted unit, retrying briefly for slow starts, and checks
 * `key_rotation` plus `accepted_keys` (gateway) or `issuing` (issuer). URLs
 * default to loopback on the service ports and can be overridden with
 * `PORTAL_API_GATEWAY_HEALTH_URL` / `PORTAL_API_ISSUER_HEALTH_URL`.
 *
 *   node src/rotate-and-restart.mjs [--action rotate|init|finalize]
 *     [--file /etc/sam/portal-api.env] [--no-restart] [--no-verify]
 *     [--dry-run] [--json]
 *
 * Unit names: `PORTAL_API_GATEWAY_UNIT` (default portal-api) and
 * `PORTAL_API_ISSUER_UNIT` (default portal-api-issuer).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { defaultHealthUrls, probeHealth, verifyHealth } from './health-probe.mjs';
import { planRotation, readKeys, writeEnvFile } from './rotate-secret.mjs';

// The probe lives in its own module; re-exported so existing callers keep working.
export { VerificationError, defaultHealthUrls, probeHealth } from './health-probe.mjs';

const DEFAULT_FILE = '/etc/sam/portal-api.env';
const USAGE =
  'usage: node src/rotate-and-restart.mjs [--action rotate|init|finalize] ' +
  '[--file /etc/sam/portal-api.env] [--no-restart] [--no-verify] [--dry-run] [--json]';

class RestartError extends Error {
  constructor(unit, detail) {
    super(`could not restart ${unit}${detail ? `: ${detail}` : ''}`);
    this.unit = unit;
  }
}

function defaultRun(unit) {
  const result = spawnSync('systemctl', ['restart', unit], { encoding: 'utf8' });
  if (result.error) throw new RestartError(unit, result.error.message);
  if (result.status !== 0) throw new RestartError(unit, (result.stderr || '').trim());
}

/**
 * Pure orchestration with injectable `run(unit)` and `probe(url)`, so tests
 * never touch systemd or the network. Returns a summary with variable names,
 * never secrets.
 */
export async function performRotation({
  action = 'rotate',
  file = DEFAULT_FILE,
  dryRun = false,
  restart = true,
  verify = true,
  units = {
    gateway: process.env.PORTAL_API_GATEWAY_UNIT ?? 'portal-api',
    issuer: process.env.PORTAL_API_ISSUER_UNIT ?? 'portal-api-issuer',
  },
  healthUrls = defaultHealthUrls(),
  generate,
  run = defaultRun,
  probe = probeHealth,
  attempts,
  delayMs,
  sleep = sleepFor,
} = {}) {
  const existed = existsSync(file);
  const original = existed ? readFileSync(file, 'utf8') : '';
  const plan = planRotation({ action, text: original, ...(generate ? { generate } : {}), dryRun });

  if (plan.wrote) writeEnvFile(file, plan.text);

  const roles = action === 'finalize' ? ['gateway'] : ['gateway', 'issuer'];
  const restarted = [];
  if (restart && !dryRun) {
    let attempted = null;
    try {
      for (const role of roles) {
        attempted = units[role];
        run(attempted);
        restarted.push(attempted);
      }
    } catch (error) {
      // The gateway is the first restart: nothing has loaded the new file yet,
      // so the old bytes are still the truth and can be restored safely.
      if (plan.wrote && attempted === units.gateway) {
        if (existed) writeEnvFile(file, original);
        else if (existsSync(file)) unlinkSync(file);
        if (error && typeof error === 'object') error.rolledBack = true;
      }
      throw error;
    }
  }

  const rotation = readKeys(plan.text).previous ? 'dual' : 'single';
  const verifySkipped = !verify || !restart || dryRun;
  const verified = verifySkipped
    ? []
    : await verifyHealth({ roles, units, rotation, healthUrls, probe, attempts, delayMs, sleep });

  return {
    action,
    file,
    changed: plan.changed,
    dry_run: dryRun,
    wrote: plan.wrote,
    restarted,
    verified,
    verify_skipped: verifySkipped,
    rotation,
    restart_skipped: !restart || dryRun,
    next:
      action === 'finalize'
        ? 'the gateway no longer accepts tokens signed with the retired key'
        : 'run --action finalize after the longest TTL (12 h)',
  };
}

function parseArgs(argv) {
  const options = {
    action: 'rotate',
    file: DEFAULT_FILE,
    dryRun: false,
    restart: true,
    verify: true,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`missing value for ${arg}`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--action':
        options.action = value();
        break;
      case '--file':
        options.file = value();
        break;
      case '--no-restart':
        options.restart = false;
        break;
      case '--no-verify':
        options.verify = false;
        break;
      case '--dry-run':
        options.dryRun = true;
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
  if (!['init', 'rotate', 'finalize'].includes(options.action)) {
    throw new Error(`unknown action: ${options.action}`);
  }
  return options;
}

async function main() {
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

  let summary;
  try {
    summary = await performRotation({
      action: options.action,
      file: options.file,
      dryRun: options.dryRun,
      restart: options.restart,
      verify: options.verify,
    });
  } catch (error) {
    const rolledBack = error?.rolledBack ? ' The env file was rolled back to its previous contents.' : '';
    process.stderr.write(`cannot apply rotation: ${error.message}${rolledBack}\n`);
    return 1;
  }

  const verifiedText = summary.verify_skipped
    ? 'verification skipped'
    : `verified ${summary.verified
        .map((entry) => `${entry.role} (${entry.key_rotation})`)
        .join(', ')}`;
  process.stdout.write(
    options.json
      ? `${JSON.stringify(summary, null, 2)}\n`
      : `${summary.action}: ${summary.changed.join(', ')} in ${summary.file}` +
          `${summary.dry_run ? ' (dry run, not written)' : ''}; ` +
          `${summary.restart_skipped ? 'restart skipped' : `restarted ${summary.restarted.join(', ')}`}; ` +
          `${verifiedText}. Next: ${summary.next}.\n`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
