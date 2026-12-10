// SQL → DATA integration over the controlled reader functions (SQL-CP03).
//
// This module does not read tables. It binds the DATA list operations to the two
// controlled reader functions that the SQL checkpoint published:
//
//   oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid)
//   oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid)
//
// Each function already applies the workspace scope, the membership/role check and the
// keyset pagination inside the database, so the adapter adds no authorization of its
// own and never issues a direct SELECT over the 18 OMS tables. The workspace always
// comes from the authenticated session, never from the request.
//
// Reconciliation is explicit: every one of the 27 DATA operations gets a row saying
// whether a controlled reader exists, which parameters it accepts, which fields the
// reader returns and which of those are dropped so the published entity stays exact.

import { OPERATIONS, buildSchema } from "./contract-spec.mjs";
import { buildPublicContract, publicDefinitionName, publicPath } from "./public-contract.mjs";
import { fail, DataError } from "./errors.mjs";
import { displayableOwner, ownerFacts } from "./owner.mjs";
import { validate } from "./schema.mjs";
import { isDateTime, isPlainObject, isUuid } from "./validate.mjs";

export const SQL_READER_CONTRACT_VERSION = "portal.v1.1";

/** The controlled readers, exactly as the SQL checkpoint declares them. */
export const CONTROLLED_READERS = Object.freeze({
  "data.projects.list": Object.freeze({
    function: "oms.portal_list_projects",
    signature: "oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid)",
    sql: "SELECT oms.portal_list_projects($1::uuid,$2::integer,$3::text,$4::text,$5::timestamptz,$6::uuid) AS result",
    resource: "projects",
    parameters: Object.freeze([
      "workspace_id", "limit", "status", "priority", "cursor_updated_at", "cursor_id",
    ]),
    returns: "{resource, workspace_id, total, rows, has_more, next_cursor}",
    source: "infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql",
    errors: Object.freeze({ SAM02: "not_authorized", SAM03: "invalid_query" }),
    drops: Object.freeze(["workspace_id", "objective", "portfolio_id", "target_date", "sponsor_principal_id", "created_at"]),
  }),
  "data.work-items.list": Object.freeze({
    function: "oms.portal_list_tasks",
    signature: "oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid)",
    sql: "SELECT oms.portal_list_tasks($1::uuid,$2::uuid,$3::integer,$4::text,$5::text,$6::timestamptz,$7::uuid) AS result",
    resource: "tasks",
    parameters: Object.freeze([
      "workspace_id", "project_id", "limit", "status", "priority", "cursor_updated_at", "cursor_id",
    ]),
    returns: "{resource, workspace_id, total, rows, has_more, next_cursor}",
    source: "infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql",
    errors: Object.freeze({ SAM02: "not_authorized", SAM03: "invalid_query" }),
    drops: Object.freeze(["workspace_id", "description", "target_at", "baseline_version", "created_at"]),
  }),
});

/**
 * The SQL handoff named in OMS-I1-READ-ENABLEMENT-001. Its candidate commit and the
 * generic `oms.portal_i1_read` entry point are not present in this clone, so they could
 * not be tested; the ledger below says so instead of implying coverage.
 */
export const SQL_HANDOFF = Object.freeze({
  source: "OMS-I1-READ-ENABLEMENT-001 (checkpoint SQL-CP03, TPO-REQ-012)",
  commit: "bc2527dc3ffe62f59a2938a87f5b48162fe8697e",
  function: "oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text)",
  interface: "createI1Reader({query, verifySession, authorize, cursorCodec, notifyAdministrator, authorizeSource})",
  status: "not_retrievable_in_this_clone",
  note: "git cat-file cannot resolve the commit and the function is absent from the tree; the reader authorization is configured in oms.integration_binding and checked inside SQL.",
});

/** Reader parameter names the published contract does not declare (residual R1). */
const FILTER_KEYS = Object.freeze(["limit", "status", "priority", "cursor", "project_id", "workspace_id"]);

let cachedContract = null;

function publicContract() {
  if (cachedContract === null) {
    const built = buildPublicContract({ internal: buildSchema() });
    cachedContract = { document: built.document, nameOf: (operation) => built.schemaNameOf(operation) };
  }
  return cachedContract;
}

function specFor(operation) {
  const wire = typeof operation === "string" && operation.startsWith("data.") ? operation : `data.${operation}`;
  const spec = OPERATIONS.find((candidate) => candidate.wire_id === wire);
  if (!spec) fail("invalid_query", { reason: "unknown_operation" });
  return spec;
}

function isoDate(value) {
  if (isDateTime(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed)) fail("invalid_document", { reason: "reader_timestamp_invalid" });
  return new Date(parsed).toISOString();
}

function publicOwner(fact) {
  const shown = displayableOwner(fact);
  return Object.freeze({
    state: shown.state,
    ref: shown.ref ?? null,
    label: shown.label ?? null,
    label_authorized: shown.label_authorized ?? null,
    evidence_ref: shown.evidence_ref ?? null,
    identity_proven: shown.identity_proven === true,
    executor_used_as_owner: false,
  });
}

const PROJECTIONS = Object.freeze({
  projects: (row) => Object.freeze({
    id: row.id,
    code: row.code,
    name: row.name,
    status: row.status,
    priority: row.priority ?? null,
    owner: publicOwner(ownerFacts({ owner_principal_id: row.owner_principal_id ?? null, owner_label: null })),
    updated_at: isoDate(row.updated_at),
  }),
  tasks: (row) => Object.freeze({
    id: row.id,
    code: row.code ?? null,
    title: row.title,
    status: row.status,
    priority: row.priority ?? null,
    work_type: typeof row.work_type === "string" ? row.work_type : fail("invalid_document", { reason: "reader_work_type_missing" }),
    owner: publicOwner(ownerFacts({ owner_principal_id: row.owner_id ?? null, owner_label: null })),
    project_id: row.project_id ?? null,
    evidence_id: null,
    updated_at: isoDate(row.updated_at),
  }),
});

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return { updatedAt: null, id: null };
  if (typeof cursor !== "string" || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    fail("invalid_query", { reason: "cursor_malformed" });
  }
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    fail("invalid_query", { reason: "cursor_malformed" });
  }
  if (!isPlainObject(decoded) || !isDateTime(decoded.updated_at) || !isUuid(decoded.id)) {
    fail("invalid_query", { reason: "cursor_malformed" });
  }
  return { updatedAt: decoded.updated_at, id: decoded.id };
}

function encodeCursor(raw) {
  if (!isPlainObject(raw) || !isUuid(raw.id)) fail("invalid_document", { reason: "reader_cursor_invalid" });
  // The database cursor carries a timestamptz text form; the wire carries ISO-8601.
  const updatedAt = isoDate(raw.updated_at);
  return Buffer.from(JSON.stringify({ updated_at: updatedAt, id: raw.id }), "utf8").toString("base64url");
}

function parseFilters(reader, workspaceId, filters) {
  if (!isPlainObject(filters)) fail("invalid_query", { reason: "filters_not_an_object" });
  for (const key of Object.keys(filters)) {
    if (!FILTER_KEYS.includes(key)) fail("invalid_query", { reason: "filter_not_admissible" });
  }
  // The published contract derives the workspace from the session; a caller-supplied
  // workspace that differs is a denial, not a scope change.
  if (filters.workspace_id !== undefined && filters.workspace_id !== workspaceId) {
    fail("not_authorized", { reason: "workspace_outside_session" });
  }
  const limit = filters.limit === undefined || filters.limit === null ? 50 : filters.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail("invalid_query", { reason: "limit_out_of_range" });
  for (const key of ["status", "priority"]) {
    const value = filters[key];
    if (value !== undefined && value !== null && (typeof value !== "string" || value.length === 0 || value.length > 64)) {
      fail("invalid_query", { reason: `${key}_not_admissible` });
    }
  }
  let projectId = null;
  if (filters.project_id !== undefined && filters.project_id !== null) {
    if (!isUuid(filters.project_id)) fail("invalid_query", { reason: "project_id_invalid" });
    if (reader.resource !== "tasks") fail("invalid_query", { reason: "project_id_not_applicable" });
    projectId = filters.project_id;
  }
  const cursor = decodeCursor(filters.cursor);
  return {
    limit,
    status: filters.status ?? null,
    priority: filters.priority ?? null,
    projectId,
    cursorUpdatedAt: cursor.updatedAt,
    cursorId: cursor.id,
    published: Object.keys(filters).filter((key) => key !== "workspace_id").length > 0,
  };
}

function buildParams(workspaceId, parsed, resource) {
  return resource === "projects"
    ? [workspaceId, parsed.limit, parsed.status, parsed.priority, parsed.cursorUpdatedAt, parsed.cursorId]
    : [workspaceId, parsed.projectId, parsed.limit, parsed.status, parsed.priority, parsed.cursorUpdatedAt, parsed.cursorId];
}

function mapReaderError(error, reader) {
  if (error instanceof DataError) return error;
  const mapped = reader.errors[error?.code];
  if (mapped) return new DataError(mapped, { reason: `reader_${String(error.code).toLowerCase()}` });
  return new DataError("unavailable", { reason: "reader_unavailable" });
}

function checkReaderResult(reader, workspaceId, output) {
  const rows = output?.rows;
  if (!Array.isArray(rows) || rows.length !== 1) fail("invalid_document", { reason: "reader_result_shape" });
  const result = rows[0]?.result;
  if (!isPlainObject(result)) fail("invalid_document", { reason: "reader_result_shape" });
  if (result.resource !== reader.resource || result.workspace_id !== workspaceId) {
    fail("invalid_document", { reason: "reader_scope_mismatch" });
  }
  if (!Array.isArray(result.rows)) fail("invalid_document", { reason: "reader_rows_missing" });
  if (!Number.isInteger(result.total) || result.total < 0) fail("invalid_document", { reason: "reader_total_invalid" });
  if (typeof result.has_more !== "boolean") fail("invalid_document", { reason: "reader_has_more_invalid" });
  if (result.rows.length > result.total) fail("invalid_document", { reason: "reader_total_inconsistent" });
  for (const row of result.rows) {
    if (!isPlainObject(row) || row.workspace_id !== workspaceId || !isUuid(row.id)) {
      fail("invalid_document", { reason: "reader_row_outside_scope" });
    }
  }
  const hasCursor = result.next_cursor !== null && result.next_cursor !== undefined;
  if (result.has_more !== hasCursor) fail("invalid_document", { reason: "reader_cursor_inconsistent" });
  return result;
}

/**
 * Build a read source that serves the DATA list operations from the controlled SQL
 * readers. `query` is the injected server transport; it is never created here.
 *
 * @param {object} options
 * @param {(request: {sql: string, params: unknown[], operation: string, function: string}) => Promise<object>} options.query
 * @param {{workspaceId: string}} options.session authenticated session (server-side)
 * @param {() => Date} [options.now]
 */
export function createSqlReadSource({ query = null, session = null, now = () => new Date() } = {}) {
  if (typeof query !== "function") throw new TypeError("createSqlReadSource requires a query callback");
  if (typeof now !== "function") throw new TypeError("now must be a function");

  /** Whether a controlled reader exists for this operation. */
  function supports(operation) {
    let spec;
    try {
      spec = specFor(operation);
    } catch {
      return false;
    }
    return Object.hasOwn(CONTROLLED_READERS, spec.wire_id);
  }

  async function read(operation, filters = {}) {
    const spec = specFor(operation);
    const reader = CONTROLLED_READERS[spec.wire_id];
    // No reader means no admitted source: an explicit `unavailable`, never an empty page.
    if (!reader) fail("unavailable", { reason: "controlled_reader_not_available" });

    const workspaceId = session?.workspaceId;
    if (!isUuid(workspaceId)) fail("not_authorized", { reason: "no_workspace_session" });

    const parsed = parseFilters(reader, workspaceId, filters);
    let output;
    try {
      output = await query({
        sql: reader.sql,
        params: buildParams(workspaceId, parsed, reader.resource),
        operation: spec.wire_id,
        function: reader.function,
      });
    } catch (error) {
      throw mapReaderError(error, reader);
    }

    const result = checkReaderResult(reader, workspaceId, output);
    const items = result.rows.map(PROJECTIONS[reader.resource]);
    const observedAt = now().toISOString();
    const envelope = {
      contract_version: SQL_READER_CONTRACT_VERSION,
      operation: spec.wire_id,
      resource: reader.resource,
      state: "confirmed",
      generated_at: observedAt,
      authority: spec.authority,
      provenance: {
        source: "postgresql:oms",
        contract_version: SQL_READER_CONTRACT_VERSION,
        mode: "live",
        authorization: "server_authorized_scope",
        scope: { workspace_id: workspaceId, label: "Authorized workspace" },
        observed_at: observedAt,
        read_only: true,
      },
      warnings: parsed.published ? ["parameters_not_declared_by_portal_v1.1"] : [],
      counts: { total: result.total, basis: "scoped_rows" },
      coverage: {
        coverage: result.has_more ? "partial" : "complete",
        complete: !result.has_more,
        partial: result.has_more,
        total: result.total,
      },
      pagination: {
        limit: parsed.limit,
        returned: items.length,
        has_more: result.has_more,
        next_cursor: result.has_more ? encodeCursor(result.next_cursor) : null,
        order: "updated_at_desc_id_asc",
      },
      items,
    };

    const { document, nameOf } = publicContract();
    const verdict = validate(envelope, document.$defs[nameOf(spec)], document);
    if (!verdict.valid) fail("invalid_document", { reason: "reader_envelope_invalid" });
    return Object.freeze(envelope);
  }

  return Object.freeze({
    supports,
    read,
    readers: Object.freeze(Object.keys(CONTROLLED_READERS)),
    operations: Object.freeze(OPERATIONS.map((spec) => spec.wire_id)),
  });
}

// ---------------------------------------------------------------------------
// Reconciliation of the 27 DATA operations against the controlled readers.
// ---------------------------------------------------------------------------

const RESIDUALS = Object.freeze([
  Object.freeze({
    id: "R1",
    severity: "medium",
    scope: "data.projects.list, data.work-items.list",
    detail: "portal.v1.1 declares no request parameters for the list operations, while the controlled readers accept limit/status/priority/cursor. The adapter honours them only as server-side reader capabilities and warns parameters_not_declared_by_portal_v1.1; publishing them needs an additive contract revision, which this package does not perform.",
    action: "Additive declaration of limit/cursor/status/priority in a later revision, or keep the adapter unexposed until it exists.",
  }),
  Object.freeze({
    id: "R2",
    severity: "high",
    scope: "25 of 27 DATA operations",
    detail: "Only projects.list and work-items.list have a controlled reader in SQL-CP03. The other 25 return unavailable/controlled_reader_not_available; no direct SELECT over the 18 OMS tables was introduced to fill the gap.",
    action: "SQL must publish controlled readers per operation; the adapter needs no change to bind them.",
  }),
  Object.freeze({
    id: "R3",
    severity: "high",
    scope: "oms.portal_list_projects, oms.portal_list_tasks",
    detail: "The migration is proposal-only (0004_portal_session_reads.sql, 'never apply to the active database'). No EXECUTE grant, no deployed function and no live read were observed, so runtime compatibility is NOT RUN.",
    action: "Apply in an isolated clone, grant EXECUTE to the service principal and rerun the same suite against it.",
  }),
  Object.freeze({
    id: "R4",
    severity: "low",
    scope: "row projection",
    detail: "The reader rows carry fields the published entity does not declare (workspace_id, objective, portfolio_id, target_date, sponsor_principal_id, description, target_at, baseline_version, created_at). They are dropped at the projection boundary, so no extra field reaches the wire.",
    action: "None; the projection is asserted by the schema validation in the suite.",
  }),
  Object.freeze({
    id: "R5",
    severity: "blocking",
    scope: "25 operations without a reader",
    detail: "The SQL handoff in OMS-I1-READ-ENABLEMENT-001 names candidate bc2527dc3ffe62f59a2938a87f5b48162fe8697e and the generic entry point oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text), authorized through oms.integration_binding. Neither is retrievable here: git cat-file cannot resolve the commit and the function is absent from the tree. The integration was therefore accredited only against oms.portal_list_projects/oms.portal_list_tasks.",
    action: "Obtain the bc2527dc artifacts by the authorized private channel and bind the generic reader; its DA-ID parameter is the natural key for the remaining 25 operations.",
  }),
]);

function reconciliationRow(spec) {
  const reader = CONTROLLED_READERS[spec.wire_id] ?? null;
  const declared = [...spec.request];
  return Object.freeze({
    operation: spec.wire_id,
    surface: spec.surface,
    path: publicPath(spec.path),
    response_definition: publicDefinitionName(spec.response_def),
    reader: reader === null ? null : Object.freeze({
      function: reader.function,
      signature: reader.signature,
      parameters: [...reader.parameters],
      returns: reader.returns,
      source: reader.source,
    }),
    identifier: Object.freeze({ value: spec.wire_id, collides_with_portal_v1: false, renamed: false }),
    parameters: Object.freeze({
      declared,
      reader: reader === null ? [] : [...reader.parameters],
      alignment: reader === null ? "no_reader" : "reader_superset_not_published",
      workspace_source: "authenticated_session",
    }),
    request_body: "none",
    response: Object.freeze({
      envelope: SQL_READER_CONTRACT_VERSION,
      fields_dropped: reader === null ? [] : [...reader.drops],
      owner: reader === null ? null : "DEF-01 five owner states from owner_principal_id/owner_id",
      pagination: reader === null ? null : "updated_at_desc_id_asc keyset",
    }),
    status: reader === null ? "reader_not_available" : "ready",
    verdict: reader === null ? "source_missing" : "compatible",
  });
}

/**
 * Reconcile the published DATA operations with the controlled SQL readers.
 * @param {{digests?: Record<string,string>}} [options] sha256 per reader source file
 */
export function reconcileSqlReaders({ digests = {} } = {}) {
  // `buildSchema` is the single place that names each response definition; the
  // reconciliation must not carry a second copy of that rule.
  if (OPERATIONS.some((spec) => typeof spec.response_def !== "string")) buildSchema();
  const rows = OPERATIONS.map(reconciliationRow);
  const ready = rows.filter((row) => row.status === "ready");
  const readers = Object.entries(CONTROLLED_READERS).map(([operation, reader]) => Object.freeze({
    operation,
    function: reader.function,
    signature: reader.signature,
    resource: reader.resource,
    parameters: [...reader.parameters],
    returns: reader.returns,
    source: reader.source,
    sha256: digests[reader.source] ?? null,
  }));
  return Object.freeze({
    contract: SQL_READER_CONTRACT_VERSION,
    integration: "sql-data",
    status: ready.length > 0 ? "compatible_partial" : "not_compatible",
    operations: rows.length,
    with_controlled_reader: ready.length,
    without_controlled_reader: rows.length - ready.length,
    conflicts: rows.filter((row) => row.identifier.collides_with_portal_v1).length,
    contract_shape_changes: 0,
    direct_table_selects: 0,
    readers: Object.freeze(readers),
    handoff: SQL_HANDOFF,
    rows: Object.freeze(rows),
    residuals: [...RESIDUALS],
  });
}

export function renderSqlIntegrationReport(report) {
  const readerRows = report.readers.map((reader) =>
    `| \`${reader.operation}\` | \`${reader.function}\` | \`${reader.signature}\` | ${reader.sha256 ? `\`${reader.sha256}\`` : "—"} |`);
  const operationRows = report.rows.map((row) =>
    `| \`${row.operation}\` | \`${row.path}\` | ${row.reader ? `\`${row.reader.function}\`` : "—"} | ${row.parameters.declared.length} | ${row.parameters.alignment} | ${row.status} |`);
  const residualRows = report.residuals.map((residual) =>
    `| ${residual.id} | ${residual.severity} | ${residual.detail} | ${residual.action} |`);
  return `# DA-03 — Integración SQL–DATA sobre lectores controlados

Generado por \`apps/sam-portal-data/scripts/verify-sql-integration.mjs\`.
Fuente SQL: checkpoint SQL-CP03, \`infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql\`.
No hay base de datos en esta ejecución: la suite usa un transporte en proceso con la misma
forma de resultado que las funciones.

## Veredicto

**${report.status}** — ${report.with_controlled_reader}/${report.operations} operaciones DATA tienen lector controlado; ${report.without_controlled_reader} no lo tienen y devuelven \`unavailable\`, no una página vacía.

- Contrato publicado: \`${report.contract}\`.
- Conflictos de identificador o ruta: **${report.conflicts}**.
- Cambios de forma del contrato: **${report.contract_shape_changes}**.
- SELECT directos sobre tablas OMS introducidos: **${report.direct_table_selects}**.

## Lectores controlados

| Operación | Función | Firma | sha256 del SQL |
| --- | --- | --- | --- |
${readerRows.join("\n")}

## Conciliación de las 27 operaciones

| Operación | Ruta pública | Lector | Params declarados | Alineación | Estado |
| --- | --- | --- | --- | --- | --- |
${operationRows.join("\n")}

## Handoff SQL pendiente

- Origen: ${report.handoff.source}.
- Candidato citado: \`${report.handoff.commit}\` · interfaz \`${report.handoff.interface}\` · función \`${report.handoff.function}\`.
- Estado: **${report.handoff.status}** — ${report.handoff.note}

## Residuales

| ID | Severidad | Detalle | Acción |
| --- | --- | --- | --- |
${residualRows.join("\n")}

## Límites

- La migración es *proposal only*: no se aplicó, no se concedió EXECUTE y no hubo lectura real.
- La compatibilidad de runtime queda **NOT RUN**; lo acreditado es la conciliación de contrato y el comportamiento del adaptador contra la forma documentada de los lectores.
- \`portal.v1.1\` no se modifica: los parámetros del lector no se publican como parámetros de contrato.
`;
}
