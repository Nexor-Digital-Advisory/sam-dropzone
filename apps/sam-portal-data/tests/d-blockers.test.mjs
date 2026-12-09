import test from "node:test";
import assert from "node:assert/strict";

import { loadPinnedFixtures } from "../src/fixtures.mjs";
import { createBlockerReader } from "../src/blockers.mjs";
import { STATE } from "../src/informational.mjs";
import {
  IDS, NOW, principalFor, accessFor, blockerRows, blockerActions, taskRow, principals,
} from "./support/synthetic.mjs";

const fixtures = await loadPinnedFixtures();
const principal = principalFor();
const access = accessFor();

const workItems = [
  ...fixtures.tasks.document.items,
  taskRow({ id: IDS.TASK_WS2, workspaceId: IDS.WS2, projectId: null, title: "Other workspace item" }),
];

function reader(options = {}) {
  return createBlockerReader({
    blockers: blockerRows(),
    workItems,
    projects: fixtures.projects.document.items,
    relations: [{ source_work_item_id: IDS.TASK_A, target_work_item_id: IDS.TASK_B, relation_type: "blocks" }],
    actions: blockerActions,
    principals,
    access,
    workspaceId: IDS.WS1,
    now: () => NOW,
    ...options,
  });
}

test("DA-18 propagates partiality and avoids false zeros", () => {
  const page = reader().list(principal);
  assert.equal(page.resource, "blockers");
  assert.equal(page.counts.total, 2);
  assert.equal(page.counts.basis, "scoped_rows");
  assert.equal(page.partial, false);
  assert.equal(page.definitive, true);
  assert.equal(page.absence, STATE.CONFIRMED);
  assert.equal(page.excluded.unresolved_scope, 1, "a blocker without a placeable work item is reported, not guessed");
  assert.equal(page.excluded.out_of_scope, 1, "another workspace is outside the authorized scope");
  assert.deepEqual(page.aggregates.by_status.counts, { open: 1, resolved: 1 });
  assert.equal(page.aggregates.by_type.total, 2);

  const noMatchComplete = reader().list(principal, { status: "working" });
  assert.equal(noMatchComplete.counts.total, 0);
  assert.equal(noMatchComplete.counts.basis, "scoped_rows");
  assert.equal(noMatchComplete.absence, STATE.ABSENT, "a complete source may confirm a zero");

  const noMatchPartial = reader({ complete: false }).list(principal, { status: "working" });
  assert.equal(noMatchPartial.counts.total, null, "a partial source never reports a false zero");
  // DEF-02: a partial collection has a known floor but an unknown total.
  assert.equal(noMatchPartial.counts.basis, "unknown");
  assert.equal(noMatchPartial.coverage.coverage, "partial");
  assert.equal(noMatchPartial.coverage.counts_basis, "unknown");
  assert.equal(noMatchPartial.absence, STATE.UNKNOWN);
  assert.equal(noMatchPartial.partial, true);
  assert.equal(noMatchPartial.definitive, false);

  const one = reader().list(principal, { limit: 1 });
  assert.equal(one.pagination.returned, 1);
  assert.equal(one.pagination.has_more, true);
  assert.equal(one.counts.total, 2);

  assert.throws(() => reader().list(principalFor(IDS.HUMAN2)), (error) => error.code === "not_authorized");
  assert.throws(() => reader().list(principal, { owner: "x" }), (error) => error.code === "invalid_query");
});

test("DA-19 resolves blockers by identity and confirmed work item", () => {
  const resolved = reader().resolve(principal, { id: IDS.BLOCKER_1 });
  assert.equal(resolved.matched_by, "id");
  assert.equal(resolved.blocker.work_item_id, IDS.TASK_A);
  assert.equal(resolved.blocker.relation.state, STATE.CONFIRMED);

  const mismatched = () => reader().resolve(principal, { id: IDS.BLOCKER_1, work_item_id: IDS.TASK_B });
  assert.throws(mismatched, (error) => error.code === "conflict");

  assert.throws(() => reader().resolve(principal, { title: "Synthetic access blocker" }), (error) => error.code === "invalid_query",
    "a title never identifies a blocker");
  assert.throws(() => reader().resolve(principal, { id: "90000000-0000-4000-8000-0000000009ff" }), (error) => error.code === "not_found");
});

test("DA-20 separates reason, impact and cardinality", () => {
  const detail = reader().detail(principal, IDS.BLOCKER_1);
  assert.equal(detail.reason.blocker_type.value, "access");
  assert.equal(detail.reason.details.state, STATE.CONFIRMED);
  assert.equal(detail.impact.affected.state, STATE.CONFIRMED);
  assert.equal(detail.impact.affected.value[0].other_work_item_id, IDS.TASK_B);
  assert.equal(detail.impact.cardinality.value, 1);
  assert.equal(detail.project.state, STATE.CONFIRMED);
  assert.equal(detail.project.value, IDS.PROJECT_A);

  const withoutRelations = reader({ relations: null }).detail(principal, IDS.BLOCKER_1);
  assert.equal(withoutRelations.impact.affected.state, STATE.UNKNOWN, "a missing relation source is unknown, not zero");
  assert.equal(withoutRelations.impact.cardinality.state, STATE.UNKNOWN);
  assert.equal(withoutRelations.impact.declared_impact.state, STATE.UNKNOWN);

  const standalone = reader().detail(principal, IDS.BLOCKER_2);
  assert.equal(standalone.project.state, STATE.ABSENT, "the linked work item has no project");
});

test("DA-21 separates owner, proposed, authorized and executed", () => {
  const owned = reader().ownership(principal, IDS.BLOCKER_1);
  assert.equal(owned.state, "confirmed_named");
  assert.equal(owned.owner.responsible, IDS.HUMAN);
  assert.equal(owned.owner.label_authorized, true, "DEF-01: a shown name is explicitly authorized");
  assert.equal(owned.owner.executor_used_as_owner, false);
  assert.equal(owned.inferred, false);

  const unowned = reader().ownership(principal, IDS.BLOCKER_2);
  assert.equal(unowned.state, "absence_confirmed");
  assert.equal(unowned.owner.evidence_ref, "oms.blocker.owner_id", "DEF-01: an absence names its evidence");
  assert.equal(unowned.owner.responsible, null, "no owner is not an inferred responsibility");

  const actions = reader().actions(principal, IDS.BLOCKER_1);
  assert.equal(actions.proposed.state, STATE.CONFIRMED);
  assert.equal(actions.proposed.total, 1);
  assert.equal(actions.proposed.items[0].state, "proposed");
  assert.equal(actions.authorized.total, 0);
  assert.equal(actions.executed.total, 0);
  assert.equal(actions.inferred, false);

  const proposal = reader({
    actions: [{ ...blockerActions[0], authorized_by: IDS.HUMAN2 }],
  }).actions(principal, IDS.BLOCKER_1);
  assert.equal(proposal.proposed.items[0].state, "proposed", "an authorized_by value never promotes a proposal");
  assert.equal(proposal.authorized.total, 0);

  const missing = reader({ actions: null }).actions(principal, IDS.BLOCKER_1);
  assert.equal(missing.state, STATE.UNAVAILABLE);
  assert.equal(missing.proposed.state, STATE.UNAVAILABLE);
});

test("DA-22 separates action, result and closure", () => {
  const resolved = reader().resolution(principal, IDS.BLOCKER_2);
  assert.equal(resolved.status.value, "resolved");
  assert.equal(resolved.result.state, STATE.CONFIRMED);
  assert.equal(resolved.result.value, "Synthetic resolution recorded.");
  assert.equal(resolved.closure.state, STATE.CONFIRMED);
  assert.equal(resolved.closure.value, true);
  assert.equal(resolved.action.state, STATE.CONFIRMED);
  assert.equal(resolved.action.value, 0, "no executed action is recorded, and that is not a resolution");
  assert.equal(resolved.distinct, true);
  assert.equal(resolved.collapsed, false);

  const open = reader().resolution(principal, IDS.BLOCKER_1);
  assert.equal(open.closure.state, STATE.ABSENT);
  assert.equal(open.result.state, STATE.ABSENT);
  assert.equal(open.resolved_at.state, STATE.ABSENT);
  assert.equal(open.status.value, "open");
});
