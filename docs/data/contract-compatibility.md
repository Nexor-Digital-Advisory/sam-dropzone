# Compatibilidad contractual f1bc37e ↔ d5492fd

Generado por `apps/sam-portal-data/scripts/compare-contracts.mjs` desde los objetos git.
No se hace checkout, no se modifica ningún contrato y no se adopta ningún pin.

- Revisión A: `f1bc37e7b259f5f5e7337d0ac8e921018bf0e547` (node-gateway), contrato `urn:sam:portal:contract:1`, 15 recursos, 10 operaciones.
- Revisión B: `d5492fdef2ab563595fcfac0aea4eefdb22486c0` (portal-preview (pinned)), contrato `urn:sam:portal:contract:1`, 15 recursos, 10 operaciones.

## Veredicto

Ambas revisiones declaran las mismas 10 operaciones de escritura y lectura de portal.v1;
ninguna declara las 19 superficies DATA de I1. Por tanto **ningún consumidor puede citar "portal.v1"
para las 27 historias DATA**: el contrato de datos es `portal-data.v1` (19 superficies,
27 operaciones), que es aditivo y no enmienda el pin.

| Operación | A → B legible | B → A legible | Motivo |
| --- | --- | --- | --- |
| `projects.list` | sí | no | A→B: compatible; B→A: required_field_or_enum_removed |
| `tasks.list` | sí | no | A→B: compatible; B→A: required_field_or_enum_removed |
| `settings.catalog` | sí | no | A→B: compatible; B→A: required_field_or_enum_removed |
| `supervision.overview` | sí | no | A→B: compatible; B→A: required_field_or_enum_removed |

## Cambios estructurales entre A y B

- Operaciones añadidas: ninguna.
- Operaciones retiradas: ninguna.
- Definiciones sin cambios: pagination, project, task, assignment, attentionItem, settingsPlatform, settingsEnvironment, toolCounts, mcpCounts, integrationCounts, permissionCounts, projectsResponse, tasksResponse, settingsResponse, supervisionResponse, projectsQuery, tasksQuery, usageObservation, usageAggregate, usageResponse, projectCreate, projectUpdate, taskCreate, taskUpdate, taskAssign, taskCriteriaPublish, criterionInput, projectMutation, taskMutation, taskAssignment, errorResponse.

- `provenance`: requeridos +[] −[]; rutas añadidas 1, retiradas 0; enums +[provenance.properties.source.const->enum:"postgresql:oms", provenance.properties.mode.enum:"synthetic", provenance.properties.authorization.enum:"none"] −[].
- `counts`: requeridos +[] −[]; rutas añadidas 1, retiradas 0; enums +[] −[].

## Qué debe hacer cada consumidor

| Consumidor | Contrato que puede citar | Qué no puede asumir |
| --- | --- | --- |
| portal-preview (pin d5492fd) | `portal.v1` @ `d5492fd` para projects/tasks; `portal-data.v1` para las 27 capacidades DATA | Que un consumidor antiguo acepte `source=synthetic:fixture`, `mode=synthetic` o `authorization=none`: A los rechaza |
| node-gateway (f1bc37e) | `portal.v1` @ `f1bc37e` para projects/tasks | Que exista `field_provenance` o el ledger del pin: B los añade y falla cerrado ante un campo no mapeado |
| FB VPS (nuevo) | `portal-data.v1` + `portal.v1` @ `d5492fd` como fuente de verdad de proyectos y compromisos | Que existan operaciones DATA en portal.v1: no existen en ninguna de las dos revisiones |

## Operaciones DATA cubiertas por el contrato nuevo

`identity.principal`, `authorization.scope`, `authorization.revocation`, `informational.states`, `traceability.events`, `directory.actors.list`, `directory.actors.get`, `directory.definition.get`, `directory.deployments.list`, `directory.operations.get`, `directory.exceptions.list`, `projects.list`, `projects.resolve`, `projects.detail`, `work-items.list`, `work-items.resolve`, `work-items.detail`, `blockers.list`, `blockers.resolve`, `blockers.detail`, `blockers.ownership`, `blockers.resolution`, `references.list`, `references.detail`, `evidence.detail`, `references.open`, `recovery.read`

## Límites

- La comparación es estructural (requeridos, propiedades, enums, operaciones). No certifica
  comportamiento en runtime ni sustituye una prueba de integración con OMS real.
- `f1bc37e` no publica `field_provenance`; `d5492fd` sí, y falla cerrado ante un campo no mapeado.
  Eso no cambia los bytes de los fixtures de projects/tasks, pero sí cambia lo que un validador acepta.
