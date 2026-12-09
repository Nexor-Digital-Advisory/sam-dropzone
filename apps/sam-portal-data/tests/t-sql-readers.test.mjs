import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTROLLED_READERS, createSqlReadSource, reconcileSqlReaders,
} from "../src/sql-readers.mjs";
import { OPERATIONS, buildSchema } from "../src/contract-spec.mjs";
import { buildPublicContract, publicPath } from "../src/public-contract.mjs";
import { validate } from "../src/schema.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const WS = "78ef26f0-c058-4db0-aa72-8fc375f92e14";
const OTHER_WS = "00000000-0000-4000-8000-00000000c001";
const PJ = "90000000-0000-4000-8000-00000000a001";
const CALLER = { workspaceId: WS };
const T_NEW = "2026-01-02 00:00:00+00:00";
const T_OLD = "2026-01-01 00:00:00+00:00";

const schema = buildSchema();
const built = buildPublicContract({ internal: schema });
const contract = built.document;

// Rows shaped exactly like the SQL functions' `to_jsonb(r)` output, including the
// fields the published entity does not declare.
const PROJECTS = [
  { id: "90000000-0000-4000-8000-00000000a001", workspace_id: WS, code: "ZZPRT-P1", name: "P1", objective: "objective one", status: "active", priority: "high", owner_principal_id: null, sponsor_principal_id: null, target_date: null, created_at: T_NEW, updated_at: T_NEW },
  { id: "90000000-0000-4000-8000-00000000a002", workspace_id: WS, code: "ZZPRT-P2", name: "P2", objective: "", status: "blocked", priority: "critical", owner_principal_id: "90000000-0000-4000-8000-000000000301", sponsor_principal_id: null, target_date: null, created_at: T_NEW, updated_at: T_NEW },
  { id: "90000000-0000-4000-8000-00000000a003", workspace_id: WS, code: "ZZPRT-P3", name: "P3", objective: "", status: "proposed", priority: "normal", owner_principal_id: null, sponsor_principal_id: null, target_date: null, created_at: T_OLD, updated_at: T_OLD },
  { id: "90000000-0000-4000-8000-00000000c002", workspace_id: OTHER_WS, code: "ZZPRT-F1", name: "Foreign", objective: "", status: "proposed", priority: "normal", owner_principal_id: null, sponsor_principal_id: null, target_date: null, created_at: T_NEW, updated_at: T_NEW },
];

const TASKS = [
  { id: "90000000-0000-4000-8000-00000000b001", workspace_id: WS, project_id: PJ, code: "ZZPRT-T1", title: "T1", description: "not carried", work_type: "task", status: "in_progress", priority: "high", owner_id: null, target_at: null, baseline_version: "v1", created_at: T_NEW, updated_at: T_NEW },
  { id: "90000000-0000-4000-8000-00000000b002", workspace_id: WS, project_id: PJ, code: "ZZPRT-T2", title: "T2", description: "not carried", work_type: "story", status: "ready", priority: "normal", owner_id: "90000000-0000-4000-8000-000000000301", target_at: null, baseline_version: null, created_at: T_NEW, updated_at: T_NEW },
  { id: "90000000-0000-4000-8000-00000000b003", workspace_id: WS, project_id: PJ, code: "ZZPRT-T3", title: "T3", description: "", work_type: "task", status: "done", priority: "low", owner_id: null, target_at: null, baseline_version: null, created_at: T_OLD, updated_at: T_OLD },
];

const TIME = (value) => Date.parse(value);

/** In-process emulation of the two controlled readers; same signature, scope and shape. */
function readerTransport({ calls = [], allowed = WS } = {}) {
  const query = async (request) => {
    calls.push(request);
    if (!request.sql.startsWith("SELECT oms.portal_list_")) {
      throw Object.assign(new Error("direct table read"), { code: "XX000" });
    }
    const projects = request.sql.includes("portal_list_projects");
    const params = request.params;
    let ws;
    let projectId = null;
    let limit;
    let status;
    let priority;
    let cursorTs;
    let cursorId;
    if (projects) {
      [ws, limit, status, priority, cursorTs, cursorId] = params;
    } else {
      [ws, projectId, limit, status, priority, cursorTs, cursorId] = params;
    }
    if (ws !== allowed) throw Object.assign(new Error("not authorized"), { code: "SAM02" });
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw Object.assign(new Error("invalid read parameters"), { code: "SAM03" });
    }
    if ((cursorTs === null) !== (cursorId === null)) {
      throw Object.assign(new Error("invalid read parameters"), { code: "SAM03" });
    }

    const all = (projects ? PROJECTS : TASKS).filter((row) =>
      row.workspace_id === ws
      && (projectId === null || row.project_id === projectId)
      && (status === null || row.status === status)
      && (priority === null || row.priority === priority));
    all.sort((a, b) => (TIME(a.updated_at) !== TIME(b.updated_at)
      ? TIME(b.updated_at) - TIME(a.updated_at)
      : (a.id < b.id ? -1 : 1)));
    const after = cursorTs === null
      ? all
      : all.filter((row) => TIME(row.updated_at) < TIME(cursorTs)
        || (TIME(row.updated_at) === TIME(cursorTs) && row.id > cursorId));
    const hasMore = after.length > limit;
    const page = after.slice(0, limit);
    const last = page.at(-1);
    return {
      rows: [{
        result: {
          resource: projects ? "projects" : "tasks",
          workspace_id: ws,
          total: all.length,
          rows: page,
          has_more: hasMore,
          next_cursor: hasMore ? { updated_at: last.updated_at, id: last.id } : null,
        },
      }],
    };
  };
  return query;
}

function source(options = {}) {
  return createSqlReadSource({
    query: readerTransport(options),
    session: options.session ?? CALLER,
    now: () => new Date("2026-12-08T00:00:00Z"),
  });
}

const definitionOf = (wireId) => {
  const operation = OPERATIONS.find((candidate) => candidate.wire_id === wireId);
  return contract.$defs[built.schemaNameOf(operation)];
};

test("SQL–DATA (superseded): the two-reader binding reconciles 2/27 without changing portal.v1.1", () => {
  const report = reconcileSqlReaders();
  assert.equal(report.contract, "portal.v1.1");
  assert.equal(report.operations, 27);
  assert.equal(report.with_controlled_reader, 2);
  assert.equal(report.without_controlled_reader, 25);
  assert.equal(report.conflicts, 0);
  assert.equal(report.contract_shape_changes, 0);
  assert.equal(report.direct_table_selects, 0);
  assert.equal(report.status, "compatible_partial");

  const published = contract["x-sam"].operations.filter((operation) => operation.id.startsWith("data."));
  const reconciled = new Set(report.rows.map((row) => row.operation));
  assert.equal(published.length, 27);
  assert.deepEqual([...reconciled].sort(), published.map((operation) => operation.id).sort());

  for (const row of report.rows) {
    const spec = OPERATIONS.find((candidate) => candidate.wire_id === row.operation);
    assert.equal(row.path, publicPath(spec.path), `${row.operation} keeps its published route`);
    assert.equal(row.path.startsWith("/v1/data/"), true);
    assert.equal(row.identifier.collides_with_portal_v1, false);
    assert.equal(Object.hasOwn(contract.$defs, row.response_definition), true,
      `${row.operation} has a published response definition`);
    if (row.reader) {
      assert.equal(row.status, "ready");
      assert.equal(row.parameters.alignment, "reader_superset_not_published");
      assert.equal(row.parameters.workspace_source, "authenticated_session");
      assert.equal(row.request_body, "none");
    } else {
      assert.equal(row.status, "reader_not_available");
      assert.equal(row.verdict, "source_missing");
      assert.deepEqual(row.parameters.declared, spec.request);
    }
  }
});

test("SQL–DATA: projects.list reads through oms.portal_list_projects and validates", async () => {
  const calls = [];
  const result = await source({ calls }).read("data.projects.list");

  assert.equal(result.contract_version, "portal.v1.1");
  assert.equal(result.operation, "data.projects.list");
  assert.equal(result.resource, "projects");
  assert.equal(result.state, "confirmed");
  assert.equal(result.authority, "portal.v1");
  assert.equal(result.counts.total, 3);
  assert.deepEqual(result.coverage, { coverage: "complete", complete: true, partial: false, total: 3 });
  assert.deepEqual(result.pagination, {
    limit: 50, returned: 3, has_more: false, next_cursor: null, order: "updated_at_desc_id_asc",
  });
  assert.deepEqual(result.items.map((item) => item.code), ["ZZPRT-P1", "ZZPRT-P2", "ZZPRT-P3"]);
  assert.deepEqual(result.items.map((item) => item.owner.state), ["unknown", "confirmed_unnamed", "unknown"]);
  assert.equal(result.items[1].owner.ref, "90000000-0000-4000-8000-000000000301");
  assert.equal(result.items.every((item) => item.updated_at.endsWith("Z")), true,
    "the timestamptz text form is normalised to ISO-8601");
  assert.deepEqual(Object.keys(result.items[0]).sort(),
    ["code", "id", "name", "owner", "priority", "status", "updated_at"]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, CONTROLLED_READERS["data.projects.list"].sql);
  assert.equal(calls[0].function, "oms.portal_list_projects");
  assert.deepEqual(calls[0].params, [WS, 50, null, null, null, null]);

  const verdict = validate(result, definitionOf("data.projects.list"), contract);
  assert.equal(verdict.valid, true, verdict.errors.map((error) => `${error.path} ${error.message}`).join("; "));
});

test("SQL–DATA: keyset pagination round-trips through the reader cursor", async () => {
  const calls = [];
  const sql = source({ calls });
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 3; page += 1) {
    const result = await sql.read("data.projects.list", cursor === null ? { limit: 1 } : { limit: 1, cursor });
    const verdict = validate(result, definitionOf("data.projects.list"), contract);
    assert.equal(verdict.valid, true, verdict.errors.map((error) => `${error.path} ${error.message}`).join("; "));
    assert.equal(result.pagination.limit, 1);
    assert.equal(result.pagination.returned, 1);
    assert.equal(result.pagination.has_more, page < 2);
    assert.equal(result.coverage.coverage, page < 2 ? "partial" : "complete");
    seen.push(result.items[0].id);
    cursor = result.pagination.next_cursor;
    assert.equal(cursor === null, page === 2);
  }
  assert.deepEqual(seen, [
    "90000000-0000-4000-8000-00000000a001",
    "90000000-0000-4000-8000-00000000a002",
    "90000000-0000-4000-8000-00000000a003",
  ]);
  // The cursor is opaque on the wire and becomes the reader's two positional arguments.
  const second = calls[1];
  assert.equal(second.params[4], "2026-01-02T00:00:00.000Z");
  assert.equal(second.params[5], "90000000-0000-4000-8000-00000000a001");
});

test("SQL–DATA: work-items.list maps reader rows and drops undeclared fields", async () => {
  const calls = [];
  const result = await source({ calls }).read("data.work-items.list", { project_id: PJ });

  assert.equal(result.resource, "tasks");
  assert.equal(result.counts.total, 3);
  assert.deepEqual(result.items.map((item) => item.work_type), ["task", "story", "task"]);
  assert.equal(result.items[1].owner.state, "confirmed_unnamed");
  assert.equal(result.items[1].project_id, PJ);
  for (const item of result.items) {
    for (const dropped of ["workspace_id", "description", "target_at", "baseline_version", "created_at", "owner_id"]) {
      assert.equal(Object.hasOwn(item, dropped), false, `${dropped} is not published`);
    }
  }
  assert.deepEqual(calls[0].params, [WS, PJ, 50, null, null, null, null]);
  const verdict = validate(result, definitionOf("data.work-items.list"), contract);
  assert.equal(verdict.valid, true, verdict.errors.map((error) => `${error.path} ${error.message}`).join("; "));
});

test("SQL–DATA: the 25 operations without a controlled reader stay unavailable, never empty", async () => {
  const calls = [];
  const sql = source({ calls });
  let unavailable = 0;
  for (const operation of OPERATIONS) {
    if (sql.supports(operation.wire_id)) continue;
    await assert.rejects(
      () => sql.read(operation.wire_id),
      (error) => error.code === "unavailable" && error.reason === "controlled_reader_not_available",
      `${operation.wire_id} must not fabricate a source`,
    );
    unavailable += 1;
  }
  assert.equal(unavailable, 25);
  assert.equal(calls.length, 0, "no transport call is made for an operation without a reader");
  assert.equal(sql.supports("data.projects.list"), true);
  assert.equal(sql.supports("data.blockers.list"), false);
  // Every admitted query targets a controlled reader, never a table.
  for (const reader of Object.values(CONTROLLED_READERS)) {
    assert.match(reader.sql, /^SELECT oms\.portal_list_[a-z_]+\(/);
  }
});

test("SQL–DATA: denials and bad input map to safe, fixed errors", async () => {
  const noSession = createSqlReadSource({ query: readerTransport({}), session: null });
  await assert.rejects(() => noSession.read("data.projects.list"),
    (error) => error.code === "not_authorized" && error.reason === "no_workspace_session"
      && error.message === "This data is not available in the authorized scope.");

  const sql = source({});
  await assert.rejects(() => sql.read("data.projects.list", { workspace_id: OTHER_WS }),
    (error) => error.code === "not_authorized" && error.reason === "workspace_outside_session");
  await assert.rejects(() => sql.read("data.projects.list", { limit: 0 }),
    (error) => error.code === "invalid_query" && error.reason === "limit_out_of_range");
  await assert.rejects(() => sql.read("data.projects.list", { cursor: "not a cursor" }),
    (error) => error.code === "invalid_query" && error.reason === "cursor_malformed");

  const deny = createSqlReadSource({
    query: async () => { throw Object.assign(new Error("denied"), { code: "SAM02" }); },
    session: CALLER,
  });
  await assert.rejects(() => deny.read("data.projects.list"),
    (error) => error.code === "not_authorized" && error.reason === "reader_sam02");

  const badInput = createSqlReadSource({
    query: async () => { throw Object.assign(new Error("bad input"), { code: "SAM03" }); },
    session: CALLER,
  });
  await assert.rejects(() => badInput.read("data.work-items.list"),
    (error) => error.code === "invalid_query" && error.reason === "reader_sam03");

  const broken = createSqlReadSource({
    query: async () => { throw Object.assign(new Error("boom"), { code: "57P01" }); },
    session: CALLER,
  });
  await assert.rejects(() => broken.read("data.projects.list"),
    (error) => error.code === "unavailable" && error.reason === "reader_unavailable");
});

test("SQL–DATA: the joint manifest records the accredited integration", async () => {
  const manifest = JSON.parse(await readFile(join(repo, "apps/sam-portal-data/contract/public/manifest.json"), "utf8"));
  const block = manifest.sql_integration;
  // DA-04 replaced the two-reader binding with the delivered generic reader: every
  // operation is now bound, so the manifest must not keep saying 2/27.
  assert.equal(block.status, "compatible");
  assert.equal(block.operations, 27);
  assert.equal(block.with_controlled_reader, 26);
  assert.equal(block.bound_by_design, 1);
  assert.equal(block.without_controlled_reader, 0);
  assert.equal(block.conflicts, 0);
  assert.equal(block.contract_shape_changes, 0);
  assert.equal(block.reader.function, "oms.portal_i1_read");
  assert.equal(block.reader.status, undefined);
  assert.equal(block.reader.candidate, "bc2527dc3ffe62f59a2938a87f5b48162fe8697e");
  assert.equal(block.reader.candidate_status, "delivered_and_verified");
  assert.equal(block.legacy.status, "superseded");
  assert.equal(block.legacy.tests, "apps/sam-portal-data/tests/t-sql-readers.test.mjs");
  assert.equal(block.tests.includes("apps/sam-portal-data/tests/t-sql-readers.test.mjs"), true);
  assert.equal(block.tests.length, 2);

  for (const source of block.sources) {
    const bytes = await readFile(join(repo, source.path));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sha256, `${source.path} digest`);
  }
  assert.equal(block.sources.length, 5);
});
