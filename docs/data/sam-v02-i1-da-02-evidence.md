# SAM-V02-I1-DA-02 — Contratos completos y adaptadores de datos

- **Unidad:** SAM-V02-I1-DA-02 (P0). **Rol:** Data & APIs. **Fecha:** 2026-12-08.
- **Base preservada:** commits locales de esta unidad sobre `3e1d861`, 3.828 líneas y 32
  pruebas aprobadas del paquete `apps/sam-portal-data`. Bundle verificado en
  `.freebuff/exports/fb-da-i1-da02/fb-da-i1-da02.bundle`; su digest se publica en
  `.freebuff/exports/fb-da-i1-da02/BUNDLE.sha256`, fuera del árbol versionado para que
  no quede obsoleto al commitear.
- **Naturaleza:** propuesta ejecutable. No se adoptó pin, contrato físico ni migración;
  no se modificó OMS, producción, ni el portal.

## 1. Qué se entrega

| Actividad | Artefacto | Estado |
| --- | --- | --- |
| 1. Preservar | commit `bf52db6`, bundle verificado, escaneo de credenciales limpio | hecho |
| 2. Publicar rama | — | **bloqueado**: sin credencial válida en el clon |
| 3. Consultar las 27 historias | página consolidada leída (27 HU, 306 AC, NFR de bloques A–D) | hecho |
| 4. Contratos de las 19 superficies | `contract/v1/portal-data.v1.json`, `operations.v1.json` | hecho, propuesto |
| 5. Compatibilidad f1bc37e ↔ d5492fd | `src/compatibility.mjs`, `docs/data/contract-compatibility.md`, 5 pruebas | hecho |
| 6. DEF-01 y DEF-02 | `src/owner.mjs`, `src/coverage.mjs`, contrato, 5 pruebas | hecho |
| 7. Adaptadores OMS | `src/oms-source.mjs`, `src/oms-shape.mjs`, `docs/data/oms-read-contract.md` | interfaces y pruebas aisladas; binding pendiente |
| 8. Conjunto para FB VPS | 27 pares solicitud/respuesta verificables + `contract/v1/README.md` | hecho |
| 9. Pruebas funcionales, contrato, seguridad, aislamiento, integridad, rendimiento | 56 pruebas | 56 pass, 0 fail |
| 10. Evidencia en las 27 historias | página consolidada + bloque por historia | hecho |

## 2. Contrato de datos

- **19 superficies**, **27 operaciones** (una por historia), **306 AC** referenciados.
- Cada operación tiene una definición de respuesta propia en `$defs`, con envoltura
  estricta (`additionalProperties: false`): un campo no declarado se rechaza.
- Los ids van namespaced `data.*` porque `portal.v1` **ya declara** `projects.list` y
  `tasks.list`. Ningún consumidor debe citar `portal.v1` para una capacidad DATA.
- Los 27 pares de ejemplo se generan ejecutando los lectores reales sobre el par
  sintético pinneado y filas con forma OMS, y se validan contra el esquema. `--check`
  falla si el contrato o un ejemplo se desincroniza del código.
- Verificación: `node scripts/build-contract.mjs --check` → 56 archivos corrientes,
  27 operaciones validadas.

### Superficies y autoridad

| Superficie | Historias | Autoridad | Disponibilidad |
| --- | --- | --- | --- |
| identity | DA-01 | verificador de servidor | código listo, binding pendiente |
| authorization | DA-02, DA-03 | membresía derivada en servidor | código listo, binding pendiente |
| traceability | DA-05 | membresía derivada | código listo, binding pendiente |
| directory-catalog | DA-12, DA-13 | membresía derivada | código listo, binding pendiente |
| directory-definition | DA-14 | rúbrica acreditada | **bloqueado**: falta rúbrica |
| directory-deployments | DA-15, DA-16 | membresía derivada | código listo, binding pendiente |
| directory-exceptions | DA-17 | membresía derivada | código listo, binding pendiente |
| projects | DA-06, DA-07, DA-09 | portal.v1 | snapshot disponible |
| work-items | DA-08, DA-10, DA-11 | portal.v1 | snapshot disponible |
| blockers | DA-18, DA-19, DA-20 | baseline OMS | código listo, binding pendiente |
| blocker-ownership | DA-21 | baseline OMS | código listo, binding pendiente |
| blocker-resolution | DA-22 | baseline OMS | código listo, binding pendiente |
| references | DA-23, DA-24 | baseline OMS | código listo, binding pendiente |
| evidence | DA-25 | baseline OMS | código listo, binding pendiente |
| source-access | DA-26 | política de apertura | **bloqueado**: falta política |
| recovery | DA-27 | membresía derivada | código listo, binding pendiente |
| informational | DA-04 | proyección | listo |
| owner (DEF-01) | DA-06, DA-08, DA-21 | proyección | listo |
| coverage (DEF-02) | DA-09, DA-18 | proyección | listo |

## 3. DEF-01 y DEF-02

**DEF-01 — propietario explícito.** `owner.state ∈ {confirmed_named, confirmed_unnamed,
absence_confirmed, unknown, unavailable}`. Reglas que el contrato hace imposibles de
violar: ausencia sin `evidence_ref` se rechaza; etiqueta sin `label_authorized: true` se
rechaza; `confirmed_unnamed` exige referencia y prohíbe etiqueta; `unknown`/`unavailable`
no llevan valor. Un `null` heredado normaliza a `unknown`, nunca a ausencia; un ejecutor
nunca se convierte en propietario. En serialización, una etiqueta no autorizada degrada
a `confirmed_unnamed`.

**DEF-02 — cobertura por colección.** `coverage ∈ {complete, partial, unknown,
unavailable}`. `counts.total` sólo es numérico con cobertura completa o con total
acreditado por la fuente; parcial devuelve `null` con `basis: unknown` y un suelo
conocido ("al menos N"); `unavailable` nunca se convierte en `0`. La parcialidad de
impedimentos no degrada proyectos ni compromisos.

Ambos cambios son **materiales para el contrato**: exigen ratificación de TEL y, cuando
se adopten en `portal.v1`, un pin nuevo. Aquí se implementan en la capa DATA y en
`portal-data.v1`, sin tocar el pin.

## 4. Compatibilidad f1bc37e ↔ d5492fd

Comparación estructural desde los objetos git, siguiendo `$refs` transitivos:

| Operación portal.v1 | f1bc37e → d5492fd | d5492fd → f1bc37e | Motivo |
| --- | --- | --- | --- |
| `projects.list` | legible | no garantizado | d5492fd emite `source/mode/authorization` sintéticos |
| `tasks.list` | legible | no garantizado | idem |
| `settings.catalog` | legible | no garantizado | idem |
| `supervision.overview` | legible | no garantizado | idem |

- Ambas revisiones declaran **10 operaciones** y **15 recursos**; ninguna declara las 19
  superficies DATA.
- 31 de 33 definiciones son idénticas; `provenance` y `counts` cambian. El cambio de
  `provenance.source` es `const → enum` que conserva el valor antiguo: es un
  ensanchamiento, no una ruptura para el productor anterior.
- `d5492fd` añade `field_provenance` y falla cerrado ante un campo no mapeado; eso es
  comportamiento del validador, no cambio de forma.
- Conclusión operativa: un payload de `f1bc37e` valida bajo `d5492fd`; lo contrario no
  está garantizado porque `d5492fd` puede emitir valores sintéticos que `f1bc37e`
  rechaza. Un consumidor cita su revisión, nunca "portal.v1" a secas.

## 5. Adaptadores OMS

- Se declara el objeto y el privilegio exactos de cada operación (`READ_PLAN`). Sin
  concesión, la lectura devuelve `unavailable` + `authorization_required`; nunca una
  página vacía.
- **Autorización exacta pendiente:** `SELECT` sobre `oms.principal`,
  `oms.workspace_membership`, `oms.work_item_event`, `oms.agent_profile`,
  `oms.agent_deployment`, `oms.project`, `oms.work_item`, `oms.execution_attempt`,
  `oms.acceptance_criterion`, `oms.blocker`, `oms.work_item_relation`,
  `oms.approval_request`, `oms.approval_decision`, `oms.audit_event`,
  `oms.document_ref`, `oms.document_version`, `oms.evidence_ref`,
  `oms.outcome_assessment` (detalle en `docs/data/oms-read-contract.md`).
- No existe `portal_list_projects`/`portal_list_tasks` en el baseline: no se inventan.
  La única lectura confirmada es `oms.get_task_status`.
- **Defecto detectado y resuelto en el adaptador:** `oms.outcome_assessment` no tiene
  `work_item_id`; la aceptación se enlaza vía `oms.execution_attempt`.
- Cada fila se valida contra las columnas reales de su tabla; una columna no declarada
  se rechaza. El SQL es plantilla fija con parámetros enlazados.

## 6. Pruebas y mutaciones

`cd apps/sam-portal-data && node --test` → **56 tests · 56 pass · 0 fail · 0 skip**.

Cobertura nueva: contrato (7), compatibilidad (5), OMS (6), DEF-01/02 (4), NFR (2),
además de las 32 previas.

Mutaciones ejecutadas (cada una rompe la suite y se restaura byte a byte):

| Mutación | Prueba que debe fallar | Resultado |
| --- | --- | --- |
| exigir `label_authorized: false` en `confirmed_named` | contrato/ejemplos | ver §6.1 |
| anular la comprobación de concesión en el adaptador | `k-oms` | ver §6.1 |
| devolver un total con cobertura parcial | `l-def` | ver §6.1 |

### 6.1 Resultados

Ver `docs/data/da-02-mutation-log.md` para la salida literal y los códigos de salida.

## 7. NFR medidos (no certificados)

- Lista de 1.000 impedimentos, 3 vínculos por impedimento, 10 calentamientos y 100
  peticiones: p50 ≈ 2 ms, p95 ≈ 4 ms, máximo ≈ 9 ms en este host. Presupuesto de Bloque C
  para el primer resultado permitido: p95 ≤ 2.000 ms.
- Lista de proyectos con 20.000 filas y filtro: p95 ≈ 215–763 ms (varía por corrida).
- **No es certificación:** el entorno no es el pinneado, no hay 5 sesiones concurrentes
  reales y el presupuesto es de UI/servicio completo, no sólo del lector.

## 8. Bloqueos y límites

1. **Publicación:** sin credencial válida no hay rama ni PR. El bundle saneado es el
   artefacto de transferencia.
2. **Ratificación:** `portal-data.v1`, DEF-01 y DEF-02 son propuestas; ningún cambio de
   contrato se adoptó como baseline.
3. **OMS real:** sin concesiones SELECT ni funciones de lectura, no hay integración. Los
   AC de las 27 historias siguen **NOT RUN** contra OMS real.
4. **Rúbrica de definición** (DA-14) y **política de apertura** (DA-26) no existen en el
   baseline: se devuelve `unknown`/`denegación`, no se inventan.
5. **QA independiente** no ha reejecutado nada de esto.

## 9. Reconciliación del artefacto (DA-03, 2026-12-08)

El informe a Dirección cita `c3ffd95`; Notion registró `f97b7b8`. La comparación de
árboles muestra que `apps/sam-portal-data` es **idéntico** en ambos commits (diff
vacío): el paquete DATA es el mismo. La diferencia está fuera del paquete: `f97b7b8`
añade 697 líneas en `apps/sam-oms-portal` y un cambio en esta evidencia, arrastrando el
estado sucio del portal que el mandato DA-02 prohibía commitear.

Por tanto el commit limpio y definitivo de DA-02 es **`c3ffd95`**, y el bundle
`59bfda4c…` corresponde a ese árbol. `f97b7b8` no se cita como artefacto de entrega.
Detalle completo en `docs/data/sam-v02-i1-da-03-evidence.md` §1.
