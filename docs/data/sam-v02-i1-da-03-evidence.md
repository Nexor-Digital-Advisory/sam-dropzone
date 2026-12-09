# SAM-V02-I1-DA-03 — Contract completion & OMS integration

- **Unidad:** SAM-V02-I1-DA-03 (P0). **Rol:** Data & APIs. **Fecha:** 2026-12-08.
- **Base preservada:** paquete DATA de `c3ffd95` (19 superficies, 27 operaciones,
  306 AC referenciados, 56 pruebas). No se repite el desarrollo anterior.
- **Naturaleza:** propuesta ejecutable y verificada con datos sintéticos. No se adoptó
  pin, contrato físico ni migración; no se modificó OMS, producción, permisos ni el
  Backend.
- **Estado:** IMPLEMENTED · VERIFIED (synthetic) · **AC NOT RUN contra OMS real** ·
  sin PASS de aceptación.

## 1. Reconciliación del commit definitivo DA-02

El informe a Dirección cita `c3ffd95` y Notion registra `f97b7b8`. La comparación de
árboles resuelve la discrepancia:

| Commit | Árbol | `apps/sam-portal-data` | Veredicto |
| --- | --- | --- | --- |
| `c3ffd95` | `dfc25ea5…` | 103 archivos, paquete limpio | **definitivo DA-02** |
| `f97b7b8` | `7925a485…` | **idéntico** a `c3ffd95` (diff vacío) | no definitivo |

`f97b7b8` no es un paquete DATA distinto: su diff contra `c3ffd95` son 697 líneas en
`apps/sam-oms-portal` (`app.mjs`, fixtures, tests) y un cambio en la evidencia DA-02.
Es decir, arrastra el estado sucio del portal que el mandato DA-02 prohibía commitear.
El paquete DATA es el mismo; el commit limpio y citable es **`c3ffd95`**. El bundle de
DA-02 (`59bfda4c…`) corresponde a ese árbol.

El commit definitivo de DA-03 es el commit que contiene este documento; su SHA completo
y el hash del bundle se publican en Notion y en
`.freebuff/exports/fb-da-i1-da-03/BUNDLE.sha256`, fuera del árbol versionado para que
no queden obsoletos al commitear.

## 2. Actividades del mandato

| # | Actividad | Artefacto | Estado |
| --- | --- | --- | --- |
| 1 | Consolidar `portal.v1` + DATA | `contract/public/portal.v1.1.json` | hecho |
| 2 | v1.1 si compatible; v2.0 si ruptura | `docs/data/da-03-contract-decision.md` | v1.1, ruptura demostrada: 0 |
| 3 | Conservar `portal-data.v1` como interno | `contract/v1/portal-data.v1.json` | hecho |
| 4 | OpenAPI 3.1, schemas, validadores, ejemplos | `portal.v1.1.openapi.json`, `examples/`, `src/schema.mjs` | hecho |
| 5 | DEF-01 propietario obligatorio | `src/creation-invariant.mjs` | hecho, read-only |
| 6 | DEF-02 segunda lectura + aviso | `src/recovery-read.mjs` | hecho, canal inyectado |
| 7 | DA-14 rúbrica simplificada | `src/definition-rubric.mjs` | hecho |
| 8 | DA-26 política simplificada | `src/open-policy.mjs` | hecho |
| 9 | Compatibilidad con Backend Node.js | `docs/data/da-03-backend-compatibility.md` | 0 conflictos; 0/27 rutas montadas |
| 10 | Entrega a FB VPS por canal privado | `.freebuff/exports/fb-da-i1-da-03/` | artefacto listo; **canal no configurado** |
| 11 | Integrar readers reales según SQL | `src/oms-source.mjs` | interfaces listas; **faltan 18 grants SELECT** |
| 12 | Pruebas funcionales, contrato, seguridad, integridad, rendimiento | `node --test` | **83 pass, 0 fail** |
| 13 | Evidencia y publicación | este documento + Notion + commit local | evidencia hecha; **push bloqueado** |

## 3. Contrato público

- `portal.v1.1`: **37 operaciones** (10 originales + 27 DATA), **79 definiciones**
  (33 originales + 46 DATA), **27 rutas** `/v1/data`.
- Las 10 operaciones y 33 definiciones de `portal.v1` son byte a byte idénticas.
- Las 46 definiciones DATA van prefijadas `data_`; no hay colisión.
- Todos los ejemplos públicos declaran `contract_version: "portal.v1.1"` y validan
  contra el esquema público.
- `contract/public/manifest.json` fija 56 artefactos (27 solicitudes, 27 respuestas,
  contrato y OpenAPI) con sha256 verificable.
- `node scripts/build-contract.mjs --check` → `113 files, 27 operations validated`.

### Decisión de rutas

`portal.v1` declara operaciones lógicas sin ruta. Para que OpenAPI no invente rutas ni
pise `GET /v1/projects`, las 27 capacidades DATA se publican bajo `/v1/data/...`. Las
10 operaciones de `portal.v1` se listan como `x-portal-operations` con `path: null`.

## 4. DEF-01 — propietario obligatorio en creación (D-I1-02)

`src/creation-invariant.mjs` implementa la regla, no el flujo de creación:

- el propietario se deriva del **usuario solicitante verificado**;
- solo un principal humano verificado puede originar la creación;
- un `requested_owner_ref` distinto del solicitante se rechaza;
- un ejecutor nunca se convierte en propietario;
- `absence_confirmed`, `unknown` y `unavailable` no son estados válidos de alta;
- no hay backfill masivo: el propietario ausente se clasifica como excepción de
  integridad y se deja para I4/WF-001;
- no se escribe ni se modifica ningún proyecto.

## 5. DEF-02 — recuperación acotada (D-I1-03)

`src/recovery-read.mjs`:

- se activa solo con cobertura `partial` o `unknown`;
- hace **como máximo una** segunda lectura, con el mismo ámbito verificado y el mismo
  cursor estable (o total acreditado de forma independiente);
- revalida permiso antes de reintentar;
- no reintenta denegación, revocación, fuente indisponible, error permanente ni
  mutación;
- deduplica identidades confirmadas por `id`;
- si persiste, emite **un** aviso saneado al canal autorizado, con correlación hash,
  mínimo conocido y sin identificadores de registro ni de workspace;
- no inventa total numérico: `null` + `basis: unknown` salvo cobertura completa o total
  acreditado;
- no añade caché, polling, SLA ni persistencia.

El canal real no está conectado: `notifyAdministrator` es inyectable y, sin él, el
resultado declara `no_authorized_channel`.

## 6. DA-14 — rúbrica mínima de definición (D-I1-06)

`src/definition-rubric.mjs` reutiliza los cinco grupos P02 y la aplicabilidad por tipo:

- `UNDEFINED` solo con evidencia afirmativa de definición insuficiente;
- `PARTIALLY_DEFINED` con requisitos o validación pendientes registrados;
- `DEFINED` solo con rúbrica aplicable completa y validación humana registrada;
- `UNKNOWN` si falta rúbrica, evidencia o no hay elementos registrados;
- `UNAVAILABLE` si la fuente no está disponible; `WITHHELD` si el permiso fue revocado;
- una etiqueta «defined» nunca certifica `DEFINED`;
- no hay scoring, certificación automática, edición ni nueva rúbrica por tipo.

Los 10 oráculos de HU-03-03 están cubiertos en `tests/q-definition.test.mjs`, incluida la
separación definición/despliegue y la inmutabilidad de la lectura.

## 7. DA-26 — apertura simplificada (D-I1-07)

`src/open-policy.mjs` y `src/references.mjs`:

- solo HTTPS, sin credenciales en URL, sin puerto no estándar;
- proveedor reconocido (Notion, GitHub) y subdominios;
- rechazo de redirecciones absolutas a otro proveedor;
- autorización de contenido y de divulgación del destino evaluadas en el momento;
- revocación en la apertura falla cerrado y no devuelve href;
- enlace roto y fuente indisponible se distinguen;
- revisión histórica se etiqueta como no vigente;
- se informa `navigation: "launched"` y `content_read: false`: abrir una pestaña no
  acredita lectura;
- el contenido es dato, no instrucción; no se transfieren secretos ni se copia el
  documento.

Los 12 oráculos de HU-09-04 están cubiertos en `tests/r-open-policy.test.mjs`.

## 8. Compatibilidad con el Backend Node.js

`docs/data/da-03-backend-compatibility.md` (inspección estática, sin ejecutar el
Backend):

- contrato del Backend: `portal.v1`;
- fuentes: `oms.portal_list_projects`, `oms.portal_list_tasks`;
- adaptadores: `listProjects`, `listTasks`;
- operaciones DATA servidas como `data.*`: **0/27**;
- con composición de fuente en el Backend: **2/27**;
- conflictos de id o ruta: **0**.

El contrato es compatible de forma aditiva: FB VPS debe montar las 27 rutas
`/v1/data/...`; no debe remapear `data.projects.list` a `projects.list`. No se modificó
ningún archivo del Backend.

## 9. Pruebas

```bash
cd apps/sam-portal-data
node --test
```

Resultado: **83 tests, 83 pass, 0 fail, 0 skip**.

| Archivo | Cobertura |
| --- | --- |
| `tests/n-public-contract.test.mjs` | 7 pruebas: aditividad, namespace, OpenAPI, ejemplos, manifiesto, decisiones |
| `tests/o-creation.test.mjs` | 4 pruebas DEF-01 |
| `tests/p-recovery.test.mjs` | 6 pruebas DEF-02 |
| `tests/q-definition.test.mjs` | 4 pruebas DA-14 / 10 oráculos |
| `tests/r-open-policy.test.mjs` | 4 pruebas DA-26 / 12 oráculos |
| `tests/s-backend.test.mjs` | 2 pruebas de compatibilidad estática |
| suite previa | 56 pruebas preservadas |

## 10. Seguridad e integridad

- Cero escrituras de negocio, migraciones, cambios de permisos o de infraestructura.
- Cero llamadas de red y cero consultas OMS reales.
- Cero secretos en contrato, ejemplos, avisos o documentos.
- Cero archivos de `apps/sam-oms-portal` o `apps/sam-oms-portal-api` modificados.
- Denegación prevalece; un fallo de política cierra el acceso.
- Los ejemplos son sintéticos y se declaran como tales; no son evidencia de integración.

## 11. Entrega a FB VPS

`node scripts/deliver-vps.mjs` produce:

- `.freebuff/exports/fb-da-i1-da-03/` con contrato público, OpenAPI, ejemplos, esquema
  interno, evidencia, `DELIVERY.md` y `SHA256SUMS`;
- `.freebuff/exports/fb-da-i1-da-03.tar.gz` y su `.sha256`.

El paquete está listo para el canal privado. **El canal privado autorizado no está
configurado en este entorno**, por lo que no se realizó transferencia alguna.

## 12. Bloqueos y límites

- **Publicación:** sin credencial válida en el clon; no hay push, rama remota ni PR.
- **Ratificación:** `portal.v1.1` y las políticas DEF-01/DEF-02/DA-14/DA-26 son
  candidatas; requieren ratificación TEL/Dirección y repin conjunto.
- **OMS real:** faltan las 18 concesiones `SELECT`; solo `oms.get_task_status` es lectura
  confirmada. Los AC siguen **NOT RUN** contra OMS.
- **Backend:** 27 rutas `data.*` sin montar; es trabajo de FB VPS.
- **QA:** no hay aceptación independiente ni certificación PG0/PG4.
- **Rendimiento:** las mediciones previas siguen siendo medidas, no umbrales
  certificados; no se repiten aquí.

## 13. Reproducción

```bash
cd apps/sam-portal-data
node --test
node scripts/build-contract.mjs --check
node scripts/verify-backend.mjs
node scripts/deliver-vps.mjs
```

## 14. Integración SQL–DATA sobre lectores controlados

Artefactos SQL recuperados del checkpoint SQL-CP03 (la URL indicada resuelve a
`TPO-REQ-012`, que contiene el checkpoint; no existe una página independiente
`OMS-I1-READ-ENABLEMENT-001` accesible con este token):

| Artefacto | sha256 |
| --- | --- |
| `infra/vps/migrations/proposals/portal-v1/0004_portal_session_reads.sql` | `f7f5fe39d3e4cde1d5134a7a8d93feda6f8811d0549c91846c40e4845ba9fdb1` |
| `tests/portal-data/test_portal_session_reads.sql` | `7c1c3f50978f96ef8e595992ca09d402c088b9eb8649ea70b849c5d06610a416` |

La integración se hizo sobre un candidato aislado (`src/sql-readers.mjs`) que enlaza
las operaciones DATA con las dos funciones lectoras controladas. No se añadió ningún
`SELECT` directo sobre las 18 tablas OMS.

| Aspecto | Resultado |
| --- | --- |
| Operaciones conciliadas | 27/27 |
| Con lector controlado | 2/27 (`data.projects.list`, `data.work-items.list`) |
| Sin lector | 25/27 → `unavailable/controlled_reader_not_available`, nunca página vacía |
| Conflictos de identificador o ruta | 0 |
| Cambios de forma en `portal.v1.1` | 0 |
| SELECT directos nuevos | 0 |
| Suite | 90 pruebas, 90 pass, 0 fail |
| Runtime contra PostgreSQL | **NOT RUN** — migración *proposal only*, sin base ni `EXECUTE` |

Conciliación de parámetros y respuesta: el workspace procede de la sesión autenticada
(no del request); `limit/status/priority/cursor` son capacidades del lector no
declaradas en el contrato (residual R1); `SAM02` → `not_authorized`, `SAM03` →
`invalid_query`; los campos de fila que la entidad publicada no declara
(`workspace_id`, `objective`, `portfolio_id`, `target_date`, `sponsor_principal_id`,
`description`, `target_at`, `baseline_version`, `created_at`) se descartan en la
proyección y la suite valida cada envelope contra el esquema público.

Residuales: R1 parámetros del lector sin publicar; R2 25 operaciones sin lector
controlado; R3 binding físico y `EXECUTE` no demostrados; R4 campos descartados en la
proyección; **R5 bloqueante**: el handoff de `OMS-I1-READ-ENABLEMENT-001` cita el
candidato `bc2527dc3ffe62f59a2938a87f5b48162fe8697e` y la interfaz genérica
`oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text)`, pero ese
objeto no resuelve en este clon (`git cat-file` falla) y la función no está en el árbol,
por lo que no se probó; su parámetro DA-ID es la vía natural para las 25 restantes. El manifiesto conjunto pasa a registrar `sql_integration` con estado
`compatible_partial`, 2/27, 0 conflictos y los hashes SQL anteriores.

```bash
cd apps/sam-portal-data
node scripts/verify-sql-integration.mjs
node --test tests/t-sql-readers.test.mjs
node scripts/deliver-sql.mjs
```
