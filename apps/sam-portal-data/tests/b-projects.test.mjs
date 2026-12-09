import test from "node:test";
import assert from "node:assert/strict";

import { loadPinnedFixtures } from "../src/fixtures.mjs";
import { createProjectReader } from "../src/projects.mjs";
import { createWorkItemReader } from "../src/work-items.mjs";
import { STATE } from "../src/informational.mjs";
import {
  IDS, NOW, principalFor, accessFor, projectRow, makeEnvelope,
} from "./support/synthetic.mjs";

const fixtures = await loadPinnedFixtures();
const principal = principalFor();
const access = accessFor();

const projectReader = () => createProjectReader({ envelope: fixtures.projects, access, now: () => NOW });
const workItemReader = (options = {}) => createWorkItemReader({
  envelope: fixtures.tasks, access, projects: fixtures.projects, now: () => NOW, ...options,
});

test("DA-06 reads scoped projects with coverage and DEF-01 owner semantics", () => {
  const page = projectReader().list(principal);
  assert.equal(page.resource, "projects");
  assert.equal(page.items.length, 2);
  assert.equal(page.counts.total, 2);
  assert.equal(page.counts.basis, "scoped_rows");
  assert.equal(page.coverage.complete, true);
  assert.equal(page.coverage.absence, STATE.CONFIRMED);
  assert.equal(page.provenance.synthetic, false);
  assert.equal(page.provenance.workspaceId, IDS.WS1);
  assert.equal(page.excluded.out_of_scope, 0);

  const projectA = page.items.find((item) => item.id === IDS.PROJECT_A);
  const projectB = page.items.find((item) => item.id === IDS.PROJECT_B);
  assert.equal(projectA.owner.representation, "label_only", "a label without a principal is not an identity");
  assert.equal(projectA.owner.label_fact.state, STATE.CONFIRMED);
  assert.equal(projectA.owner.principal_fact.state, STATE.ABSENT);
  assert.equal(projectB.owner.representation, "confirmed_principal");
  assert.equal(projectB.owner.principal_fact.value, "90000000-0000-4000-8000-000000000301");
  for (const item of page.items) {
    assert.equal(item.owner.executor_as_owner, false, "DEF-01: an executor is never the owner");
  }

  assert.equal(projectReader().list(principal, { status: "blocked" }).items.length, 1);
  assert.equal(projectReader().list(principal, { priority: "critical" }).items.length, 1);
  assert.equal(projectReader().list(principal, { q: "blocked" }).items.length, 1);
  assert.equal(projectReader().list(principal, { q: "no such project" }).counts.total, 0);
  assert.throws(() => projectReader().list(principal, { owner: "someone" }), (error) => error.code === "invalid_query");
});

test("DA-07 resolves a project by id or exact code only", () => {
  const reader = projectReader();
  const byId = reader.resolve(principal, { id: IDS.PROJECT_A });
  assert.equal(byId.matched_by, "id");
  assert.equal(byId.project.code, "PRJ-DEMO-A");

  const byCode = reader.resolve(principal, { code: "PRJ-DEMO-B" });
  assert.equal(byCode.matched_by, "code");
  assert.equal(byCode.project.id, IDS.PROJECT_B);

  assert.throws(() => reader.resolve(principal, { code: "prj-demo-b" }), (error) => error.code === "not_found",
    "codes are matched exactly, not loosely");
  assert.throws(() => reader.resolve(principal, { name: "Fictional portal project" }), (error) => error.code === "invalid_query");
  assert.throws(() => reader.resolve(principal, {}), (error) => error.code === "invalid_query");

  const ambiguous = createProjectReader({
    envelope: makeEnvelope({
      items: [
        projectRow({ id: "90000000-0000-4000-8000-000000000121", code: "DUPLICATE" }),
        projectRow({ id: "90000000-0000-4000-8000-000000000122", code: "DUPLICATE", updatedAt: "2026-11-25T00:00:00Z" }),
      ],
    }),
    access,
  });
  assert.throws(() => ambiguous.resolve(principal, { code: "DUPLICATE" }), (error) => error.code === "conflict",
    "equal codes are a conflict, never a merge");
});

test("DA-08 reads work items scoped to the authorized project set", () => {
  const reader = workItemReader();
  const page = reader.list(principal);
  assert.equal(page.resource, "tasks");
  assert.equal(page.items.length, 2);
  assert.equal(page.counts.total, 2);

  const related = reader.list(principal, { project_id: IDS.PROJECT_A });
  assert.equal(related.items.length, 1);
  assert.equal(related.items[0].id, IDS.TASK_A);
  assert.equal(related.items[0].project.state, STATE.CONFIRMED);
  assert.equal(related.items[0].project.project_id, IDS.PROJECT_A);

  const standalone = page.items.find((item) => item.id === IDS.TASK_B);
  assert.equal(standalone.project.state, STATE.ABSENT, "no project is a confirmed absence for a standalone item");

  const taskA = page.items.find((item) => item.id === IDS.TASK_A);
  assert.equal(taskA.owner.principal_fact.state, STATE.CONFIRMED, "owner is read from owner_id");
  assert.equal(taskA.owner.principal_fact.value, "90000000-0000-4000-8000-000000000301");
  assert.equal(taskA.assignment.executor.state, STATE.UNKNOWN, "no assignment source means unknown, not unassigned");
  assert.equal(page.def_01.executor_field, "oms.assignment.agent_profile_id");
  assert.throws(() => reader.list(principal, { owner: IDS.HUMAN }), (error) => error.code === "invalid_query");
});

test("DA-09 projects project detail with confirmed relations", () => {
  const reader = projectReader();
  const detail = reader.detail(principal, IDS.PROJECT_A, { tasks: fixtures.tasks });
  assert.equal(detail.state, "confirmed");
  assert.equal(detail.project.id, IDS.PROJECT_A);
  assert.equal(detail.relations.tasks.state, STATE.CONFIRMED);
  assert.equal(detail.relations.tasks.total, 1);
  assert.equal(detail.relations.tasks.items[0].relation.value, IDS.PROJECT_A);
  assert.equal(detail.relations.blockers.state, STATE.UNAVAILABLE, "an unsupplied relation is unavailable, not empty");

  const noBlockers = reader.detail(principal, IDS.PROJECT_A, { tasks: fixtures.tasks, blockers: [] });
  assert.equal(noBlockers.relations.blockers.state, STATE.CONFIRMED);
  assert.equal(noBlockers.relations.blockers.confirmedEmpty, true);

  assert.throws(() => reader.detail(principal, "90000000-0000-4000-8000-0000000009ff"), (error) => error.code === "not_found");
});

test("DA-10 resolves a work item by stable identity", () => {
  const reader = workItemReader();
  const byId = reader.resolve(principal, { id: IDS.TASK_A });
  assert.equal(byId.matched_by, "id");
  assert.equal(byId.work_item.title, "Draft the fictional review checklist");

  const byCode = reader.resolve(principal, { code: "TSK-STANDALONE" });
  assert.equal(byCode.matched_by, "code");
  assert.equal(byCode.work_item.id, IDS.TASK_B);
  assert.equal(byCode.work_item.code, "TSK-STANDALONE");

  assert.throws(() => reader.resolve(principal, { title: "Fictional standalone research item" }), (error) => error.code === "invalid_query",
    "a title never resolves an identity");
  assert.throws(() => reader.resolve(principal, { code: "TSK-MISSING" }), (error) => error.code === "not_found");

  const ids = reader.list(principal).items.map((item) => item.id);
  assert.deepEqual(new Set(ids), new Set([IDS.TASK_A, IDS.TASK_B]), "identifiers are not rewritten by filters");
});

test("DA-11 separates situation, execution and acceptance", () => {
  const assignments = [{
    id: "90000000-0000-4000-8000-000000000a31",
    work_item_id: IDS.TASK_A,
    agent_profile_id: IDS.AGENT_PROFILE,
    assignment_status: "in_progress",
    assigned_at: "2026-11-20T00:00:00Z",
    due_at: null,
    released_at: null,
    updated_at: "2026-11-20T00:00:00Z",
  }];
  const outcomes = [{
    id: "90000000-0000-4000-8000-000000000a32",
    work_item_id: IDS.TASK_A,
    execution_attempt_id: IDS.ATTEMPT_1,
    accepted: true,
    assessed_at: "2026-11-25T00:00:00Z",
  }];

  const reader = workItemReader({ assignments, outcomes });
  const detail = reader.detail(principal, IDS.TASK_A);
  assert.equal(detail.work_item.assignment.executor.value, IDS.AGENT_PROFILE, "the executor is the assignment");
  assert.equal(detail.work_item.owner.principal_fact.value, "90000000-0000-4000-8000-000000000301", "the owner is unchanged by an assignment");
  assert.equal(detail.work_item.owner.executor_as_owner, false);
  assert.equal(detail.work_item.dimensions.situation.value, "in_progress");
  assert.equal(detail.execution.executor.value, IDS.AGENT_PROFILE);
  assert.equal(detail.acceptance.value, true);
  assert.equal(detail.work_item.status, "in_progress", "acceptance never rewrites the situational status");
  assert.equal(detail.work_item.dimensions.status_overrides_acceptance, false);

  const unassessed = workItemReader({ assignments, outcomes: [] }).detail(principal, IDS.TASK_A);
  assert.equal(unassessed.acceptance.state, STATE.ABSENT, "no assessment is a confirmed absence only with a complete source");
  assert.equal(unassessed.acceptance.value, null);

  const unknownAcceptance = workItemReader({ assignments }).detail(principal, IDS.TASK_A);
  assert.equal(unknownAcceptance.acceptance.state, STATE.UNKNOWN, "without an outcome source acceptance is unknown, not false");

  assert.equal(unknownAcceptance.criteria.state, STATE.UNKNOWN);
  const withCriteria = workItemReader({
    criteria: [{
      id: "90000000-0000-4000-8000-000000000a33",
      work_item_id: IDS.TASK_A,
      criteria_version: 1,
      ordinal: 1,
      criterion_text: "Synthetic criterion",
      required: true,
      verification_method: "inspection",
    }],
  }).detail(principal, IDS.TASK_A);
  assert.equal(withCriteria.criteria.state, STATE.CONFIRMED);
  assert.equal(withCriteria.criteria.items[0].required, true);
});
