/**
 * FB-BE-CAM01 · Phase 3 — executable design model (candidate, NOT product).
 *
 * Pure in-process model of the I2 conversational workspace invariants that the
 * nine Phase-3 criteria constrain. It exists so the design can be exercised:
 * no server, no socket, no database, no OMS writer, no new endpoint.
 *
 * Criteria covered by tests: DEC-09 AC-01 / AC-06 / AC-12 / AC-13 and DEC-02
 * PER-01 / PER-02 / PER-04 / PER-08 / PER-15.
 */

export const MAX_MESSAGE_BYTES = 32 * 1024;

export class WorkspaceError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const deny = (code) => {
  throw new WorkspaceError(code);
};

const utf8 = (s) => Buffer.byteLength(s, 'utf8');

/**
 * A room is private to (workspace, human). Creating one requires an
 * authenticated principal; there is no anonymous room.
 */
export function createWorkspace({ now = () => Date.now(), newId = counter() } = {}) {
  const rooms = new Map();
  /** Effects are counted, never performed. Recovery must not increment this. */
  let effectDispatches = 0;

  const snapshot = () => ({
    rooms: [...rooms.values()].map((r) => ({ ...r, messages: r.messages.map((m) => ({ ...m })) })),
    effectDispatches,
  });

  const restore = (state) => {
    rooms.clear();
    for (const r of state.rooms) rooms.set(r.id, { ...r, messages: r.messages.map((m) => ({ ...m })) });
    effectDispatches = state.effectDispatches;
  };

  function authorize(roomId, principal, { requireOpen = true } = {}) {
    const room = rooms.get(roomId);
    if (!room) deny('not_found');
    if (room.workspaceId !== principal?.workspaceId || room.ownerHumanId !== principal?.humanId) {
      // Same answer for "missing" and "not yours": no existence leak.
      deny('not_found');
    }
    if (requireOpen && room.closedAt !== null) deny('room_closed');
    return room;
  }

  return Object.freeze({
    /** AC-01: open a private session/room. */
    openRoom({ principal, projectRef = null }) {
      if (!principal?.humanId || !principal?.workspaceId) deny('unauthenticated');
      const id = newId('room');
      const room = {
        id,
        workspaceId: principal.workspaceId,
        ownerHumanId: principal.humanId,
        projectRef,
        createdAt: now(),
        closedAt: null,
        messages: [],
      };
      rooms.set(id, room);
      return { roomId: id, projectRef };
    },

    /** PER-01: logical close keeps history; it does not delete it. */
    closeRoom({ roomId, principal }) {
      const room = authorize(roomId, principal, { requireOpen: false });
      room.closedAt ??= now();
      return { roomId, closedAt: room.closedAt, messagesKept: room.messages.length };
    },

    /**
     * AC-01/PER-02: append a visible message. Attribution is explicit; size is
     * capped; operational refs are attached, not guessed.
     */
    appendMessage({ roomId, principal, text, kind = 'user', refs = [], at = now() }) {
      const room = authorize(roomId, principal);
      if (typeof text !== 'string' || text.length === 0) deny('invalid_message');
      if (utf8(text) > MAX_MESSAGE_BYTES) deny('message_too_large');
      if (!['user', 'sam', 'system'].includes(kind)) deny('invalid_kind');
      for (const ref of refs) {
        if (!ref?.resource || !ref?.id) deny('invalid_ref');
        if (ref.workspaceId && ref.workspaceId !== room.workspaceId) deny('invalid_ref');
      }
      const message = {
        id: newId('msg'),
        seq: room.messages.length + 1,
        roomId,
        author: kind === 'user' ? principal.humanId : 'sam',
        kind,
        text,
        at,
        refs: refs.map((r) => ({ resource: r.resource, id: r.id })),
      };
      room.messages.push(message);
      return { ...message };
    },

    /**
     * AC-01 / PER-08: recover history after reload/restart with *current*
     * authority. Messages referencing a resource no longer authorized are
     * dropped and counted; nothing is re-executed.
     */
    recover({ roomId, principal, authorizedRefs, sessionExpired = false }) {
      if (sessionExpired) deny('reauth_required');
      const room = authorize(roomId, principal, { requireOpen: false });
      const allowed = new Set(authorizedRefs ?? []);
      const visible = [];
      let dropped = 0;
      for (const m of room.messages) {
        if (m.refs.every((r) => allowed.has(`${r.resource}:${r.id}`))) visible.push({ ...m });
        else dropped += 1;
      }
      return {
        roomId,
        projectRef: room.projectRef,
        pending: room.pending ?? null,
        closed: room.closedAt !== null,
        messages: visible,
        droppedByAuthorization: dropped,
        effectDispatches,
      };
    },

    /**
     * AC-06/PER-15: context for a model is limited to authorized references,
     * never the full history indiscriminately, and never session tokens.
     */
    buildContext({ roomId, principal, authorizedRefs, maxChars = 8000 }) {
      const room = authorize(roomId, principal, { requireOpen: false });
      const allowed = new Set(authorizedRefs ?? []);
      const parts = [];
      let used = 0;
      let truncated = false;
      for (const m of room.messages) {
        if (m.kind === 'system') continue;
        if (!m.refs.every((r) => allowed.has(`${r.resource}:${r.id}`))) continue;
        const line = `${m.kind}: ${m.text}`;
        if (used + line.length > maxChars) {
          truncated = true;
          break;
        }
        parts.push(line);
        used += line.length;
      }
      return { text: parts.join('\n'), chars: used, messages: parts.length, truncated };
    },

    /**
     * PER-04: the minimum durable state recorded before a wait/approval/dispatch
     * so the next step can resume without repeating confirmed work.
     */
    markPending({ roomId, principal, kind, step, correlationId }) {
      const room = authorize(roomId, principal);
      if (!['approval', 'dispatch', 'clarification'].includes(kind)) deny('invalid_pending_kind');
      room.pending = { kind, step, correlationId: correlationId ?? null, since: now() };
      return { ...room.pending };
    },

    /** AC-13: an effect is dispatched at most once per explicit call. */
    recordEffect() {
      effectDispatches += 1;
      return effectDispatches;
    },

    snapshot,
    restore,
  });
}

/**
 * AC-06: exact resolver. It may resolve, ask, or report absence — it may never
 * create an identifier, and similarity is not identity.
 */
export function resolveProject(query, projects) {
  if (typeof query !== 'string' || query.trim() === '') return { kind: 'INVALID' };
  const q = query.trim();
  const byId = projects.filter((p) => p.id === q);
  if (byId.length === 1) return { kind: 'RESOLVED', project: byId[0] };
  const byCode = projects.filter((p) => p.code === q);
  if (byCode.length === 1) return { kind: 'RESOLVED', project: byCode[0] };
  if (byCode.length > 1 || byId.length > 1) return { kind: 'AMBIGUOUS', candidates: byCode.length || byId.length };
  const folded = projects.filter((p) => p.code?.toLowerCase() === q.toLowerCase());
  if (folded.length === 1) return { kind: 'AMBIGUOUS', candidates: 1, hint: 'case_difference' };
  return { kind: 'NOT_FOUND' };
}

/**
 * AC-06: WF-002 status. Counts always carry an explicit denominator; missing
 * source is UNAVAILABLE and missing items are UNKNOWN, never zero.
 */
export function projectStatus({ project, tasks, blockers, asOf, tasksAvailable = true }) {
  if (!project) return { state: 'UNKNOWN', reason: 'project_not_resolved' };
  if (!tasksAvailable || tasks === null) {
    return { state: 'UNAVAILABLE', projectId: project.id, asOf: null, counts: null };
  }
  const known = tasks.filter((t) => TASK_STATE[t.status] !== undefined);
  const unknown = tasks.filter((t) => TASK_STATE[t.status] === undefined);
  const counts = { completed: 0, pending: 0, blocked: 0, unknown: unknown.length };
  for (const t of known) counts[TASK_STATE[t.status]] += 1;
  return {
    state: unknown.length > 0 ? 'PARTIAL' : 'KNOWN',
    projectId: project.id,
    asOf,
    denominator: { basis: 'scoped_tasks', total: tasks.length, counted: known.length },
    counts,
    blockers: (blockers ?? []).length,
    // No percentage: no agreed weighting method.
    progress: null,
  };
}

const TASK_STATE = Object.freeze({
  done: 'completed',
  completed: 'completed',
  planned: 'pending',
  in_progress: 'pending',
  in_review: 'pending',
  blocked: 'blocked',
});

function counter() {
  let n = 0;
  return (prefix) => `${prefix}-${++n}`;
}
