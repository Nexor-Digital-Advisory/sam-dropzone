# DA-03 — Compatibilidad de las 27 operaciones con el Backend Node.js

Generado por `apps/sam-portal-data/scripts/verify-backend.mjs` por inspección estática.
No se importa, ejecuta ni modifica el Backend; no hay llamada HTTP ni consulta OMS.

## Veredicto

**compatible_additive** — The 27 DATA operations use the data.* namespace and the /v1/data route prefix; the backend serves portal.v1 projects/tasks under its own contract and routes. No identifier or route is taken over.

- Contrato del Backend: `portal.v1`.
- Fuentes SQL observadas: `oms.portal_list_projects`, `oms.portal_list_tasks`.
- Adaptadores exportados: `listProjects`, `listTasks`.
- Operaciones DATA: **27**.
- Servidas hoy como `data.*`: **0/27**.
- Con composición de fuente en el Backend: **2/27**.
- Conflictos de identificador o ruta: **0**.

## Matriz por operación

| Operación | Ruta pública | Adaptador Backend | Ruta DATA montada | Veredicto |
| --- | --- | --- | --- | --- |
| `data.identity.principal` | `/v1/data/principal` | — | no montada | route_missing |
| `data.authorization.scope` | `/v1/data/authorization/scope` | — | no montada | route_missing |
| `data.authorization.revocation` | `/v1/data/authorization/revocations/check` | — | no montada | route_missing |
| `data.informational.states` | `/v1/data/informational/states` | — | no montada | route_missing |
| `data.traceability.events` | `/v1/data/traceability/events` | — | no montada | route_missing |
| `data.directory.actors.list` | `/v1/data/directory/actors` | — | no montada | route_missing |
| `data.directory.actors.get` | `/v1/data/directory/actors/{id}` | — | no montada | route_missing |
| `data.directory.definition.get` | `/v1/data/directory/actors/{agent_profile_id}/definition` | — | no montada | route_missing |
| `data.directory.deployments.list` | `/v1/data/directory/actors/{agent_profile_id}/deployments` | — | no montada | route_missing |
| `data.directory.operations.get` | `/v1/data/directory/actors/{agent_profile_id}/operations` | — | no montada | route_missing |
| `data.directory.exceptions.list` | `/v1/data/directory/exceptions` | — | no montada | route_missing |
| `data.projects.list` | `/v1/data/projects` | `listProjects` (projects.list) | no montada | source_exists_route_missing |
| `data.projects.resolve` | `/v1/data/projects/resolve` | — | no montada | route_missing |
| `data.projects.detail` | `/v1/data/projects/{project_id}` | — | no montada | route_missing |
| `data.work-items.list` | `/v1/data/work-items` | `listTasks` (tasks.list) | no montada | source_exists_route_missing |
| `data.work-items.resolve` | `/v1/data/work-items/resolve` | — | no montada | route_missing |
| `data.work-items.detail` | `/v1/data/work-items/{work_item_id}` | — | no montada | route_missing |
| `data.blockers.list` | `/v1/data/blockers` | — | no montada | route_missing |
| `data.blockers.resolve` | `/v1/data/blockers/resolve` | — | no montada | route_missing |
| `data.blockers.detail` | `/v1/data/blockers/{blocker_id}` | — | no montada | route_missing |
| `data.blockers.ownership` | `/v1/data/blockers/{blocker_id}/ownership` | — | no montada | route_missing |
| `data.blockers.resolution` | `/v1/data/blockers/{blocker_id}/resolution` | — | no montada | route_missing |
| `data.references.list` | `/v1/data/references` | — | no montada | route_missing |
| `data.references.detail` | `/v1/data/references/{document_id}` | — | no montada | route_missing |
| `data.evidence.detail` | `/v1/data/evidence/{evidence_id}` | — | no montada | route_missing |
| `data.references.open` | `/v1/data/references/{document_id}/open` | — | no montada | route_missing |
| `data.recovery.read` | `/v1/data/recovery/read` | — | no montada | route_missing |

## Límites

- Static inspection only: no HTTP call, no OMS query and no runtime certification.
- The backend does not yet mount the 27 data.* routes; that is FB VPS work, not this package.
- projects.list and work-items.list have a portal.v1 source composition but not a DATA envelope adapter.
