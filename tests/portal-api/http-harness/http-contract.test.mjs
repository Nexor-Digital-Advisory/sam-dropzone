import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OTHER_WORKSPACE_ID,
  WORKSPACE_ID,
  buildStore,
  expectContractDocument,
  expectError,
  request,
  rows,
  startPeer,
} from './harness.mjs';

/** HTTP-01 — authenticated Projects read. */
test('HTTP-01 authenticated projects read returns a scoped contract document', async () => {
  const peer = await startPeer();
  try {
    const response = await request(peer, '/v1/projects', { token: peer.token() });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');

    const body = expectContractDocument(response.json, 'projects');
    assert.equal(body.resource, 'projects');
    assert.equal(body.items.length, rows.projects.length);
    assert.ok(body.items.every((item) => item.workspace_id === WORKSPACE_ID));
    assert.equal(body.provenance.mode, 'synthetic');
    assert.equal(body.provenance.authorization, 'none');
  } finally {
    await peer.close();
  }
});

/** HTTP-02 — authenticated Tasks read. */
test('HTTP-02 authenticated tasks read keeps the contract order and scope', async () => {
  const peer = await startPeer();
  try {
    const response = await request(peer, '/v1/tasks', { token: peer.token() });
    assert.equal(response.status, 200);

    const body = expectContractDocument(response.json, 'tasks');
    assert.equal(body.resource, 'tasks');
    assert.equal(body.items.length, rows.tasks.length);
    assert.ok(body.items.every((item) => item.workspace_id === WORKSPACE_ID));
    for (let index = 1; index < body.items.length; index += 1) {
      const previous = body.items[index - 1];
      const current = body.items[index];
      assert.ok(
        previous.updated_at > current.updated_at ||
          (previous.updated_at === current.updated_at && previous.id < current.id),
        'updated_at desc, id asc',
      );
    }
  } finally {
    await peer.close();
  }
});

/** HTTP-03 — anonymous denial. */
test('HTTP-03 anonymous reads are denied with the closed error envelope', async () => {
  const peer = await startPeer();
  try {
    for (const pathname of ['/v1/projects', '/v1/tasks']) {
      const response = await request(peer, pathname);
      assert.equal(response.status, 401, pathname);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer realm="portal.v1"');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = expectError(response, 'unauthenticated');
      assert.equal(body.resource, undefined);
      assert.equal(response.text.includes('Synthetic fixture'), false);
    }
  } finally {
    await peer.close();
  }
});

/** HTTP-04 — expired-session denial. */
test('HTTP-04 an expired session is unauthenticated, not out_of_scope', async () => {
  const peer = await startPeer();
  try {
    // Signed with the same key, but its `exp` is already in the past.
    const expired = peer.token({ ttlSeconds: 1, clock: () => Date.now() - 3_600_000 });
    const response = await request(peer, '/v1/projects', { token: expired });
    assert.equal(response.status, 401);
    const body = expectError(response, 'unauthenticated');
    assert.equal(body.error.field, null);
    assert.equal(response.text.includes(WORKSPACE_ID), false);
  } finally {
    await peer.close();
  }
});

/** HTTP-05 — cross-workspace denial. */
test('HTTP-05 a session cannot read another workspace', async () => {
  const otherPeer = await startPeer({ workspaceId: OTHER_WORKSPACE_ID });
  try {
    // The store only holds WORKSPACE_ID rows: OTHER is not a held scope.
    const denied = await request(otherPeer, '/v1/projects', {
      token: otherPeer.token({ workspace: OTHER_WORKSPACE_ID }),
    });
    assert.equal(denied.status, 403);
    const body = expectError(denied, 'out_of_scope');
    assert.equal(body.error.field, null);
    assert.equal(denied.text.includes(WORKSPACE_ID), false);
  } finally {
    await otherPeer.close();
  }

  const split = {
    projects: rows.projects.map((row, index) =>
      index === 0 ? { ...row, workspace_id: OTHER_WORKSPACE_ID } : row,
    ),
    tasks: rows.tasks.map((row, index) =>
      index === 0 ? { ...row, workspace_id: OTHER_WORKSPACE_ID } : row,
    ),
  };
  const peer = await startPeer({ store: buildStore(split) });
  try {
    const response = await request(peer, '/v1/projects', { token: peer.token() });
    assert.equal(response.status, 200);
    const page = expectContractDocument(response.json, 'projects');
    assert.equal(page.items.length, rows.projects.length - 1);
    assert.equal(page.items.some((item) => item.workspace_id === OTHER_WORKSPACE_ID), false);
    assert.equal(page.items.every((item) => item.workspace_id === WORKSPACE_ID), true);
  } finally {
    await peer.close();
  }
});

/**
 * HTTP-06 — idempotent project/task creation.
 * BLOCKED: the service exposes no write surface, the contract marks every
 * write as `proposed` (blocked_by PV1-DATA-04/05) and producing writes here
 * would require modifying the backend, which this task forbids.
 */
test(
  'HTTP-06 idempotent project/task creation',
  {
    skip: 'BLOCKED: no write endpoint or idempotency store exists (contract writes are proposed; service is GET-only).',
  },
  () => {},
);

/** HTTP-06 prerequisite probe — read-only surface is real, not assumed. */
test('HTTP-06p probe: the build rejects every write attempt', async () => {
  const peer = await startPeer();
  try {
    const withBody = await request(peer, '/v1/projects', {
      method: 'POST',
      token: peer.token(),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'synthetic', idempotency_key: 'k'.repeat(16) }),
    });
    assert.equal(withBody.status, 400);
    assert.equal(expectError(withBody, 'invalid_request').error.message, 'Request bodies are not accepted.');

    const withoutBody = await request(peer, '/v1/projects', { method: 'POST', token: peer.token() });
    assert.equal(withoutBody.status, 405);
    assert.equal(withoutBody.headers.get('allow'), 'GET');
    expectError(withoutBody, 'invalid_request');
  } finally {
    await peer.close();
  }
});

/** HTTP-07 — safe error envelope. */
test('HTTP-07 errors keep the closed envelope and leak nothing', async () => {
  const peer = await startPeer();
  try {
    const badLimit = await request(peer, '/v1/projects?limit=0', { token: peer.token() });
    assert.equal(badLimit.status, 400);
    const limitBody = expectError(badLimit, 'invalid_request');
    assert.equal(limitBody.error.field, 'limit');
    assert.equal(limitBody.error.message.length <= 300, true);

    const missing = await request(peer, '/v1/agents', { token: peer.token() });
    assert.equal(missing.status, 404);
    expectError(missing, 'not_found');
    assert.equal(missing.text.includes('/v1/agents'), false);
  } finally {
    await peer.close();
  }

  const logs = [];
  const brokenStore = {
    resources: () => ['projects'],
    provenance: () => buildStore().provenance(),
    limits: buildStore().limits,
    document: (resource, options) => ({ ...buildStore().document(resource, options), leaked_field: 'x' }),
  };
  const broken = await startPeer({ store: brokenStore, log: (entry) => logs.push(entry) });
  try {
    const response = await request(broken, '/v1/projects', { token: broken.token() });
    assert.equal(response.status, 500);
    const body = expectError(response, 'internal');
    assert.equal(body.error.message, 'Request failed.');
    assert.equal(response.text.includes('leaked_field'), false);
    assert.equal(response.text.includes('ContractViolation'), false);
    assert.equal(logs.some((entry) => entry.event === 'contract_violation'), true);
  } finally {
    await broken.close();
  }
});

/**
 * HTTP-08 — timeout / unknown-effect behavior.
 * BLOCKED: unknown effect only exists for a write whose response was lost.
 * With no write endpoint (and no retry/idempotency record) there is nothing
 * to observe; a client-side read timeout would not test this behavior.
 */
test(
  'HTTP-08 timeout and unknown-effect behavior on create',
  {
    skip: 'BLOCKED: requires a write endpoint plus an idempotency record; neither exists and the backend must not be modified.',
  },
  () => {},
);
