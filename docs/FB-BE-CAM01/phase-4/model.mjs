/**
 * FB-BE-CAM01 · Phase 4 — executable design model (candidate, NOT product).
 *
 * I3 collaboration: coordinator -> 2–3 specialists, correlated dispatch with a
 * lease/fence, idempotent acknowledgment, explicit waiting/blocked/error, and
 * UNKNOWN (never success, never blind retry) on an unknown outcome.
 *
 * No transport, no queue, no database. The model only fixes the state rules
 * that a future adapter must respect.
 */

export class CollaborationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const fail = (code) => {
  throw new CollaborationError(code);
};

export const STATE = Object.freeze({
  PROPOSED: 'PROPOSED',
  DISPATCHED: 'DISPATCHED',
  ACKED: 'ACKED',
  IN_PROGRESS: 'IN_PROGRESS',
  WAITING: 'WAITING',
  BLOCKED: 'BLOCKED',
  RESULT_REPORTED: 'RESULT_REPORTED',
  CONFIRMED: 'CONFIRMED',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
});

const TERMINAL = new Set([STATE.CONFIRMED, STATE.FAILED]);

/** Allowed transitions; anything else is a defect, not a retry. */
const NEXT = Object.freeze({
  PROPOSED: ['DISPATCHED', 'UNKNOWN', 'FAILED'],
  DISPATCHED: ['ACKED', 'UNKNOWN', 'FAILED'],
  ACKED: ['IN_PROGRESS', 'BLOCKED', 'FAILED'],
  IN_PROGRESS: ['WAITING', 'BLOCKED', 'RESULT_REPORTED', 'UNKNOWN', 'FAILED'],
  WAITING: ['IN_PROGRESS', 'BLOCKED', 'UNKNOWN', 'FAILED'],
  BLOCKED: ['IN_PROGRESS', 'FAILED'],
  RESULT_REPORTED: ['CONFIRMED', 'FAILED'],
  CONFIRMED: [],
  FAILED: [],
  UNKNOWN: [],
});

export function createCollaboration({ now = () => 0, leaseMs = 30_000, newId = ids() } = {}) {
  /** dispatchId -> dispatch */
  const dispatches = new Map();
  /** correlationId -> dispatchId: one logical commitment, one id */
  const byCorrelation = new Map();
  /** dispatchId -> ack set (actorId) for idempotence */
  const acks = new Map();
  /** dispatchId -> result, single attribution */
  const results = new Map();

  const transition = (d, to) => {
    if (!NEXT[d.state].includes(to)) fail(`invalid_transition:${d.state}->${to}`);
    d.state = to;
    d.updatedAt = now();
    return d;
  };

  function get(dispatchId) {
    const d = dispatches.get(dispatchId);
    if (!d) fail('not_found');
    return d;
  }

  return Object.freeze({
    /**
     * Coordinator proposes a dispatch. The correlation id is the commitment:
     * proposing twice with the same correlation must not create a second one.
     */
    propose({ coordinator, specialist, taskRef, correlationId, scopeRefs = [] }) {
      if (!coordinator?.id || !specialist?.id) fail('invalid_actor');
      if (coordinator.id === specialist.id) fail('self_dispatch');
      if (!correlationId) fail('missing_correlation');
      const existing = byCorrelation.get(correlationId);
      if (existing) return { ...get(existing), deduplicated: true };
      if (!taskRef?.resource || !taskRef?.id) fail('invalid_task_ref');
      const id = newId('dispatch');
      const d = {
        id,
        correlationId,
        coordinatorId: coordinator.id,
        specialistId: specialist.id,
        specialistDeployment: specialist.deployment ?? null,
        taskRef: { ...taskRef },
        scopeRefs: scopeRefs.map((r) => ({ ...r })),
        state: STATE.PROPOSED,
        lease: null,
        attempts: 0,
        createdAt: now(),
        updatedAt: now(),
      };
      dispatches.set(id, d);
      byCorrelation.set(correlationId, id);
      return { ...d, deduplicated: false };
    },

    /** The coordinator grants a fenced lease; a newer grant invalidates older fences. */
    lease({ dispatchId, holder, fence }) {
      const d = get(dispatchId);
      if (!holder?.id) fail('invalid_holder');
      if (!Number.isInteger(fence) || fence < 1) fail('invalid_fence');
      if (d.lease && fence <= d.lease.fence) fail('stale_fence');
      if (d.state === STATE.PROPOSED) transition(d, STATE.DISPATCHED);
      d.lease = { holderId: holder.id, fence, expiresAt: now() + leaseMs };
      return { ...d.lease };
    },

    /** Acknowledgment is idempotent per actor and requires the current fence. */
    acknowledge({ dispatchId, actor, fence }) {
      const d = get(dispatchId);
      if (!d.lease) fail('no_lease');
      if (fence !== d.lease.fence) fail('stale_fence');
      if (actor?.id !== d.lease.holderId) fail('not_lease_holder');
      if (now() >= d.lease.expiresAt) fail('lease_expired');
      const seen = acks.get(dispatchId) ?? new Set();
      if (seen.has(actor.id)) return { ...d, alreadyAcked: true };
      seen.add(actor.id);
      acks.set(dispatchId, seen);
      transition(d, STATE.ACKED);
      return { ...d, alreadyAcked: false };
    },

    start({ dispatchId, actor, fence }) {
      const d = get(dispatchId);
      this.assertFence(d, actor, fence);
      return { ...transition(d, STATE.IN_PROGRESS) };
    },

    /** WAITING is an expected event with a deadline; it is not BLOCKED. */
    wait({ dispatchId, actor, fence, expectedEvent, until }) {
      const d = get(dispatchId);
      this.assertFence(d, actor, fence);
      if (!expectedEvent || typeof until !== 'number') fail('invalid_wait');
      const out = transition(d, STATE.WAITING);
      out.waitingFor = { expectedEvent, until };
      return { ...out };
    },

    /** BLOCKED requires an attested blocker, distinct from a wait. */
    block({ dispatchId, actor, fence, blockerRef, impact }) {
      const d = get(dispatchId);
      this.assertFence(d, actor, fence);
      if (!blockerRef?.id || !impact) fail('invalid_blocker');
      const out = transition(d, STATE.BLOCKED);
      out.blockedBy = { blockerRef: { ...blockerRef }, impact };
      return { ...out };
    },

    /**
     * A result must be attributed to the leased specialist and its deployment,
     * and carry the original correlation. Anything else is not a result.
     */
    report({ dispatchId, actor, fence, correlationId, deployment, payload }) {
      const d = get(dispatchId);
      this.assertFence(d, actor, fence);
      if (correlationId !== d.correlationId) fail('correlation_mismatch');
      if (actor?.id !== d.specialistId) fail('wrong_specialist');
      if ((deployment ?? null) !== d.specialistDeployment) fail('wrong_deployment');
      if (results.has(dispatchId)) fail('duplicate_result');
      results.set(dispatchId, { payload, at: now() });
      return { ...transition(d, STATE.RESULT_REPORTED) };
    },

    /**
     * Confirmation is a coordinator act, not inferred from a reported result.
     * A reported result never marks the commitment accepted.
     */
    confirm({ dispatchId, coordinator }) {
      const d = get(dispatchId);
      if (coordinator?.id !== d.coordinatorId) fail('not_coordinator');
      return { ...transition(d, STATE.CONFIRMED) };
    },

    /** Unknown outcome: stop, never auto-retry; escalation is a human decision. */
    markUnknown({ dispatchId, reason }) {
      const d = get(dispatchId);
      if (TERMINAL.has(d.state) || d.state === STATE.UNKNOWN) return { ...d, idempotent: true };
      d.unknownReason = reason ?? 'outcome_not_observed';
      transition(d, STATE.UNKNOWN);
      return { ...d, idempotent: false };
    },

    /** Sweep: a committed dispatch may not disappear silently. */
    sweepOverdue({ cutoff }) {
      const lost = [];
      for (const d of dispatches.values()) {
        if (TERMINAL.has(d.state) || d.state === STATE.UNKNOWN) continue;
        const last = d.lease ? d.lease.expiresAt : d.createdAt + leaseMs;
        if (last <= cutoff) {
          d.unknownReason = 'deadline_without_terminal_state';
          transition(d, STATE.UNKNOWN);
          lost.push(d.id);
        }
      }
      return lost;
    },

    get: (id) => ({ ...get(id) }),
    resultOf: (id) => results.get(id) ?? null,
    assertFence(d, actor, fence) {
      if (!d.lease) fail('no_lease');
      if (now() >= d.lease.expiresAt) fail('lease_expired');
      if (actor?.id !== d.lease.holderId) fail('not_lease_holder');
      if (fence !== d.lease.fence) fail('stale_fence');
    },
  });
}

function ids() {
  let n = 0;
  return (p) => `${p}-${++n}`;
}
