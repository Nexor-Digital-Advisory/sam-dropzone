# P6-SVC-01 — Handoff de integración backend portal.v1

Fecha: 2026-11-30 · Entorno: contenedor FreeBuff VPS, `/workspace/SAM` · Sin git, sin PostgreSQL, sin despliegue.

## 1. Estado del árbol y artefacto

`/workspace/SAM` es un árbol materializado **sin `.git`** y el contenedor no tiene binario `git`, así que
**branch y HEAD no son reportables**. Lo que sí existe es el artefacto entregable:

| Artefacto | Valor |
|---|---|
| Patch | `/workspace/pv1-svc-01-r3.patch` · 22 archivos · 124 307 bytes · 2 897 líneas |
| SHA-256 del patch | `ba8bf521384642b9a50c32b50a467ca8d792269387b7844b75f15aa4c0943b78` |
| Regeneración | `PATCH_OUT=/tmp/x.patch node /workspace/gen-patch.mjs` → mismo hash |
| Reconstrucción | 22/22 archivos reproducidos byte a byte desde el patch (0 mismatch) |

El patch cubre `apps/sam-oms-portal-api/` completo (contrato vendorizado, `src/`, `package.json`) y
`tests/portal-api/`. **Publicación: bloqueo.** No hay binario `git` en el entorno ni copia con historial
para abrir una PR; la rama base de esta historia tampoco está fijada aquí (el PR #8 de DATA apunta a
`codex/portal-v1-baseline`, no al destino de SVC). Se entrega patch + hash reproducible.

## 2. Rutas HTTP realmente existentes

Verificadas ejecutando `node src/server.mjs` en `127.0.0.1:8791` (no por lectura de código):

| Método | Ruta | Respuesta observada | Datos |
|---|---|---|---|
| GET | `/healthz` | `200` `{status:ok, contract_version:portal.v1, contract_status:"READY FOR REVIEW", read_only:true, accepted_production:false}` | operativo, fuera del contrato |
| GET | `/v1/projects` | `200`, 3 items | fixture |
| GET | `/v1/tasks` | `200`, 8 items | fixture |
| GET | `/v1/tasks?limit=2` | `200`, 2 items + `page.next_cursor` | fixture |
| GET | `/v1/projects/<uuid>` | `404 not_found` | **no existe lectura por id** |
| GET | `/v1/agents` | `404 not_found` | recurso fuera de esta historia |
| POST | `/v1/tasks` | `405` + `Allow: GET` | sin superficie de escritura |

Solo hay dos recursos (`projects`, `tasks`), solo colección y solo lectura. No existen
`/v1/projects/:id`, `/v1/tasks/:id`, `/v1/settings`, `/v1/supervision`, `/v1/usage`, escrituras ni
endpoint de chat.

## 3. Procedencia que se emite hoy

```
source=synthetic:fixture
mode=synthetic
authorization=none
scope={label:"Synthetic fixture scope; no real workspace", workspace_id:<uuid sintético estable>}
observed_at=null                   (nada fue observado; no se reclama timestamp)
counts={total:null, basis:unavailable}
read_only=true
```

Deltas declarados frente al contrato pinneado (en `src/contract.mjs`, `PROVENANCE_DELTAS`):
**D1** `source` (el contrato fija `postgresql:oms`), **D2** `mode` (contrato: `snapshot|live`),
**D3** `authorization` (contrato: `server_authorized_scope|trusted_operator_projection`),
**D4** `observed_at` (contrato exige `date-time`).
El servicio **se niega a emitir** un documento con cualquier otra desviación (`assertEmittable`).

### Resolución 2026-12-02 — la duda de *Questions*

Se adopta el vocabulario de la instrucción del 2026-11-30 en el mock: `mode=synthetic`,
`authorization=none`, `observed_at=null`, `counts.total=null`, `counts.basis=unavailable`.
Razón: es la única variante que no afirma una lectura de PostgreSQL, una observación ni un scope
autorizado que no existen; describir el fixture con vocabulario del contrato era más engañoso que
el delta. Consecuencias, ya aplicadas en el árbol:

- **D2 y D3** cambian de valor, no de campo (`fixture`→`synthetic`, `synthetic_no_session`→`none`).
- **D4 nuevo**: el contrato no puede expresar "no observado" (`observed_at` es `date-time` obligatorio).
  Se registra como cuarto delta en `PROVENANCE_DELTAS`; no se toca el contrato pinneado.
- `counts.total=null` con `basis=unavailable` **no** es delta: el contrato ya lo permite.
- La regla "cero solo si se midió una colección vacía" se cumple dejando de publicar conteos, no
  publicando ceros.

Propuesta a DATA: aceptar los cuatro valores en `provenance` (o marcar `observed_at` como
`["string","null"]`) para que el mock deje de ser un delta en PV1-SVC-04. Mientras no se repinee,
`assertEmittable` mantiene la lista cerrada de cuatro desviaciones.

## 4. Delta con el pin nuevo `d52b7b5`

La instrucción de P6 pide para el mock `mode=synthetic`, `authorization=none`, `observed_at=null`,
`counts.total=null` y `counts.basis=unavailable`. El contrato vendorizado no lo admite tal cual:

- `observed_at:null` rompe `format: date-time` → es el delta **D4**, ya registrado en
  `PROVENANCE_DELTAS` (antes el servicio habría devuelto `500 internal`).
- `counts.total:null` con `basis=unavailable` es legal en el contrato; deja de publicarse la medición
  del fixture (`3`/`8`) y se cumple “cero solo si se midió una colección vacía” no publicando ceros.
- `mode=synthetic` y `authorization=none` son los valores de D2/D3 que se emiten desde el 2026-12-02.

Estado: **resuelto e implementado** (ver §3). El mock ya emite ese vocabulario y la suite fija la lista
cerrada de cuatro deltas; el contrato pinneado no se modificó.

## 5. Contrato y pin

- `PIN.json`: `source_commit f1bc37e7b259f5f5e7337d0ac8e921018bf0e547`, copia byte-idéntica;
  `counter` candidate `508d78a…` registrado y **no adoptado** (los consumidores no deben repinnear en silencio).
- `contract-manifest.v1.json`: `status READY FOR REVIEW`, contrato `portal-contract.v1.json`
  (51 123 bytes) `sha256 bc1801b1517942f4a02eee085726cce8b2bb0c64e24cd993081bfcebd58e8bf3`, que coincide
  con el archivo real.
- El commit `d52b7b5…` (PR #8) **no está** en este árbol ni en `contracts/portal/v1/`: el loader aún
  sirve la copia vendorizada, tal como exige “no seguir el HEAD móvil”.
- Fixtures: **30 expectativas declaradas** (14 válidas, 16 inválidas) y **8 vendorizadas**
  (3 válidas + 5 inválidas). Las rutas sintéticas canónicas
  `contracts/portal/v1/fixtures/synthetic/{projects,tasks}.response.json` **no están en el árbol**: no se
  sirven.

## 6. Qué falta para sesión autenticada y OMS real

| Pieza | Estado |
|---|---|
| Sesión autenticada / identidad | **ausente**: `http.mjs` no lee cuerpo ni evalúa sesión |
| Scope derivado en servidor | **ausente** (PV1-SVC-02); hoy `scope` es un literal sintético |
| Lectura `postgresql:oms` | **ausente**: solo `reference/oms/baseline_schema.sql` como referencia de esquema, nunca aplicado |
| Respuesta de chat / “Talk to SAM” | **ausente**: no hay endpoint ni capa de conversación |
| Integración UI → API | **ausente**: `apps/sam-oms-portal` lee su propio `data/fixture.json` con `fetch`, no llama a la API |

## 7. Pruebas realmente ejecutadas

```
node --test "../../tests/portal-api/*.test.mjs"
24 tests · 24 pass · 0 fail · 5,29 s   (2026-11-30)
39 tests · 39 pass · 0 fail            (2026-12-02, tras P6-04: sesión, scope, límites)
67 tests · 67 pass · 0 fail            (2026-12-02, + emisor, rotación, recarga de allowlist y automatización)
82 tests · 82 pass · 0 fail            (2026-12-02, + sonda de salud en módulo propio)
```

Incluyen: contrato servido == candidato pinneado, fixtures canónicos validados con los mensajes de DATA,
deltas de procedencia exactamente D1–D4, envelope del contrato, `404/405`, sin superficie de escritura,
sesión/scope/rate limit, emisor privado, rotación de claves y allowlist de IP. Son verificaciones
**offline del productor**: no prueban lectura OMS ni RTO.

## 8. Límites

Sin sesión, identidad, base de datos, permisos, despliegue, merge ni aprobación propia. Ningún mock se
presenta como dato vivo. `accepted_production=false` se mantiene en `/healthz`.
