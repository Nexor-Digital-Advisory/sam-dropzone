# SAM-V02-I1-BE-FULL — Expediente de implementación Backend

| Campo | Valor |
|---|---|
| Asignación | SAM-V02-I1-BE-FULL (P0) |
| Responsable | FB VPS |
| Fecha | 2026-12-08 |
| Backend | `apps/sam-oms-portal-api` — Node ≥ 22, sin dependencias, contrato `portal.v1` |
| Base publicada | `d56383e104260241561ae37f5ed7f28296f515cd` (PR #7) |
| Incremento | rama de preservación `freebuff/fb-i1-r01-preservation` |
| Contrato / pins | **sin modificar**. Solo se consumen |
| Fusiones / despliegues | **0** |
| Suite | `123 tests · 121 pass · 0 fail · 2 skipped` (preexistentes HTTP-06/HTTP-08) |

---

## 1. Estado real por historia

Leyenda: **IMPLEMENTADO** = conducta implementada y acreditada por prueba;
**PARCIAL** = parte de la historia queda fuera del contrato vigente;
**BLOQUEADO** = no hay recurso de contrato ni fuente autorizada, y no se
aproxima con datos inventados.

| # | HU | AC | Estado | Qué hay hoy | Pruebas |
|---|---|---|---|---|---|
| BE-01 | HU-27-01 identidad verificable | 9 | **PARCIAL** | sesión firmada HMAC verificada en servidor, caducidad y desfase acotados, frontera cerrada por defecto, emisor que no acuña tokens inválidos, rechazo de actor/rol/ámbito enviados por el cliente (`forbidden_actor_field`) | 9 (sesión) + 3 (nuevas) |
| BE-02 | HU-27-02 ámbito autorizado | 12 | **PARCIAL** | ámbito derivado de la sesión, `403 out_of_scope` sin datos, lista blanca de recursos, `404` vs `503 unavailable` | 3 (nuevas) + 2 (existentes) |
| BE-03 | HU-27-03 revocación selectiva | 12 | **IMPLEMENTADO** | `jti` por sesión, revocación por sesión y por principal, revalidación en cada petición, persistencia en fichero, CLI `session:revoke`, indistinguible de un token falsificado, auditoría sin secretos | 9 (nuevas) |
| BE-04 | HU-10-02 confirmado/desconocido/indisponible | 12 | **PARCIAL** | códigos distintos para ausencia (`not_found`), indisponibilidad (`unavailable` 503), rechazo (`invalid_request`) y falta de sesión (`unauthenticated`); `counts.basis`; sin trazas ni secretos en la respuesta | 2 (nuevas) + existentes |
| BE-05 | HU-27-04 trazabilidad material | 10 | **BLOQUEADO** | el contrato no declara operación de trazabilidad ni evidencia | — |
| BE-06 | HU-04-01 listado de proyectos | 9 | **PARCIAL** | `projects.list` servido con cursor, orden, límite y procedencia; filtros no: `projectsQuery` sigue en `additive_changes_pending_review` | 23 (api) |
| BE-07 | HU-04-02 identidad de proyecto | 8 | **BLOQUEADO** | sin ruta por ítem (`B-P2-05`): `http.mjs` exige `segments.length === 2` | — |
| BE-08 | HU-05-01 work items del proyecto | 10 | **PARCIAL** | `tasks.list` servido; la relación proyecto↔tarea existe en la fila, el filtro por proyecto no está en el contrato vigente | 23 (api) |
| BE-09 | HU-04-03 detalle de proyecto | 13 | **BLOQUEADO** | requiere ruta por ítem y contrato de detalle | — |
| BE-10 | HU-05-02 identidad de compromiso | 12 | **BLOQUEADO** | ídem BE-07 | — |
| BE-11 | HU-05-03 detalle del compromiso | 14 | **BLOQUEADO** | ídem + `description` excluida del contrato (`PV1-DATA-03`) | — |
| BE-12 | HU-03-01 directorio de agentes | 11 | **BLOQUEADO** | sin recurso de catálogo en el contrato (`G-20`) | — |
| BE-13 | HU-03-02 identidad y perfil | 10 | **BLOQUEADO** | `G-21` | — |
| BE-14 | HU-03-03 estado de definición | 10 | **BLOQUEADO** | `G-22`: la rúbrica no está ratificada | — |
| BE-15 | HU-03-04 deployments | 11 | **BLOQUEADO** | `G-23` | — |
| BE-16 | HU-03-05 situación operacional | 12 | **BLOQUEADO** | `G-24`: sin telemetría autorizada | — |
| BE-17 | HU-03-06 excepciones e histórico | 11 | **BLOQUEADO** | `G-25` | — |
| BE-18 | HU-08-01 listado de impedimentos | 12 | **BLOQUEADO** | sin recurso de bloqueos (`G-29`) | — |
| BE-19 | HU-08-02 identidad de impedimento | 11 | **BLOQUEADO** | `G-30` | — |
| BE-20 | HU-08-03 motivo e impacto | 13 | **BLOQUEADO** | `G-31` | — |
| BE-21 | HU-08-04 responsable y siguiente acción | 12 | **BLOQUEADO** | `G-32` | — |
| BE-22 | HU-08-05 estado y resolución | 13 | **BLOQUEADO** | `G-33` | — |
| BE-23 | HU-09-01 referencias | 11 | **BLOQUEADO** | sin recurso de referencias (`G-34`) | — |
| BE-24 | HU-09-02 procedencia y vigencia | 12 | **BLOQUEADO** | `G-35` | — |
| BE-25 | HU-09-03 valor probatorio | 12 | **BLOQUEADO** | `G-35`/`G-36` | — |
| BE-26 | HU-09-04 abrir fuente original | 12 | **BLOQUEADO** | `G-37`: resolución de destino no contratada | — |
| BE-27 | HU-10-01 recuperación de consulta | 12 | **BLOQUEADO** | `G-38` | — |

Agregado: **1 IMPLEMENTADO · 5 PARCIAL · 21 BLOQUEADO** de 27.
AC: 306 declarados (19 HU y 224 AC legibles en el corpus local; 82 AC de 8 HU
solo conocidos por su recuento, porque sus páginas de Notion no son accesibles
desde esta VPS).

## 2. Lo implementado en esta asignación

### 2.1 Rechazo de identidad declarada por el cliente (BE-01)

`http.mjs` rechaza con **400 `forbidden_actor_field`** veinte nombres de
parámetro con los que un cliente intentaría nombrar al actor o su ámbito
(`actor`, `principal_id`, `role`, `workspace_id`, `scope`, `session`,
`authority_ref`, `approver`, …). Antes se ignoraban en silencio: un llamante
creía haber acotado la lectura y el servidor servía su propio ámbito sin
decírselo. El rechazo ocurre **antes** de componer cualquier documento, así que
la respuesta de error no contiene `items`, `pagination` ni `provenance`.

`unknown_field` (400) cubre el resto de parámetros no definidos.

### 2.2 Ausencia frente a indisponibilidad (BE-02, BE-04)

`settings.catalog` está declarada por el contrato y no se sirve: ahora responde
**503 `unavailable`** (retryable, campo `null`), no `404`. Un recurso que el
contrato no nombra (`/v1/agents`) sigue siendo **404 `not_found`**. La tabla de
errores del contrato distingue ambos códigos y ahora el transporte también.

### 2.3 Revocación selectiva (BE-03)

| Pieza | Comportamiento |
|---|---|
| `session.mjs` | el emisor acuña `jti` y lo devuelve como `session_id`; la verificación expone las claims sin cambiar la forma pública de la sesión; la frontera consulta la revocación en **cada** petición, nunca cachea |
| `revocation.mjs` | revocación por sesión (`jti`) y por principal (todo lo emitido **antes** del instante); poda solo lo ya expirado; al llenarse falla en vez de olvidar una revocación; documento persistido de forma atómica con modo `0600` y sin tokens |
| `revoke-session.mjs` | CLI `session:revoke` sobre el fichero compartido: un proceso distinto revoca y el servicio lo obedece en la siguiente petición |
| `server.mjs` | `PORTAL_API_REVOCATIONS` opcional; el log de arranque informa estado y si está persistido |

Un token revocado responde **exactamente** igual que uno falsificado (mismo
código, mismo mensaje, mismo `retryable`): desde fuera no se puede distinguir
"revocado" de "inválido", que es lo que evita filtrar si un token existió.

### 2.4 Archivos

| Archivo | Cambio |
|---|---|
| `src/http.mjs` | rechazo de parámetros de actor y desconocidos; 404 vs 503 |
| `src/session.mjs` | `jti`, `verifySignedSessionDetailed`, consulta de revocación |
| `src/revocation.mjs` | **nuevo** — registro con persistencia atómica |
| `src/revoke-session.mjs` | **nuevo** — CLI de revocación |
| `src/server.mjs` | registro cableado, log de arranque |
| `src/errors.mjs` | `unavailable`, `forbidden_actor_field`, `unknown_field` |
| `src/contract.mjs` | `DECLARED_RESOURCES`, `isDeclaredResource` |
| `deploy/portal-api.env.example` | `PORTAL_API_REVOCATIONS` |
| `package.json` | script `session:revoke` |
| `tests/portal-api/authorization.test.mjs` | **nuevo** — 20 casos |

## 3. Comandos y resultados reproducibles

```bash
cd SAM
node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs
# tests 123 · pass 121 · fail 0 · skipped 2

node --test tests/portal-api/authorization.test.mjs
# tests 20 · pass 20 · fail 0
```

Verificación puntual del comportamiento nuevo:

```bash
# 1) el cliente no puede nombrar su ámbito
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/v1/projects?workspace_id=$OTRO"
# 400 {"error":{"code":"forbidden_actor_field","field":"workspace_id",...}}

# 2) declarada pero no servida
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/settings
# 503 {"error":{"code":"unavailable","retryable":true,...}}

# 3) revocación desde otro proceso
PORTAL_API_REVOCATIONS=/tmp/rev.json node src/revoke-session.mjs --session "$JTI" --reason "operator"
```

## 4. Defectos encontrados y corregidos en esta asignación

| # | Defecto | Corrección |
|---|---|---|
| 1 | `?workspace_id=…` se ignoraba en silencio; el cliente creía haber acotado | 400 `forbidden_actor_field` |
| 2 | Cualquier parámetro desconocido se ignoraba | 400 `unknown_field` |
| 3 | `settings.catalog`, declarada por el contrato, respondía 404 como si no existiera | 503 `unavailable` |
| 4 | No había forma de revocar una sesión concreta: solo rotar la clave entera | `jti` + registro + CLI |
| 5 | (En la suite I1-R06, detectado antes) el banco no localizaba el gateway fuera del layout de la VPS | resolución por búsqueda ascendente |

## 5. Dependencias y bloqueos — qué necesito y de quién

1. **Contrato (FB WSL).** Sin recursos nuevos no hay BE-05, 07, 09–27: faltan
   catálogo, perfiles, despliegues, telemetría, excepciones, bloqueos,
   referencias, evidencia, recuperación de consulta y rutas por ítem. Pedido
   concreto: ratificar `projectsQuery`/`tasksQuery` y publicar los `$defs` de
   las 19 superficies; o declarar formalmente el alcance reducido.
2. **Readers y fixtures (FB WSL).** Las 197 filas `BLOCKED` del corpus dependen
   de fuente autorizada `G-20…G-38`, no de código de transporte.
3. **Notion (Dirección).** Sin acceso no puedo leer las 27 páginas ni añadir la
   sección de evidencia. Este expediente sustituye a esa evidencia **solo**
   mientras el acceso no exista; no la reemplaza.
4. **Publicación (Dirección/SEC).** No hay credencial de escritura válida: el
   PAT sigue vivo y comprometido (ver `FB-BE-I1-credential-incident.md` §11) y
   no se usa. El código se entrega en el bundle saneado, no en un PR.
5. **Modelo de roles (FB WSL/Dirección).** BE-02 pide enforcement por permiso;
   el contrato no define roles ni permisos, solo ámbito. Sin ese modelo,
   inventarlo sería un cambio de contrato unilateral.

## 6. Lo que no se ha hecho, a propósito

- No se ha inventado dato alguno para mover AC `BLOCKED`.
- No se ha creado un runtime paralelo ni se ha tocado el contrato o los pins.
- No se ha publicado en Dropzone ni se ha fusionado nada.
- No se ha marcado ningún AC como PASS sin una prueba que lo afirme.
