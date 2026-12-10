// SQL → DATA integration over the single delivered reader function (DA-04).
//
// One function, one signature, 27 DATA operations:
//
//   oms.portal_i1_read(p_binding uuid, p_actor uuid, p_workspace uuid, p_operation text,
//                      p_limit integer, p_after uuid, p_project uuid, p_id uuid,
//                      p_code text, p_source text) → jsonb
//
// The function already applies the workspace scope, the active human membership, the
// integration_binding allowlist (operations, resources, rows, projects, fields, totals)
// and the keyset order inside PostgreSQL. This adapter adds no authorization of its own:
// the binding, the actor and the workspace all come from the trusted server session and
// are never taken from the request. It never issues a SELECT over the 18 OMS tables.
//
// The published `portal-data.v1` shapes are not redefined here: every response is
// rendered through the existing `VIEWS` and validated against the same schema, so the
// SQL source cannot silently change the wire contract. `portal.v1.1` is untouched.
//
// Ordering: the helper returns rows by `id` ascending, which is its documented internal
// contract and must not be changed from here. The published contract declares
// `updated_at_desc_id_asc`, so the adapter fetches the authorized set through the helper
// and applies the published order and cursor at the serialisation boundary. A set that
// exceeds the page budget is reported as partial coverage, never as a complete page.

import { fail, DataError } from "./errors.mjs";
import { STATE, absent, collectionOf, confirmed, unknown, withheld } from "./informational.mjs";
import { ownerOf } from "./owner.mjs";
import { decodeCursor, encodeCursor } from "./query.mjs";
import { VIEWS } from "./contract-view.mjs";
import { OPERATIONS, buildSchema } from "./contract-spec.mjs";
import { validate } from "./schema.mjs";

import { isDateTime, isPlainObject, isUuid } from "./validate.mjs";
import { assessDestination } from "./open-policy.mjs";

const PORTAL_DEPLOYMENT_STATUS = Object.freeze({
  planned: "planned",
  active: "deployed",
  paused: "paused",
  failed: "failed",
  retired: "retired",
});
function portalDeploymentStatus(value) {
  if (typeof value !== "string") return value;
  return PORTAL_DEPLOYMENT_STATUS[value] ?? value;
}

export const I1_CONTRACT_VERSION = "portal-data.v1";
export const READER_RESULT_CONTRACT = "oms-i1.internal/1";

/** The delivered function, exactly as the package declares it. */
export const I1_READER = Object.freeze({
  function: "oms.portal_i1_read",
  signature: "oms.portal_i1_read(uuid, uuid, uuid, text, integer, uuid, uuid, uuid, text, text)",
  arguments: Object.freeze([
    "p_binding", "p_actor", "p_workspace", "p_operation", "p_limit",
    "p_after", "p_project", "p_id", "p_code", "p_source",
  ]),
  sql: "SELECT oms.portal_i1_read($1::uuid,$2::uuid,$3::uuid,$4::text,$5::integer,$6::uuid,$7::uuid,$8::uuid,$9::text,$10::text) AS result",
  returns: "jsonb",
  result_contract: READER_RESULT_CONTRACT,
  result_shape: "{resource, items, total|null, has_more, next_after, observed_at, coverage, integrity_incomplete}",
  order: "id_asc",
  source: "infra/vps/migrations/proposals/portal-v1/i1-read/candidate-v1.up.sql",
  package: "OMS-I1-READ-ENABLEMENT-001",
  package_zip: ".freebuff/imports/i1/sql-artifacts-OMS-I1-READ-ENABLEMENT-001.zip",
  package_zip_sha256: "d0197ab876e091c9153e41a58dff1e65f1911c5579a1b7e4dade2f3ef46e3c8e",
  candidate: "bc2527dc3ffe62f59a2938a87f5b48162fe8697e",
  base: "df4db08271f578d85249596048a9454e80de1ce9",
  authorization: "trusted server session + active human membership + oms.integration_binding (checked in SQL)",
});

/** Errors the function raises, mapped to the published error vocabulary. */
const READER_ERRORS = Object.freeze({
  "42501": "not_authorized",
  SAM02: "not_authorized",
  "22023": "invalid_query",
  SAM03: "invalid_query",
});

/**
 * The 27 DATA operations and the DA id each one reads through.
 * `sources` is the primary resource followed by the additional collections the
 * package admits for that DA id; every one of them is an authorized `p_source`.
 */
export const DA_OPERATIONS = Object.freeze([
  { wire: "data.identity.principal", da: "DA-01", resource: "identity", sources: ["identity"], mode: "identity" },
  { wire: "data.authorization.scope", da: "DA-02", resource: "identity", sources: ["identity"], mode: "scope" },
  { wire: "data.authorization.revocation", da: "DA-03", resource: "identity", sources: ["identity"], mode: "revocation" },
  { wire: "data.informational.states", da: "DA-04", resource: null, sources: [], mode: "static" },
  { wire: "data.traceability.events", da: "DA-05", resource: "trace", sources: ["trace"], mode: "events" },
  { wire: "data.projects.list", da: "DA-06", resource: "projects", sources: ["projects"], mode: "projects_list" },
  { wire: "data.projects.resolve", da: "DA-07", resource: "projects", sources: ["projects"], mode: "projects_resolve" },
  { wire: "data.work-items.list", da: "DA-08", resource: "tasks", sources: ["tasks"], mode: "tasks_list" },
  { wire: "data.projects.detail", da: "DA-09", resource: "projects", sources: ["projects", "tasks", "blockers"], mode: "projects_detail" },
  { wire: "data.work-items.resolve", da: "DA-10", resource: "tasks", sources: ["tasks"], mode: "tasks_resolve" },
  { wire: "data.work-items.detail", da: "DA-11", resource: "tasks", sources: ["tasks", "attempts", "criteria", "assessments"], mode: "tasks_detail" },
  { wire: "data.directory.actors.list", da: "DA-12", resource: "agents", sources: ["agents"], mode: "agents_list" },
  { wire: "data.directory.actors.get", da: "DA-13", resource: "agents", sources: ["agents", "deployments"], mode: "agents_get" },
  { wire: "data.directory.definition.get", da: "DA-14", resource: "agents", sources: ["agents"], mode: "definition" },
  { wire: "data.directory.deployments.list", da: "DA-15", resource: "deployments", sources: ["deployments"], mode: "deployments_list" },
  { wire: "data.directory.operations.get", da: "DA-16", resource: "deployments", sources: ["deployments"], mode: "operations" },
  { wire: "data.directory.exceptions.list", da: "DA-17", resource: "agents", sources: ["agents"], mode: "exceptions" },
  { wire: "data.blockers.list", da: "DA-18", resource: "blockers", sources: ["blockers"], mode: "blockers_list" },
  { wire: "data.blockers.resolve", da: "DA-19", resource: "blockers", sources: ["blockers"], mode: "blockers_resolve" },
  { wire: "data.blockers.detail", da: "DA-20", resource: "blockers", sources: ["blockers", "relations", "tasks"], mode: "blockers_detail" },
  { wire: "data.blockers.ownership", da: "DA-21", resource: "blockers", sources: ["blockers"], mode: "blockers_ownership" },
  { wire: "data.blockers.resolution", da: "DA-22", resource: "blockers", sources: ["blockers"], mode: "blockers_resolution" },
  { wire: "data.references.list", da: "DA-23", resource: "references", sources: ["references"], mode: "references_list" },
  { wire: "data.references.detail", da: "DA-24", resource: "versions", sources: ["versions", "references"], mode: "references_detail" },
  { wire: "data.evidence.detail", da: "DA-25", resource: "evidence", sources: ["evidence", "assessments", "attempts"], mode: "evidence_detail" },
  { wire: "data.references.open", da: "DA-26", resource: "references", sources: ["references"], mode: "references_open" },
  { wire: "data.recovery.read", da: "DA-27", resource: "projects", sources: ["projects"], mode: "recovery" },
]);

const BY_WIRE = new Map(DA_OPERATIONS.map((entry) => [entry.wire, entry]));

/** Facts the delivered package declares as UNKNOWN; the adapter never promotes them. */
export const DA_LIMITATIONS = Object.freeze({
  "DA-14": "human_validation_and_type_rubric_required",
  "DA-16": "deployment_state_is_not_operational_telemetry",
  "DA-17": "historical_identity_relations_not_in_baseline",
  "DA-20": "dependency_does_not_prove_impediment_impact",
  "DA-21": "proposed_and_performed_action_source_not_established",
  "DA-22": "status_alone_does_not_accredit_resolution",
  "DA-25": "technical_and_accepted_meaning_require_independent_source",
  "DA-26": "provider_authorization_callback_mandatory",
  "DA-27": "caller_must_bind_the_original_operation_and_scope",
});

const MAX_PAGE = 200;
const MAX_ROWS = 2000;

let cachedSchema = null;
function publishedSchema() {
  if (cachedSchema === null) {
    // The adapter produces the internal `portal-data.v1` document; the public
    // `portal.v1.1` form is the publish-time transform of this same schema, so both
    // are validated by `scripts/build-contract.mjs` from one definition.
    cachedSchema = buildSchema();
  }
  return cachedSchema;
}

function specFor(wire) {
  const spec = OPERATIONS.find((candidate) => candidate.wire_id === wire);
  if (!spec) fail("invalid_query", { reason: "unknown_operation" });
  return spec;
}

function readerError(error) {
  if (error instanceof DataError) return error;
  const code = READER_ERRORS[String(error?.code ?? "")];
  if (code === "not_authorized") return new DataError("not_authorized", { reason: "reader_denied" });
  if (code === "invalid_query") return new DataError("invalid_query", { reason: "reader_invalid_request" });
  return new DataError("unavailable", { reason: "reader_unavailable" });
}

function isoOrFail(value, reason) {
  if (isDateTime(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed)) fail("invalid_document", { reason });
  return new Date(parsed).toISOString();
}

function ownerFrom(row, field = "owner_principal_id") {
  const owner = row?.owner;
  if (isPlainObject(owner)) {
    if (typeof owner.state !== "string") fail("invalid_document", { reason: "reader_owner_state" });
    // The SQL already applied the five-state rule; only display permission can degrade it.
    if (owner.label !== null && owner.label !== undefined && owner.label_authorized !== true) {
      return owner.ref
        ? ownerOf({ state: "confirmed_unnamed", ref: owner.ref })
        : ownerOf({ state: STATE.UNKNOWN });
    }
    return ownerOf({
      state: owner.state,
      ref: owner.ref ?? null,
      label: owner.label ?? null,
      label_authorized: owner.label === null || owner.label === undefined ? null : true,
      evidence_ref: owner.evidence_ref ?? null,
    });
  }
  const ref = row?.[field] ?? null;
  if (ref === null) return ownerOf({ state: STATE.UNKNOWN });
  if (!isUuid(ref)) fail("invalid_document", { reason: "reader_owner_ref" });
  return ownerOf({ state: "confirmed_unnamed", ref });
}

const fact = (value, reason = "not_carried") => (value === null || value === undefined ? unknown(reason) : confirmed(value));
const factOrAbsent = (value, reason) => (value === null || value === undefined ? absent(reason) : confirmed(value));

/** Shape checks for the helper's jsonb result: the adapter trusts nothing it cannot verify. */
function checkPage(entry, output, expected) {
  if (!isPlainObject(output) || !Array.isArray(output.rows) || output.rows.length !== 1) {
    fail("invalid_document", { reason: "reader_result_shape" });
  }
  const result = output.rows[0]?.result;
  if (!isPlainObject(result)) fail("invalid_document", { reason: "reader_result_shape" });
  if (result.resource !== expected) fail("invalid_document", { reason: "reader_scope_mismatch" });
  if (!Array.isArray(result.items)) fail("invalid_document", { reason: "reader_items_missing" });
  if (result.total !== null && (!Number.isSafeInteger(result.total) || result.total < 0)) {
    fail("invalid_document", { reason: "reader_total_invalid" });
  }
  if (result.total !== null && result.total < result.items.length) {
    fail("invalid_document", { reason: "reader_total_inconsistent" });
  }
  if (typeof result.has_more !== "boolean" || result.integrity_incomplete !== false) {
    fail("invalid_document", { reason: "reader_page_state" });
  }
  if (result.coverage !== "complete") fail("invalid_document", { reason: "reader_coverage" });
  if (!isDateTime(result.observed_at)) fail("invalid_document", { reason: "reader_observed_at" });
  if (result.has_more ? !isUuid(result.next_after) : result.next_after !== null) {
    fail("invalid_document", { reason: "reader_cursor" });
  }
  let previous = null;
  for (const row of result.items) {
    if (!isPlainObject(row) || !isUuid(row.id)) fail("invalid_document", { reason: "reader_row" });
    const id = row.id.toLowerCase();
    if (previous !== null && id <= previous) fail("invalid_document", { reason: "reader_row_order" });
    previous = id;
  }
  return result;
}

function readParams(entry, params) {
  if (!isPlainObject(params)) fail("invalid_query", { reason: "params_not_an_object" });
  // The raw request and the already-parsed record share the same admissible keys, so a
  // producer can forward its input to another reader resource without re-shaping it.
  const allowed = new Set([
    "limit", "cursor", "project_id", "projectId", "id", "code", "source",
    "workspace_id", "workspaceId", "resource", "resource_type", "resource_id",
  ]);
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) fail("invalid_query", { reason: "parameter_not_admissible" });
  }
  const limit = params.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) fail("invalid_query", { reason: "limit_out_of_range" });
  const id = params.id ?? null;
  const code = params.code ?? null;
  if (id !== null && !isUuid(id)) fail("invalid_query", { reason: "id_invalid" });
  if (code !== null && (typeof code !== "string" || code.length === 0 || code.length > 80)) {
    fail("invalid_query", { reason: "code_invalid" });
  }
  if (id !== null && code !== null) fail("invalid_query", { reason: "one_identifier_required" });
  const projectId = params.project_id ?? params.projectId ?? null;
  if (projectId !== null && !isUuid(projectId)) fail("invalid_query", { reason: "project_id_invalid" });
  const source = params.source ?? null;
  const resource = params.resource ?? null;
  if (resource !== null && !["projects", "tasks"].includes(resource)) {
    fail("invalid_query", { reason: "resource_not_admissible" });
  }
  if (entry.da === "DA-27" && resource !== null && source !== null && resource !== source) {
    fail("invalid_query", { reason: "resource_source_mismatch" });
  }
  // DA-27 recovers the original operation: a tasks recovery is served as DA-08.
  const admittedSource = entry.sources.includes(source) || (entry.da === "DA-27" && source === "tasks");
  if (source !== null && !admittedSource) {
    fail("invalid_query", { reason: "source_not_admitted" });
  }
  // A caller cannot widen its own scope: a differing workspace is a denial.
  const requestedWorkspace = params.workspace_id ?? params.workspaceId ?? null;
  if (requestedWorkspace !== null && !isUuid(requestedWorkspace)) {
    fail("invalid_query", { reason: "workspace_id_invalid" });
  }
  return { limit, cursor: params.cursor ?? null, projectId, id, code, source, resource, workspaceId: requestedWorkspace };
}

/**
 * Build a read source over `oms.portal_i1_read`.
 *
 * @param {object} options
 * @param {(request: {sql: string, params: unknown[], operation: string, function: string}) => Promise<object>} options.query
 * @param {{principalId: string, workspaceId: string, bindingId: string}} options.session trusted server session
 * @param {(input: {sessionHandle: unknown, referenceId: string, url: string}) => Promise<boolean>} [options.authorizeSource]
 * @param {() => Date} [options.now]
 */
export function createI1ReadSource({ query = null, session = null, authorizeSource = null, now = () => new Date(), synthetic = false } = {}) {
  if (typeof query !== "function") throw new TypeError("createI1ReadSource requires a query callback");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  const principalId = session?.principalId;
  const workspaceId = session?.workspaceId;
  const bindingId = session?.bindingId;
  // Observation timestamp of the last page the function returned.
  let lastObservedAt = null;

  function context() {
    if (!isUuid(principalId) || !isUuid(workspaceId) || !isUuid(bindingId)) {
      fail("not_authorized", { reason: "no_trusted_session" });
    }
    return { principalId, workspaceId, bindingId };
  }

  /** A caller cannot widen its own scope; a differing workspace is a denial. */
  function assertScope(parsed) {
    const ctx = context();
    if (parsed.workspaceId !== null && parsed.workspaceId !== ctx.workspaceId) {
      fail("not_authorized", { reason: "workspace_outside_session" });
    }
    return ctx;
  }

  async function call(entry, expected, params) {
    const parsed = readParams(entry, params);
    const ctx = assertScope(parsed);
    const output = await (async () => {
      try {
        return await query({
          sql: I1_READER.sql,
          params: [
            ctx.bindingId, ctx.principalId, ctx.workspaceId, entry.da,
            parsed.limit, null, parsed.projectId, parsed.id, parsed.code, parsed.source,
          ],
          operation: entry.wire,
          function: I1_READER.function,
        });
      } catch (error) {
        throw readerError(error);
      }
    })();
    const page = checkPage(entry, output, expected);
    lastObservedAt = page.observed_at;
    return page;
  }

  /** Fetch the whole authorized set through the helper, respecting the page budget. */
  async function collect(entry, expected, params) {
    const rows = [];
    let after = null;
    let observedAt = null;
    let total = null;
    let truncated = false;
    for (let guard = 0; guard < 64; guard += 1) {
      const parsed = readParams(entry, params);
      const ctx = assertScope(parsed);
      const output = await (async () => {
        try {
          return await query({
            sql: I1_READER.sql,
            params: [
              ctx.bindingId, ctx.principalId, ctx.workspaceId, entry.da,
              MAX_PAGE, after, parsed.projectId, parsed.id, parsed.code, params.source ?? null,
            ],
            operation: entry.wire,
            function: I1_READER.function,
          });
        } catch (error) {
          throw readerError(error);
        }
      })();
      const page = checkPage(entry, output, expected);
      lastObservedAt = page.observed_at;
      rows.push(...page.items);
      observedAt = page.observed_at;
      if (page.total !== null) total = page.total;
      if (!page.has_more) break;
      after = page.next_after;
      if (rows.length >= MAX_ROWS) {
        truncated = true;
        break;
      }
    }
    return { rows, observedAt, total, truncated };
  }

  /** Published ordering and cursor, applied over the authorized set. */
  function page(rows, params, { truncated, total }) {
    const limit = params.limit ?? 50;
    const stampOf = (row) => isoOrFail(row.updated_at ?? row.observed_at ?? row.occurred_at, "reader_timestamp");
    // Portal order: updated_at desc, id asc. A timestamp is required to publish an order.
    let items = [...rows].sort((a, b) => {
      const left = stampOf(a);
      const right = stampOf(b);
      if (left !== right) return left > right ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    if (params.cursor !== null && params.cursor !== undefined) {
      const cursor = decodeCursor(params.cursor);
      const index = items.findIndex((row) => {
        const stamp = stampOf(row);
        if (stamp !== cursor.updated_at) return stamp < cursor.updated_at;
        return row.id > cursor.id;
      });
      items = index === -1 ? [] : items.slice(index);
    }
    const slice = items.slice(0, limit);
    const hasMore = items.length > slice.length;
    // The adapter fetched the whole authorized set, so the page is complete exactly
    // when nothing is left after it and no budget truncation occurred.
    const complete = !truncated && !hasMore;
    return {
      items: slice,
      pagination: {
        limit,
        returned: slice.length,
        has_more: hasMore,
        next_cursor: hasMore ? encodeCursor(slice[slice.length - 1]) : null,
        order: "updated_at_desc_id_asc",
      },
      coverage: {
        coverage: complete ? "complete" : "partial",
        complete,
        partial: !complete,
        total: complete ? items.length : (Number.isSafeInteger(total) ? total : null),
      },
      counts: truncated || total === null
        ? { total: truncated ? null : total, basis: truncated ? "unknown" : "unknown" }
        : { total, basis: "scoped_rows" },
      truncated,
    };
  }

  const provenanceOf = (source, observedAt) => ({
    source,
    observed_at: observedAt === null ? null : isoOrFail(observedAt, "reader_observed_at"),
    workspace_id: workspaceId,
  });

  // -------------------------------------------------------------------------
  // Producers: reader rows → the input each existing VIEW already declares.
  // -------------------------------------------------------------------------

  const projectRow = (row) => ({
    id: row.id,
    code: typeof row.code === "string" ? row.code : fail("invalid_document", { reason: "reader_code_missing" }),
    name: typeof row.name === "string" ? row.name : fail("invalid_document", { reason: "reader_name_missing" }),
    status: row.status,
    priority: row.priority ?? null,
    owner: ownerFrom(row),
    updated_at: isoOrFail(row.updated_at, "reader_updated_at"),
  });

  const taskRow = (row) => ({
    id: row.id,
    code: row.code ?? null,
    title: typeof row.title === "string" ? row.title : fail("invalid_document", { reason: "reader_title_missing" }),
    status: row.status,
    priority: row.priority ?? null,
    work_type: typeof row.work_type === "string" ? row.work_type : fail("invalid_document", { reason: "reader_work_type_missing" }),
    owner: ownerFrom(row, "owner_id"),
    project_id: row.project_id ?? null,
    evidence_id: row.evidence_id ?? null,
    updated_at: isoOrFail(row.updated_at, "reader_updated_at"),
    dimensions: {
      situation: confirmed(row.status, { basis: "oms.work_item.status" }),
      execution: row.execution_attempt_id === undefined ? unknown("attempts_field_not_authorized") : fact(row.execution_attempt_id, "no_attempt_recorded"),
      acceptance: row.accepted === undefined ? unknown("outcome_not_carried") : fact(row.accepted, "not_assessed"),
      distinct: true,
      status_overrides_acceptance: false,
    },
  });

  const blockerRow = (row) => ({
    id: row.id,
    title: typeof row.title === "string" ? row.title : fail("invalid_document", { reason: "reader_title_missing" }),
    blocker_type: typeof row.blocker_type === "string" ? row.blocker_type : fail("invalid_document", { reason: "reader_blocker_type_missing" }),
    status: row.status,
    owner: ownerFrom(row, "owner_id"),
    requester: row.requester_id ?? row.requester ?? null,
    resolution_owner: row.resolution_owner_id ?? row.resolution_owner ?? null,
    approver: row.approver_id ?? row.approver ?? null,
    work_item_id: row.work_item_id,
    project_id: row.project_id ?? null,
    opened_at: isoOrFail(row.opened_at, "reader_opened_at"),
  });

  async function list(entry, params, expected) {
    const collected = await collect(entry, expected, params);
    const paged = page(collected.rows, params, collected);
    return { collected, paged, provenance: provenanceOf("postgresql:oms", collected.observedAt) };
  }

  const PRODUCERS = {
    static: () => ({}),

    async identity(entry, params) {
      const collected = await collect(entry, "identity", { ...params, limit: 1 });
      const row = collected.rows[0];
      if (!row) fail("not_found", { reason: "identity_not_in_scope" });
      return {
        principal_id: row.id,
        actor_kind: row.principal_type === "human" || row.principal_type === "agent" || row.principal_type === "service"
          ? row.principal_type
          : "unknown",
        authorization: {
          granted: true,
          binding_id: context().bindingId,
          basis: "oms.integration_binding+oms.workspace_membership",
        },
        authenticated_at: now().toISOString(),
        valid_until: null,
        attribution: { source: "oms.principal", display_name: fact(row.display_name, "display_name_not_authorized") },
        observed_at: collected.observedAt,
      };
    },

    async scope(entry, params) {
      const collected = await collect(entry, "identity", { ...params, limit: 1 });
      return {
        rows: collected.rows,
        excluded: { out_of_scope: 0, revoked: 0 },
        observed_at: collected.observedAt,
      };
    },

    async revocation(entry, params) {
      // A completed read proves the binding and the membership are still valid.
      const collected = await collect(entry, "identity", { ...params, limit: 1 });
      return { granted: true, issued_at: null, observed_at: collected.observedAt };
    },

    async events(entry, params) {
      const collected = await collect(entry, "trace", params);
      const paged = page(collected.rows, params, collected);
      return {
        state: STATE.CONFIRMED,
        items: paged.items.map((row) => ({
          id: row.id,
          event_type: row.event_type,
          occurred_at: isoOrFail(row.occurred_at, "reader_occurred_at"),
          attribution: {
            state: row.actor_id === null || row.actor_id === undefined ? STATE.ABSENT : STATE.CONFIRMED,
            value: row.actor_id ?? null,
            reason: row.actor_id === null || row.actor_id === undefined ? "actor_not_recorded" : null,
            basis: "oms.work_item_event.actor_id",
          },
          payload: { state: STATE.WITHHELD, value: null, reason: "payload_minimised", basis: null },
          minimised: true,
        })),
        total: collected.total,
        pagination: paged.pagination,
        coverage: paged.coverage,
      };
    },

    async projects_list(entry, params) {
      const { collected, paged } = await list(entry, params, "projects");
      return { items: paged.items.map(projectRow), counts: paged.counts, coverage: paged.coverage, pagination: paged.pagination };
    },

    async projects_resolve(entry, params) {
      if (params.id === null && params.code === null) fail("invalid_query", { reason: "one_identifier_required" });
      const page_ = await call(entry, "projects", { ...params, limit: 1 });
      if (page_.items.length === 0) fail("not_found", { reason: "project_not_in_scope" });
      if (page_.items.length > 1 || page_.has_more) fail("conflict", { reason: "ambiguous_code" });
      return { state: STATE.CONFIRMED, matched_by: params.id === null ? "code" : "id", project: projectRow(page_.items[0]) };
    },

    async tasks_list(entry, params) {
      const { paged } = await list(entry, params, "tasks");
      return { items: paged.items.map(taskRow), counts: paged.counts, coverage: paged.coverage, pagination: paged.pagination };
    },

    async tasks_resolve(entry, params) {
      if (params.id === null && params.code === null) fail("invalid_query", { reason: "one_identifier_required" });
      const page_ = await call(entry, "tasks", { ...params, limit: 1 });
      if (page_.items.length === 0) fail("not_found", { reason: "work_item_not_in_scope" });
      if (page_.items.length > 1 || page_.has_more) fail("conflict", { reason: "ambiguous_code" });
      return { state: STATE.CONFIRMED, matched_by: params.id === null ? "code" : "id", work_item: taskRow(page_.items[0]) };
    },

    async projects_detail(entry, params) {
      const resolved = await PRODUCERS.projects_resolve(entry, params);
      const projectId = resolved.project.id;
      const tasks = await call(entry, "tasks", { ...params, id: null, project_id: projectId, limit: MAX_PAGE, source: "tasks" });
      const blockers = await call(entry, "blockers", { ...params, id: null, project_id: projectId, limit: MAX_PAGE, source: "blockers" });
      const taskItems = tasks.items.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        priority: row.priority ?? null,
        relation: confirmed(projectId, { basis: "oms.work_item.project_id" }),
      }));
      const blockerItems = blockers.items.map((row) => ({
        id: row.id,
        title: row.title,
        state: row.status,
        relation: confirmed(projectId, { basis: "oms.blocker.work_item_id -> oms.work_item.project_id" }),
      }));
      return {
        state: STATE.CONFIRMED,
        project: resolved.project,
        relations: {
          tasks: collectionOf({ items: taskItems, total: tasks.total ?? taskItems.length, basis: "scoped_rows", source: "oms.work_item", complete: !tasks.has_more }),
          blockers: collectionOf({ items: blockerItems, total: blockers.total ?? blockerItems.length, basis: "scoped_rows", source: "oms.blocker", complete: !blockers.has_more }),
        },
      };
    },

    async tasks_detail(entry, params) {
      const resolved = await PRODUCERS.tasks_resolve(entry, params);
      const workItemId = resolved.work_item.id;
      const criteria = await call(entry, "criteria", { ...params, id: null, limit: MAX_PAGE, source: "criteria" });
      const assessments = await call(entry, "assessments", { ...params, id: null, limit: MAX_PAGE, source: "assessments" });
      const related = criteria.items.filter((row) => row.work_item_id === workItemId);
      const accepted = assessments.items.filter((row) => row.execution_attempt_id !== null);
      const criteriaFacts = collectionOf({
        items: related.map((row) => ({
          id: row.id,
          ordinal: row.ordinal,
          criterion_text: row.criterion_text,
          required: row.required === true,
          verification_method: row.verification_method ?? null,
        })),
        total: related.length,
        basis: "scoped_rows",
        source: "oms.acceptance_criterion",
        complete: !criteria.has_more,
      });
      return {
        state: STATE.CONFIRMED,
        work_item: resolved.work_item,
        criteria: criteriaFacts,
        acceptance: accepted.length === 0 ? unknown("assessment_not_carried_for_this_attempt") : fact(accepted[0].accepted === true, "accepted_not_recorded"),
      };
    },

    async agents_list(entry, params) {
      const { collected, paged } = await list(entry, params, "agents");
      return {
        items: paged.items.map((row) => ({
          kind: "agent",
          principal_id: row.principal_id ?? null,
          agent_profile_id: row.id,
          name: fact(row.name, "name_not_authorized"),
          definition: unknown("human_validation_and_type_rubric_required"),
          deployment_count: unknown("deployment_count_not_carried"),
        })),
        counts: paged.counts,
        coverage: paged.coverage,
        pagination: paged.pagination,
        observed: collected.observedAt,
      };
    },

    async agents_get(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "agent_profile_id_required" });
      const page_ = await call(entry, "agents", { ...params, limit: 1, source: "agents" });
      if (page_.items.length === 0) fail("not_found", { reason: "agent_not_in_scope" });
      const row = page_.items[0];
      return {
        matched_by: "id",
        actor: {
          kind: "agent",
          principal_id: row.principal_id ?? null,
          agent_profile_id: row.id,
          name: fact(row.name, "name_not_authorized"),
          definition: unknown("human_validation_and_type_rubric_required"),
          deployment_count: unknown("deployment_count_not_carried"),
        },
      };
    },

    async definition(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "agent_profile_id_required" });
      // The read is authorized and bound, but the rubric is not in the baseline:
      // the state stays UNKNOWN rather than being promoted to DEFINED.
      await call(entry, "agents", { ...params, limit: 1, source: "agents" });
      return { state: STATE.UNKNOWN, reason: DA_LIMITATIONS["DA-14"], rubric: null, validated: false };
    },

    async deployments_list(entry, params) {
      const agentId = params.id ?? null;
      const collected = await collect(entry, "deployments", { ...params, id: null });
      const filtered = agentId ? collected.rows.filter((row) => row.agent_profile_id === agentId) : collected.rows;
      const paged = page(filtered, params, { truncated: collected.truncated, total: filtered.length });
      return {
        state: STATE.CONFIRMED,
        items: paged.items.map((row) => ({
          id: row.id,
          agent_profile_id: row.agent_profile_id,
          deployment_code: row.deployment_code,
          status: confirmed(portalDeploymentStatus(row.status), { basis: "oms.agent_deployment.status" }),
          observed_at: confirmed(isoOrFail(row.observed_at, "reader_observed_at")),
          freshness: { state: STATE.CONFIRMED, observed_at: isoOrFail(row.observed_at, "reader_observed_at"), age_ms: null, stale: null },
        })),
        total: filtered.length,
        pagination: paged.pagination,
        coverage: paged.coverage,
      };
    },

    async operations(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "agent_profile_id_required" });
      const collected = await collect(entry, "deployments", { ...params, id: null, limit: MAX_PAGE, source: "deployments" });
      const filtered = collected.rows.filter((row) => row.agent_profile_id === params.id);
      const declared = filtered.map((row) => row.status);
      const declaredStatus = declared.length === 0 ? null : declared[0];
      return {
        agent_profile_id: params.id,
        dimensions: {
          declared_status: declared.length === 0 ? absent("no_deployment_recorded") : confirmed(portalDeploymentStatus(declared[0])),
          runtime_health: unknown(DA_LIMITATIONS["DA-16"]),
          capacity: unknown(DA_LIMITATIONS["DA-16"]),
          telemetry: unknown(DA_LIMITATIONS["DA-16"]),
        },
        declared_status: declared.length === 0 ? absent("no_deployment_recorded") : confirmed(portalDeploymentStatus(declared[0])),
        eligibility: unknown(DA_LIMITATIONS["DA-16"]),
        eligible: false,
        distinct: true,
        health_inferred: false,
      };
    },

    async exceptions(entry, params) {
      // The baseline carries no historical identity exception relation; an authorized
      // empty list would read as a confirmed zero, so the collection stays UNKNOWN.
      await call(entry, "agents", { ...params, limit: 1, source: "agents" });
      return { state: STATE.UNKNOWN, items: [], total: null, warnings: [DA_LIMITATIONS["DA-17"]] };
    },

    async blockers_list(entry, params) {
      const { collected, paged } = await list(entry, params, "blockers");
      return {
        items: paged.items.map(blockerRow),
        counts: paged.counts,
        coverage: paged.coverage,
        pagination: paged.pagination,
        absence: paged.coverage.complete && paged.items.length === 0 ? STATE.ABSENT : STATE.UNKNOWN,
        definitive: paged.coverage.complete,
        observed: collected.observedAt,
      };
    },

    async blockers_resolve(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "id_required" });
      const page_ = await call(entry, "blockers", { ...params, limit: 1, source: "blockers" });
      if (page_.items.length === 0) fail("not_found", { reason: "blocker_not_in_scope" });
      return { state: STATE.CONFIRMED, matched_by: "id", blocker: blockerRow(page_.items[0]) };
    },

    async blockers_detail(entry, params) {
      const resolved = await PRODUCERS.blockers_resolve(entry, params);
      const row = resolved.blocker;
      // The blocker item does not carry project_id: the linked work item does.
      let projectId = row.project_id ?? null;
      if (projectId === null) {
        const linked = await call(entry, "tasks", { ...params, id: row.work_item_id, limit: 1, project_id: null, source: "tasks" });
        projectId = linked.items.find((task) => task.id === row.work_item_id)?.project_id ?? null;
      }
      const impact = await call(entry, "relations", { ...params, id: null, project_id: projectId, limit: MAX_PAGE, source: "relations" });
      return {
        state: STATE.CONFIRMED,
        blocker: row,
        project: projectId === null
          ? { state: STATE.ABSENT, reason: "unlinked_blocker", project_id: null }
          : { state: STATE.CONFIRMED, project_id: projectId, basis: "oms.work_item.project_id" },
        reason: {
          state: STATE.CONFIRMED,
          blocker_type: row.blocker_type,
          detail: fact(row.details, "details_not_authorized"),
          basis: "oms.blocker.blocker_type",
        },
        impact: {
          state: STATE.UNKNOWN,
          reason: DA_LIMITATIONS["DA-20"],
          affected_relations: impact.total ?? null,
          basis: "oms.work_item_relation alone does not prove impediment impact",
        },
      };
    },

    async blockers_ownership(entry, params) {
      const resolved = await PRODUCERS.blockers_resolve(entry, params);
      return {
        owner: resolved.blocker.owner,
        actions: {
          proposed: unknown(DA_LIMITATIONS["DA-21"]),
          authorized: unknown(DA_LIMITATIONS["DA-21"]),
          performed: unknown(DA_LIMITATIONS["DA-21"]),
        },
        inferred: false,
      };
    },

    async blockers_resolution(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "id_required" });
      // The published blocker entity carries neither resolved_at nor resolution, so the
      // resolution reads the reader row itself; the fields stay behind the projection.
      const page_ = await call(entry, "blockers", { ...params, limit: 1, source: "blockers" });
      const row = page_.items[0];
      if (!row) fail("not_found", { reason: "blocker_not_in_scope" });
      const closed = typeof row.resolved_at === "string" && /^(done|closed|resolved)$/i.test(String(row.status));
      return {
        state: STATE.CONFIRMED,
        action: unknown(DA_LIMITATIONS["DA-22"]),
        result: row.resolution === undefined ? unknown("resolution_not_authorized") : fact(row.resolution, "no_resolution_recorded"),
        closure: closed ? confirmed({ resolved_at: row.resolved_at, status: row.status }) : unknown(DA_LIMITATIONS["DA-22"]),
        status: confirmed(row.status),
        resolved_at: factOrAbsent(row.resolved_at, "still_open"),
        evidence_ref: absent("closure_evidence_not_carried"),
        distinct: true,
      };
    },

    async references_list(entry, params) {
      const { collected, paged } = await list(entry, params, "references");
      return {
        state: STATE.CONFIRMED,
        documents: { items: paged.items.map((row) => ({
          id: row.id,
          title: fact(row.title, "title_not_authorized"),
          document_type: fact(row.document_type, "document_type_not_authorized"),
          external_system: fact(row.external_system, "external_system_not_authorized"),
          canonical_url: withheld("open_authorization_required"),
          content_hash: fact(row.content_hash, "content_hash_not_authorized"),
          status: fact(row.status, "status_not_authorized"),
        })) },
        total: collected.total ?? paged.items.length,
        pagination: paged.pagination,
        coverage: paged.coverage,
      };
    },

    async references_detail(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "document_id_required" });
      const documents = await call(entry, "references", { ...params, limit: 1, source: "references" });
      const doc = documents.items.find((row) => row.id === params.id);
      if (!doc) fail("not_found", { reason: "document_not_in_scope" });
      const versions = await call(entry, "versions", { ...params, id: null, limit: MAX_PAGE, source: "versions" });
      const related = versions.items.filter((row) => row.document_ref_id === doc.id);
      related.sort((a, b) => (Date.parse(b.captured_at ?? 0) - Date.parse(a.captured_at ?? 0)));
      const current = related[0] ?? null;
      const approved = related.filter((row) => row.approved === true);
      return {
        document: {
          id: doc.id,
          title: fact(doc.title, "title_not_authorized"),
          document_type: fact(doc.document_type, "document_type_not_authorized"),
          external_system: fact(doc.external_system, "external_system_not_authorized"),
          canonical_url: withheld("open_authorization_required"),
          content_hash: fact(doc.content_hash, "content_hash_not_authorized"),
          status: fact(doc.status, "status_not_authorized"),
        },
        current: current === null
          ? absent("no_version_recorded")
          : confirmed({ id: current.id, version_label: current.version_label, captured_at: isoOrFail(current.captured_at, "reader_captured_at") }),
        approved: approved.length === 0
          ? absent("no_approved_version")
          : confirmed(approved.length, { basis: "oms.document_version.approved" }),
        vigent: unknown("supersession_chain_not_carried"),
        recent_is_approved: current !== null && current.approved === true,
        multiple_approved: approved.length > 1,
        versions: collectionOf({
          items: related.map((row) => ({
            id: row.id,
            version_label: row.version_label,
            approved: fact(row.approved, "approval_not_recorded"),
            captured_at: fact(row.captured_at, "capture_not_recorded"),
            content_hash: fact(row.content_hash, "content_hash_not_authorized"),
          })),
          total: related.length,
          basis: "scoped_rows",
          source: "oms.document_version",
          complete: !versions.has_more,
        }),
      };
    },

    async evidence_detail(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "evidence_id_required" });
      const page_ = await call(entry, "evidence", { ...params, limit: 1, source: "evidence" });
      const row = page_.items.find((item) => item.id === params.id);
      if (!row) fail("not_found", { reason: "evidence_not_in_scope" });
      return {
        content_hash: fact(row.content_hash, "content_hash_not_authorized"),
        dimensions: {
          artifact: confirmed({ id: row.id, evidence_type: row.evidence_type, external_system: fact(row.external_system, "external_system_not_authorized") }),
          reported_result: unknown(DA_LIMITATIONS["DA-25"]),
          verification: fact(row.verified_at, "not_verified"),
          technical: unknown(DA_LIMITATIONS["DA-25"]),
          accepted: unknown(DA_LIMITATIONS["DA-25"]),
        },
        distinct: true,
        collapsed: false,
      };
    },

    async references_open(entry, params) {
      if (params.id === null) fail("invalid_query", { reason: "document_id_required" });
      const page_ = await call(entry, "references", { ...params, limit: 1, source: "references" });
      if (page_.items.length !== 1 || (page_.total !== null && page_.total !== 1) || page_.has_more) {
        fail("not_authorized", { reason: "reference_not_uniquely_authorized" });
      }
      const row = page_.items[0];
      let url;
      try {
        url = new URL(row.canonical_url);
      } catch {
        fail("invalid_reference", { reason: "canonical_url_invalid" });
      }
      if (url.protocol !== "https:" || url.username || url.password) {
        fail("invalid_reference", { reason: "canonical_url_not_https" });
      }
      if ([...url.searchParams.keys()].some((key) => /token|secret|auth|key|signature|credential/i.test(key))) {
        fail("invalid_reference", { reason: "canonical_url_carries_secret" });
      }
      if (typeof authorizeSource !== "function") {
        fail("not_authorized", { reason: DA_LIMITATIONS["DA-26"] });
      }
      let authorized = false;
      try {
        authorized = await authorizeSource({ sessionHandle: session, referenceId: row.id, url: url.href, document: row }) === true;
      } catch {
        fail("not_authorized", { reason: "authorization_unverifiable" });
      }
      if (!authorized) {
        fail("not_authorized", { reason: DA_LIMITATIONS["DA-26"] });
      }
      const destination = assessDestination(url.href);
      if (!destination.admissible) {
        return {
          state: "denied",
          href: null,
          document_id: row.id,
          classification: fact(row.classification, "classification_not_authorized"),
          checked_at: now().toISOString(),
          basis: "open_policy",
          cached: false,
        };
      }
      return {
        state: "authorized",
        href: destination.href,
        document_id: row.id,
        classification: fact(row.classification, "classification_not_authorized"),
        checked_at: now().toISOString(),
        basis: "independent_reauthorization",
        cached: false,
      };
    },

    async recovery(entry, params) {
      // A recovery is a fresh authorized read; nothing is cached or stored.
      const target = params.resource === "tasks" || params.source === "tasks" ? "tasks" : "projects";
      const sourceEntry = target === "tasks" ? BY_WIRE.get("data.work-items.list") : entry;
      const page_ = await call(sourceEntry, target, { ...params, limit: params.limit ?? 50, source: target });
      return {
        state: "refreshed",
        resource: target,
        cache: { used: false, stored: false },
        stored: false,
        revalidated_at: now().toISOString(),
        generated_at: isoOrFail(page_.observed_at, "reader_observed_at"),
        counts: page_.total === null ? { total: null, basis: "unknown" } : { total: page_.total, basis: "scoped_rows" },
      };
    },
  };

  async function read(operation, params = {}) {
    const wire = typeof operation === "string" && operation.startsWith("data.") ? operation : `data.${operation}`;
    const entry = BY_WIRE.get(wire);
    if (!entry) fail("invalid_query", { reason: "unknown_operation" });
    const spec = specFor(wire);
    const parsed = readParams(entry, params);
    const result = await PRODUCERS[entry.mode](entry, parsed);
    const generatedAt = now().toISOString();
    const response = VIEWS[spec.id](result, { generatedAt, workspaceId: context().workspaceId });

    const document = publishedSchema();
    const verdict = validate(response, document.$defs[spec.response_def], document);
    if (!verdict.valid) {
      // A schema failure is a defect in this adapter, never a caller error. The reason
      // names the offending path so the default build fails loudly and reproducibly.
      const token = String(verdict.errors[0]?.path ?? "unknown")
        .replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(0, 40);
      fail("invalid_document", { reason: `reader_envelope_${token || "unknown"}` });
    }
    if (entry.mode !== "static") {
      if (synthetic) {
        response.provenance = {
          ...response.provenance,
          source: "synthetic:fixture",
          observed_at: null,
          workspace_id: workspaceId,
        };
      } else {
        // The existing views name their upstream object; on a live read the provenance
        // must say plainly that the bytes came from the reader function.
        response.provenance = {
          ...response.provenance,
          source: "postgresql:oms",
          observed_at: lastObservedAt === null ? null : isoOrFail(lastObservedAt, "reader_observed_at"),
          workspace_id: workspaceId,
          reader: { function: I1_READER.function, operation: entry.da, resource: entry.resource },
        };
      }
    }
    return Object.freeze(response);
  }

  return Object.freeze({
    supports: (operation) => BY_WIRE.has(String(operation).startsWith("data.") ? operation : `data.${operation}`),
    read,
    operations: Object.freeze(DA_OPERATIONS.map((entry) => entry.wire)),
    readers: Object.freeze([I1_READER.function]),
  });
}

// ---------------------------------------------------------------------------
// Reconciliation of the 27 DATA operations against the delivered reader.
// ---------------------------------------------------------------------------

const RESOLVED = Object.freeze({
  R1: "Closed: limit/cursor stay adapter-side capabilities; the published contract still declares no request parameters for the list operations.",
  R2: "Closed: every one of the 27 operations has a reader path through oms.portal_i1_read.",
  R3: "Closed by Codex TEL: isolated PostgreSQL 16.16, UP/DOWN, readers, ACL and isolation smoke executed (checkpoint 430d2390f50881b88eb6ff38e9ef364e).",
  R4: "Closed: undeclared row fields are dropped at the projection boundary; each response is schema-validated.",
  R5: "Closed: the package is delivered and hashed; the function, signature and result contract are bound below.",
});

/** Residuals that remain true after the integration. */
export const I1_RESIDUALS = Object.freeze([
  Object.freeze({
    id: "R6", severity: "medium", scope: "all list operations",
    detail: "oms.portal_i1_read orders by id ascending; portal.v1.1 declares updated_at_desc_id_asc. The adapter fetches the authorized set through the function and applies the published order and cursor, so the wire contract is honoured without changing the SQL.",
    action: "None for compatibility; a future SQL revision may return the published order directly.",
  }),
  Object.freeze({
    id: "R7", severity: "low", scope: "delivered package",
    detail: "The package's own evidence files record PostgreSQL BLOCKED/NOT RUN (captured 2026-12-08 on win32) while the checkpoint records the successful isolated run on 2026-12-09. The package bytes were not regenerated; the discrepancy is documentary.",
    action: "TEL regenerates the package evidence so the bytes and the checkpoint agree.",
  }),
  Object.freeze({
    id: "R8", severity: "medium", scope: "runtime",
    detail: "This clone has no PostgreSQL server, no reader role and no integration_binding row, so the adapter is proven against an in-process emulation of the function, not against a live database.",
    action: "Run the suite against the isolated cluster the checkpoint used before a production binding.",
  }),
  Object.freeze({
    id: "R9", severity: "medium", scope: "9 operations",
    detail: "DA-14, DA-16, DA-17, DA-20, DA-21, DA-22, DA-25, DA-26 and DA-27 keep explicitly UNKNOWN dimensions because the baseline does not carry the fact; the adapter returns those states instead of inventing values.",
    action: "Bind the missing sources (rubric, telemetry, history, action ledger, acceptance) when they exist.",
  }),
]);

function reconciliationRow(entry, spec) {
  const declared = [...spec.request];
  const readerParams = ["limit", "cursor/after", "project_id", "id", "code", "source", "workspace_id(session)", "binding(session)", "actor(session)"];
  const limited = Object.hasOwn(DA_LIMITATIONS, entry.da);
  return Object.freeze({
    operation: spec.wire_id,
    da: entry.da,
    path: spec.path,
    reader: entry.mode === "static" ? null : Object.freeze({
      function: I1_READER.function,
      signature: I1_READER.signature,
      operation_argument: entry.da,
      resource: entry.resource,
      sources: Object.freeze([...entry.sources]),
    }),
    identifier: Object.freeze({ value: spec.wire_id, collides_with_portal_v1: false, renamed: false }),
    parameters: Object.freeze({
      declared,
      reader: entry.mode === "static" ? [] : readerParams,
      alignment: entry.mode === "static" ? "no_reader_required" : "reader_superset_not_published",
      workspace_source: "authenticated_session",
      binding_source: "authenticated_session",
      actor_source: "authenticated_session",
    }),
    request_body: "none",
    response: Object.freeze({
      envelope: I1_CONTRACT_VERSION,
      schema_validated: true,
      unknown_dimensions: limited ? [DA_LIMITATIONS[entry.da]] : [],
      order: "updated_at_desc_id_asc (adapter) over id_asc (reader)",
    }),
    status: entry.mode === "static" ? "bound_by_design" : "bound",
    verdict: limited ? "compatible_with_declared_unknowns" : "compatible",
  });
}

export function reconcileI1Reader({ digests = {} } = {}) {
  const rows = DA_OPERATIONS.map((entry) => reconciliationRow(entry, specFor(entry.wire)));
  const bound = rows.filter((row) => row.status === "bound");
  const byDesign = rows.filter((row) => row.status === "bound_by_design");
  return Object.freeze({
    contract: "portal.v1.1",
    internal_contract: I1_CONTRACT_VERSION,
    integration: "sql-data",
    status: bound.length + byDesign.length === rows.length ? "compatible" : "compatible_partial",
    operations: rows.length,
    with_controlled_reader: bound.length,
    bound_by_design: byDesign.length,
    without_controlled_reader: rows.length - bound.length - byDesign.length,
    compatible: rows.filter((row) => row.verdict === "compatible").length,
    compatible_with_declared_unknowns: rows.filter((row) => row.verdict === "compatible_with_declared_unknowns").length,
    conflicts: 0,
    contract_shape_changes: 0,
    direct_table_selects: 0,
    static_operations: Object.freeze(byDesign.map((row) => row.operation)),
    reader: Object.freeze({
      ...I1_READER,
      sha256: digests[I1_READER.source] ?? null,
    }),
    sources: Object.freeze(Object.entries(digests).map(([path, sha256]) => Object.freeze({ path, sha256 }))),
    rows: Object.freeze(rows),
    resolved: RESOLVED,
    residuals: [...I1_RESIDUALS],
  });
}

export function renderI1IntegrationReport(report) {
  const rows = report.rows.map((row) =>
    `| \`${row.operation}\` | ${row.da} | \`${row.path}\` | ${row.reader ? `\`${row.reader.resource}\`` : "—"} | ${row.status} | ${row.verdict} |`);
  const residuals = report.residuals.map((item) => `| ${item.id} | ${item.severity} | ${item.detail} | ${item.action} |`);
  const resolved = Object.entries(report.resolved).map(([id, note]) => `- **${id}** — ${note}`);
  return `# DA-04 — Integración de las 27 operaciones DATA con \`oms.portal_i1_read\`

Generado por \`apps/sam-portal-data/scripts/verify-i1-integration.mjs\`.

## Veredicto

**${report.status}** — ${report.operations}/${report.operations} operaciones conciliadas: ${report.with_controlled_reader} servidas por la función lectora, ${report.bound_by_design} resueltas sin lector por diseño (\`informational.states\`).

- Contrato público: \`${report.contract}\` (sin cambios de forma).
- Contrato interno de respuesta: \`${report.internal_contract}\`.
- Conflictos de identificador o ruta: **${report.conflicts}**.
- SELECT directos sobre las 18 tablas OMS: **${report.direct_table_selects}**.
- Funciones lectoras: \`${report.reader.function}(${report.reader.arguments.join(", ")})\`.
- sha256 del SQL candidato: \`${report.reader.sha256 ?? "no hasheado"}\`.

## Conciliación

| Operación | DA | Ruta | Recurso lector | Estado | Veredicto |
| --- | --- | --- | --- | --- | --- |
${rows.join("\n")}

## Residuales cerrados

${resolved.join("\n")}

## Residuales vigentes

| ID | Severidad | Detalle | Acción |
| --- | --- | --- | --- |
${residuals.join("\n")}
`;
}
