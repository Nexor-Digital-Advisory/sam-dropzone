import test from "node:test";
import assert from "node:assert/strict";

import { createRecoveryReader } from "../src/recovery.mjs";
import { createAccessControl } from "../src/scope.mjs";
import { collectionOf } from "../src/informational.mjs";
import {
  IDS, NOW, principalFor, membership, makeEnvelope, projectRow,
} from "./support/synthetic.mjs";

const principal = principalFor();
const envelope = makeEnvelope({
  items: [projectRow({ id: IDS.PROJECT_A }), projectRow({ id: IDS.PROJECT_B })],
  generatedAt: "2026-12-08T00:00:00Z",
});

function sources(overrides = {}) {
  return {
    projects: {
      read: async () => ({
        generated_at: envelope.generated_at,
        items: envelope.items,
        pagination: envelope.pagination,
        counts: envelope.counts,
        coverage: collectionOf({ items: envelope.items, total: envelope.items.length }),
      }),
    },
    ...overrides,
  };
}

test("DA-27 revalidates identity and scope on every recovery", async () => {
  const access = createAccessControl({ memberships: [membership()], revocations: [], now: () => NOW });
  const reader = createRecoveryReader({ access, sources: sources(), now: () => NOW });

  const refreshed = await reader.recover(principal, { resource: "projects", workspace_id: IDS.WS1 });
  assert.equal(refreshed.state, "refreshed");
  assert.equal(refreshed.items.length, 2);
  assert.equal(refreshed.cache, false);
  assert.equal(refreshed.stored, false);
  assert.equal(refreshed.revalidated_at, NOW);

  const unchanged = await reader.recover(principal, {
    resource: "projects",
    workspace_id: IDS.WS1,
    expected_generated_at: envelope.generated_at,
  });
  assert.equal(unchanged.state, "unchanged");
  assert.equal(unchanged.items.length, 2);

  const revokedAccess = createRecoveryReader({
    access: createAccessControl({
      memberships: [membership()],
      revocations: [{ principal_id: IDS.HUMAN, resource_type: "projects", resource_id: null, revoked_at: "2026-12-01T00:00:00Z" }],
      now: () => NOW,
    }),
    sources: sources(),
    now: () => NOW,
  });
  const revoked = await revokedAccess.recover(principal, { resource: "projects", workspace_id: IDS.WS1 });
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.items, null, "a revoked recovery returns no data");

  const stranger = await reader.recover(principalFor(IDS.HUMAN2), { resource: "projects", workspace_id: IDS.WS1 });
  assert.equal(stranger.state, "scope_changed");
  assert.equal(stranger.items, null);

  const expiring = createRecoveryReader({
    access: createAccessControl({ memberships: [membership()], revocations: [], now: () => NOW }),
    sources: sources(),
    now: () => NOW + 2_000,
  });
  const shortLived = principalFor(IDS.HUMAN, { validUntil: "2026-12-08T00:00:01Z" });
  await assert.rejects(
    () => expiring.recover(shortLived, { resource: "projects", workspace_id: IDS.WS1 }),
    (error) => error.code === "identity_unverifiable" && error.reason === "expired",
  );

  await assert.rejects(
    () => reader.recover(principal, { resource: "blockers", workspace_id: IDS.WS1 }),
    (error) => error.code === "invalid_query",
  );

  const missingSource = createRecoveryReader({ access, sources: {}, now: () => NOW });
  const unavailable = await missingSource.recover(principal, { resource: "tasks", workspace_id: IDS.WS1 });
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.items, null);

  const failing = createRecoveryReader({
    access,
    sources: sources({ projects: { read: async () => { throw new Error("source down"); } } }),
    now: () => NOW,
  });
  const failed = await failing.recover(principal, { resource: "projects", workspace_id: IDS.WS1 });
  assert.equal(failed.state, "unavailable");
  assert.equal(failed.items, null);
});
