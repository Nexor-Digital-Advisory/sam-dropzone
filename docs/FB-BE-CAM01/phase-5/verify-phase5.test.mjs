/**
 * FB-BE-CAM01 · Phase 5 — verification of the governed-effect model.
 *   node --test docs/FB-BE-CAM01/phase-5/verify-phase5.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { STATE, createOperations } from './model.mjs';

const director = { humanId: 'h-director' };
const other = { humanId: 'h-ti' };
const proposal = { title: 'Proyecto SAM v0.2', objective: 'Gestionar SAM v0.2' };

function approved(c = createOperations()) {
  const op = c.propose({ requester: director, proposal });
  c.approve({ opId: op.id, approver: other, authorityRef: 'AUTH-1' });
  return { c, id: op.id };
}

test('AC-09: proposal is not approval, and self-approval is refused', () => {
  const c = createOperations();
  const op = c.propose({ requester: director, proposal });
  assert.equal(op.state, STATE.PROPOSED);
  assert.throws(() => c.approve({ opId: op.id, approver: director, authorityRef: 'A' }), /self_approval/);
  assert.throws(() => c.approve({ opId: op.id, approver: other }), /unauthorized_approval/);
});

test('AC-05: exactly one project effect for one approval + idempotency key', () => {
  const { c, id } = approved();
  const first = c.effect({ opId: id, idempotencyKey: 'k-1', payload: { realId: 'proj-123' } });
  const again = c.effect({ opId: id, idempotencyKey: 'k-1', payload: { realId: 'proj-123' } });
  assert.equal(first.effectId, again.effectId);
  assert.equal(again.replayed, true);
  assert.equal(c.effectCount(), 1);
});

test('AC-05: same key with a different payload is a conflict, not a second effect', () => {
  const { c, id } = approved();
  c.effect({ opId: id, idempotencyKey: 'k-1', payload: { realId: 'proj-123' } });
  assert.throws(
    () => c.effect({ opId: id, idempotencyKey: 'k-1', payload: { realId: 'proj-999' } }),
    /idempotency_conflict/,
  );
  assert.equal(c.effectCount(), 1);
});

test('rejection creates no effect and cannot be approved afterwards', () => {
  const c = createOperations();
  const op = c.propose({ requester: director, proposal });
  c.reject({ opId: op.id, approver: other, reason: 'not now' });
  assert.throws(() => c.effect({ opId: op.id, idempotencyKey: 'k-2', payload: {} }), /effect_requires_approval/);
  assert.equal(c.effectCount(), 0);
});

test('security: an effect without authorization fails closed', () => {
  const { c, id } = approved();
  assert.throws(() => c.effect({ opId: id, idempotencyKey: 'k-3', payload: {}, authorize: () => false }), /not_authorized/);
  assert.equal(c.effectCount(), 0);
});

test('security: revocation before effect cancels it; after confirmation it is refused', () => {
  const c = createOperations();
  const op = c.propose({ requester: director, proposal });
  c.approve({ opId: op.id, approver: other, authorityRef: 'A' });
  c.revoke({ opId: op.id, approver: other });
  assert.throws(() => c.effect({ opId: op.id, idempotencyKey: 'k-4', payload: {} }), /effect_requires_approval/);

  const b = approved();
  b.c.effect({ opId: b.id, idempotencyKey: 'k-5', payload: { realId: 'p1' } });
  assert.throws(() => b.c.revoke({ opId: b.id, approver: other }), /already_effected/);
});

test('AC-13: unknown effect blocks retry until reconciliation, then needs the real id', () => {
  const { c, id } = approved();
  c.markEffectUnknown({ opId: id, reason: 'timeout' });
  assert.throws(() => c.effect({ opId: id, idempotencyKey: 'k-6', payload: {} }), /reconcile_before_retry/);
  assert.throws(() => c.reconcile({ opId: id, observed: 'CONFIRMED' }), /missing_real_id/);
  c.markEffectUnknown({ opId: id, reason: 'timeout' });
  const resumed = c.reconcile({ opId: id, observed: 'ABSENT' });
  assert.equal(resumed.retryAllowed, true);
  assert.equal(resumed.state, STATE.APPROVED);
  assert.equal(c.effectCount(), 0, 'reconciliation must not dispatch an effect');
});

test('AC-05: readback is required and returns the real identifier', () => {
  const { c, id } = approved();
  assert.throws(() => c.readback({ opId: id, read: () => null }), /no_effect/);
  const effect = c.effect({ opId: id, idempotencyKey: 'k-7', payload: { realId: 'proj-real-1' } });
  assert.equal(effect.realId, 'proj-real-1');
  const confirmed = c.readback({ opId: id, read: (rid) => (rid === 'proj-real-1' ? { id: rid } : null) });
  assert.deepEqual(confirmed, { confirmed: true, realId: 'proj-real-1' });
});

test('crash between effect and confirmation does not produce a second effect', () => {
  const { c, id } = approved();
  c.effect({ opId: id, idempotencyKey: 'k-8', payload: { realId: 'proj-8' } });
  const recovered = createOperations();
  recovered.restore(c.snapshot());
  const replay = recovered.effect({ opId: id, idempotencyKey: 'k-8', payload: { realId: 'proj-8' } });
  assert.equal(replay.replayed, true);
  assert.equal(recovered.effectCount(), 1);
  assert.equal(recovered.get(id).state, STATE.EFFECT_CONFIRMED);
});

test('concurrency: double approval is idempotent, not a second authorization', () => {
  const c = createOperations();
  const op = c.propose({ requester: director, proposal });
  const first = c.approve({ opId: op.id, approver: other, authorityRef: 'A' });
  const second = c.approve({ opId: op.id, approver: other, authorityRef: 'A' });
  assert.equal(first.state, STATE.APPROVED);
  assert.equal(second.idempotent, true);
  assert.equal(c.effectCount(), 0);
});

test('performance bound: 10k idempotent replays stay linear and produce one effect', () => {
  const { c, id } = approved();
  const started = process.hrtime.bigint();
  for (let i = 0; i < 10_000; i += 1) {
    c.effect({ opId: id, idempotencyKey: 'k-load', payload: { realId: 'p' } });
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(c.effectCount(), 1);
  assert.ok(ms < 2_000, `10k replays took ${ms.toFixed(1)}ms (bound 2000ms)`);
});
