# DA-04 — Integración de las 27 operaciones DATA con `oms.portal_i1_read`

Generado por `apps/sam-portal-data/scripts/verify-i1-integration.mjs`.

## Veredicto

**compatible** — 27/27 operaciones conciliadas: 26 servidas por la función lectora, 1 resueltas sin lector por diseño (`informational.states`).

- Contrato público: `portal.v1.1` (sin cambios de forma).
- Contrato interno de respuesta: `portal-data.v1`.
- Conflictos de identificador o ruta: **0**.
- SELECT directos sobre las 18 tablas OMS: **0**.
- Funciones lectoras: `oms.portal_i1_read(p_binding, p_actor, p_workspace, p_operation, p_limit, p_after, p_project, p_id, p_code, p_source)`.
- sha256 del SQL candidato: `1b62f7eab3083cd10440f50a5652b041e2058e7f852b385ef1dc5d8993a722c8`.

## Conciliación

| Operación | DA | Ruta | Recurso lector | Estado | Veredicto |
| --- | --- | --- | --- | --- | --- |
| `data.identity.principal` | DA-01 | `/v1/principal` | `identity` | bound | compatible |
| `data.authorization.scope` | DA-02 | `/v1/authorization/scope` | `identity` | bound | compatible |
| `data.authorization.revocation` | DA-03 | `/v1/authorization/revocations/check` | `identity` | bound | compatible |
| `data.informational.states` | DA-04 | `/v1/informational/states` | — | bound_by_design | compatible |
| `data.traceability.events` | DA-05 | `/v1/traceability/events` | `trace` | bound | compatible |
| `data.projects.list` | DA-06 | `/v1/projects` | `projects` | bound | compatible |
| `data.projects.resolve` | DA-07 | `/v1/projects/resolve` | `projects` | bound | compatible |
| `data.work-items.list` | DA-08 | `/v1/work-items` | `tasks` | bound | compatible |
| `data.projects.detail` | DA-09 | `/v1/projects/{project_id}` | `projects` | bound | compatible |
| `data.work-items.resolve` | DA-10 | `/v1/work-items/resolve` | `tasks` | bound | compatible |
| `data.work-items.detail` | DA-11 | `/v1/work-items/{work_item_id}` | `tasks` | bound | compatible |
| `data.directory.actors.list` | DA-12 | `/v1/directory/actors` | `agents` | bound | compatible |
| `data.directory.actors.get` | DA-13 | `/v1/directory/actors/{id}` | `agents` | bound | compatible |
| `data.directory.definition.get` | DA-14 | `/v1/directory/actors/{agent_profile_id}/definition` | `agents` | bound | compatible_with_declared_unknowns |
| `data.directory.deployments.list` | DA-15 | `/v1/directory/actors/{agent_profile_id}/deployments` | `deployments` | bound | compatible |
| `data.directory.operations.get` | DA-16 | `/v1/directory/actors/{agent_profile_id}/operations` | `deployments` | bound | compatible_with_declared_unknowns |
| `data.directory.exceptions.list` | DA-17 | `/v1/directory/exceptions` | `agents` | bound | compatible_with_declared_unknowns |
| `data.blockers.list` | DA-18 | `/v1/blockers` | `blockers` | bound | compatible |
| `data.blockers.resolve` | DA-19 | `/v1/blockers/resolve` | `blockers` | bound | compatible |
| `data.blockers.detail` | DA-20 | `/v1/blockers/{blocker_id}` | `blockers` | bound | compatible_with_declared_unknowns |
| `data.blockers.ownership` | DA-21 | `/v1/blockers/{blocker_id}/ownership` | `blockers` | bound | compatible_with_declared_unknowns |
| `data.blockers.resolution` | DA-22 | `/v1/blockers/{blocker_id}/resolution` | `blockers` | bound | compatible_with_declared_unknowns |
| `data.references.list` | DA-23 | `/v1/references` | `references` | bound | compatible |
| `data.references.detail` | DA-24 | `/v1/references/{document_id}` | `versions` | bound | compatible |
| `data.evidence.detail` | DA-25 | `/v1/evidence/{evidence_id}` | `evidence` | bound | compatible_with_declared_unknowns |
| `data.references.open` | DA-26 | `/v1/references/{document_id}/open` | `references` | bound | compatible_with_declared_unknowns |
| `data.recovery.read` | DA-27 | `/v1/recovery/read` | `projects` | bound | compatible_with_declared_unknowns |

## Residuales cerrados

- **R1** — Closed: limit/cursor stay adapter-side capabilities; the published contract still declares no request parameters for the list operations.
- **R2** — Closed: every one of the 27 operations has a reader path through oms.portal_i1_read.
- **R3** — Closed by Codex TEL: isolated PostgreSQL 16.16, UP/DOWN, readers, ACL and isolation smoke executed (checkpoint 430d2390f50881b88eb6ff38e9ef364e).
- **R4** — Closed: undeclared row fields are dropped at the projection boundary; each response is schema-validated.
- **R5** — Closed: the package is delivered and hashed; the function, signature and result contract are bound below.

## Residuales vigentes

| ID | Severidad | Detalle | Acción |
| --- | --- | --- | --- |
| R6 | medium | oms.portal_i1_read orders by id ascending; portal.v1.1 declares updated_at_desc_id_asc. The adapter fetches the authorized set through the function and applies the published order and cursor, so the wire contract is honoured without changing the SQL. | None for compatibility; a future SQL revision may return the published order directly. |
| R7 | low | The package's own evidence files record PostgreSQL BLOCKED/NOT RUN (captured 2026-12-08 on win32) while the checkpoint records the successful isolated run on 2026-12-09. The package bytes were not regenerated; the discrepancy is documentary. | TEL regenerates the package evidence so the bytes and the checkpoint agree. |
| R8 | medium | This clone has no PostgreSQL server, no reader role and no integration_binding row, so the adapter is proven against an in-process emulation of the function, not against a live database. | Run the suite against the isolated cluster the checkpoint used before a production binding. |
| R9 | medium | DA-14, DA-16, DA-17, DA-20, DA-21, DA-22, DA-25, DA-26 and DA-27 keep explicitly UNKNOWN dimensions because the baseline does not carry the fact; the adapter returns those states instead of inventing values. | Bind the missing sources (rubric, telemetry, history, action ledger, acceptance) when they exist. |
