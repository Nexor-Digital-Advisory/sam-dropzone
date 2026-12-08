# FB-I1-R01 — Recuperación y entrega de Backend

| Campo | Valor |
|---|---|
| Asignación | **FB-I1-R01** (P0) |
| De | Director de asignación (agente) |
| A | Dirección · **Codex TEL** |
| Fecha | 2026-12-08 |
| Repositorio | `Nexor-Digital-Advisory/sam-dropzone` |
| Rama de preservación | `freebuff/fb-i1-r01-preservation` (tag `fb-i1-r01`) |
| Rama del entregable | `freebuff/fb-be-i1-supervision-overview` |
| Base | `4801a15b86d3dbd416cbaa356224bab9a6865be2` (`main`) |
| HEAD publicado | `d56383e104260241561ae37f5ed7f28296f515cd` (PR #7) |
| HEAD de preservación | el de `artifacts/fb-i1-r01/DELIVERY.json` (`head_sha`) |
| Bundle y SHA-256 | `artifacts/fb-i1-r01/fb-i1-r01.bundle` y `DELIVERY.json` (`bundle_sha256`, `bundle_bytes`) |
| Canal | Privado local. **No se ha publicado en Dropzone ni en ningún remoto** |
| Fusiones | **0**. Ni `main` ni PR #7 se han tocado |

> Los valores exactos de SHA-256, bytes y HEAD viven en `artifacts/fb-i1-r01/DELIVERY.json`
> para no duplicar un hash dentro del artefacto que ese hash describe.

---

## 1. Entregables

| # | Artefacto | Qué es |
|---|---|---|
| 1 | `artifacts/fb-i1-r01/fb-i1-r01.bundle` (3,4 MB) | Bundle git saneado y restaurable: `main@4801a15`, el head publicado, la rama de preservación y el tag |
| 2 | `artifacts/fb-i1-r01/fb-i1-r01.bundle.sha256` · `DELIVERY.json` | SHA-256, bytes, base, HEAD, rama y tag |
| 3 | `artifacts/fb-i1-r01/restore.sh` | Restauración verificada (frontera superficial + `sha256sum -c`) |
| 4 | `artifacts/fb-i1-r01/MANIFEST.sha256` (dentro del bundle) | 110 entradas en formato `sha256sum`, verificadas |
| 5 | `artifacts/fb-i1-r01/INVENTORY.json` · `INVENTORY.md` | Inventario medido desde el árbol restaurado: 111 archivos, commits, bytes y hash por archivo |
| 6 | `artifacts/fb-i1-r01/SHA256SUMS` | Sellos de los archivos del paquete que quedan fuera del bundle |
| 7 | `artifacts/fb-i1-r01/matrix/HU-AC-PT.json` · `.md` | Matriz de trazabilidad HU/AC/PT |
| 8 | `artifacts/fb-i1-r01/i1-r06/` | Banco aislado Backend–DATA + frontera documentada, 7 casos |
| 9 | `artifacts/fb-i1-r01/SANITIZATION.md` | Criterio de saneado, exclusiones y guardián de secretos |
| 10 | `artifacts/fb-i1-r01/assemble.mjs` · `inventory.mjs` · `build-matrix.mjs` | Reproducción exacta de 1, 5, 7 y 9 |

## 2. Recuperación y preservación (actividad 1–2)

El trabajo de I1 no estaba en ningún historial: el repositorio de trabajo
(`/workspace/.git`) es un `master` sin commits y el árbol del Backend vivía como
archivos sueltos en `SAM/`. Lo recuperado y sellado:

| Elemento | Estado |
|---|---|
| Backend (`apps/sam-oms-portal-api`) | 14 módulos · 2 379 LOC, idéntico byte a byte a `d56383e` |
| Contrato `portal.v1` v1 con `PIN.json` y `contract-manifest.v1.json` | presente y sin modificar |
| Suites | 9 archivos · 2 129 LOC · 103 casos en el head publicado; 10 suites · 123 casos en el HEAD preservado tras el incremento de `FB-V02-I1-BE` |
| Corpus de campaña y matriz de 224 AC | presente (fechado 2026-12-06) |
| Evidencia del incidente y paquete TEL | presente |
| Bundles previos (uno de ellos no restaurable, conservado como evidencia) | presentes |

Commits añadidos sobre el head publicado (2), con fechas fijas para que el
ensamblado sea determinista:

| SHA | Mensaje |
|---|---|
| `docs(fb-i1-r01)` | preserva corpus de campaña y evidencia de handoffs |
| `chore(fb-i1-r01)` | sella evidencia saneada y el banco I1-R06 |

Restauración verificada de extremo a extremo:

```
$ ./artifacts/fb-i1-r01/restore.sh /tmp/fb-i1-r01-restored
base   d56383e… (commit)
head   <head_sha de DELIVERY.json>
tag    <head_sha>
files  111
manifiesto verificado
restauración verificada
```

## 3. Conciliación con PR #7 (`d56383e`) — actividad 3

| Hecho | Medición |
|---|---|
| Diferencia entre el árbol de trabajo y `d56383e` | **0 archivos distintos**; el árbol local solo carece de `README.md` y `docs/`, que viven en la raíz del workspace |
| Commits del PR | 3 (`1605a7f` → `81425f5` → `d56383e`) |
| Estado del PR | `open`, no draft, `head=d56383e`, `base=main`, `mergeable=true` |
| Rama canónica | `main@4801a15`, intacta |
| Fusiones / escrituras al remoto | 0 |

Conclusión: **el Backend entregado no tiene deriva respecto al PR**. Lo que
faltaba preservar no era código, era evidencia.

## 4. Cambios posteriores a `d56383e` — actividad 4

Ninguno de estos archivos existe en el head del PR; todos se crearon después y
hasta hoy solo estaban en el disco de la VPS. Ahora están en el bundle:

| Grupo | Archivos | Contenido |
|---|---|---|
| Corpus FB-BE-CAM01 | 18 | `README` de campaña, fases 2–5 con `acs-corpus.json`, `trace-matrix.{json,md}`, modelos y verificadores |
| Handoffs | 8 | paquete TEL, registro de incidente, conciliación RECON-BE-01, esta entrega, expediente I1-BE, P6-04, P6-06, P6-SVC-01 |
| Evidencia FB-BE-I1 | 8 | 2 bundles, `restore.sh`, `make-manifest.mjs`, snapshots de PR #7, sonda del PAT, manifiesto 84/84 |
| Paquete FB-I1-R01 | 12 | bundle, banco I1-R06, matriz, ensamblador, restauración, inventario, saneado, manifiesto |
| Otros | 1 | `docs/CONNECTIONS.md` |
| Incremento Backend (FB VPS) | 9 | 7 archivos modificados y 2 nuevos de `apps/sam-oms-portal-api` + `tests/portal-api/authorization.test.mjs` |
| **Total** | **50** | 111 archivos en el HEAD preservado (61 del head publicado + 50 nuevos) |

## 5. Trazabilidad HU/AC/PT — actividad 5

> Actualizado tras el incremento de Backend de `FB-V02-I1-BE` (BE-01..BE-04):
> 10 suites y 123 casos. El detalle por historia está en
> `docs/handoffs/FB-V02-I1-BE.md`.

Artefacto: `artifacts/fb-i1-r01/matrix/HU-AC-PT.{json,md}`.

| Métrica | Valor |
|---|---|
| HU en el corpus | 19 |
| AC en el corpus | 224 |
| AC con una PT que los afirme | **0** |
| `DIRECT` / `CONDITIONAL` / `BLOCKED` | 0 / 27 / 197 |
| Superficies del corpus servidas por el head | **0 de 19** |
| Casos PT declarados / ejecutados | 123 / 123 (121 pass, 2 skipped preexistentes) |

La trazabilidad **de lo implementado** es la que sí existe, y va por capacidad,
no por AC:

| Capacidad | Suites | Casos |
|---|---|---|
| Contrato `portal.v1` (carga, validación, deltas D1–D4) | `contract.test.mjs` | 10 |
| Frontera de sesión | `session.test.mjs` | 9 |
| Emisión de sesiones | `issuer.test.mjs` | 12 |
| Rotación de secreto en caliente | `rotate-secret` + `rotate-and-restart` | 18 |
| Sonda de salud `/healthz` | `health-probe.test.mjs` | 10 |
| `projects.list` / `tasks.list` (envoltura, cursor, ámbito) | `api.test.mjs` | 23 |
| `supervision.overview` | `supervision.test.mjs` | 12 |
| Arnés HTTP aislado | `http-contract.test.mjs` | 9 |
| Identidad, ámbito, revocación selectiva y disponibilidad | `authorization.test.mjs` | 20 |

Por qué el cruce es 0: las 19 HU del corpus describen catálogo de agentes,
perfiles, despliegues, telemetría, compromisos, bloqueos, referencias, evidencia
y continuidad de consulta. El head sirve tres lecturas —`projects`, `tasks`,
`supervision`— y **ninguna de esas HU es una de ellas**. No se ha repartido
ningún AC entre pruebas por parecido temático; esa asignación sería falsa.

Sobre la evidencia de Codex: las **45 pruebas del Backend Node** que TEL ya
validó no se repiten como acreditación de funcionalidad. La ejecución de 103
casos registrada aquí se hizo **desde el árbol restaurado del bundle**, para
probar que el artefacto ejecuta; su agregado coincide con el registro previo.

## 6. Funcionalidades pendientes — actividad 6

| Bloque | Pendiente | Filas/ítems | Dueño |
|---|---|---|---|
| Datos | Lector autorizado de catálogo, perfiles y capacidades, despliegues, telemetría, excepciones, compromisos, bloqueos, referencias, procedencia | 78 filas · `G-20…G-25`, `G-27`, `G-28`, `G-30`, `G-31`, `G-33`, `G-35` | DATA |
| Contrato | Rúbrica de definición y su autoridad validadora; decisión sobre deltas D1–D4; `contents: R/W` con merge por API | 11 filas · `G-22`, `Q-03-02` | TEL |
| Rutas | Rutas por ítem y por subrecurso (compromiso, bloqueo, referencia, apertura de fuente) | `B-P2-05`, `G-26`, `G-29`, `G-32`, `G-34`, `G-37` | Backend/TEL |
| Seguridad | Revocación selectiva por recurso y estado de consulta recuperable | 36 filas · `G-38` | SEC |
| Cobertura | Re-derivar las 224 filas contra el corpus vivo; auditar 8 HU / 82 AC no legibles | 224 + 82 | Backend + acceso a Notion |
| Evaluación | Equivalencia Node↔Python (sin `python3` en el host) | — | TEL |
| Decisión | `B-I1-DUAL`: Node (PR #7) vs. Python (ramas sin fusionar) | — | Dirección |
| Producto | Escrituras: 6 operaciones del contrato siguen `proposed` y no se sirven | 6 | Backend |

**Python se preserva como candidato separado**, sin fusionarlo ni mezclarlo: el
adaptador (`validate_snapshot.py` 136 LOC, `test_contract.py` 196 LOC) y la
implementación Python de la API viven en ramas sin fusionar y **no se han
ejecutado aquí** (no hay intérprete). No se ha tocado nada de esa vía.

## 7. Integración aislada Backend–DATA (I1-R06) — actividad 7

Artefacto: `artifacts/fb-i1-r01/i1-r06/` (`BOUNDARY.md`, `data-source.mjs`,
`integration.test.mjs`, fixture de snapshot).

**Qué demuestra (7/7 casos, HTTP real):** un snapshot de DATA conforme a
`snapshot.schema.json` se proyecta a `{ rows, provenance }`, el gateway
publicado en `d56383e` lo sirve **sin modificarse**, ambos documentos validan
contra `portal.v1`, la procedencia sale `source=postgresql:oms`,
`mode=snapshot`, `authorization=trusted_operator_projection` y
`observed_at=captured_at`, y el ámbito lo impone la sesión (`403 out_of_scope`
con otra sesión).

**Qué destapa, y por eso I1-R06 sigue abierto:**

| Brecha | Detalle | Dueño |
|---|---|---|
| 1 | `$defs.project` de DATA tiene 9 campos; `portal.v1` exige 12: faltan `portfolio_id`, `objective`, `owner_principal_id` | DATA/TEL |
| 2 | `project.code` puede ser vacío en el snapshot; el contrato exige `minLength: 1` | DATA |
| 3 | Sin portafolios ni principal del propietario: solo `owner_label` | DATA |
| 4 | `counts.basis` está fijo en `unavailable` aunque el contrato admite `scoped_rows` | Backend/TEL |
| 5 | Comentario de `supervisionDocument` afirma procedencia sintética aunque la inyectada sea real | Backend |

**Gate:** `createAuthorizedDataSource()` falla con `authorized_reader_absent`.
No hay lector autorizado de OMS, ni RLS, ni autenticación multiusuario. El banco
no lo simula: falla en el punto exacto donde falta.

## 8. Revocación del PAT y evidencias para SEC — actividad 8

**Recepción confirmada.** La notificación de revocación se recibió y se registró
en `docs/handoffs/FB-BE-I1-credential-incident.md` (§11).

**El efecto no se ha producido.** Verificado hoy, con lectura mínima y sin
imprimir el valor: `GET /user` → **200**, `login=rodolfozamarripatirado`,
`github-authentication-token-expiration=2027-12-03 22:48:06 UTC`, longitud 93,
prefijo `github_pat_`. Esa caducidad es idéntica al segundo a la del token
comprometido: **es el mismo token, sigue vivo**.

Evidencias saneadas entregadas para SEC, dentro del bundle:

| Evidencia | Ubicación |
|---|---|
| Registro del incidente con la no revocación y el saneamiento | `docs/handoffs/FB-BE-I1-credential-incident.md` §11 |
| Comando de revocación preparado, sin ejecutar | §11.4 del mismo registro |
| Sonda de invalidación que nunca imprime el valor | `artifacts/fb-be-i1/verify-old-pat.mjs` |
| Barrido del host y exclusiones del paquete | `artifacts/fb-i1-r01/SANITIZATION.md` |
| Paquete saneado con guardián de secretos | `fb-i1-r01.bundle` (0 coincidencias en 50 archivos) |

Pendiente de SEC: ejecutar la revocación (irreversible, requiere orden), rotar el
sandbox para eliminar el vector residual de `environ`, y depositar el access
token de BSM para que el reemplazo sea recuperable. **No se solicita ninguna
credencial por chat.**

## 9. Resultados y comandos reproducibles

```bash
# 1. matriz HU/AC/PT (entra en el bundle: debe generarse antes de ensamblar)
node artifacts/fb-i1-r01/build-matrix.mjs

# 2. ensamblar (falla si encuentra un secreto)
node artifacts/fb-i1-r01/assemble.mjs

# 3. restaurar y verificar el bundle
./artifacts/fb-i1-r01/restore.sh /tmp/fb-i1-r01-restored

# 4. inventario desde el árbol restaurado
node artifacts/fb-i1-r01/inventory.mjs /tmp/fb-i1-r01-restored

# 5. banco aislado Backend–DATA
node --test artifacts/fb-i1-r01/i1-r06/integration.test.mjs

# 6. suites del Backend desde el árbol restaurado (verificación del artefacto)
cd /tmp/fb-i1-r01-restored && node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs
```

El orden importa: el ensamblado es determinista (fechas de commit fijas, contenido
idéntico → mismo SHA-256), pero la matriz lleva su marca de generación; si se
regenera después de ensamblar, el paquete queda desincronizado.

| Comando | Resultado medido |
|---|---|
| 1 | `AC 224 · HU 19 · PT 123 casos en 10 suites` · `corpus surfaces served: 0/19` |
| 2 | `saneado: 50 archivos, 0 coincidencias` · `files 111` |
| 3 | `base d56383e… (commit)` · `manifiesto verificado` · `restauración verificada` (exit 0) |
| 4 | `archivos 111` · `commits 7` |
| 5 | `tests 7 · pass 7 · fail 0` |
| 6 | `tests 103 · pass 101 · fail 0 · skipped 2` |

## 10. Dependencias concretas para continuar

1. **Orden de revocación del PAT** (SEC): sin ella el incidente no cierra y no
   hay credencial de escritura para GitHub. El comando está preparado.
2. **Access token de machine account de BSM** depositado en el host (Dirección):
   desbloquea `bws`, el secreto `GITHUB_PAT_FREEBUFF_WSL` y el reemplazo.
3. **Lector autorizado de OMS con ámbito en servidor** (DATA): desbloquea las 78
   filas que dependen de datos y convierte I1-R06 de banco a integración real.
4. **Decisión `B-I1-DUAL`** (Dirección): Node o Python. Hoy conviven sin
   fusionar y sin criterio de elección.
5. **Acceso a Notion** (Dirección): el corpus legible son 19 HU / 224 AC; faltan
   8 HU / 82 AC y la re-derivación contra el corpus vivo.
6. **Intérprete Python en CI** (TEL): única forma de medir la equivalencia
   Node↔Python, hoy afirmación de autor.
7. **Decisión sobre deltas D1–D4 y `counts.basis`** (TEL): es lo único que hoy
   degrada una respuesta aunque el dato sea real.

## 11. Límites de esta entrega

- El bundle preserva desde `4801a15`: la historia anterior no está en ningún
  bundle y requiere `fetch --unshallow` con credencial válida.
- No se ha ejecutado el producto: no hay `DATABASE_URL`, ni lector de OMS, ni
  despliegue. La capa de datos sigue siendo sintética salvo en el banco I1-R06.
- No se ha publicado nada: ni en Dropzone, ni en el remoto, ni en Notion.
- No se ha fusionado ni modificado rama canónica, contrato ni pins.
- La equivalencia Node↔Python no es medible en este host.
