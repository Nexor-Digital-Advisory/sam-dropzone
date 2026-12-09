import test from "node:test";
import assert from "node:assert/strict";

import { resolvePrincipal, describeDenial, isPrincipalCurrent } from "../src/principal.mjs";
import { createAccessControl, countBy } from "../src/scope.mjs";
import { createProjectReader } from "../src/projects.mjs";
import { createEventReader } from "../src/events.mjs";
import {
  confirmed, absent, unknown, unavailable, collectionOf, freshness, weakestState, STATE,
} from "../src/informational.mjs";
import {
  IDS, NOW, EXPIRED, principalFor, membership, accessFor, projectRow, makeEnvelope,
} from "./support/synthetic.mjs";

const isUnverifiable = (reason) => (error) => error.code === "identity_unverifiable" && error.reason === reason;

test("DA-01 verifies the effective principal and denies declarations", () => {
  for (const [kind, id] of [["human", IDS.HUMAN], ["agent", IDS.AGENT_PRINCIPAL], ["service", IDS.SERVICE]]) {
    const principal = principalFor(id, { kind });
    assert.equal(principal.status, "confirmed");
    assert.equal(principal.actor_kind, kind);
    assert.equal(principal.authorization, "pending", "identity confirmation is not resource authorization");
    assert.equal(principal.secrets_included, false);
    assert.deepEqual(Object.keys(principal.attribution).sort(), ["actor_kind", "deployment_id", "logical_id", "principal_id"]);
    assert.equal(JSON.stringify(principal).includes("synthetic-credential-value"), false);
  }

  // A declaration (name, role, URL, network) is not an identity.
  assert.throws(() => resolvePrincipal(
    { principal_id: IDS.HUMAN, actor_kind: "human", credential_ref: "x", expires_at: "2099-01-01T00:00:00Z", role: "Director" },
    { verify: () => ({ verified: true, principal_id: IDS.HUMAN, actor_kind: "human" }) },
  ), isUnverifiable("declaration_only"));

  assert.throws(() => resolvePrincipal(
    { principal_id: IDS.HUMAN, actor_kind: "human", credential_ref: "x", expires_at: EXPIRED },
    { verify: () => ({ verified: true, principal_id: IDS.HUMAN, actor_kind: "human" }), now: () => NOW },
  ), isUnverifiable("expired"));

  assert.throws(() => resolvePrincipal(
    { principal_id: IDS.HUMAN, actor_kind: "human", credential_ref: "x", expires_at: "2099-01-01T00:00:00Z" },
    { verify: () => { throw new Error("verifier down"); }, now: () => NOW },
  ), isUnverifiable("verification_unavailable"));

  assert.throws(() => resolvePrincipal(
    { principal_id: IDS.HUMAN, actor_kind: "human", credential_ref: "x", expires_at: "2099-01-01T00:00:00Z" },
    { verify: () => ({ verified: true, principal_id: IDS.HUMAN2, actor_kind: "human" }), now: () => NOW },
  ), isUnverifiable("mismatch"));

  const principal = principalFor();
  assert.equal(isPrincipalCurrent(principal, { now: () => NOW }), true);
  assert.equal(isPrincipalCurrent(principal, { now: () => Date.parse("2100-01-01T00:00:00Z") }), false);

  const denial = (() => { try { resolvePrincipal({}, { verify: () => ({}) }); } catch (error) { return error; } })();
  assert.equal(describeDenial(denial).includes(IDS.HUMAN), false);
});

test("DA-02 applies scope before counts, ordering and pagination", () => {
  const principal = principalFor();
  const access = accessFor();
  const rows = [
    projectRow({ id: IDS.PROJECT_A, code: "A", updatedAt: "2026-11-26T08:00:00Z" }),
    projectRow({ id: IDS.PROJECT_B, code: "B", updatedAt: "2026-11-26T07:00:00Z" }),
    projectRow({ id: "90000000-0000-4000-8000-000000000103", code: "C", workspaceId: IDS.WS2 }),
  ];
  const filtered = access.filterRows(principal, rows, { workspace_id: IDS.WS1, resource_type: "projects" });
  assert.equal(filtered.rows.length, 2);
  assert.equal(filtered.excluded.out_of_scope, 1, "a row outside scope is excluded before anything is measured");
  assert.equal(filtered.excluded.revoked, 0);

  const envelope = makeEnvelope({
    items: [
      projectRow({ id: "90000000-0000-4000-8000-000000000111", code: "D1", updatedAt: "2026-11-26T08:00:00Z" }),
      projectRow({ id: "90000000-0000-4000-8000-000000000112", code: "D2", updatedAt: "2026-11-26T09:00:00Z" }),
      projectRow({ id: "90000000-0000-4000-8000-000000000113", code: "D3", updatedAt: "2026-11-26T10:00:00Z" }),
    ],
  });
  const reader = createProjectReader({ envelope, access, now: () => NOW });
  const first = reader.list(principal, { limit: 1 });
  assert.equal(first.counts.total, 3, "the total is measured after authorization, not from the page");
  assert.equal(first.pagination.returned, 1);
  assert.equal(first.pagination.has_more, true);
  assert.equal(first.pagination.order, "updated_at_desc_id_asc");
  assert.equal(first.items[0].code, "D3", "newest updated_at first");

  const second = reader.list(principal, { limit: 1, cursor: first.pagination.next_cursor });
  assert.equal(second.items[0].code, "D2");
  assert.equal(second.counts.total, 3);
  assert.equal(second.pagination.has_more, true);

  assert.throws(() => reader.list(principal, { limit: 0 }), (error) => error.code === "invalid_query");
  assert.throws(() => reader.list(principal, { unexpected: "x" }), (error) => error.code === "invalid_query");
  assert.throws(() => reader.list(principal, { cursor: "not-a-cursor!" }), (error) => error.code === "invalid_query");

  // A principal with no membership sees nothing and is not told what exists.
  const stranger = principalFor(IDS.HUMAN2);
  assert.throws(() => reader.list(stranger, {}), (error) => error.code === "not_authorized");
});

test("DA-03 applies selective revocation to rows and derived aggregates", () => {
  const principal = principalFor();
  const revocations = [];
  const access = createAccessControl({ memberships: [membership()], revocations, now: () => NOW });
  const grant = access.authorize(principal, { workspace_id: IDS.WS1, resource_type: "projects", resource_id: IDS.PROJECT_B });
  assert.equal(access.revalidate(grant).state, "current");

  revocations.push({
    principal_id: IDS.HUMAN,
    resource_type: "projects",
    resource_id: IDS.PROJECT_B,
    revoked_at: "2026-12-01T00:00:00Z",
  });
  assert.equal(access.revalidate(grant).state, "revoked", "a prior grant is not durable authority");
  assert.throws(
    () => access.authorize(principal, { workspace_id: IDS.WS1, resource_type: "projects", resource_id: IDS.PROJECT_B }),
    (error) => error.code === "revoked",
  );

  const envelope = makeEnvelope({ items: [projectRow({ id: IDS.PROJECT_A }), projectRow({ id: IDS.PROJECT_B })] });
  const reader = createProjectReader({ envelope, access, now: () => NOW });
  const page = reader.list(principal, {});
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, IDS.PROJECT_A);
  assert.equal(page.counts.total, 1, "a revoked row cannot inflate the total");
  assert.equal(page.coverage.withheld_count, 1);
  assert.equal(page.excluded.revoked, 1);

  const aggregate = countBy(page.items, (row) => row.status);
  assert.equal(aggregate.total, 1);
  assert.equal(aggregate.counts.active, 1, "derived aggregates only count visible rows");

  // A principal-wide revocation removes every resource of that type.
  const all = createAccessControl({
    memberships: [membership()],
    revocations: [{ principal_id: IDS.HUMAN, resource_type: "projects", resource_id: null, revoked_at: "2026-12-01T00:00:00Z" }],
    now: () => NOW,
  });
  assert.throws(
    () => all.filterRows(principal, [projectRow()], { workspace_id: IDS.WS1, resource_type: "projects" }),
    (error) => error.code === "revoked",
  );
});

test("DA-04 keeps confirmed, absent, unknown and unavailable distinct", () => {
  assert.equal(confirmed(0).state, STATE.CONFIRMED, "zero is a confirmed value, not a missing one");
  assert.equal(confirmed("").state, STATE.CONFIRMED);
  assert.equal(absent().state, STATE.ABSENT);
  assert.equal(unknown().state, STATE.UNKNOWN);
  assert.equal(unavailable().state, STATE.UNAVAILABLE);

  const emptyComplete = collectionOf({ items: [], total: 0, complete: true });
  assert.equal(emptyComplete.confirmedEmpty, true);
  assert.equal(emptyComplete.absence, STATE.ABSENT);

  const emptyIncomplete = collectionOf({ items: [], total: 0, complete: false });
  assert.equal(emptyIncomplete.confirmedEmpty, false);
  assert.equal(emptyIncomplete.absence, STATE.UNKNOWN, "an empty page from a partial source is not a zero");

  const missing = collectionOf({ basis: "unavailable" });
  assert.equal(missing.total, null);
  assert.equal(missing.absence, STATE.UNAVAILABLE);
  assert.equal(missing.state, STATE.UNAVAILABLE);

  const fresh = freshness("2026-12-07T23:00:00Z", { now: () => NOW, staleAfterMs: 2 * 60 * 60 * 1000 });
  assert.equal(fresh.state, STATE.CONFIRMED);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.age_ms, 60 * 60 * 1000);
  assert.equal(freshness(null, { now: () => NOW }).state, STATE.UNKNOWN);

  assert.equal(weakestState([confirmed(1), unknown()]), STATE.UNKNOWN);
  assert.equal(weakestState([confirmed(1), unavailable()]), STATE.UNAVAILABLE);
});

test("DA-05 attributes material events and minimises payloads", () => {
  const principal = principalFor();
  const reader = createEventReader({
    events: [
      { id: IDS.EVENT_1, work_item_id: IDS.TASK_A, event_type: "status_changed", previous_status: "ready", new_status: "in_progress", actor_id: IDS.HUMAN, reason: "Synthetic start", policy_ref: "policy:1", evidence_ref: null, event_data: { note: "synthetic" }, occurred_at: "2026-11-23T10:00:00Z" },
      { id: IDS.EVENT_2, work_item_id: IDS.TASK_A, event_type: "assignment_recorded", previous_status: null, new_status: null, actor_id: null, reason: "Synthetic background", policy_ref: null, evidence_ref: null, event_data: null, occurred_at: "2026-11-23T11:00:00Z" },
      { id: IDS.EVENT_SECRET, work_item_id: IDS.TASK_A, event_type: "note", previous_status: null, new_status: null, actor_id: IDS.HUMAN, reason: null, policy_ref: null, evidence_ref: null, event_data: { token: "super-secret-value" }, occurred_at: "2026-11-23T12:00:00Z" },
      { id: IDS.EVENT_UNKNOWN_FIELD, work_item_id: IDS.TASK_A, event_type: "note", previous_status: null, new_status: null, actor_id: IDS.HUMAN, reason: null, policy_ref: null, evidence_ref: null, event_data: null, occurred_at: "2026-11-23T13:00:00Z", actor_name: "smuggled" },
    ],
    principals: [{ id: IDS.HUMAN, display_name: "Synthetic Human", principal_type: "human" }],
    workItems: [{ id: IDS.TASK_A, project_id: IDS.PROJECT_A }],
    workItemId: IDS.TASK_A,
  });
  const result = reader.forSubject(principal, { work_item_id: IDS.TASK_A });
  assert.equal(result.total, 3, "a row with an undeclared field is not projected");
  assert.deepEqual(result.items.map((item) => item.id), [IDS.EVENT_1, IDS.EVENT_2, IDS.EVENT_SECRET]);
  assert.equal(result.items[0].attribution.state, STATE.CONFIRMED);
  assert.equal(result.items[0].attribution.value.principal_id, IDS.HUMAN);
  assert.equal(result.items[1].attribution.state, STATE.ABSENT, "a missing actor stays absent");
  assert.equal(result.items[2].payload.state, STATE.WITHHELD);
  assert.equal(JSON.stringify(result).includes("super-secret-value"), false);
  assert.equal(result.owner_used_as_actor, false);

  assert.throws(() => reader.forSubject({ status: "pending" }, { work_item_id: IDS.TASK_A }), (error) => error.code === "identity_unverifiable");
  const missing = createEventReader({ events: null }).forSubject(principal, { work_item_id: IDS.TASK_A });
  assert.equal(missing.state, STATE.UNAVAILABLE);
});
