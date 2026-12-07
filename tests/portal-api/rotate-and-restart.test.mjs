import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { performRotation } from '../../apps/sam-oms-portal-api/src/rotate-and-restart.mjs';
import { readKeys } from '../../apps/sam-oms-portal-api/src/rotate-secret.mjs';

const SCRIPT = fileURLToPath(
  new URL('../../apps/sam-oms-portal-api/src/rotate-and-restart.mjs', import.meta.url),
);
const ORIGINAL =
  '# portal env\nPORTAL_API_SESSION_SECRET=first-secret-1234567890\nPORTAL_API_SESSION_SECRET_PREVIOUS=\n';
const URLS = { gateway: 'http://gateway.test/healthz', issuer: 'http://issuer.test/healthz' };
const noSleep = async () => {};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sam-rotate-apply-'));
  const file = join(dir, 'portal-api.env');
  writeFileSync(file, ORIGINAL, { mode: 0o640 });
  return file;
}

test('rotate applies the env and restarts gateway then issuer', async () => {
  const file = fixture();
  const calls = [];
  const summary = await performRotation({
    action: 'rotate',
    file,
    verify: false,
    run: (unit) => calls.push(unit),
  });

  assert.deepEqual(calls, ['portal-api', 'portal-api-issuer']);
  assert.deepEqual(summary.restarted, ['portal-api', 'portal-api-issuer']);
  assert.equal(summary.wrote, true);
  assert.equal(summary.verify_skipped, true);
  const keys = readKeys(readFileSync(file, 'utf8'));
  assert.equal(keys.previous, 'first-secret-1234567890');
  assert.equal(keys.current.length, 43);
  assert.equal(JSON.stringify(summary).includes(keys.current), false);
});

test('finalize restarts and verifies only the gateway', async () => {
  const file = fixture();
  writeFileSync(
    file,
    ORIGINAL.replace(
      'PORTAL_API_SESSION_SECRET_PREVIOUS=',
      'PORTAL_API_SESSION_SECRET_PREVIOUS=older-secret-0987654321',
    ),
  );
  const calls = [];
  const probed = [];
  const summary = await performRotation({
    action: 'finalize',
    file,
    healthUrls: URLS,
    sleep: noSleep,
    run: (unit) => calls.push(unit),
    probe: async (url) => {
      probed.push(url);
      return { key_rotation: 'single', accepted_keys: 1, issuing: true };
    },
  });
  assert.deepEqual(calls, ['portal-api']);
  assert.deepEqual(probed, [URLS.gateway]);
  assert.deepEqual(summary.verified.map((entry) => entry.role), ['gateway']);
  assert.equal(summary.rotation, 'single');
  assert.equal(readKeys(readFileSync(file, 'utf8')).previous, '');
});

test('dry run and --no-restart touch nothing external', async () => {
  const file = fixture();
  const before = readFileSync(file, 'utf8');
  const calls = [];

  const dry = await performRotation({
    action: 'rotate',
    file,
    dryRun: true,
    run: (unit) => calls.push(unit),
  });
  assert.equal(dry.wrote, false);
  assert.equal(dry.verify_skipped, true);
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(file, 'utf8'), before);

  const noRestart = await performRotation({
    action: 'rotate',
    file,
    restart: false,
    run: (unit) => calls.push(unit),
  });
  assert.equal(noRestart.wrote, true);
  assert.equal(noRestart.verify_skipped, true);
  assert.deepEqual(calls, []);
  assert.notEqual(readKeys(readFileSync(file, 'utf8')).current, 'first-secret-1234567890');
});

test('a failed gateway restart rolls the env back and never touches the issuer', async () => {
  const file = fixture();
  const calls = [];
  let caught;
  await assert.rejects(
    performRotation({
      action: 'rotate',
      file,
      verify: false,
      run: (unit) => {
        calls.push(unit);
        if (unit === 'portal-api') throw new Error('unit failed');
      },
    }),
    (error) => {
      caught = error;
      return /unit failed/.test(error.message);
    },
  );
  assert.equal(caught.rolledBack, true);
  assert.deepEqual(calls, ['portal-api']);
  assert.equal(readFileSync(file, 'utf8'), ORIGINAL);
});

test('a failed gateway restart removes a file that did not exist before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-rotate-apply-'));
  const file = join(dir, 'missing.env');
  await assert.rejects(
    performRotation({
      action: 'init',
      file,
      verify: false,
      run: () => {
        throw new Error('systemd unavailable');
      },
    }),
    /systemd unavailable/,
  );
  assert.equal(existsSync(file), false, 'the file created by this run should be gone');
});

test('a failed issuer restart keeps the new env for the manual retry', async () => {
  const file = fixture();
  await assert.rejects(
    performRotation({
      action: 'rotate',
      file,
      verify: false,
      run: (unit) => {
        if (unit === 'portal-api-issuer') throw new Error('issuer unit failed');
      },
    }),
    /issuer unit failed/,
  );
  const keys = readKeys(readFileSync(file, 'utf8'));
  assert.equal(keys.previous, 'first-secret-1234567890');
  assert.notEqual(keys.current, 'first-secret-1234567890');
});

test('state errors surface before any restart', async () => {
  const file = fixture();
  const calls = [];
  await assert.rejects(
    performRotation({ action: 'init', file, verify: false, run: (unit) => calls.push(unit) }),
    /already set/,
  );
  assert.deepEqual(calls, []);
  assert.equal(readFileSync(file, 'utf8'), ORIGINAL);
});

test('verification retries a slow start and checks gateway and issuer', async () => {
  const file = fixture();
  const probed = [];
  let gatewayAttempts = 0;
  const summary = await performRotation({
    action: 'rotate',
    file,
    healthUrls: URLS,
    attempts: 3,
    sleep: noSleep,
    run: () => {},
    probe: async (url) => {
      probed.push(url);
      if (url === URLS.gateway && gatewayAttempts++ === 0) throw new Error('connect ECONNREFUSED');
      return url === URLS.gateway
        ? { key_rotation: 'dual', accepted_keys: 2 }
        : { key_rotation: 'dual', issuing: true };
    },
  });

  assert.equal(gatewayAttempts, 2);
  assert.deepEqual(probed, [URLS.gateway, URLS.gateway, URLS.issuer]);
  assert.deepEqual(summary.verified, [
    { role: 'gateway', unit: 'portal-api', url: URLS.gateway, key_rotation: 'dual', accepted_keys: 2 },
    { role: 'issuer', unit: 'portal-api-issuer', url: URLS.issuer, key_rotation: 'dual', accepted_keys: null },
  ]);
});

test('verification fails loudly when a service kept the old key', async () => {
  const file = fixture();
  await assert.rejects(
    performRotation({
      action: 'rotate',
      file,
      healthUrls: URLS,
      attempts: 3,
      sleep: noSleep,
      run: () => {},
      probe: async (url) =>
        url === URLS.gateway
          ? { key_rotation: 'single', accepted_keys: 1 }
          : { key_rotation: 'dual', issuing: true },
    }),
    (error) => {
      assert.match(error.message, /verification failed for gateway/);
      assert.match(error.message, /key_rotation is "single", expected "dual"/);
      return true;
    },
  );
  // Live keys are not silently unwound: the operator inspects the mismatch.
  assert.notEqual(readKeys(readFileSync(file, 'utf8')).current, 'first-secret-1234567890');
});

test('the CLI can rotate without systemd', () => {
  const file = fixture();
  const output = JSON.parse(
    execFileSync(
      process.execPath,
      [SCRIPT, '--action', 'rotate', '--file', file, '--no-restart', '--json'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(output.wrote, true);
  assert.equal(output.restart_skipped, true);
  assert.equal(output.verify_skipped, true);
  assert.deepEqual(output.restarted, []);
  assert.equal(readKeys(readFileSync(file, 'utf8')).previous, 'first-secret-1234567890');
});
