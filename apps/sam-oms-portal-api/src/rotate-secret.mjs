#!/usr/bin/env node
/**
 * Rotates the `portal.v1` signing keys in the environment file, atomically and
 * without ever printing a secret.
 *
 *   node src/rotate-secret.mjs --init                 # first key
 *   node src/rotate-secret.mjs --rotate               # old -> PREVIOUS, new current
 *   node src/rotate-secret.mjs --finalize             # drop PREVIOUS (revokes it)
 *
 *   options: --file <path> (default /etc/sam/portal-api.env), --dry-run, --json
 *
 * `--rotate` refuses while `PREVIOUS` is set: replacing it would silently drop
 * a key that may still be verifying live tokens. Run `--finalize` after the
 * longest TTL (12 h) has elapsed. Writes go to a mode-preserving temp file in
 * the same directory and then rename over the target, so a crash leaves the
 * original intact.
 */
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { pathToFileURL } from 'node:url';

const CURRENT = 'PORTAL_API_SESSION_SECRET';
const PREVIOUS = 'PORTAL_API_SESSION_SECRET_PREVIOUS';
const MIN_SECRET_LENGTH = 16;
const DEFAULT_FILE = '/etc/sam/portal-api.env';

const USAGE =
  'usage: node src/rotate-secret.mjs (--init | --rotate | --finalize) ' +
  '[--file /etc/sam/portal-api.env] [--dry-run] [--json]';

const linePattern = (key) => new RegExp(`^(\\s*(?:export\\s+)?)${key}\\s*=\\s*(.*)$`);

function parseValue(raw) {
  const value = String(raw ?? '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/** Reads the two keys; values shorter than 16 chars count as absent. */
export function readKeys(text) {
  const keys = { current: '', previous: '' };
  for (const line of text.split(/\r?\n/)) {
    const current = linePattern(CURRENT).exec(line);
    if (current) keys.current = parseValue(current[2]);
    const previous = linePattern(PREVIOUS).exec(line);
    if (previous) keys.previous = parseValue(previous[2]);
  }
  if (keys.current.length < MIN_SECRET_LENGTH) keys.current = '';
  if (keys.previous.length < MIN_SECRET_LENGTH) keys.previous = '';
  return keys;
}

function setKey(text, key, value) {
  const lines = text.split(/\r?\n/);
  const pattern = linePattern(key);
  let replaced = false;
  const next = lines.map((line) => {
    const match = pattern.exec(line);
    if (!match || replaced) return line;
    replaced = true;
    return `${match[1]}${key}=${value}`;
  });
  if (!replaced) {
    if (next.length > 0 && next[next.length - 1] === '') next.pop();
    next.push(`${key}=${value}`, '');
  }
  return next.join('\n');
}

const generateSecret = () => randomBytes(32).toString('base64url');

/**
 * Plans and (unless `dryRun`) applies a rotation to the file contents.
 * Returns a summary with variable names only, never values.
 */
export function planRotation({
  action,
  text,
  generate = generateSecret,
  dryRun = false,
}) {
  const keys = readKeys(text);
  let nextText = text;
  let changed = [];

  if (action === 'init') {
    if (keys.current) throw new Error(`${CURRENT} is already set; use --rotate.`);
    nextText = setKey(setKey(nextText, CURRENT, generate()), PREVIOUS, '');
    changed = [CURRENT];
  } else if (action === 'rotate') {
    if (!keys.current) throw new Error(`${CURRENT} is not set; use --init first.`);
    if (keys.previous) {
      throw new Error(
        `${PREVIOUS} is still set; run --finalize after the longest TTL before rotating again.`,
      );
    }
    nextText = setKey(setKey(nextText, PREVIOUS, keys.current), CURRENT, generate());
    changed = [PREVIOUS, CURRENT];
  } else if (action === 'finalize') {
    if (!keys.previous) throw new Error(`${PREVIOUS} is not set; nothing to finalize.`);
    nextText = setKey(nextText, PREVIOUS, '');
    changed = [PREVIOUS];
  } else {
    throw new Error(`unknown action: ${action}`);
  }

  return { action, changed, text: nextText, dryRun, wrote: !dryRun };
}

export function writeEnvFile(path, text) {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, text, { encoding: 'utf8', mode });
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Nothing to clean up.
    }
    throw error;
  }
}

function parseArgs(argv) {
  const options = { action: 'rotate', file: DEFAULT_FILE, dryRun: false, json: false };
  let actions = 0;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`missing value for ${arg}`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--init':
        options.action = 'init';
        actions += 1;
        break;
      case '--rotate':
        options.action = 'rotate';
        actions += 1;
        break;
      case '--finalize':
        options.action = 'finalize';
        actions += 1;
        break;
      case '--file':
        options.file = value();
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
  if (actions > 1) throw new Error('choose exactly one of --init, --rotate, --finalize.');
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

  let text;
  try {
    text = existsSync(options.file) ? readFileSync(options.file, 'utf8') : '';
  } catch (error) {
    process.stderr.write(`cannot read ${options.file}: ${error.message}\n`);
    return 1;
  }

  let plan;
  try {
    plan = planRotation({ action: options.action, text, dryRun: options.dryRun });
  } catch (error) {
    process.stderr.write(`cannot rotate: ${error.message}\n`);
    return 1;
  }

  if (plan.wrote) {
    try {
      writeEnvFile(options.file, plan.text);
    } catch (error) {
      process.stderr.write(`cannot write ${options.file}: ${error.message}\n`);
      return 1;
    }
  }

  const guidance =
    options.action === 'rotate'
      ? 'restart portal-api (reads the new current + previous), then portal-api-issuer and --finalize after the longest TTL (12 h)'
      : options.action === 'finalize'
        ? 'restart portal-api so it stops accepting the retired key; tokens signed with it are rejected after that restart'
        : 'start portal-api then portal-api-issuer with this key';
  const summary = {
    action: options.action,
    file: options.file,
    changed: plan.changed,
    dry_run: options.dryRun,
    wrote: plan.wrote,
    next: guidance,
  };

  process.stdout.write(
    options.json ? `${JSON.stringify(summary, null, 2)}\n` : `${summary.action}: ${summary.changed.join(', ')} in ${summary.file}${options.dryRun ? ' (dry run, not written)' : ''}. Next: ${guidance}.\n`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
