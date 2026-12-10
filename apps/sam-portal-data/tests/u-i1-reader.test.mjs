import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DA_LIMITATIONS, DA_OPERATIONS, I1_READER, createI1ReadSource, reconcileI1Reader,
} from "../src/i1-reader.mjs";
import { OPERATIONS, buildSchema } from "../src/contract-spec.mjs";
import { validate } from "../src/schema.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const WS = "78ef26f0-c058-4db0-aa72-8fc375f92e14";
const OTHER_WS = "00000000-0000-4000-8000-00000000c001";
const ACTOR = "90000000-0000-4000-8000-000000000501";
const BINDING = "90000000-0000-4000-8000-0000000000b1";
const OWNER = "90000000-0000-4000-8000-000000000301";
const PJ1 = "90000000-0000-4000-8000-00000000a001";
const PJ2 = "90000000-0000-4000-8000-00000000a002";
const PJ3 = "90000000-0000-4000-8000-00000000a003";
const TASK1 = "90000000-0000-4000-8000-00000000b001";
const TASK2 = "90000000-0000-4000-8000-00000000b002";
const B1 = "90000000-0000-4000-8000-00000000c001";
const B2 = "90000000-0000-4000-8000-00000000c002";
const AGENT = "90000000-0000-4000-8000-00000000d001";
const DEPLOY = "90000000-0000-4000-8000-00000000d002";
const EVENT = "90000000-0000-4000-8000-00000000e001";
const CRITERION = "90000000-0000-4000-8000-00000000f001";
const ASSESSMENT = "90000000-0000-4000-8000-00000000f002";
const REF = "90000000-0000-4000-8000-000000000701";
const VERSION = "90000000-0000-4000-8000-000000000702";
const EVIDENCE = "90000000-0000-4000-8000-000000000801";
const ATTEMPT = "90000000-0000-4000-8000-000000000802";
const RELATION = "90000000-0000-4000-8000-000000000901";

const SESSION = Object.freeze({ principalId: ACTOR, workspaceId: WS, bindingId: BINDING });
const T_NEW = "2026-01-02T00:00:00.000Z";
const T_OLD = "2026-01-01T00:00:00.000Z";

// The adapter emits the internal `portal-data.v1` document; `build-contract --check`
// separately validates the published `portal.v1.1` transform of the same definition.
const contract = buildSchema();
const definitionOf = (wire) => {
  const operation = OPERATIONS.find((candidate) => candidate.wire_id === wire);
  return contract.$defs[operation.response_def];
};

const unknownOwner = Object.freeze({ state: "unknown", ref: null, label: null, evidence_ref: null, label_authorized: null });
const unnamedOwner = (ref) => Object.freeze({ state: "confirmed_unnamed", ref, label: null, evidence_ref: null, label_authorized: null });

const project = (id, code, updatedAt, owner) => ({
  id, workspace_id: WS, code, name: `Project ${code}`, objective: "", status: "active", priority: "high",
  owner_principal_id: owner?.ref ?? null, target_date: null, created_at: T_OLD, updated_at: updatedAt,
  ...(owner === undefined ? {} : { owner }),
});

const BASE = {
  identity: [{ id: ACTOR, principal_type: "human", display_name: "Ana", status: "active", updated_at: T_NEW }],
  projects: [
    project(PJ1, "ZZ-P1", T_NEW, unknownOwner),
    project(PJ2, "ZZ-P2", T_NEW, unnamedOwner(OWNER)),
    project(PJ3, "ZZ-P3", T_OLD, unknownOwner),
    { ...project("90000000-0000-4000-8000-00000000a009", "ZZ-F1", T_NEW, unknownOwner), workspace_id: OTHER_WS },
  ],
  tasks: [
    { id: TASK1, workspace_id: WS, project_id: PJ1, code: "ZZ-T1", title: "Task one", work_type: "task", status: "in_progress", priority: "high", owner_id: null, target_at: null, updated_at: T_NEW, owner: unknownOwner },
    { id: TASK2, workspace_id: WS, project_id: PJ2, code: "ZZ-T2", title: "Task two", work_type: "story", status: "ready", priority: "normal", owner_id: OWNER, target_at: null, updated_at: T_OLD, owner: unnamedOwner(OWNER) },
  ],
  blockers: [
    { id: B1, work_item_id: TASK1, title: "Blocker one", blocker_type: "dependency", status: "open", owner_id: null, opened_at: T_NEW, resolved_at: null, resolution: null, updated_at: T_NEW, owner: unknownOwner },
    { id: B2, work_item_id: TASK2, title: "Blocker two", blocker_type: "approval", status: "done", owner_id: null, opened_at: T_OLD, resolved_at: T_NEW, resolution: "unblocked", updated_at: T_NEW, owner: unknownOwner },
  ],
  agents: [{ id: AGENT, workspace_id: WS, principal_id: OWNER, code: "AG-1", name: "Agent one", mandate: null, specialty: null, status: "active", updated_at: T_NEW }],
  deployments: [{ id: DEPLOY, workspace_id: WS, agent_profile_id: AGENT, runtime_instance_id: null, deployment_code: "DEP-1", status: "active", deployed_version: "1.0", observed_at: T_NEW, updated_at: T_NEW }],
  trace: [{ id: EVENT, work_item_id: TASK1, event_type: "status_changed", previous_status: "ready", new_status: "in_progress", actor_id: OWNER, occurred_at: T_NEW, updated_at: T_NEW }],
  criteria: [{ id: CRITERION, work_item_id: TASK1, criteria_version: "v1", ordinal: 1, criterion_text: "done", required: true, verification_method: "test", created_at: T_NEW, updated_at: T_NEW }],
  assessments: [{ id: ASSESSMENT, execution_attempt_id: ATTEMPT, accepted: true, rework_required: false, assessor_id: OWNER, assessed_at: T_NEW, created_at: T_NEW, updated_at: T_NEW }],
  references: [{ id: REF, workspace_id: WS, project_id: PJ1, external_system: "notion", external_id: "page-1", canonical_url: "https://app.notion.com/p/page-1", document_type: "spec", title: "Spec", status: "active", classification: "internal", last_seen_edited_at: T_NEW, updated_at: T_NEW }],
  versions: [{ id: VERSION, document_ref_id: REF, version_label: "v1", content_hash: "sha256:abc", source_edited_at: T_NEW, captured_at: T_NEW, approved: true, supersedes_id: null, updated_at: T_NEW }],
  evidence: [{ id: EVIDENCE, work_item_id: TASK1, execution_attempt_id: ATTEMPT, evidence_type: "test_run", external_system: "github", external_id: "run-1", url: "https://github.com/x/y", title: "Run", content_hash: "sha256:def", verified_at: T_NEW, created_at: T_NEW, classification: "internal", updated_at: T_NEW }],
  relations: [{ id: RELATION, source_work_item_id: TASK1, target_work_item_id: TASK2, relation_type: "blocks", created_at: T_NEW, updated_at: T_NEW }],
};

// The DA → resource/source crosswalk, exactly as the delivered SQL declares it.
const CROSSWALK = {
  "DA-01": "identity", "DA-02": "identity", "DA-03": "identity", "DA-04": "projects",
  "DA-05": "trace", "DA-06": "projects", "DA-07": "projects", "DA-08": "tasks",
  "DA-09": "projects", "DA-10": "tasks", "DA-11": "tasks", "DA-12": "agents",
  "DA-13": "agents", "DA-14": "agents", "DA-15": "deployments", "DA-16": "deployments",
  "DA-17": "agents", "DA-18": "blockers", "DA-19": "blockers", "DA-20": "blockers",
  "DA-21": "blockers", "DA-22": "blockers", "DA-23": "references", "DA-24": "versions",
  "DA-25": "evidence", "DA-26": "references", "DA-27": "projects",
};
const ADMITTED = {
  "DA-05": ["trace", "approvals", "decisions"],
  "DA-09": ["projects", "tasks", "blockers", "references"],
  "DA-11": ["tasks", "attempts", "criteria", "assessments", "blockers", "evidence"],
  "DA-13": ["agents", "deployments"],
  "DA-20": ["blockers", "relations", "tasks"],
  "DA-22": ["blockers", "evidence"],
  "DA-24": ["versions", "references"],
  "DA-25": ["evidence", "assessments", "attempts"],
};

/**
 * In-process emulation of `oms.portal_i1_read`: same arguments, same scope filter,
 * same id-ascending keyset page and the same jsonb result. It is a test double, not
 * a substitute for the isolated PostgreSQL run recorded in the checkpoint.
 */
function readerTransport({ data = BASE, calls = [], denied = null } = {}) {
  const query = async (request) => {
    calls.push(request);
    const [, actor, workspace, operation, limit, after, projectId, id, code, source] = request.params;
    if (denied !== null) throw Object.assign(new Error("denied"), { code: denied });
    if (!(operation in CROSSWALK)) throw Object.assign(new Error("invalid read request"), { code: "22023" });
    const resource = source ?? CROSSWALK[operation];
    const admitted = ADMITTED[operation] ?? [CROSSWALK[operation]];
    if (!admitted.includes(resource)) throw Object.assign(new Error("read unavailable"), { code: "42501" });
    if (actor !== ACTOR || workspace !== WS) throw Object.assign(new Error("read unavailable"), { code: "42501" });
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Object.assign(new Error("invalid"), { code: "22023" });

    const all = (data[resource] ?? []).filter((row) => {
      if (row.workspace_id !== undefined && row.workspace_id !== workspace) return false;
      if (projectId != null && row.project_id !== undefined && row.project_id !== projectId) return false;
      if (id != null && row.id !== id) return false;
      if (code != null && row.code !== code) return false;
      return true;
    });
    all.sort((a, b) => (a.id < b.id ? -1 : 1));
    const after_ = after === null ? all : all.filter((row) => row.id > after);
    const items = after_.slice(0, limit);
    const hasMore = after_.length > items.length;
    return {
      rows: [{
        result: {
          resource,
          items,
          total: all.length,
          has_more: hasMore,
          next_after: hasMore ? items.at(-1).id : null,
          observed_at: "2026-12-09T00:00:00Z",
          coverage: "complete",
          integrity_incomplete: false,
        },
      }],
    };
  };
  return query;
}

function source({ data = BASE, calls = [], denied = null, authorizeSource = async () => true, session = SESSION } = {}) {
  return createI1ReadSource({
    query: readerTransport({ data, calls, denied }),
    session,
    authorizeSource,
    now: () => new Date("2026-12-09T00:00:00Z"),
  });
}

const PARAMS = {
  "data.identity.principal": {},
  "data.authorization.scope": {},
  "data.authorization.revocation": {},
  "data.informational.states": {},
  "data.traceability.events": {},
  "data.projects.list": {},
  "data.projects.resolve": { code: "ZZ-P1" },
  "data.work-items.list": {},
  "data.projects.detail": { id: PJ1 },
  "data.work-items.resolve": { id: TASK1 },
  "data.work-items.detail": { id: TASK1 },
  "data.directory.actors.list": {},
  "data.directory.actors.get": { id: AGENT },
  "data.directory.definition.get": { id: AGENT },
  "data.directory.deployments.list": {},
  "data.directory.operations.get": { id: AGENT },
  "data.directory.exceptions.list": {},
  "data.blockers.list": {},
  "data.blockers.resolve": { id: B1 },
  "data.blockers.detail": { id: B1 },
  "data.blockers.ownership": { id: B1 },
  "data.blockers.resolution": { id: B2 },
  "data.references.list": {},
  "data.references.detail": { id: REF },
  "data.evidence.detail": { id: EVIDENCE },
  "data.references.open": { id: REF },
  "data.recovery.read": { resource: "projects" },
};

test("DA-04: the 27 operations reconcile against the delivered reader", () => {
  const report = reconcileI1Reader();
  assert.equal(report.contract, "portal.v1.1");
  assert.equal(report.internal_contract, "portal-data.v1");
  assert.equal(report.operations, 27);
  assert.equal(report.with_controlled_reader, 26);
  assert.equal(report.bound_by_design, 1);
  assert.equal(report.without_controlled_reader, 0);
  assert.deepEqual(report.static_operations, ["data.informational.states"]);
  assert.equal(report.conflicts, 0);
  assert.equal(report.contract_shape_changes, 0);
  assert.equal(report.direct_table_selects, 0);
  assert.equal(report.status, "compatible");
  assert.equal(report.compatible + report.compatible_with_declared_unknowns, 27);
  assert.equal(report.compatible_with_declared_unknowns, 9);

  const published = OPERATIONS.filter((operation) => operation.wire_id.startsWith("data."));
  assert.equal(published.length, 27);
  assert.deepEqual(
    report.rows.map((row) => row.operation).sort(),
    published.map((operation) => operation.wire_id).sort(),
  );
  for (const row of report.rows) {
    assert.equal(row.identifier.collides_with_portal_v1, false);
    assert.equal(row.parameters.workspace_source, "authenticated_session");
    assert.equal(row.parameters.binding_source, "authenticated_session");
    assert.equal(row.request_body, "none");
    if (row.status === "bound") {
      assert.equal(row.reader.function, I1_READER.function);
      assert.equal(row.reader.operation_argument, row.da);
      assert.equal(row.verdict === "compatible_with_declared_unknowns", Object.hasOwn(DA_LIMITATIONS, row.da));
    }
  }
  // Every DA id is used once and only once.
  assert.equal(new Set(DA_OPERATIONS.map((entry) => entry.da)).size, 27);
});

test("DA-04: every one of the 27 operations renders a schema-valid envelope", async () => {
  const sql = source();
  for (const operation of OPERATIONS.filter((spec) => spec.wire_id.startsWith("data."))) {
    const response = await sql.read(operation.wire_id, PARAMS[operation.wire_id]);
    const verdict = validate(response, definitionOf(operation.wire_id), contract);
    assert.equal(verdict.valid, true,
      `${operation.wire_id}: ${verdict.errors.map((error) => `${error.path} ${error.message}`).join("; ")}`);
    assert.equal(response.contract_version, "portal-data.v1");
    assert.equal(response.operation, operation.wire_id);
    if (operation.wire_id !== "data.informational.states") {
      assert.equal(response.provenance.source, "postgresql:oms");
      assert.equal(response.provenance.workspace_id, WS);
    }
  }
});

test("DA-04: projects.list reads through the function and publishes the contract order", async () => {
  const calls = [];
  const response = await source({ calls }).read("data.projects.list");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, I1_READER.sql);
  assert.equal(calls[0].function, "oms.portal_i1_read");
  assert.deepEqual(calls[0].params, [BINDING, ACTOR, WS, "DA-06", 200, null, null, null, null, null]);
  assert.match(calls[0].sql, /^SELECT oms\.portal_i1_read\(/);

  // The function returns id ascending; the published contract is updated_at desc.
  assert.deepEqual(response.items.map((item) => item.code), ["ZZ-P1", "ZZ-P2", "ZZ-P3"]);
  assert.equal(response.counts.total, 3);
  assert.equal(response.counts.basis, "scoped_rows");
  assert.deepEqual(response.coverage, { coverage: "complete", complete: true, partial: false, total: 3 });
  assert.deepEqual(response.pagination, {
    limit: 50, returned: 3, has_more: false, next_cursor: null, order: "updated_at_desc_id_asc",
  });
  assert.equal(response.items[0].owner.state, "unknown");
  assert.equal(response.items[1].owner.state, "confirmed_unnamed");
  assert.equal(response.items[1].owner.ref, OWNER);
  assert.equal(response.items.every((item) => item.owner.executor_used_as_owner === false), true);
});

test("DA-04: keyset pagination round-trips with the published cursor", async () => {
  const calls = [];
  const sql = source({ calls });
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 2; page += 1) {
    const response = await sql.read("data.projects.list", cursor === null ? { limit: 2 } : { limit: 2, cursor });
    const verdict = validate(response, definitionOf("data.projects.list"), contract);
    assert.equal(verdict.valid, true, verdict.errors.map((error) => `${error.path} ${error.message}`).join("; "));
    assert.equal(response.pagination.limit, 2);
    assert.equal(response.pagination.has_more, page === 0);
    assert.equal(response.coverage.coverage, page === 0 ? "partial" : "complete");
    seen.push(...response.items.map((item) => item.id));
    cursor = response.pagination.next_cursor;
  }
  assert.deepEqual(seen, [PJ1, PJ2, PJ3]);
  assert.equal(cursor, null);
  // The SQL call never carries the published cursor: it carries the id-ascending position.
  assert.equal(calls.every((call) => call.params[5] === null), true);
});

test("DA-04: resolution is by id or exact code, never by name", async () => {
  const sql = source();
  const byCode = await sql.read("data.projects.resolve", { code: "ZZ-P1" });
  assert.equal(byCode.data.matched_by, "code");
  assert.equal(byCode.data.project.id, PJ1);

  const byId = await sql.read("data.work-items.resolve", { id: TASK2 });
  assert.equal(byId.data.matched_by, "id");
  assert.equal(byId.data.work_item.owner.state, "confirmed_unnamed");

  await assert.rejects(() => sql.read("data.projects.resolve", {}),
    (error) => error.code === "invalid_query" && error.reason === "one_identifier_required");
  await assert.rejects(() => sql.read("data.projects.resolve", { code: "NOPE" }),
    (error) => error.code === "not_found" && error.reason === "project_not_in_scope");

  const ambiguous = await source({ data: { ...BASE, projects: [...BASE.projects, project(PJ3, "ZZ-P1", T_NEW, unknownOwner)] } });
  await assert.rejects(() => ambiguous.read("data.projects.resolve", { code: "ZZ-P1" }),
    (error) => error.code === "conflict" && error.reason === "ambiguous_code");
});

test("DA-04: detail operations compose the additional admitted sources", async () => {
  const calls = [];
  const sql = source({ calls });

  const projectDetail = await sql.read("data.projects.detail", { id: PJ1 });
  assert.equal(projectDetail.data.project.id, PJ1);
  assert.equal(projectDetail.data.relations.tasks.total, 1);
  assert.equal(projectDetail.data.relations.tasks.items[0].relation.state, "confirmed");

  const taskDetail = await sql.read("data.work-items.detail", { id: TASK1 });
  assert.equal(taskDetail.data.criteria.total, 1);
  assert.equal(taskDetail.data.criteria.items[0].criterion_text, "done");
  assert.equal(taskDetail.data.dimensions.distinct, true);

  const sourcesUsed = calls.map((call) => call.params[9]);
  assert.equal(sourcesUsed.includes("tasks"), true);
  assert.equal(sourcesUsed.includes("blockers"), true);
  assert.equal(sourcesUsed.includes("criteria"), true);
});

test("DA-04: declared UNKNOWN dimensions stay unknown", async () => {
  const sql = source();

  const definition = await sql.read("data.directory.definition.get", { id: AGENT });
  assert.equal(definition.data.definition.state, "unknown");
  assert.equal(definition.data.definition.reason, DA_LIMITATIONS["DA-14"]);

  const operations = await sql.read("data.directory.operations.get", { id: AGENT });
  assert.equal(operations.data.dimensions.runtime_health.state, "unknown");
  assert.equal(operations.data.health_inferred, false);

  const exceptions = await sql.read("data.directory.exceptions.list");
  assert.equal(exceptions.state, "unknown");
  assert.equal(exceptions.counts.total, null);
  assert.equal(exceptions.counts.basis, "unavailable");

  const detail = await sql.read("data.blockers.detail", { id: B1 });
  assert.equal(detail.data.impact.state, "unknown");
  assert.equal(detail.data.impact.reason, DA_LIMITATIONS["DA-20"]);
  assert.equal(detail.data.project.state, "confirmed");
  assert.equal(detail.data.project.project_id, PJ1);

  const ownership = await sql.read("data.blockers.ownership", { id: B1 });
  assert.equal(ownership.data.actions.performed.state, "unknown");
  assert.equal(ownership.data.inferred, false);

  const open = await sql.read("data.blockers.resolution", { id: B1 });
  assert.equal(open.data.closure.state, "unknown");
  const closed = await sql.read("data.blockers.resolution", { id: B2 });
  assert.equal(closed.data.closure.state, "confirmed");

  const evidence = await sql.read("data.evidence.detail", { id: EVIDENCE });
  assert.equal(evidence.data.dimensions.verified === undefined, true);
  assert.equal(evidence.data.dimensions.accepted.state, "unknown");
  assert.equal(evidence.data.collapsed, false);
});

test("DA-04: references carry versions and opening reauthorizes the source", async () => {
  const calls = [];
  const sql = source({ calls });
  const detail = await sql.read("data.references.detail", { id: REF });
  assert.equal(detail.data.current.value.id, VERSION);
  assert.equal(detail.data.recent_is_approved, true);
  assert.equal(detail.data.multiple_approved, false);
  assert.equal(detail.data.versions.total, 1);
  assert.equal(detail.data.vigent.state, "unknown");

  const opened = await sql.read("data.references.open", { id: REF });
  assert.equal(opened.data.state, "authorized");
  assert.equal(opened.data.href, "https://app.notion.com/p/page-1");
  assert.equal(opened.data.cached, false);

  const noPolicy = source({ authorizeSource: null });
  await assert.rejects(() => noPolicy.read("data.references.open", { id: REF }),
    (error) => error.code === "not_authorized" && error.reason === DA_LIMITATIONS["DA-26"]);

  const denyPolicy = source({ authorizeSource: async () => false });
  await assert.rejects(() => denyPolicy.read("data.references.open", { id: REF }),
    (error) => error.code === "not_authorized");

  const secret = await source({
    data: { ...BASE, references: [{ ...BASE.references[0], canonical_url: "https://app.notion.com/p/x?token=abc" }] },
  });
  await assert.rejects(() => secret.read("data.references.open", { id: REF }),
    (error) => error.code === "invalid_reference" && error.reason === "canonical_url_carries_secret");
});

test("DA-04: identity, scope and revocation read the verified principal", async () => {
  const sql = source();
  const identity = await sql.read("data.identity.principal");
  assert.equal(identity.data.principal_id, ACTOR);
  assert.equal(identity.data.actor_kind, "human");
  assert.equal(identity.data.authorization.binding_id, BINDING);
  assert.equal(identity.data.minimised, true);

  const scope = await sql.read("data.authorization.scope");
  assert.equal(scope.data.allowed, 1);
  assert.deepEqual(scope.data.excluded, { out_of_scope: 0, revoked: 0 });

  const revocation = await sql.read("data.authorization.revocation");
  assert.equal(revocation.data.granted, true);
});

test("DA-04: informational.states is served without any SQL call", async () => {
  const calls = [];
  const response = await source({ calls }).read("data.informational.states");
  assert.equal(calls.length, 0);
  assert.equal(response.state, "confirmed");
  assert.deepEqual(response.data.vocabulary, ["confirmed", "absent", "unknown", "unavailable", "withheld"]);
});

test("DA-04: recovery revalidates and stores nothing", async () => {
  const calls = [];
  const sql = source({ calls });
  const recovered = await sql.read("data.recovery.read", { resource: "projects" });
  assert.equal(recovered.state, "refreshed");
  assert.equal(recovered.data.cache.used, false);
  assert.equal(recovered.data.cache.stored, false);
  assert.equal(recovered.data.stored, false);
  assert.equal(calls[0].params[3], "DA-27");

  const tasks = await sql.read("data.recovery.read", { resource: "tasks" });
  assert.equal(tasks.data.resource, "tasks");
  assert.equal(calls.at(-1).params[3], "DA-08");
  assert.equal(calls.at(-1).params[9], "tasks");
});

test("DA-04: denials, bad input and failures map to safe fixed errors", async () => {
  const noSession = source({ session: null });
  await assert.rejects(() => noSession.read("data.projects.list"),
    (error) => error.code === "not_authorized" && error.reason === "no_trusted_session"
      && error.message === "This data is not available in the authorized scope.");

  const sql = source();
  await assert.rejects(() => sql.read("data.projects.list", { workspace_id: OTHER_WS }),
    (error) => error.code === "not_authorized" && error.reason === "workspace_outside_session");
  await assert.rejects(() => sql.read("data.projects.list", { limit: 0 }),
    (error) => error.code === "invalid_query" && error.reason === "limit_out_of_range");
  await assert.rejects(() => sql.read("data.projects.list", { cursor: "not a cursor" }),
    (error) => error.code === "invalid_query");
  await assert.rejects(() => sql.read("data.projects.list", { status: "active" }),
    (error) => error.code === "invalid_query" && error.reason === "parameter_not_admissible");
  await assert.rejects(() => sql.read("data.nope.nope"),
    (error) => error.code === "invalid_query" && error.reason === "unknown_operation");
  await assert.rejects(() => sql.read("data.projects.detail", { id: PJ1, source: "versions" }),
    (error) => error.code === "invalid_query" && error.reason === "source_not_admitted");

  await assert.rejects(() => source({ denied: "42501" }).read("data.projects.list"),
    (error) => error.code === "not_authorized" && error.reason === "reader_denied");
  await assert.rejects(() => source({ denied: "SAM02" }).read("data.projects.list"),
    (error) => error.code === "not_authorized");
  await assert.rejects(() => source({ denied: "22023" }).read("data.projects.list"),
    (error) => error.code === "invalid_query" && error.reason === "reader_invalid_request");
  await assert.rejects(() => source({ denied: "57014" }).read("data.projects.list"),
    (error) => error.code === "unavailable" && error.reason === "reader_unavailable");
});

test("DA-04: only the reader function is ever called", async () => {
  const calls = [];
  const sql = source({ calls });
  for (const [wire, params] of Object.entries(PARAMS)) {
    if (wire === "data.informational.states") continue;
    await sql.read(wire, params);
  }
  assert.equal(calls.length > 20, true);
  for (const call of calls) {
    assert.match(call.sql, /^SELECT oms\.portal_i1_read\(\$1::uuid/);
    assert.equal(call.params.length, 10);
    assert.equal(call.params[1], ACTOR);
    assert.equal(call.params[2], WS);
    assert.match(call.params[3], /^DA-\d{2}$/);
  }
});

test("DA-04: the joint manifest records the accredited integration", async () => {
  const manifest = JSON.parse(await readFile(join(repo, "apps/sam-portal-data/contract/public/manifest.json"), "utf8"));
  const block = manifest.sql_integration;
  assert.equal(block.status, "compatible");
  assert.equal(block.operations, 27);
  assert.equal(block.with_controlled_reader, 26);
  assert.equal(block.bound_by_design, 1);
  assert.equal(block.without_controlled_reader, 0);
  assert.equal(block.conflicts, 0);
  assert.equal(block.contract_shape_changes, 0);
  assert.equal(block.reader.function, "oms.portal_i1_read");
  assert.equal(block.reader.candidate, "bc2527dc3ffe62f59a2938a87f5b48162fe8697e");
  assert.equal(block.reader.candidate_status, "delivered_and_verified");
  assert.equal(block.tests.some((path) => path.endsWith("u-i1-reader.test.mjs")), true);
  for (const source_ of block.sources) {
    const bytes = await readFile(join(repo, source_.path));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), source_.sha256, `${source_.path} digest`);
  }
});
