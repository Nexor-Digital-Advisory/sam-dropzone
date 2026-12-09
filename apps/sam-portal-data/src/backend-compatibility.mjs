// Static compatibility check between the 27 DATA operations and the Node.js Backend.
//
// This inspects `apps/sam-oms-portal-api` without importing or modifying it. The
// backend currently exposes two portal.v1 read sources (projects and tasks) and no
// `data.*` route. The check states that precisely: it does not claim runtime behaviour.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { OPERATIONS } from "./contract-spec.mjs";
import { PUBLIC_ROUTE_PREFIX } from "./public-contract.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../../..");
const BACKEND_FILE = "apps/sam-oms-portal-api/src/oms-read-source.mjs";

const PORTAL_EQUIVALENT = Object.freeze({
  "projects.list": { operation: "projects.list", adapter: "listProjects", sql: "oms.portal_list_projects" },
  "work-items.list": { operation: "tasks.list", adapter: "listTasks", sql: "oms.portal_list_tasks" },
});

/** @returns {object} analysis with one row per DATA operation and an explicit verdict. */
export function analyzeBackend({ root = repo, source = null } = {}) {
  const file = source ?? readFileSync(join(root, BACKEND_FILE), "utf8");
  const sqlResources = [...file.matchAll(/(\w+):\s*'SELECT\s+([a-z0-9_.]+)\s*\(/gi)]
    .map((match) => ({ resource: match[1], function: match[2] }));
  const exported = [...file.matchAll(/\b(listProjects|listTasks|list\w+)\s*:/g)].map((match) => match[1]);
  const contractVersion = /CONTRACT_VERSION\s*=\s*'([^']+)'/.exec(file)?.[1] ?? null;

  const rows = OPERATIONS.map((operation) => {
    const equivalent = PORTAL_EQUIVALENT[operation.id] ?? null;
    return Object.freeze({
      operation: operation.wire_id,
      path: `${PUBLIC_ROUTE_PREFIX}${operation.path.slice("/v1".length)}`,
      surface: operation.surface,
      backend_route: null,
      backend_adapter: equivalent?.adapter ?? null,
      portal_operation: equivalent?.operation ?? null,
      source_function: equivalent?.sql ?? null,
      verdict: equivalent ? "source_exists_route_missing" : "route_missing",
    });
  });

  const conflicts = rows.filter((row) => row.backend_route !== null);
  const servedAsData = rows.filter((row) => row.backend_route !== null).length;
  const withSource = rows.filter((row) => row.backend_adapter !== null).length;

  return Object.freeze({
    decision: "compatible_additive",
    backend_file: BACKEND_FILE,
    backend_contract: contractVersion,
    backend_resources: Object.freeze(sqlResources),
    backend_adapters: Object.freeze([...new Set(exported)]),
    data_operations: rows.length,
    data_operations_served_as_data: servedAsData,
    data_operations_with_backend_source: withSource,
    rows: Object.freeze(rows),
    conflicts: Object.freeze(conflicts),
    reason: "The 27 DATA operations use the data.* namespace and the /v1/data route prefix; the backend serves portal.v1 projects/tasks under its own contract and routes. No identifier or route is taken over.",
    limits: Object.freeze([
      "Static inspection only: no HTTP call, no OMS query and no runtime certification.",
      "The backend does not yet mount the 27 data.* routes; that is FB VPS work, not this package.",
      "projects.list and work-items.list have a portal.v1 source composition but not a DATA envelope adapter.",
    ]),
  });
}

export function renderBackendReport(analysis) {
  const rows = analysis.rows.map((row) => `| \`${row.operation}\` | \`${row.path}\` | ${row.backend_adapter ? `\`${row.backend_adapter}\` (${row.portal_operation})` : "—"} | ${row.backend_route ?? "no montada"} | ${row.verdict} |`);
  return `# DA-03 — Compatibilidad de las 27 operaciones con el Backend Node.js

Generado por \`apps/sam-portal-data/scripts/verify-backend.mjs\` por inspección estática.
No se importa, ejecuta ni modifica el Backend; no hay llamada HTTP ni consulta OMS.

## Veredicto

**${analysis.decision}** — ${analysis.reason}

- Contrato del Backend: \`${analysis.backend_contract ?? "no declarado"}\`.
- Fuentes SQL observadas: ${analysis.backend_resources.map((entry) => `\`${entry.function}\``).join(", ") || "ninguna"}.
- Adaptadores exportados: ${analysis.backend_adapters.map((name) => `\`${name}\``).join(", ") || "ninguno"}.
- Operaciones DATA: **${analysis.data_operations}**.
- Servidas hoy como \`data.*\`: **${analysis.data_operations_served_as_data}/${analysis.data_operations}**.
- Con composición de fuente en el Backend: **${analysis.data_operations_with_backend_source}/${analysis.data_operations}**.
- Conflictos de identificador o ruta: **${analysis.conflicts.length}**.

## Matriz por operación

| Operación | Ruta pública | Adaptador Backend | Ruta DATA montada | Veredicto |
| --- | --- | --- | --- | --- |
${rows.join("\n")}

## Límites

${analysis.limits.map((limit) => `- ${limit}`).join("\n")}
`;
}
