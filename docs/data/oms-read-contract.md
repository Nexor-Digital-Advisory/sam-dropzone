# Contrato de lectura OMS para la capa DATA

Generado desde `apps/sam-portal-data/src/oms-source.mjs` (`READ_PLAN`) y
`src/oms-shape.mjs` (`OMS_TABLES`), sobre `reference/oms/baseline_schema.sql`
(commit `27b364b`, sha256 `b1b59344…`).

Regla: el adaptador declara el objeto y el privilegio exactos de cada operación. Si el
privilegio no consta, la lectura devuelve `unavailable` con `authorization_required`;
nunca una página vacía que pudiera leerse como cero.

## Autorizaciones exactas requeridas

Estas son las concesiones que TEL/SQL deben confirmar. No se ha ejecutado ninguna.

| Operación DATA | Objetos | Privilegio | Estado hoy |
| --- | --- | --- | --- |
| `data.identity.principal` | `oms.principal` | SELECT | no confirmado |
| `data.authorization.scope` / `.revocation` | `oms.workspace_membership` | SELECT | no confirmado |
| `data.traceability.events` | `oms.work_item_event`, `oms.principal` | SELECT | no confirmado |
| `data.directory.actors.list` / `.get` | `oms.principal`, `oms.agent_profile` | SELECT | no confirmado |
| `data.directory.definition.get` | `oms.agent_profile` | SELECT | no confirmado (además falta la rúbrica acreditada) |
| `data.directory.deployments.list` / `.operations.get` | `oms.agent_deployment` | SELECT | no confirmado |
| `data.directory.exceptions.list` | `oms.agent_profile`, `oms.agent_deployment` | SELECT | no confirmado |
| `data.projects.*` | `oms.project` | SELECT | no confirmado |
| `data.work-items.*` | `oms.work_item`, `oms.execution_attempt`, `oms.acceptance_criterion` | SELECT | no confirmado |
| `data.blockers.list` / `.resolve` | `oms.blocker`, `oms.work_item` | SELECT | no confirmado |
| `data.blockers.detail` | `oms.work_item_relation` además | SELECT | no confirmado |
| `data.blockers.ownership` | `oms.approval_request`, `oms.approval_decision`, `oms.audit_event` | SELECT | no confirmado |
| `data.blockers.resolution` | `oms.audit_event` | SELECT | no confirmado |
| `data.references.list` | `oms.document_ref`, `oms.evidence_ref` | SELECT | no confirmado |
| `data.references.detail` | `oms.document_version` | SELECT | no confirmado |
| `data.evidence.detail` | `oms.evidence_ref`, `oms.outcome_assessment`, `oms.execution_attempt` | SELECT | no confirmado |
| `data.references.open` | `oms.document_ref` | SELECT + política de apertura | política ausente |
| `data.recovery.read` | reutiliza la fuente del recurso | — | depende del recurso |

## Funciones confirmadas

Sólo dos funciones de lectura/escritura están en el inventario del baseline:

| Función | Uso | Nota |
| --- | --- | --- |
| `oms.get_task_status` | `task.read.status` | única lectura confirmada; no cubre las 27 capacidades |
| `oms.register_attempt` | `task.attempt.start` | escritura; la capa DATA nunca la llama |

No existe `portal_list_projects`, `portal_list_tasks` ni ninguna función equivalente en
el baseline. No se ha inventado ninguna: la fuente autorizada son las tablas anteriores
con SELECT, pendiente de concesión.

## Enlace de aceptación (defecto detectado)

`oms.outcome_assessment` **no tiene** columna `work_item_id`. La aceptación se enlaza por
`oms.outcome_assessment.execution_attempt_id → oms.execution_attempt.work_item_id`.
Un lector que filtre resultados por `work_item_id` directamente estaría inventando esa
columna; el adaptador exige el join.

## Validación de forma

Cada fila se valida contra la lista de columnas reales de su tabla. Una fila con una
columna no declarada se rechaza (`invalid_document`), no se proyecta. Un `SELECT` se
construye con plantilla fija y parámetros enlazados; no hay interpolación de valores.
