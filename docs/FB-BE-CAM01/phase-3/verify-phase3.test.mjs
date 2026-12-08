/**
 * FB-BE-CAM01 · Phase 3 — verification of the executable design model.
 *
 *   node --test docs/FB-BE-CAM01/phase-3/verify-phase3.test.mjs
 *
 * These tests exercise the candidate model, not the product. A passing test
 * means "the design's stated invariant holds in the model", never "AC-01 PASS".
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_MESSAGE_BYTES,
  WorkspaceError,
  createWorkspace,
  projectStatus,
  resolveProject,
} from './model.mjs';

const alice = { humanId: 'h-alice', workspaceId: 'w-1', roleCodes: ['director'] };
const bob = { humanId: 'h-bob', workspaceId: 'w-1', roleCodes: ['viewer'] };
const mallory = { humanId: 'h-mal', workspaceId: 'w-2', roleCodes: ['director'] };

function seed() {
  const ws = createWorkspace({ now: () => 1_000, newId: (() => {
    let n = 0;
    return (p) => `${p}-${++n}`;
  })() });
  const { roomId } = ws.openRoom({ principal: alice, projectRef: 'SAM-V02' });
  ws.appendMessage({ roomId, principal: alice, text: '¿Cómo va SAM v0.2?', refs: [{ resource: 'project', id: 'p1', workspaceId: 'w-1' }] });
  ws.appendMessage({ roomId, principal: alice, text: 'Estado confirmado.', kind: 'sam', refs: [{ resource: 'project', id: 'p1', workspaceId: 'w-1' }] });
  return { ws, roomId };
}

test('AC-01 / PER-01: private room survives reload and restart, same principal only', () => {
  const { ws, roomId } = seed();
  const restored = createWorkspace();
  restored.restore(ws.snapshot());

  const recovered = restored.recover({
    roomId,
    principal: alice,
    authorizedRefs: ['project:p1'],
  });
  assert.equal(recovered.messages.length, 2);
  assert.equal(recovered.messages[0].text, '¿Cómo va SAM v0.2?');
  assert.equal(recovered.projectRef, 'SAM-V02');

  assert.throws(() => restored.recover({ roomId, principal: mallory, authorizedRefs: [] }), /not_found/);
  assert.throws(() => restored.recover({ roomId, principal: bob, authorizedRefs: [] }), /not_found/);
});

test('PER-01: logical close keeps history and does not cancel/erase it', () => {
  const { ws, roomId } = seed();
  const closed = ws.closeRoom({ roomId, principal: alice });
  assert.equal(closed.messagesKept, 2);
  const recovered = ws.recover({ roomId, principal: alice, authorizedRefs: ['project:p1'] });
  assert.equal(recovered.messages.length, 2);
  assert.equal(recovered.closed, true);
});

test('PER-02: conversation may exist without a project', () => {
  const ws = createWorkspace();
  const { roomId, projectRef } = ws.openRoom({ principal: alice });
  assert.equal(projectRef, null);
  ws.appendMessage({ roomId, principal: alice, text: 'Nota sin proyecto' });
  assert.equal(ws.recover({ roomId, principal: alice, authorizedRefs: [] }).messages.length, 1);
});

test('AC-12 / PER-08: recovery drops references no longer authorized and reports the drop', () => {
  const { ws, roomId } = seed();
  const recovered = ws.recover({ roomId, principal: alice, authorizedRefs: [] });
  assert.equal(recovered.messages.length, 0);
  assert.equal(recovered.droppedByAuthorization, 2);
});

test('PER-08: expired session forces re-authentication before recovery', () => {
  const { ws, roomId } = seed();
  assert.throws(
    () => ws.recover({ roomId, principal: alice, authorizedRefs: ['project:p1'], sessionExpired: true }),
    (e) => e instanceof WorkspaceError && e.code === 'reauth_required',
  );
});

test('AC-13: recovery never re-executes an effect', () => {
  const { ws, roomId } = seed();
  ws.markPending({ roomId, principal: alice, kind: 'dispatch', step: 'create-project', correlationId: 'c-1' });
  const before = ws.recordEffect();
  const recovered = ws.recover({ roomId, principal: alice, authorizedRefs: ['project:p1'] });
  assert.equal(ws.snapshot().effectDispatches, before);
  assert.equal(recovered.effectDispatches, before);
  assert.equal(recovered.pending.kind, 'dispatch');
  assert.equal(recovered.pending.correlationId, 'c-1');
});

test('PER-15: context is limited to authorized refs and to the char budget', () => {
  const ws = createWorkspace();
  const { roomId } = ws.openRoom({ principal: alice });
  ws.appendMessage({ roomId, principal: alice, text: 'A'.repeat(50), refs: [{ resource: 'project', id: 'p1' }] });
  ws.appendMessage({ roomId, principal: alice, text: 'B'.repeat(50), refs: [{ resource: 'task', id: 't9' }] });
  ws.appendMessage({ roomId, principal: alice, text: 'internal', kind: 'system' });

  const ctx = ws.buildContext({ roomId, principal: alice, authorizedRefs: ['project:p1'], maxChars: 1000 });
  assert.equal(ctx.messages, 1);
  assert.ok(!ctx.text.includes('B'.repeat(10)));
  assert.ok(!ctx.text.includes('internal'));

  const capped = ws.buildContext({ roomId, principal: alice, authorizedRefs: ['project:p1', 'task:t9'], maxChars: 60 });
  assert.equal(capped.truncated, true);
});

test('message boundary: 32 KiB cap and no empty message', () => {
  const ws = createWorkspace();
  const { roomId } = ws.openRoom({ principal: alice });
  const exact = 'x'.repeat(MAX_MESSAGE_BYTES);
  assert.doesNotThrow(() => ws.appendMessage({ roomId, principal: alice, text: exact }));
  assert.throws(
    () => ws.appendMessage({ roomId, principal: alice, text: 'x'.repeat(MAX_MESSAGE_BYTES + 1) }),
    /message_too_large/,
  );
  assert.throws(() => ws.appendMessage({ roomId, principal: alice, text: '' }), /invalid_message/);
});

test('AC-06: resolver is exact, never creates, never guesses similarity', () => {
  const projects = [
    { id: '11111111-1111-4111-8111-111111111111', code: 'SAM-V02' },
    { id: '22222222-2222-4222-8222-222222222222', code: 'SAM-OMS' },
    { id: '33333333-3333-4333-8333-333333333333', code: 'DUP' },
    { id: '44444444-4444-4444-8444-444444444444', code: 'DUP' },
  ];
  assert.equal(resolveProject('SAM-V02', projects).kind, 'RESOLVED');
  assert.equal(resolveProject('  SAM-V02  ', projects).kind, 'RESOLVED');
  assert.equal(resolveProject('sam-v02', projects).kind, 'AMBIGUOUS');
  assert.equal(resolveProject('DUP', projects).kind, 'AMBIGUOUS');
  assert.equal(resolveProject('SAM', projects).kind, 'NOT_FOUND');
  assert.equal(resolveProject('', projects).kind, 'INVALID');
  assert.equal(projects.length, 4, 'resolver must not add a project');
});

test('AC-06: WF-002 reports an explicit denominator and still separates unknown', () => {
  const project = { id: 'p1', code: 'SAM-V02' };
  const tasks = [
    { id: 't1', status: 'done' },
    { id: 't2', status: 'in_progress' },
    { id: 't3', status: 'blocked' },
    { id: 't4', status: 'quarantined' },
  ];
  const status = projectStatus({ project, tasks, blockers: [{ id: 'b1' }], asOf: '2026-12-06T00:00:00Z' });
  assert.equal(status.state, 'PARTIAL');
  assert.deepEqual(status.counts, { completed: 1, pending: 1, blocked: 1, unknown: 1 });
  assert.deepEqual(status.denominator, { basis: 'scoped_tasks', total: 4, counted: 3 });
  assert.equal(status.progress, null);

  const down = projectStatus({ project, tasks: [], blockers: [], asOf: null, tasksAvailable: false });
  assert.equal(down.state, 'UNAVAILABLE');
  assert.equal(down.counts, null);

  assert.equal(projectStatus({ project: null }).state, 'UNKNOWN');
});
