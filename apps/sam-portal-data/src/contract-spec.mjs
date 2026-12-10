// Declarative specification of the DATA contract (19 surfaces, 27 operations).
//
// `scripts/build-contract.mjs` renders this spec into the published JSON artifacts:
//   contract/v1/portal-data.v1.json   JSON Schema 2020-12 for every response
//   contract/v1/operations.v1.json    operations, request parameters, errors, authority
//
// The rendered files are the authority for consumers; this module is their source.
// Nothing here restates an approved acceptance criterion: it declares the wire shape
// that the DATA layer can actually produce from the pinned contract and OMS baseline.

import { STORY_COUNT, AC_TOTAL } from "./registry.mjs";

export const CONTRACT_ID = "urn:sam:portal:data:1";
export const CONTRACT_VERSION = "portal-data.v1";
export const PORTAL_PIN = Object.freeze({
  contract: "portal.v1",
  commit: "d5492fdef2ab563595fcfac0aea4eefdb22486c0",
  schema_sha256: "00ab8d0a7311becc9df20a207d11b7fa20ef50778d08d7923c6060760861a9ea",
});
export const OMS_BASELINE = Object.freeze({
  commit: "27b364be",
  schema: "reference/oms/baseline_schema.sql",
  sha256: "b1d593441bab3e30b5b8197bee5268fb51a0ae042c3a7ffe43d23adcabacddec",
});

/** The five informational states. A missing value is never 0, "" or false. */
export const FACT_STATES = Object.freeze(["confirmed", "absent", "unknown", "unavailable", "withheld"]);
export const OWNER_STATES = Object.freeze([
  "confirmed_named", "confirmed_unnamed", "absence_confirmed", "unknown", "unavailable",
]);
export const COVERAGE_STATES = Object.freeze(["complete", "partial", "unknown", "unavailable"]);
export const ERROR_CODES = Object.freeze([
  "invalid_query", "invalid_document", "identity_unverifiable", "not_authorized", "revoked",
  "unavailable", "not_found", "conflict", "invalid_reference",
]);

// ---------------------------------------------------------------------------
// Surfaces. Nineteen, as identified by Backend. Operations are 27 so each DATA
// story has one callable capability; owner and coverage are cross-cutting schemas.
// ---------------------------------------------------------------------------
export const SURFACES = Object.freeze([
  {
    id: "identity", title: "Identidad y principal efectivo", stories: ["DA-01"],
    authority: "server_verifier", availability: "code_ready_binding_pending",
    oms: [], note: "The effective principal is verified by an injected authority; a declaration never authenticates.",
  },
  {
    id: "authorization", title: "Autorización, ámbito y revocación", stories: ["DA-02", "DA-03"],
    authority: "server_derived_membership", availability: "code_ready_binding_pending",
    oms: ["oms.workspace_membership"], note: "Scope is applied before counts, ordering, pagination and aggregates; revocation is checked per read.",
  },
  {
    id: "traceability", title: "Trazabilidad", stories: ["DA-05"],
    authority: "server_derived_membership", availability: "code_ready_binding_pending",
    oms: ["oms.work_item_event", "oms.principal"], note: "Attribution comes from the recorded actor; payloads are minimised.",
  },
  {
    id: "directory-catalog", title: "Directorio de agentes e identidades", stories: ["DA-12", "DA-13"],
    authority: "server_derived_membership", availability: "code_ready_binding_pending",
    oms: ["oms.principal", "oms.agent_profile"], note: "A display name never identifies; logical identity and principal stay separate.",
  },
  {
    id: "directory-definition", title: "Definición de agentes", stories: ["DA-14"],
    authority: "accredited_rubric", availability: "blocked_missing_rubric",
    oms: ["oms.agent_profile", "oms.agent_capability"], note: "Without an accredited rubric and evidence the state is unknown, never DEFINED.",
  },
  {
    id: "directory-deployments", title: "Deployments y situación operacional", stories: ["DA-15", "DA-16"],
    authority: "server_derived_membership", availability: "code_ready_binding_pending",
    oms: ["oms.agent_deployment", "oms.runtime_instance"], note: "Deployment status is not runtime health; freshness is reported without an invented threshold.",
  },
  {
    id: "directory-exceptions", title: "Excepciones e histórico", stories: ["DA-17"],
    authority: "server_derived_membership", availability: "code_ready_binding_pending",
    oms: ["oms.agent_profile", "oms.agent_deployment"], note: "Conflicts never select a surviving identity.",
  },
  {
    id: "projects", title: "Proyectos: listado, resolución y detalle", stories: ["DA-06", "DA-07", "DA-09"],
    authority: "portal.v1", availability: "snapshot_available",
    oms: ["oms.project"], note: "Resolution is by id or exact code; a name never resolves.",
  },
  {
    id: "work-items", title: "Compromisos: listado, resolución y detalle", stories: ["DA-08", "DA-10", "DA-11"],
    authority: "portal.v1", availability: "snapshot_available",
    oms: ["oms.work_item"], note: "Situation, execution and acceptance are independent dimensions.",
  },
  {
    id: "blockers", title: "Impedimentos: listado, resolución, motivo e impacto", stories: ["DA-18", "DA-19", "DA-20"],
    authority: "oms_baseline", availability: "code_ready_binding_pending",
    oms: ["oms.blocker", "oms.work_item", "oms.work_item_relation"], note: "Scope comes from the linked work item; an unlinked blocker is reported, not guessed.",
  },
  {
    id: "blocker-ownership", title: "Propietario y acciones del impedimento", stories: ["DA-21"],
    authority: "oms_baseline", availability: "code_ready_binding_pending",
    oms: ["oms.blocker", "oms.approval_request", "oms.approval_decision", "oms.audit_event"],
    note: "Owner, proposed, authorized and executed actions are separate facts.",
  },
  {
    id: "blocker-resolution", title: "Estado y resolución del impedimento", stories: ["DA-22"],
    authority: "oms_baseline", availability: "code_ready_binding_pending",
    oms: ["oms.blocker"], note: "Action, result and closure are never collapsed; closure needs resolved_at plus a closed status.",
  },
  {
    id: "references", title: "Referencias: pertinencia, procedencia y vigencia", stories: ["DA-23", "DA-24"],
    authority: "oms_baseline", availability: "code_ready_binding_pending",
    oms: ["oms.document_ref", "oms.document_version", "oms.evidence_ref"],
    note: "The baseline has no document-to-work-item relation: that link is unknown, not guessed.",
  },
  {
    id: "evidence", title: "Evidencia y valor probatorio", stories: ["DA-25"],
    authority: "oms_baseline", availability: "code_ready_binding_pending",
    oms: ["oms.evidence_ref", "oms.outcome_assessment"], note: "Artifact, reported result, verification and acceptance stay separate.",
  },
  {
    id: "source-access", title: "Apertura autorizada de fuentes originales", stories: ["DA-26"],
    authority: "open_policy", availability: "blocked_missing_policy",
    oms: ["oms.document_ref"], note: "Opening reauthorizes now; a prior grant is never reused and the URL must be https.",
  },
  {
    id: "recovery", title: "Recuperación de consultas", stories: ["DA-27"],
    authority: "server_derived_membership", availability: "code_ready_binding_pending",
    oms: [], note: "A recovery is a fresh authorized read: identity and scope are revalidated and nothing is cached.",
  },
  {
    id: "informational", title: "Estados informativos transversales", stories: ["DA-04"],
    authority: "server_derived", availability: "code_ready",
    oms: [], note: "confirmed, absent, unknown, unavailable and withheld are distinct; a zero is only confirmed under complete coverage.",
  },
  {
    id: "owner", title: "Propietario explícito (DEF-01)", stories: ["DA-06", "DA-08", "DA-21"],
    authority: "server_derived", availability: "code_ready",
    oms: ["oms.project", "oms.work_item", "oms.blocker"], note: "Five owner states; an executor is never an owner and a null label never proves absence.",
  },
  {
    id: "coverage", title: "Cobertura por colección (DEF-02)", stories: ["DA-18", "DA-09"],
    authority: "server_derived", availability: "code_ready",
    oms: [], note: "Coverage is per collection; a definitive total is impossible unless the collection is complete.",
  },
]);

// Operation ids are namespaced `data.*`: portal.v1 already declares `projects.list` and
// `tasks.list`, and a consumer must never confuse the two. `id` stays the internal key.
const op = (id, surface, { method = "GET", path, request = [], dataRequired = [], items = null, errors = ERROR_CODES } = {}) => ({
  id, wire_id: `data.${id}`, surface, kind: "read", method, path, request, data_required: dataRequired, items, errors,
  availability: SURFACES.find((surface_) => surface_.id === surface).availability,
  authority: SURFACES.find((surface_) => surface_.id === surface).authority,
});

export const OPERATIONS = Object.freeze([
  op("identity.principal", "identity", { path: "/v1/principal", dataRequired: ["principal_id", "actor_kind", "authorization"] }),
  op("authorization.scope", "authorization", { path: "/v1/authorization/scope", request: ["workspace_id"], dataRequired: ["granted", "allowed", "excluded"] }),
  op("authorization.revocation", "authorization", { path: "/v1/authorization/revocations/check", request: ["workspace_id", "resource_type", "resource_id"], dataRequired: ["granted"] }),
  op("informational.states", "informational", { path: "/v1/informational/states", dataRequired: ["vocabulary", "examples"] }),
  op("traceability.events", "traceability", { path: "/v1/traceability/events", request: ["work_item_id", "project_id"], items: "event" }),
  op("directory.actors.list", "directory-catalog", { path: "/v1/directory/actors", items: "actor" }),
  op("directory.actors.get", "directory-catalog", { path: "/v1/directory/actors/{id}", request: ["principal_id", "agent_profile_id"], dataRequired: ["matched_by", "actor"] }),
  op("directory.definition.get", "directory-definition", { path: "/v1/directory/actors/{agent_profile_id}/definition", dataRequired: ["definition"] }),
  op("directory.deployments.list", "directory-deployments", { path: "/v1/directory/actors/{agent_profile_id}/deployments", items: "deployment" }),
  op("directory.operations.get", "directory-deployments", { path: "/v1/directory/actors/{agent_profile_id}/operations", dataRequired: ["dimensions"] }),
  op("directory.exceptions.list", "directory-exceptions", { path: "/v1/directory/exceptions", items: "exception" }),
  op("projects.list", "projects", { path: "/v1/projects", items: "project" }),
  op("projects.resolve", "projects", { path: "/v1/projects/resolve", request: ["id", "code"], dataRequired: ["matched_by", "project"] }),
  op("projects.detail", "projects", { path: "/v1/projects/{project_id}", dataRequired: ["project", "relations"] }),
  op("work-items.list", "work-items", { path: "/v1/work-items", items: "workItem" }),
  op("work-items.resolve", "work-items", { path: "/v1/work-items/resolve", request: ["id", "code"], dataRequired: ["matched_by", "work_item"] }),
  op("work-items.detail", "work-items", { path: "/v1/work-items/{work_item_id}", dataRequired: ["work_item", "dimensions"] }),
  op("blockers.list", "blockers", { path: "/v1/blockers", items: "blocker" }),
  op("blockers.resolve", "blockers", { path: "/v1/blockers/resolve", request: ["id", "work_item_id"], dataRequired: ["matched_by", "blocker"] }),
  op("blockers.detail", "blockers", { path: "/v1/blockers/{blocker_id}", dataRequired: ["blocker", "reason", "impact"] }),
  op("blockers.ownership", "blocker-ownership", { path: "/v1/blockers/{blocker_id}/ownership", dataRequired: ["owner", "actions"] }),
  op("blockers.resolution", "blocker-resolution", { path: "/v1/blockers/{blocker_id}/resolution", dataRequired: ["action", "result", "closure"] }),
  op("references.list", "references", { path: "/v1/references", request: ["work_item_id", "project_id"], items: "reference" }),
  op("references.detail", "references", { path: "/v1/references/{document_id}", dataRequired: ["document", "current", "approved", "vigent"] }),
  op("evidence.detail", "evidence", { path: "/v1/evidence/{evidence_id}", dataRequired: ["dimensions"] }),
  op("references.open", "source-access", { path: "/v1/references/{document_id}/open", dataRequired: ["state", "href", "cached"] }),
  op("recovery.read", "recovery", { method: "POST", path: "/v1/recovery/read", request: ["resource", "workspace_id"], dataRequired: ["state", "resource", "cache", "stored"] }),
]);

export const OPERATION_COUNT = OPERATIONS.length;

// ---------------------------------------------------------------------------
// Schema building blocks.
// ---------------------------------------------------------------------------
const REF = (name) => ({ $ref: `#/$defs/${name}` });

const ENTITIES = {
  project: {
    id: REF("uuid"), code: { type: "string", minLength: 1 }, name: { type: "string", minLength: 1 },
    status: { type: "string", minLength: 1 }, priority: { type: ["string", "null"] },
    owner: REF("owner"), updated_at: REF("dateTime"),
  },
  workItem: {
    id: REF("uuid"), code: { type: ["string", "null"] }, title: { type: "string", minLength: 1 },
    status: { type: "string", minLength: 1 }, priority: { type: ["string", "null"] },
    work_type: { type: "string", minLength: 1 }, owner: REF("owner"),
    project_id: { type: ["string", "null"] }, evidence_id: { type: ["string", "null"] }, updated_at: REF("dateTime"),
  },
  blocker: {
    id: REF("uuid"), title: { type: "string", minLength: 1 }, blocker_type: { type: "string", minLength: 1 },
    status: { type: "string", minLength: 1 }, owner: REF("owner"),
    requester: { type: ["string", "null"] }, resolution_owner: { type: ["string", "null"] }, approver: { type: ["string", "null"] },
    work_item_id: REF("uuid"), project_id: { type: ["string", "null"] }, opened_at: REF("dateTime"),
  },
  actor: {
    kind: { enum: ["human", "agent", "service", "unknown"] }, principal_id: { type: ["string", "null"] },
    agent_profile_id: { type: ["string", "null"] }, name: REF("fact"), definition: REF("fact"),
    deployment_count: REF("fact"),
  },
  deployment: {
    id: REF("uuid"), agent_profile_id: REF("uuid"), deployment_code: { type: "string", minLength: 1 },
    status: REF("fact"), observed_at: REF("fact"), freshness: { type: "object" },
  },
  exception: {
    id: { type: "string", minLength: 1 }, kind: { type: "string", minLength: 1 },
    subject_type: { type: "string", minLength: 1 }, subject_id: { type: ["string", "null"] },
    detail: { type: ["string", "null"] }, survivor: { const: null }, merged: { const: false },
  },
  event: {
    id: REF("uuid"), event_type: { type: "string", minLength: 1 }, occurred_at: REF("dateTime"),
    attribution: REF("fact"), payload: REF("fact"), minimised: { const: true },
  },
  reference: {
    id: REF("uuid"), title: REF("fact"), document_type: REF("fact"), external_system: REF("fact"),
    canonical_url: REF("fact"), content_hash: REF("fact"), status: REF("fact"),
  },
  version: {
    id: REF("uuid"), version_label: { type: "string", minLength: 1 }, approved: REF("fact"),
    captured_at: REF("fact"), content_hash: REF("fact"),
  },
  evidence: {
    id: REF("uuid"), evidence_type: { type: "string", minLength: 1 }, relation: REF("fact"),
  },
};

const REQUIRED_ENTITY = (name) => Object.keys(ENTITIES[name]);

function entitySchema(name) {
  return {
    type: "object",
    additionalProperties: false,
    required: REQUIRED_ENTITY(name),
    properties: ENTITIES[name],
  };
}

const ENVELOPE_REQUIRED = [
  "contract_version", "operation", "resource", "state", "generated_at", "authority", "provenance", "warnings",
];

export function buildSchema() {
  const defs = {
    uuid: { type: "string", format: "uuid" },
    dateTime: { type: "string", format: "date-time" },
    fact: {
      type: "object",
      additionalProperties: false,
      required: ["state", "value", "reason", "basis"],
      properties: {
        state: { enum: [...FACT_STATES] },
        value: true,
        reason: { type: ["string", "null"] },
        basis: { type: ["string", "null"] },
      },
    },
    // DEF-01: five explicit states with mutually exclusive evidence.
    owner: {
      type: "object",
      additionalProperties: false,
      required: ["state", "ref", "label", "label_authorized", "evidence_ref", "identity_proven", "executor_used_as_owner"],
      properties: {
        state: { enum: [...OWNER_STATES] },
        ref: { type: ["string", "null"] },
        label: { type: ["string", "null"] },
        label_authorized: { type: ["boolean", "null"] },
        evidence_ref: { type: ["string", "null"] },
        identity_proven: { type: "boolean" },
        executor_used_as_owner: { const: false },
      },
      oneOf: [
        {
          properties: {
            state: { const: "confirmed_named" }, label: { type: "string", minLength: 1 },
            label_authorized: { const: true }, ref: { type: ["string", "null"] },
          },
        },
        {
          properties: {
            state: { const: "confirmed_unnamed" }, label: { const: null }, ref: { type: "string" },
          },
        },
        {
          properties: {
            state: { const: "absence_confirmed" }, evidence_ref: { type: "string", minLength: 1 },
            ref: { const: null }, label: { const: null },
          },
        },
        { properties: { state: { const: "unknown" }, ref: { const: null }, label: { const: null } } },
        { properties: { state: { const: "unavailable" }, ref: { const: null }, label: { const: null } } },
      ],
    },
    counts: {
      type: "object",
      additionalProperties: false,
      required: ["total", "basis"],
      properties: {
        total: { type: ["integer", "null"], minimum: 0 },
        basis: { enum: ["scoped_rows", "accredited_total", "unknown", "unavailable"] },
      },
    },
    coverage: {
      type: "object",
      additionalProperties: true,
      required: ["coverage"],
      properties: {
        coverage: { enum: [...COVERAGE_STATES] },
        complete: { type: "boolean" },
        partial: { type: "boolean" },
        total: { type: ["integer", "null"] },
      },
    },
    pagination: {
      type: "object",
      additionalProperties: false,
      required: ["limit", "returned", "has_more", "next_cursor", "order"],
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200 },
        returned: { type: "integer", minimum: 0 },
        has_more: { type: "boolean" },
        next_cursor: { type: ["string", "null"] },
        order: { const: "updated_at_desc_id_asc" },
      },
    },
    provenance: {
      type: "object",
      additionalProperties: true,
      required: ["source"],
      properties: {
        source: { type: "string", minLength: 1 },
        observed_at: { type: ["string", "null"] },
        workspace_id: { type: ["string", "null"] },
      },
    },
    error: {
      type: "object",
      additionalProperties: false,
      required: ["code", "reason", "message"],
      properties: {
        code: { enum: [...ERROR_CODES] },
        reason: { type: ["string", "null"], pattern: "^[a-z0-9_-]{1,64}$" },
        message: { type: "string", minLength: 1 },
      },
    },
  };

  for (const name of Object.keys(ENTITIES)) defs[name] = entitySchema(name);

  for (const operation of OPERATIONS) {
    const properties = {
      contract_version: { const: CONTRACT_VERSION },
      operation: { const: operation.wire_id },
      resource: { type: "string", minLength: 1 },
      state: { enum: [...FACT_STATES, "authorized", "denied", "granted", "refreshed", "unchanged", "revoked", "scope_changed"] },
      generated_at: REF("dateTime"),
      authority: { type: "string", minLength: 1 },
      provenance: REF("provenance"),
      warnings: { type: "array", items: { type: "string" } },
      items: { type: "array" },
      data: { type: "object" },
      counts: REF("counts"),
      coverage: REF("coverage"),
      pagination: REF("pagination"),
    };
    if (operation.items) properties.items = { type: "array", items: REF(operation.items) };
    if (operation.data_required.length > 0) properties.data = { type: "object", required: [...operation.data_required] };

    const key = `response_${operation.wire_id.replace(/[^a-z0-9]+/gi, "_")}`;
    defs[key] = {
      type: "object",
      additionalProperties: false,
      required: [...ENVELOPE_REQUIRED],
      properties,
    };
    operation.response_def = key;
  }

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: CONTRACT_ID,
    title: "SAM portal DATA contract v1",
    description: "Wire contract for the 27 DATA capabilities of I1. Additive to portal.v1; it does not amend the pinned contract.",
    "x-sam": {
      contract_version: CONTRACT_VERSION,
      status: "PROPOSED — requires TEL ratification before it becomes the execution baseline",
      stories: STORY_COUNT,
      acceptance_criteria: AC_TOTAL,
      surfaces: SURFACES.length,
      operations: OPERATIONS.length,
      portal_pin: PORTAL_PIN,
      oms_baseline: OMS_BASELINE,
      definitions: {
        owner: "DEF-01 — five explicit owner states, no derivation from executor or a null label",
        coverage: "DEF-02 — per-collection coverage; a definitive total requires complete coverage",
      },
      authority: "This file is the only authority for DATA response shapes. A consumer must not define an independent copy.",
      errors: [...ERROR_CODES],
    },
    $defs: defs,
  };
}

export function buildOperationsDocument() {
  return {
    contract: CONTRACT_VERSION,
    schema: "../portal-data.v1.json",
    schema_id: CONTRACT_ID,
    status: "PROPOSED — requires TEL ratification",
    generated_by: "apps/sam-portal-data/scripts/build-contract.mjs",
    portal_pin: PORTAL_PIN,
    oms_baseline: OMS_BASELINE,
    conventions: {
      envelope: "Every response carries contract_version, operation, resource, state, generated_at, authority, provenance and warnings.",
      authority: "The runtime derives the principal and the workspace from the authenticated session; no request body ever names them.",
      errors: "Errors use the errorResponse shape with a fixed safe message and a machine reason.",
      pagination: "All list operations order by updated_at_desc_id_asc and accept limit/cursor.",
    },
    surfaces: SURFACES.map((surface) => ({
      id: surface.id, title: surface.title, stories: surface.stories,
      authority: surface.authority, availability: surface.availability,
      oms_tables: surface.oms, note: surface.note,
      operations: OPERATIONS.filter((operation) => operation.surface === surface.id).map((operation) => operation.id),
    })),
    operations: OPERATIONS.map((operation) => ({
      id: operation.wire_id, surface: operation.surface, kind: operation.kind,
      method: operation.method, path: operation.path,
      request_parameters: operation.request, data_required: operation.data_required,
      item_schema: operation.items, response: `#/$defs/${operation.response_def}`,
      errors: operation.errors,
      availability: operation.availability, authority: operation.authority,
      example_request: `examples/${operation.wire_id}.request.json`,
      example_response: `examples/${operation.wire_id}.response.json`,
    })),
  };
}

/** Minimal request examples, so every operation has a verifiable pair. */
export const SAMPLE_REQUESTS = Object.freeze({
  "identity.principal": { claim: { principal_id: "90000000-0000-4000-8000-000000000501", actor_kind: "human" } },
  "authorization.scope": { workspace_id: "90000000-0000-4000-8000-000000000010" },
  "authorization.revocation": { workspace_id: "90000000-0000-4000-8000-000000000010", resource_type: "projects", resource_id: "90000000-0000-4000-8000-000000000101" },
  "informational.states": {},
  "traceability.events": { work_item_id: "90000000-0000-4000-8000-000000000201" },
  "directory.actors.list": { limit: 50 },
  "directory.actors.get": { agent_profile_id: "90000000-0000-4000-8000-000000000601" },
  "directory.definition.get": { agent_profile_id: "90000000-0000-4000-8000-000000000601" },
  "directory.deployments.list": { agent_profile_id: "90000000-0000-4000-8000-000000000601" },
  "directory.operations.get": { agent_profile_id: "90000000-0000-4000-8000-000000000601" },
  "directory.exceptions.list": {},
  "projects.list": { limit: 50 },
  "projects.resolve": { code: "PRJ-DEMO-A" },
  "projects.detail": { project_id: "90000000-0000-4000-8000-000000000101" },
  "work-items.list": { project_id: "90000000-0000-4000-8000-000000000101" },
  "work-items.resolve": { id: "90000000-0000-4000-8000-000000000201" },
  "work-items.detail": { work_item_id: "90000000-0000-4000-8000-000000000201" },
  "blockers.list": { limit: 50 },
  "blockers.resolve": { id: "90000000-0000-4000-8000-000000000b01" },
  "blockers.detail": { blocker_id: "90000000-0000-4000-8000-000000000b01" },
  "blockers.ownership": { blocker_id: "90000000-0000-4000-8000-000000000b01" },
  "blockers.resolution": { blocker_id: "90000000-0000-4000-8000-000000000b02" },
  "references.list": { project_id: "90000000-0000-4000-8000-000000000101", work_item_id: "90000000-0000-4000-8000-000000000201" },
  "references.detail": { document_id: "90000000-0000-4000-8000-000000000d01" },
  "evidence.detail": { evidence_id: "90000000-0000-4000-8000-000000000e01" },
  "references.open": { document_id: "90000000-0000-4000-8000-000000000d01" },
  "recovery.read": { resource: "projects", workspace_id: "90000000-0000-4000-8000-000000000010" },
});
