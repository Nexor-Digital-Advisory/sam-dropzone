# DA-03 — Integración SQL–DATA sobre lectores controlados

Generado por `apps/sam-portal-data/scripts/verify-sql-integration.mjs`.
Fuente SQL: checkpoint SQL-CP03, `infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql`.
No hay base de datos en esta ejecución: la suite usa un transporte en proceso con la misma
forma de resultado que las funciones.

## Veredicto

**compatible_partial** — 2/27 operaciones DATA tienen lector controlado; 25 no lo tienen y devuelven `unavailable`, no una página vacía.

- Contrato publicado: `portal.v1.1`.
- Conflictos de identificador o ruta: **0**.
- Cambios de forma del contrato: **0**.
- SELECT directos sobre tablas OMS introducidos: **0**.

## Lectores controlados

| Operación | Función | Firma | sha256 del SQL |
| --- | --- | --- | --- |
| `data.projects.list` | `oms.portal_list_projects` | `oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid)` | `f7f5fe39d3e4cde1d5134a7a8d93feda6f8811d0549c91846c40e4845ba9fdb1` |
| `data.work-items.list` | `oms.portal_list_tasks` | `oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid)` | `f7f5fe39d3e4cde1d5134a7a8d93feda6f8811d0549c91846c40e4845ba9fdb1` |

## Conciliación de las 27 operaciones

| Operación | Ruta pública | Lector | Params declarados | Alineación | Estado |
| --- | --- | --- | --- | --- | --- |
| `data.identity.principal` | `/v1/data/principal` | — | 0 | no_reader | reader_not_available |
| `data.authorization.scope` | `/v1/data/authorization/scope` | — | 1 | no_reader | reader_not_available |
| `data.authorization.revocation` | `/v1/data/authorization/revocations/check` | — | 3 | no_reader | reader_not_available |
| `data.informational.states` | `/v1/data/informational/states` | — | 0 | no_reader | reader_not_available |
| `data.traceability.events` | `/v1/data/traceability/events` | — | 2 | no_reader | reader_not_available |
| `data.directory.actors.list` | `/v1/data/directory/actors` | — | 0 | no_reader | reader_not_available |
| `data.directory.actors.get` | `/v1/data/directory/actors/{id}` | — | 2 | no_reader | reader_not_available |
| `data.directory.definition.get` | `/v1/data/directory/actors/{agent_profile_id}/definition` | — | 0 | no_reader | reader_not_available |
| `data.directory.deployments.list` | `/v1/data/directory/actors/{agent_profile_id}/deployments` | — | 0 | no_reader | reader_not_available |
| `data.directory.operations.get` | `/v1/data/directory/actors/{agent_profile_id}/operations` | — | 0 | no_reader | reader_not_available |
| `data.directory.exceptions.list` | `/v1/data/directory/exceptions` | — | 0 | no_reader | reader_not_available |
| `data.projects.list` | `/v1/data/projects` | `oms.portal_list_projects` | 0 | reader_superset_not_published | ready |
| `data.projects.resolve` | `/v1/data/projects/resolve` | — | 2 | no_reader | reader_not_available |
| `data.projects.detail` | `/v1/data/projects/{project_id}` | — | 0 | no_reader | reader_not_available |
| `data.work-items.list` | `/v1/data/work-items` | `oms.portal_list_tasks` | 0 | reader_superset_not_published | ready |
| `data.work-items.resolve` | `/v1/data/work-items/resolve` | — | 2 | no_reader | reader_not_available |
| `data.work-items.detail` | `/v1/data/work-items/{work_item_id}` | — | 0 | no_reader | reader_not_available |
| `data.blockers.list` | `/v1/data/blockers` | — | 0 | no_reader | reader_not_available |
| `data.blockers.resolve` | `/v1/data/blockers/resolve` | — | 2 | no_reader | reader_not_available |
| `data.blockers.detail` | `/v1/data/blockers/{blocker_id}` | — | 0 | no_reader | reader_not_available |
| `data.blockers.ownership` | `/v1/data/blockers/{blocker_id}/ownership` | — | 0 | no_reader | reader_not_available |
| `data.blockers.resolution` | `/v1/data/blockers/{blocker_id}/resolution` | — | 0 | no_reader | reader_not_available |
| `data.references.list` | `/v1/data/references` | — | 2 | no_reader | reader_not_available |
| `data.references.detail` | `/v1/data/references/{document_id}` | — | 0 | no_reader | reader_not_available |
| `data.evidence.detail` | `/v1/data/evidence/{evidence_id}` | — | 0 | no_reader | reader_not_available |
| `data.references.open` | `/v1/data/references/{document_id}/open` | — | 0 | no_reader | reader_not_available |
| `data.recovery.read` | `/v1/data/recovery/read` | — | 2 | no_reader | reader_not_available |

## Handoff SQL pendiente

- Origen: OMS-I1-READ-ENABLEMENT-001 (checkpoint SQL-CP03, TPO-REQ-012).
- Candidato citado: `bc2527dc3ffe62f59a2938a87f5b48162fe8697e` · interfaz `createI1Reader({query, verifySession, authorize, cursorCodec, notifyAdministrator, authorizeSource})` · función `oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text)`.
- Estado: **not_retrievable_in_this_clone** — git cat-file cannot resolve the commit and the function is absent from the tree; the reader authorization is configured in oms.integration_binding and checked inside SQL.

## Residuales

| ID | Severidad | Detalle | Acción |
| --- | --- | --- | --- |
| R1 | medium | portal.v1.1 declares no request parameters for the list operations, while the controlled readers accept limit/status/priority/cursor. The adapter honours them only as server-side reader capabilities and warns parameters_not_declared_by_portal_v1.1; publishing them needs an additive contract revision, which this package does not perform. | Additive declaration of limit/cursor/status/priority in a later revision, or keep the adapter unexposed until it exists. |
| R2 | high | Only projects.list and work-items.list have a controlled reader in SQL-CP03. The other 25 return unavailable/controlled_reader_not_available; no direct SELECT over the 18 OMS tables was introduced to fill the gap. | SQL must publish controlled readers per operation; the adapter needs no change to bind them. |
| R3 | high | The migration is proposal-only (0004_portal_session_reads.sql, 'never apply to the active database'). No EXECUTE grant, no deployed function and no live read were observed, so runtime compatibility is NOT RUN. | Apply in an isolated clone, grant EXECUTE to the service principal and rerun the same suite against it. |
| R4 | low | The reader rows carry fields the published entity does not declare (workspace_id, objective, portfolio_id, target_date, sponsor_principal_id, description, target_at, baseline_version, created_at). They are dropped at the projection boundary, so no extra field reaches the wire. | None; the projection is asserted by the schema validation in the suite. |
| R5 | blocking | The SQL handoff in OMS-I1-READ-ENABLEMENT-001 names candidate bc2527dc3ffe62f59a2938a87f5b48162fe8697e and the generic entry point oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text), authorized through oms.integration_binding. Neither is retrievable here: git cat-file cannot resolve the commit and the function is absent from the tree. The integration was therefore accredited only against oms.portal_list_projects/oms.portal_list_tasks. | Obtain the bc2527dc artifacts by the authorized private channel and bind the generic reader; its DA-ID parameter is the natural key for the remaining 25 operations. |

## Límites

- La migración es *proposal only*: no se aplicó, no se concedió EXECUTE y no hubo lectura real.
- La compatibilidad de runtime queda **NOT RUN**; lo acreditado es la conciliación de contrato y el comportamiento del adaptador contra la forma documentada de los lectores.
- `portal.v1.1` no se modifica: los parámetros del lector no se publican como parámetros de contrato.
