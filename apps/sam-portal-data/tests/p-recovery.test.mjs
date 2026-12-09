import test from "node:test";
import assert from "node:assert/strict";

import { createRecoveryRead, coverageOfEnvelope, RECOVERY_POLICY } from "../src/recovery-read.mjs";
import { IDS, NOW, principalFor } from "./support/synthetic.mjs";

const principal = principalFor();
const request = { resource: "projects", workspace_id: IDS.WS1, kind: "read" };

function page({ coverage, ids, generatedAt = "2026-12-08T00:00:00Z" }) {
  return {
    items: ids.map((id) => ({ id })),
    coverage,
    counts: { total: ids.length, basis: "scoped_rows" },
    generated_at: generatedAt,
  };
}

test("DEF-02: a complete read is returned without a recovery attempt", async () => {
  let calls = 0;
  const reader = createRecoveryRead({
    read: async () => { calls += 1; return page({ coverage: "complete", ids: [IDS.PROJECT_A] }); },
    authorize: () => true,
    now: () => NOW,
  });
  const result = await reader.read(principal, request);
  assert.equal(result.state, "complete");
  assert.equal(calls, 1);
  assert.equal(result.recovery.attempted, false);
  assert.deepEqual({ ...result.counts }, { total: 1, basis: "scoped_rows" });
  assert.equal(result.notification, null);
  assert.equal(reader.policy.max_recovery_reads, 1);
});

test("DEF-02: one incomplete read triggers exactly one recovery read that completes", async () => {
  const calls = [];
  const reader = createRecoveryRead({
    read: async (_principal, req) => {
      calls.push(req.attempt);
      return req.attempt === "initial"
        ? page({ coverage: "partial", ids: [IDS.PROJECT_A, IDS.PROJECT_B] })
        : page({ coverage: "complete", ids: [IDS.PROJECT_B, IDS.PROJECT_A] });
    },
    authorize: () => true,
    now: () => NOW,
  });
  const result = await reader.read(principal, request);
  assert.deepEqual(calls, ["initial", "recovery"]);
  assert.equal(result.state, "recovered");
  assert.equal(result.items.length, 2, "confirmed identities are deduplicated");
  assert.equal(result.recovery.deduplicated, true);
  assert.deepEqual({ ...result.counts }, { total: 2, basis: "scoped_rows" });
  assert.equal(result.notification, null);
  assert.equal(result.cache, false);
});

test("DEF-02: a still-incomplete read notifies the administrator once, with no invented total", async () => {
  const alerts = [];
  const reader = createRecoveryRead({
    read: async () => page({ coverage: "partial", ids: [IDS.PROJECT_A] }),
    authorize: () => true,
    notifyAdministrator: (notification) => alerts.push(notification),
    now: () => NOW,
  });
  const result = await reader.read(principal, request);
  assert.equal(result.state, "partial");
  assert.deepEqual({ ...result.counts }, { total: null, basis: "unknown" });
  assert.equal(result.recovery.attempted, true);
  assert.equal(result.recovery.reads, 2);
  assert.equal(result.notification.sent, true);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].known_minimum, 1);
  assert.equal(alerts[0].sanitized, true);
  assert.equal(alerts[0].includes_identifiers, false);
  assert.equal(alerts[0].reason, "coverage_incomplete_after_recovery");
  assert.equal(JSON.stringify(alerts[0]).includes(IDS.PROJECT_A), false, "no record identifier leaves the layer");
  assert.equal(JSON.stringify(alerts[0]).includes(IDS.WS1), false, "no workspace identifier leaves the layer");

  const again = await reader.read(principal, request);
  assert.equal(again.notification.sent, false);
  assert.equal(again.notification.duplicate, true);
  assert.equal(alerts.length, 1, "no duplicate alert");
});

test("DEF-02: a revoked scope before or during recovery is never retried", async () => {
  let checks = 0;
  const reader = createRecoveryRead({
    read: async () => page({ coverage: "partial", ids: [IDS.PROJECT_A] }),
    authorize: () => {
      checks += 1;
      if (checks === 2) throw Object.assign(new Error("revoked"), { code: "revoked" });
      return true;
    },
    now: () => NOW,
  });
  const result = await reader.read(principal, request);
  assert.equal(result.state, "revoked");
  assert.equal(result.recovery.attempted, false);
  assert.equal(result.items.length, 1, "already-authorized rows stay visible");

  const denied = createRecoveryRead({
    read: async () => page({ coverage: "partial", ids: [IDS.PROJECT_A] }),
    authorize: () => false,
    now: () => NOW,
  });
  const deniedResult = await denied.read(principal, request);
  assert.equal(deniedResult.state, "scope_changed");
  assert.equal(deniedResult.items, null);
});

test("DEF-02: an unavailable source is not retried and keeps its null total", async () => {
  let calls = 0;
  const reader = createRecoveryRead({
    read: async () => { calls += 1; return { items: null, coverage: "unavailable", counts: { total: null, basis: "unavailable" } }; },
    authorize: () => true,
    now: () => NOW,
  });
  const result = await reader.read(principal, request);
  assert.equal(result.state, "unavailable");
  assert.equal(calls, 1);
  assert.deepEqual({ ...result.counts }, { total: null, basis: "unavailable" });
});

test("DEF-02: validation, source change and the no-channel case stay explicit", async () => {
  assert.equal(RECOVERY_POLICY.no_retry_on.includes("mutation"), true);

  const completeAfterChange = createRecoveryRead({
    read: async (_principal, req) => (req.attempt === "initial"
      ? page({ coverage: "partial", ids: [IDS.PROJECT_A], generatedAt: "2026-12-08T00:00:00Z" })
      : page({ coverage: "complete", ids: [IDS.PROJECT_A], generatedAt: "2026-12-08T00:00:05Z" })),
    authorize: () => true,
    now: () => NOW,
  });
  const changed = await completeAfterChange.read(principal, request);
  assert.equal(changed.recovery.source_changed, true);

  const noChannel = createRecoveryRead({
    read: async () => page({ coverage: "unknown", ids: [] }),
    authorize: () => true,
    now: () => NOW,
  });
  const unalented = await noChannel.read(principal, request);
  assert.equal(unalented.notification.sent, false);
  assert.equal(unalented.notification.reason, "no_authorized_channel");
  assert.equal(coverageOfEnvelope({ truncated: true }), "partial");
  assert.equal(coverageOfEnvelope({}), "unknown");

  await assert.rejects(
    () => createRecoveryRead({ read: async () => page({ coverage: "complete", ids: [] }), authorize: () => true, now: () => NOW })
      .read(principal, { ...request, kind: "mutation" }),
    (error) => error.code === "invalid_query" && error.reason === "recovery_is_read_only",
  );

  const expired = { ...principal, valid_until: "2020-01-01T00:00:00Z" };
  await assert.rejects(
    () => createRecoveryRead({ read: async () => page({ coverage: "complete", ids: [] }), authorize: () => true, now: () => NOW }).read(expired, request),
    (error) => error.code === "identity_unverifiable" && error.reason === "expired",
  );
});
