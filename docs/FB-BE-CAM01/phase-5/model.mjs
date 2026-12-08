/**
 * FB-BE-CAM01 · Phase 5 — executable design model (candidate, NOT product).
 *
 * I4/I5 governed operations: proposal ≠ approval ≠ authorized effect ≠
 * confirmed effect. Exactly-once by idempotency key; an unknown effect stops
 * retries until reconciliation; confirmation requires a post-effect readback
 * returning the real identifier.
 */

export class OperationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const fail = (code) => {
  throw new OperationError(code);
};

export const STATE = Object.freeze({
  DRAFT: 'DRAFT',
  PROPOSED: 'PROPOSED',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  EFFECT_PENDING: 'EFFECT_PENDING',
  EFFECT_CONFIRMED: 'EFFECT_CONFIRMED',
  EFFECT_UNKNOWN: 'EFFECT_UNKNOWN',
  REVOKED: 'REVOKED',
});

export function createOperations({ now = () => 0, newId = ids() } = {}) {
  const operations = new Map();
  const byKey = new Map(); // idempotency key -> { opId, payloadHash, result }
  let effects = 0;

  const get = (id) => {
    const op = operations.get(id);
    if (!op) fail('not_found');
    return op;
  };

  const hash = (payload) => JSON.stringify(payload);

  return Object.freeze({
    /** A proposal is revisable and has no effect. */
    propose({ requester, proposal }) {
      if (!requester?.humanId) fail('unauthenticated');
      if (!proposal?.objective || !proposal?.title) fail('invalid_proposal');
      const id = newId('op');
      const op = {
        id,
        requesterId: requester.humanId,
        proposal: { ...proposal },
        state: STATE.PROPOSED,
        approval: null,
        effect: null,
        effectId: null,
        createdAt: now(),
        updatedAt: now(),
      };
      operations.set(id, op);
      return { ...op };
    },

    /** AC-09: approval is a human act with an authority reference; proposer ≠ approver. */
    approve({ opId, approver, authorityRef }) {
      const op = get(opId);
      if (op.state === STATE.APPROVED) return { ...op, idempotent: true };
      if (op.state !== STATE.PROPOSED) fail(`invalid_transition:${op.state}`);
      if (!approver?.humanId || !authorityRef) fail('unauthorized_approval');
      if (approver.humanId === op.requesterId) fail('self_approval');
      op.approval = { approverId: approver.humanId, authorityRef, at: now() };
      op.state = STATE.APPROVED;
      op.updatedAt = now();
      return { ...op };
    },

    reject({ opId, approver, reason }) {
      const op = get(opId);
      if (op.state !== STATE.PROPOSED) fail(`invalid_transition:${op.state}`);
      if (!approver?.humanId) fail('unauthorized_approval');
      if (!reason) fail('missing_reason');
      op.approval = { approverId: approver.humanId, rejected: true, reason, at: now() };
      op.state = STATE.REJECTED;
      op.updatedAt = now();
      return { ...op };
    },

    /** Revocation before effect cancels the pending effect, never after. */
    revoke({ opId, approver }) {
      const op = get(opId);
      if (op.state === STATE.EFFECT_CONFIRMED) fail('already_effected');
      if (op.approval?.approverId !== approver?.humanId) fail('not_approver');
      op.state = STATE.REVOKED;
      op.updatedAt = now();
      return { ...op };
    },

    /**
     * AC-05: exactly one effect per approved operation and idempotency key.
     * Same key + same payload returns the previous outcome; same key + other
     * payload is a conflict, never a second effect.
     */
    effect({ opId, idempotencyKey, payload, authorize = () => true }) {
      const op = get(opId);
      if (!idempotencyKey) fail('missing_idempotency_key');
      const prior = byKey.get(idempotencyKey);
      if (prior) {
        if (prior.payloadHash !== hash(payload)) fail('idempotency_conflict');
        return { ...prior.result, replayed: true };
      }
      if (op.state === STATE.EFFECT_UNKNOWN) fail('reconcile_before_retry');
      if (op.state !== STATE.APPROVED) fail(`effect_requires_approval:${op.state}`);
      if (!authorize(op)) fail('not_authorized');

      effects += 1;
      const result = {
        opId,
        state: STATE.EFFECT_CONFIRMED,
        effectId: newId('effect'),
        realId: payload?.realId ?? null,
        at: now(),
        replayed: false,
      };
      byKey.set(idempotencyKey, { opId, payloadHash: hash(payload), result });
      op.effect = { idempotencyKey, payload: { ...payload } };
      op.effectId = result.effectId;
      op.effectRealId = result.realId;
      op.state = STATE.EFFECT_CONFIRMED;
      op.updatedAt = now();
      return { ...result };
    },

    /** Timeout/lost response: unknown, not success; no automatic retry. */
    markEffectUnknown({ opId, reason }) {
      const op = get(opId);
      if (op.state === STATE.EFFECT_UNKNOWN) return { ...op, idempotent: true };
      if (op.state !== STATE.EFFECT_PENDING && op.state !== STATE.APPROVED) fail(`invalid_transition:${op.state}`);
      op.state = STATE.EFFECT_UNKNOWN;
      op.unknownReason = reason ?? 'timeout';
      op.updatedAt = now();
      return { ...op };
    },

    /**
     * Reconciliation reads the authoritative side. CONFIRMED requires the real
     * id; ABSENT re-opens the effect explicitly (a human decision), never an
     * automatic retry loop.
     */
    reconcile({ opId, observed }) {
      const op = get(opId);
      if (op.state !== STATE.EFFECT_UNKNOWN) fail(`invalid_transition:${op.state}`);
      if (observed === 'CONFIRMED') {
        if (!op.effectRealId) fail('missing_real_id');
        op.state = STATE.EFFECT_CONFIRMED;
      } else if (observed === 'ABSENT') {
        op.state = STATE.APPROVED;
        op.reconciledAt = now();
        return { ...op, retryAllowed: true };
      } else {
        fail('invalid_observation');
      }
      op.updatedAt = now();
      return { ...op };
    },

    /** AC-05: confirmation requires a readable real id, not the write response. */
    readback({ opId, read }) {
      const op = get(opId);
      if (op.state !== STATE.EFFECT_CONFIRMED) fail(`no_effect:${op.state}`);
      const found = read(op.effectRealId);
      if (!found) fail('readback_missing');
      op.readback = { id: found.id, at: now() };
      return { confirmed: true, realId: found.id };
    },

    snapshot: () => ({
      ops: [...operations.values()].map((o) => ({ ...o })),
      keys: [...byKey.entries()].map(([k, v]) => [k, { ...v }]),
      effects,
    }),
    restore(state) {
      operations.clear();
      byKey.clear();
      for (const o of state.ops) operations.set(o.id, { ...o });
      for (const [k, v] of state.keys) byKey.set(k, { ...v });
      effects = state.effects;
    },
    get: (id) => ({ ...get(id) }),
    effectCount: () => effects,
  });
}

function ids() {
  let n = 0;
  return (p) => `${p}-${++n}`;
}
