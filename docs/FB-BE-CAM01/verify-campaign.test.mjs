/**
 * FB-BE-CAM01 — campaign-level security and performance checks.
 *
 *   node --test docs/FB-BE-CAM01/verify-campaign.test.mjs
 *
 * Security here is *design-surface* security: fail-closed defaults, scope
 * isolation, token non-persistence, and no secret material in the artifacts.
 * Performance is bounded by explicit, measured limits on the models — not a
 * benchmark of a service that does not exist.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { build } from './phase-2/build-matrix.mjs';
import { createWorkspace } from './phase-3/model.mjs';
import { createCollaboration } from './phase-4/model.mjs';
import { createOperations } from './phase-5/model.mjs';

const HERE = import.meta.dirname;

function artifactFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...artifactFiles(p));
    else if (/\.(mjs|json|md)$/.test(entry.name)) out.push(p);
  }
  return out;
}

test('security: no credential material is committed in campaign artifacts', () => {
  const patterns = [
    /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bgh[pousr]_[A-Za-z0-9]{20,}/,
    /\bsk-[A-Za-z0-9]{20,}/,
    /\bBearer\s+[A-Za-z0-9._-]{30,}/,
    /\bsecret_[A-Za-z0-9]{20,}/,
  ];
  for (const file of artifactFiles(HERE)) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of patterns) {
      assert.ok(!pattern.test(text), `${pattern} matched in ${path.relative(HERE, file)}`);
    }
  }
});

test('security: unauthenticated room creation fails closed', () => {
  const ws = createWorkspace();
  assert.throws(() => ws.openRoom({ principal: null }), /unauthenticated/);
  assert.throws(() => ws.openRoom({ principal: { humanId: 'x' } }), /unauthenticated/);
});

test('security: cross-workspace and cross-human reads do not leak existence', () => {
  const ws = createWorkspace();
  const owner = { humanId: 'h1', workspaceId: 'w1' };
  const sameWsOtherHuman = { humanId: 'h2', workspaceId: 'w1' };
  const otherWs = { humanId: 'h1', workspaceId: 'w2' };
  const { roomId } = ws.openRoom({ principal: owner });
  const messages = [
    () => ws.recover({ roomId, principal: sameWsOtherHuman, authorizedRefs: [] }),
    () => ws.recover({ roomId, principal: otherWs, authorizedRefs: [] }),
  ];
  for (const read of messages) {
    assert.throws(read, (e) => e.code === 'not_found');
  }
});

test('security: history never carries a session token by construction', () => {
  const ws = createWorkspace();
  const p = { humanId: 'h1', workspaceId: 'w1' };
  const { roomId } = ws.openRoom({ principal: p });
  const msg = ws.appendMessage({ roomId, principal: p, text: 'hola' });
  for (const key of Object.keys(msg)) {
    assert.ok(!/token|cookie|authorization|secret/i.test(key), `message exposes ${key}`);
  }
  const ctx = ws.buildContext({ roomId, principal: p, authorizedRefs: [], maxChars: 100 });
  assert.ok(!/Bearer|cookie/i.test(ctx.text));
});

test('security: stale fence and unknown effect both fail closed (no optimistic write)', () => {
  const c = createCollaboration();
  const coordinator = { id: 'c' };
  const spec = { id: 's', deployment: 'd' };
  const d = c.propose({ coordinator, specialist: spec, taskRef: { resource: 'task', id: 't' }, correlationId: 'x' });
  c.lease({ dispatchId: d.id, holder: spec, fence: 1 });
  assert.throws(() => c.acknowledge({ dispatchId: d.id, actor: spec, fence: 9 }), /stale_fence/);

  const ops = createOperations();
  const op = ops.propose({ requester: { humanId: 'a' }, proposal: { title: 't', objective: 'o' } });
  ops.approve({ opId: op.id, approver: { humanId: 'b' }, authorityRef: 'A' });
  ops.markEffectUnknown({ opId: op.id, reason: 'timeout' });
  assert.throws(() => ops.effect({ opId: op.id, idempotencyKey: 'k', payload: {} }), /reconcile_before_retry/);
});

test('performance: matrix generation stays under 1.5s', () => {
  const started = process.hrtime.bigint();
  const { summary } = build();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(summary.total_ac, 224);
  assert.ok(ms < 1_500, `matrix build took ${ms.toFixed(1)}ms`);
});

test('performance: 10k visible messages, context build stays under 1s and bounded', () => {
  const ws = createWorkspace();
  const p = { humanId: 'h1', workspaceId: 'w1' };
  const { roomId } = ws.openRoom({ principal: p });
  for (let i = 0; i < 10_000; i += 1) {
    ws.appendMessage({ roomId, principal: p, text: `m${i}`, refs: [{ resource: 'project', id: 'p1' }] });
  }
  const started = process.hrtime.bigint();
  const ctx = ws.buildContext({ roomId, principal: p, authorizedRefs: ['project:p1'], maxChars: 4_000 });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 1_000, `context build took ${ms.toFixed(1)}ms`);
  assert.ok(ctx.chars <= 4_000);
  assert.equal(ctx.truncated, true);
});

test('performance: 10k overdue dispatches sweep under 1s and surface every one', () => {
  const c = createCollaboration({ now: () => 10_000, leaseMs: 1 });
  const coordinator = { id: 'c' };
  const spec = { id: 's' };
  for (let i = 0; i < 10_000; i += 1) {
    const d = c.propose({ coordinator, specialist: spec, taskRef: { resource: 'task', id: `t${i}` }, correlationId: `k${i}` });
    c.lease({ dispatchId: d.id, holder: spec, fence: 1 });
  }
  const started = process.hrtime.bigint();
  const lost = c.sweepOverdue({ cutoff: 20_000 });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(lost.length, 10_000);
  assert.ok(ms < 1_000, `sweep took ${ms.toFixed(1)}ms`);
});
