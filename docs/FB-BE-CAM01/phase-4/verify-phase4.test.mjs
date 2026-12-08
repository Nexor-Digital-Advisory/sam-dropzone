/**
 * FB-BE-CAM01 · Phase 4 — verification of the collaboration model.
 *   node --test docs/FB-BE-CAM01/phase-4/verify-phase4.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { STATE, createCollaboration } from './model.mjs';

const coordinator = { id: 'coord-1', role: 'coordinator' };
const hermes = { id: 'spec-hermes', role: 'specialist', deployment: 'dep-hermes-1' };
const claude = { id: 'spec-claude', role: 'specialist', deployment: 'dep-claude-1' };
const taskRef = { resource: 'task', id: 't-1' };

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

function dispatched(c, clockRef) {
  const d = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-1' });
  c.lease({ dispatchId: d.id, holder: hermes, fence: 1 });
  c.acknowledge({ dispatchId: d.id, actor: hermes, fence: 1 });
  c.start({ dispatchId: d.id, actor: hermes, fence: 1 });
  return d.id;
}

test('two specialists run correlated, independently confirmed commitments', () => {
  const clk = clock();
  const c = createCollaboration({ now: clk.now });
  const a = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-a' });
  const b = c.propose({ coordinator, specialist: claude, taskRef, correlationId: 'corr-b' });
  assert.notEqual(a.correlationId, b.correlationId);

  for (const d of [a, b]) {
    c.lease({ dispatchId: d.id, holder: d.specialistId === hermes.id ? hermes : claude, fence: 1 });
    c.acknowledge({ dispatchId: d.id, actor: d.specialistId === hermes.id ? hermes : claude, fence: 1 });
    c.start({ dispatchId: d.id, actor: d.specialistId === hermes.id ? hermes : claude, fence: 1 });
  }
  c.report({
    dispatchId: a.id, actor: hermes, fence: 1, correlationId: 'corr-a',
    deployment: 'dep-hermes-1', payload: { ok: true },
  });
  c.report({
    dispatchId: b.id, actor: claude, fence: 1, correlationId: 'corr-b',
    deployment: 'dep-claude-1', payload: { ok: true },
  });
  assert.equal(c.get(a.id).state, STATE.RESULT_REPORTED);
  assert.equal(c.get(b.id).state, STATE.RESULT_REPORTED);
  c.confirm({ dispatchId: a.id, coordinator });
  assert.equal(c.get(a.id).state, STATE.CONFIRMED);
  assert.equal(c.get(b.id).state, STATE.RESULT_REPORTED, 'one confirmation must not confirm the other');
});

test('same correlation id is one commitment, not two dispatches', () => {
  const c = createCollaboration();
  const first = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-x' });
  const again = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-x' });
  assert.equal(again.id, first.id);
  assert.equal(again.deduplicated, true);
});

test('security: a stale fence cannot mutate the dispatch', () => {
  const c = createCollaboration();
  const id = dispatched(c, clock());
  c.lease({ dispatchId: id, holder: hermes, fence: 2 });
  assert.throws(() => c.start({ dispatchId: id, actor: hermes, fence: 1 }), /stale_fence/);
  assert.throws(() => c.lease({ dispatchId: id, holder: hermes, fence: 2 }), /stale_fence/);
  assert.equal(c.get(id).lease.fence, 2);
});

test('security: only the lease holder may act, and an expired lease fails closed', () => {
  const clk = clock();
  const c = createCollaboration({ now: clk.now, leaseMs: 1_000 });
  const id = dispatched(c, clk);
  assert.throws(() => c.start({ dispatchId: id, actor: claude, fence: 1 }), /not_lease_holder/);
  clk.advance(1_001);
  assert.throws(() => c.report({ dispatchId: id, actor: hermes, fence: 1, correlationId: 'corr-1', deployment: 'dep-hermes-1', payload: {} }), /lease_expired/);
});

test('acknowledgment is idempotent and cannot double-advance', () => {
  const c = createCollaboration();
  const d = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-i' });
  c.lease({ dispatchId: d.id, holder: hermes, fence: 1 });
  assert.equal(c.acknowledge({ dispatchId: d.id, actor: hermes, fence: 1 }).alreadyAcked, false);
  assert.equal(c.acknowledge({ dispatchId: d.id, actor: hermes, fence: 1 }).alreadyAcked, true);
});

test('result attribution: wrong correlation or deployment is rejected', () => {
  const c = createCollaboration();
  const id = dispatched(c, clock());
  assert.throws(
    () => c.report({ dispatchId: id, actor: hermes, fence: 1, correlationId: 'other', deployment: 'dep-hermes-1', payload: {} }),
    /correlation_mismatch/,
  );
  assert.throws(
    () => c.report({ dispatchId: id, actor: hermes, fence: 1, correlationId: 'corr-1', deployment: 'dep-other', payload: {} }),
    /wrong_deployment/,
  );
});

test('a reported result never implies acceptance', () => {
  const c = createCollaboration();
  const id = dispatched(c, clock());
  c.report({ dispatchId: id, actor: hermes, fence: 1, correlationId: 'corr-1', deployment: 'dep-hermes-1', payload: { done: true } });
  const d = c.get(id);
  assert.equal(d.state, STATE.RESULT_REPORTED);
  assert.throws(() => c.confirm({ dispatchId: id, coordinator: hermes }), /not_coordinator/);
});

test('waiting is an expected event; blocked requires an attested blocker', () => {
  const c = createCollaboration();
  const id = dispatched(c, clock());
  assert.throws(() => c.block({ dispatchId: id, actor: hermes, fence: 1, blockerRef: { id: 'b1' } }), /invalid_blocker/);
  const waiting = c.wait({ dispatchId: id, actor: hermes, fence: 1, expectedEvent: 'approval.decided', until: 99_999 });
  assert.equal(waiting.state, STATE.WAITING);
  const blocked = c.block({ dispatchId: id, actor: hermes, fence: 1, blockerRef: { id: 'b1' }, impact: 'cannot proceed' });
  assert.equal(blocked.state, STATE.BLOCKED);
  assert.notEqual(waiting.state, blocked.state);
});

test('unknown outcome stops retries and is not success', () => {
  const c = createCollaboration();
  const d = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-u' });
  c.lease({ dispatchId: d.id, holder: hermes, fence: 1 });
  const u = c.markUnknown({ dispatchId: d.id, reason: 'ack_timeout' });
  assert.equal(u.state, STATE.UNKNOWN);
  assert.throws(() => c.acknowledge({ dispatchId: d.id, actor: hermes, fence: 1 }), /invalid_transition/);
  assert.equal(c.markUnknown({ dispatchId: d.id, reason: 'ack_timeout' }).idempotent, true);
});

test('no silent lost commitment: overdue dispatches surface as UNKNOWN', () => {
  const clk = clock();
  const c = createCollaboration({ now: clk.now, leaseMs: 1_000 });
  const d = c.propose({ coordinator, specialist: hermes, taskRef, correlationId: 'corr-lost' });
  c.lease({ dispatchId: d.id, holder: hermes, fence: 1 });
  clk.advance(2_000);
  const lost = c.sweepOverdue({ cutoff: clk.now() });
  assert.deepEqual(lost, [d.id]);
  assert.equal(c.get(d.id).state, STATE.UNKNOWN);
  assert.equal(c.get(d.id).unknownReason, 'deadline_without_terminal_state');
});

test('context transfer is bounded to the declared scope refs', () => {
  const c = createCollaboration();
  const d = c.propose({
    coordinator, specialist: hermes, taskRef, correlationId: 'corr-scope',
    scopeRefs: [{ resource: 'project', id: 'p1' }, { resource: 'task', id: 't-1' }],
  });
  assert.deepEqual(c.get(d.id).scopeRefs.map((r) => `${r.resource}:${r.id}`), ['project:p1', 'task:t-1']);
  assert.equal(c.get(d.id).scopeRefs.length, 2);
});
