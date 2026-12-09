import test from "node:test";
import assert from "node:assert/strict";

import {
  createOmsReadSource, READ_PLAN, REQUIRED_GRANTS, operationsWithoutBaselineSource,
} from "../src/oms-source.mjs";
import { assertRows, OMS_TABLES, OUTCOME_WORK_ITEM_LINK } from "../src/oms-shape.mjs";
import { IDS } from "./support/synthetic.mjs";

const projectRow = {
  id: IDS.PROJECT_A, workspace_id: IDS.WS1, portfolio_id: null, code: "PRJ-SYNTH-A",
  name: "Synthetic project", objective: "", status: "active", priority: "normal",
  owner_principal_id: null, sponsor_principal_id: null, notion_page_id: null, notion_url: null,
  github_repository_url: null, started_at: null, target_date: null, completed_at: null,
  created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-26T08:00:00Z",
};

test("a read without a grant returns authorization_required, never an empty page", async () => {
  const source = createOmsReadSource({ query: async () => [], grants: [] });
  const result = await source.read("projects.list");
  assert.equal(result.state, "unavailable");
  assert.equal(result.reason, "authorization_required");
  assert.equal(result.rows, null, "no rows are returned at all");
  assert.deepEqual(result.authorization_required, [{ privilege: "SELECT", object: "oms.project" }]);

  const requirements = source.requirements("projects.list");
  assert.deepEqual(requirements.missing_grants, ["SELECT oms.project"]);
  assert.equal(requirements.baseline_available, false);
});

test("a granted read validates baseline columns and binds no literals", async () => {
  const seen = [];
  const source = createOmsReadSource({
    grants: ["SELECT oms.project"],
    query: async (request) => {
      seen.push(request);
      return [projectRow];
    },
  });
  const result = await source.read("projects.list");
  assert.equal(result.state, "confirmed");
  assert.equal(result.primary.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sql, `SELECT ${OMS_TABLES["oms.project"].join(", ")} FROM oms.project`);
  assert.deepEqual(seen[0].params, [], "no value is interpolated into the statement");
  assert.equal(/where|'|"/i.test(seen[0].sql), false);
});

test("a row with an undeclared column is rejected, not projected", async () => {
  const source = createOmsReadSource({
    grants: ["SELECT oms.project"],
    query: async () => [{ ...projectRow, owner_label: "invented" }],
  });
  await assert.rejects(source.read("projects.list"), (error) => {
    assert.equal(error.code, "invalid_document");
    assert.match(error.message, /undeclared columns: owner_label/);
    return true;
  });
  assert.throws(() => assertRows("oms.project", [{ ...projectRow, extra: 1 }]), /undeclared columns/);
  assert.throws(() => assertRows("oms.project", [{ workspace_id: IDS.WS1 }]), /has no id/);
});

test("acceptance is linked through execution_attempt, not an invented column", () => {
  assert.equal(OMS_TABLES["oms.outcome_assessment"].includes("work_item_id"), false);
  assert.equal(OUTCOME_WORK_ITEM_LINK.via, "oms.execution_attempt.id");
  assert.equal(OUTCOME_WORK_ITEM_LINK.to, "oms.execution_attempt.work_item_id");
  assert.ok(READ_PLAN["evidence.detail"].reads.some((entry) => entry.object === "oms.execution_attempt"));
});

test("the read plan cites only confirmed OMS objects and one confirmed function", () => {
  assert.equal(READ_PLAN["task.read.status"].function, "oms.get_task_status");
  assert.equal(READ_PLAN["task.read.status"].status, "baseline_available");
  assert.equal(READ_PLAN["task.attempt.start"].function, "oms.register_attempt");
  for (const [operation, plan] of Object.entries(READ_PLAN)) {
    for (const entry of plan.reads) {
      assert.ok(OMS_TABLES[entry.object], `${operation} cites an undeclared object ${entry.object}`);
    }
    assert.equal(/portal_list_|oms\.list_/.test(JSON.stringify(plan)), false, `${operation} must not invent a read function`);
  }
  assert.deepEqual(operationsWithoutBaselineSource(), [], "every planned object is in the baseline; only grants are missing");
  assert.ok(REQUIRED_GRANTS.includes("SELECT oms.project"));
  assert.ok(REQUIRED_GRANTS.includes("SELECT oms.workspace_membership"));
  assert.ok(REQUIRED_GRANTS.includes("SELECT oms.outcome_assessment"));
});

test("the operation allowlist defaults to deny when supplied", async () => {
  const source = createOmsReadSource({ grants: ["SELECT oms.project"], allow: [], query: async () => [projectRow] });
  const result = await source.read("projects.list");
  assert.equal(result.state, "unavailable");
  assert.equal(result.reason, "operation_not_allowed");
  assert.equal(source.requirements("projects.list").allowed, false);
});
