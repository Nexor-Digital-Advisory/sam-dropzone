import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { planRotation, readKeys } from '../../apps/sam-oms-portal-api/src/rotate-secret.mjs';
import { createSessionBoundary } from '../../apps/sam-oms-portal-api/src/session.mjs';

const SCRIPT = fileURLToPath(new URL('../../apps/sam-oms-portal-api/src/rotate-secret.mjs', import.meta.url));
const WORKSPACE_ID = '03153a0e-1643-542f-b9c4-7186c15ffea3';
const PRINCIPAL_ID = '90000000-0000-4000-8000-000000000030';

const ORIGINAL = '# portal env\nPORTAL_API_PORT=8787\nPORTAL_API_SESSION_SECRET=first-secret-1234567890\nPORTAL_API_SESSION_SECRET_PREVIOUS=\nPORTAL_API_RATE_LIMIT=60\n';

test('init writes a first key and leaves previous empty', () => {
  const plan = planRotation({ action: 'init', text: 'PORTAL_API_SESSION_SECRET=\nPORTAL_API_SESSION_SECRET_PREVIOUS=\n' });
  const keys = readKeys(plan.text);
  assert.equal(keys.current.length, 43);
  assert.equal(keys.previous, '');
  assert.deepEqual(plan.changed, ['PORTAL_API_SESSION_SECRET']);
  assert.equal(plan.wrote, true);
});

test('rotate promotes the old key and signs with the new one', () => {
  const plan = planRotation({ action: 'rotate', text: ORIGINAL });
  const keys = readKeys(plan.text);
  assert.equal(keys.previous, 'first-secret-1234567890');
  assert.notEqual(keys.current, keys.previous);
  assert.equal(keys.current.length, 43);
  assert.deepEqual(plan.changed, ['PORTAL_API_SESSION_SECRET_PREVIOUS', 'PORTAL_API_SESSION_SECRET']);

  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const payload = Buffer.from(
    JSON.stringify({
      sub: PRINCIPAL_ID,
      workspace_id: WORKSPACE_ID,
      role: 'operator',
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 600,
    }),
  ).toString('base64url');
  const oldToken = `${payload}.${createHmac('sha256', keys.previous).update(`portal.v1.${payload}`).digest('base64url')}`;

  const during = createSessionBoundary({ secret: keys.current, previousSecret: keys.previous, clock: () => now });
  assert.equal(during.key_count, 2);
  assert.equal(during.authenticate(`Bearer ${oldToken}`).workspace_id, WORKSPACE_ID);

  const after = createSessionBoundary({ secret: keys.current, clock: () => now });
  assert.throws(() => after.authenticate(`Bearer ${oldToken}`), (error) => error.code === 'unauthenticated');
});

test('rotate refuses to discard a pending previous key', () => {
  const withPrevious = ORIGINAL.replace(
    'PORTAL_API_SESSION_SECRET_PREVIOUS=',
    'PORTAL_API_SESSION_SECRET_PREVIOUS=older-secret-0987654321',
  );
  assert.throws(() => planRotation({ action: 'rotate', text: withPrevious }), /--finalize/);
});

test('finalize clears the previous key and revokes it', () => {
  const withPrevious = ORIGINAL.replace(
    'PORTAL_API_SESSION_SECRET_PREVIOUS=',
    'PORTAL_API_SESSION_SECRET_PREVIOUS=older-secret-0987654321',
  );
  const plan = planRotation({ action: 'finalize', text: withPrevious });
  assert.equal(readKeys(plan.text).previous, '');
  assert.equal(readKeys(plan.text).current, 'first-secret-1234567890');
  assert.deepEqual(plan.changed, ['PORTAL_API_SESSION_SECRET_PREVIOUS']);
});

test('invalid states are refused instead of silently doing nothing', () => {
  assert.throws(() => planRotation({ action: 'init', text: ORIGINAL }), /already set/);
  assert.throws(() => planRotation({ action: 'rotate', text: '' }), /--init/);
  assert.throws(() => planRotation({ action: 'finalize', text: ORIGINAL }), /nothing to finalize/);
  assert.throws(() => planRotation({ action: 'nope', text: ORIGINAL }), /unknown action/);
});

test('dry run plans the change but does not write it', () => {
  const plan = planRotation({ action: 'rotate', text: ORIGINAL, dryRun: true });
  assert.equal(plan.wrote, false);
  assert.notEqual(readKeys(plan.text).current, 'first-secret-1234567890');
});

test('the CLI writes atomically with restrictive permissions and never prints the secret', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-rotate-'));
  const file = join(dir, 'portal-api.env');
  writeFileSync(file, ORIGINAL, { mode: 0o640 });

  const init = execFileSync(process.execPath, [SCRIPT, '--rotate', '--file', file, '--json'], { encoding: 'utf8' });
  const summary = JSON.parse(init);
  const rotated = readKeys(readFileSync(file, 'utf8'));
  assert.equal(summary.action, 'rotate');
  assert.equal(summary.wrote, true);
  assert.equal(rotated.previous, 'first-secret-1234567890');
  assert.equal(rotated.current.length, 43);
  assert.equal(init.includes(rotated.current), false);
  assert.equal(init.includes(rotated.previous), false);
  // The existing 0640 mode is preserved across the atomic rename.
  assert.equal(statSync(file).mode & 0o777, 0o640);

  const finalize = JSON.parse(
    execFileSync(process.execPath, [SCRIPT, '--finalize', '--file', file, '--json'], { encoding: 'utf8' }),
  );
  assert.equal(finalize.wrote, true);
  assert.equal(readKeys(readFileSync(file, 'utf8')).previous, '');
  // Unrelated lines survive untouched.
  assert.match(readFileSync(file, 'utf8'), /PORTAL_API_PORT=8787/);
  assert.match(readFileSync(file, 'utf8'), /PORTAL_API_RATE_LIMIT=60/);
});

test('the CLI exits non-zero on an invalid action for the file state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-rotate-'));
  const file = join(dir, 'portal-api.env');
  writeFileSync(file, '', { mode: 0o600 });
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, '--finalize', '--file', file], { encoding: 'utf8', stdio: 'pipe' }),
    (error) => error.status === 1 && /nothing to finalize/.test(error.stderr),
  );
  assert.equal(readFileSync(file, 'utf8'), '');
});
