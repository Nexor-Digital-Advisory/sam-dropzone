# Paquete de entrega FB-BE-I1 → Codex TEL

| Campo | Valor |
|---|---|
| De | Director de asignación (agente) |
| A | **Codex TEL** |
| Fecha | 2026-12-08 |
| Motivo | Directiva **P0**: contención del incidente de credencial + preservación de entregables |
| Alcance | Sin funcionalidades nuevas, sin fusiones de ramas, sin escrituras en el remoto |
| Estado del incidente | Registro completo en `docs/handoffs/FB-BE-I1-credential-incident.md` |

> ## ⚠️ Actualización 2026-12-08 02:00Z — la revocación declarada no se produjo
>
> Dirección confirmó por escrito que el PAT estaba revocado. La verificación lo desmiente:
> `GET /user` → **200**, `login=rodolfozamarripatirado`, `github-authentication-token-expiration=2027-12-03 22:48:06 UTC`,
> longitud 93, prefijo `github_pat_`. Esa caducidad es **idéntica al segundo** a la del token comprometido: es el mismo token.
>
> Ejecutado en consecuencia: retirada del store en claro (`~/.config/git/credentials`), retirada del `credential.helper`
> de `~/.gitconfig`, eliminación de `~/.config/git/rotate-pat.mjs`, y barrido de 180 archivos + `.git/` + `argv` + rc files
> con **0 coincidencias** del valor o del patrón. Detalle y evidencia en §11 del registro.
>
> **El expediente sigue ABIERTO.** TEL no debe tratarlo como cierre. El host queda sin credencial de escritura
> para GitHub (solo lectura anónima); BSM no es legible aquí: no hay binario `bws` ni `BWS_ACCESS_TOKEN`, y
> `@bitwarden/bws` no existe en npm. El secreto `GITHUB_PAT_FREEBUFF_WSL` (`763f55c6-ca5c-4e6b-abf4-b514017a73f8`)
> está declarado en BSM pero **no se ha podido recuperar ni validar** desde esta VPS.

---

## 1. Contención (parcialmente ejecutado)

El PAT comprometido **debe considerarse vivo**: la revocación no ocurrió (§11.1 del registro). Desde la directiva P0 no se ha usado para ninguna operación de trabajo; las dos únicas peticiones fueron las lecturas de verificación que la propia directiva encomienda.

- Verificación posterior al P0 hecha **sin el token**: el snapshot de PR #7 se obtuvo de `api.github.com` sin cabecera `Authorization`, posible porque el repositorio es público (`x-ratelimit-remaining: 59` de la cuota anónima).
- **No se ha esperado al reemplazo**: la recomendación formal es **revocar ahora**. No hay ninguna operación pendiente que requiera el token; el trabajo restante depende de fuentes de datos (DATA), no de este repo.
- **No se solicitará ninguna credencial por chat ni por argumento de CLI.** El flujo de sustitución se ejecuta en el navegador del propietario y en BSM/Bitwarden; el agente solo consume el secreto a través del helper cifrado descrito en el registro (§8.2).
- Riesgo residual mientras no se revoque: `contents: R/W` sobre un repo **público** y `pull_requests: R/W`; verificado que **no** alcanza `administration`, `secrets`, `actions_variables`, `repository_hooks`, `members` ni audit log, por lo que no puede alterar la configuración del repositorio ni añadir webhooks o deploy keys.

## 2. Preservación (ejecutado y verificado)

Directorio: `artifacts/fb-be-i1/`

| Artefacto | Contenido |
|---|---|
| `fb-be-i1.bundle` | Bundle git de **historia completa** de la rama de trabajo y de `main` |
| `pr-7.json` | Snapshot íntegro del PR #7 tal como está hoy en GitHub |
| `pr-7-commits.json` | Los 3 commits del PR (sha, título, autor, fecha) |
| `fb-be-i1-restore.bundle` | Bundle **restaurable**: solo los dos refs necesarios (`main`, rama de trabajo) |
| `restore.sh` | Restauración verificada que escribe la frontera shallow antes del fetch |
| `make-manifest.mjs` | Regenera el manifiesto en formato estándar |
| `MANIFEST.sha256` | sha256sum estándar de **84 archivos** (código, contrato, tests, handoffs, bundles y scripts) |

> **Corrección importante (2026-12-08).** El bundle original `fb-be-i1.bundle` **no restaura**: el repo de origen es un clon superficial (`.git/shallow` = `4801a15`) y el bundle no transporta esa frontera, así que un `git clone` aborta con `did not send all necessary objects`. `git bundle verify` sí decía «complete history», y por eso la afirmación anterior («46 OK» y restauración por `git clone`) era incorrecta: el manifiesto usaba además un formato propio que `sha256sum -c` no podía leer.
>
> Lo que **sí** está verificado ahora:
> - `./artifacts/fb-be-i1/restore.sh <destino>` → `HEAD d56383e…`, `files 61`, `restauración verificada` (exit 0).
> - `sha256sum -c artifacts/fb-be-i1/MANIFEST.sha256` → **84 OK, 0 fallos**.
> - El árbol restaurado coincide **byte a byte** con el árbol de trabajo local en `apps/sam-oms-portal-api/src`.
>
> El bundle original se conserva como evidencia (hash `84e40f1b…25671c`) pero **no debe usarse para restaurar**. La historia anterior a `4801a15` no está en ningún bundle y no se puede recuperar sin un `fetch --unshallow` con credencial válida.

Los tres commits preservados, en orden:

| SHA | Título |
|---|---|
| `1605a7f` | chore(portal-api): land review-pending portal.v1 Node baseline |
| `81425f5` | feat(portal-api): serve the supervision.overview read operation |
| `d56383e` | docs(fb-be-i1): record preflight, admission and story 01 evidence |

Base: `4801a15` (`main`). **PR #7**: `open`, no draft, `head=d56383e`, `base=main`, 3 commits, 42 archivos, +6808/−0, `mergeable=true`, creado `2026-12-07T17:38:12Z`. **No se ha fusionado ni modificado.**

**Cambios locales** (árbol de trabajo, sin commitear): el árbol completo de `SAM/` más `docs/`, `scripts/`, `.mcp.json`, `package.json`, `gen-patch.mjs` y tres parches `pv1-svc-01*.patch`. Todo incluido en el manifiesto por hash.

Restauración en una máquina limpia:

```bash
./artifacts/fb-be-i1/restore.sh /tmp/sam-restored
# HEAD d56383e104260241561ae37f5ed7f28296f515cd
# files 61
# restauración verificada
sha256sum -c artifacts/fb-be-i1/MANIFEST.sha256   # 84 OK, 0 fallos
```

El contenido restaurado está en la raíz del destino (`apps/`, `docs/`, `reference/`, `tests/`); en la VPS ese mismo árbol vive bajo `SAM/` por decisión de organización del workspace, no por diferencia de contenido.

## 3. Inventario técnico — implementación Node.js

`SAM/apps/sam-oms-portal-api` — gateway de lectura dirigido por contrato, **sin base de datos y sin despliegue**.

| Métrica | Valor |
|---|---|
| Módulos (producción) | 14 archivos, **2 379 LOC** |
| Pruebas | 9 suites, **2 129 LOC**, `node --test` |
| Runtime | Node `>= 22` (verificado en Node v24.22.3) |
| Dependencias externas | **ninguna** (`type: module`, solo stdlib) |
| Contrato | `portal.v1`, 10 operaciones, 33 `$defs`, copia fijada por hash |

Módulos y responsabilidad:

| Módulo | LOC | Rol |
|---|---|---|
| `contract.mjs` | 214 | carga el contrato como **dato**; validador portado de `validate_contract.py`; deltas D1–D4 declarados |
| `store.mjs` | 248 | proyecciones sobre dobles sintéticos; cursor opaco; `supervision.overview` |
| `session.mjs` | 215 | frontera de sesión, workspace derivado en servidor |
| `http.mjs` | 206 | enrutado `/v1/...`, envoltura, errores |
| `issuer.mjs` / `issuer-server.mjs` | 443 / 73 | emisión de sesiones |
| `rotate-secret.mjs` / `rotate-and-restart.mjs` | 244 / 241 | rotación de secreto en caliente |
| `doubles.mjs` | 146 | datos sintéticos |
| `health-probe.mjs` | 104 | sonda de salud |
| `issue-session.mjs` | 98 | CLI de emisión |
| `server.mjs` | 74 | arranque |
| `errors.mjs` / `ids.mjs` | 59 / 14 | taxonomía de errores e identificadores |

Superficie contractual: **4 lecturas, 6 escrituras**; de las lecturas, **3 son `snapshot_available`** → `projects`, `tasks`, `supervision`. Las 7 operaciones `proposed` **no se sirven** y no se aproximan. Paginación `opaque_cursor`, límite por defecto 50, máximo 200, orden `updated_at desc, id asc`.

Estado de pruebas (ejecutado ahora):

```
tests 103   pass 101   fail 0   skipped 2   duration 18.7 s
```

Los 2 `skipped` son marcadores preexistentes `BLOCKED` (HTTP-06 y HTTP-08), no fallos silenciados. Las 12 pruebas de `supervision.test.mjs` cubren: límite y truncamiento, determinismo del orden, frontera de sesión, aislamiento por workspace, rechazo de escrituras/cuerpos/paginación inválida, 404 en rutas desconocidas y ausencia de secretos o trazas en la respuesta.

## 4. Compatibilidad con Python

Situación real, sin adornos: **hay dos piezas Python en el árbol y ninguna se ha podido ejecutar aquí.**

| Elemento | Estado |
|---|---|
| `SAM/apps/sam-oms-portal-adapter/validate_snapshot.py` | 136 LOC, solo stdlib (`argparse`, `json`, `re`, `uuid`, `datetime`), valida `snapshot.schema.json` del OMS |
| `SAM/apps/sam-oms-portal-adapter/tests/test_contract.py` | 196 LOC, `unittest` (2 clases, 2 helpers de fixtures) |
| Intérprete en este host | **No existe** `python3`, `python3.12`, `python3.11` ni `python` |
| Implementación Python de la API portal | Vive en ramas **sin fusionar** (`claude-code-vps/p6-01-portal-backend`, `claude-code-vps/portal-v1-api`); sin acceso autenticado no es inspeccionable ni ejecutable (bloqueador `B-I1-DUAL`, decisión de Dirección) |

Compatibilidad **estructural** (verificada por lectura de código, no por ejecución):

- `contract.mjs` se documenta como *puerto fiel* del `validate_contract.py` de DATA: mismo recorrido, mismo subconjunto de reglas, mismos literales de error (`invalid type`, `required field missing`, `unexpected field (…)`, `invalid uuid|date|date-time`). Los mensajes nunca incluyen el **valor** del campo, solo la ruta.
- Mismo subconjunto de palabras clave soportado en ambos lados (`type`, `$ref` local, `const`, `enum`, `required`, `additionalProperties`, `min/maxItems`, `min/maxLength`, `min/maximum`, `minProperties`, `format`). Fuera del subconjunto, `contract.mjs` **lanza** `TypeError` en vez de ignorar la regla en silencio.
- Cobertura distinta por diseño: el Python valida el **snapshot del OMS**; el Node valida los **documentos de respuesta del portal**. No son intercambiables y hoy no existe validación cruzada: el mismo documento no se pasa por ambos validadores.
- Deltas de procedencia **D1–D4** (fuente, modo, autorización, `observed_at`) son el único desvío admitido, y está declarado y enumerado en código; cualquier otro error estructural hace que el servicio **se niegue a emitir** el documento.

Lo que TEL debe saber antes de cualquier convergencia: la equivalencia Node↔Python de la lógica de validación es una **afirmación de autor**, no un resultado medido; verificarla exige un intérprete Python en la imagen de CI y un corpus compartido de documentos válidos e inválidos.

## 5. Cobertura real de AC

Fuente: `docs/FB-BE-CAM01/phase-2/` (`acs-corpus.json`, `trace-matrix.json`), generados el **2026-12-06** desde `notion-fetch`, `source_sha df4db08`.

| Métrica | Valor |
|---|---|
| HU en el corpus | **19** |
| AC en el corpus | **224** |
| AC `DIRECT` | **0** |
| AC `CONDITIONAL` | **27** |
| AC `BLOCKED` | **197** |

Por épica: EP-03 65, EP-08 61, EP-09 47, EP-05 26, EP-04 13, EP-10 12.
Por clase: POSITIVE 88, AUTHZ 30, PROVENANCE 22, HISTORICAL 18, RELATION 16, UNKNOWN 16, UNAVAILABLE 13, READ_ONLY 12, EMPTY_CONFIRMED 5, COVERAGE 4.

**Cobertura real, sin inflarla:**

1. **0 de 224 AC son verificables de extremo a extremo** con lo entregado. Ninguna prueba del repositorio afirma cumplir un AC del corpus; las 12 pruebas de `supervision.overview` verifican el comportamiento de **una** operación, no ACs de las 19 HU.
2. Los **27 `CONDITIONAL`** se apoyan solo en el sobre de lectura reutilizable: envoltura de respuesta, filtro de workspace derivado de la sesión, orden por cursor y cómputo de totales sobre el ámbito autorizado. Eso es infraestructura habilitante, no cumplimiento.
3. Los **197 `BLOCKED`** lo están por ausencia de **fuente de datos autorizada**, no por falta de código de transporte: 19 brechas únicas, `G-20` a `G-38` (catálogo de agentes, perfiles y matriz de capacidades, rúbrica de definición, despliegues, telemetría de estado, excepciones y duplicados, rutas por ítem, compromisos, bloqueos y su ciclo de vida, referencias y evidencia, estado de consulta recuperable).
4. **Aviso de vigencia:** la matriz es del `2026-12-06` y por tanto **anterior** a `81425f5`; no contiene ninguna fila de `supervision`. La matriz debe regenerarse contra `d56383e` antes de usarse como certificado de cobertura.
5. El universo completo de la asignación (27 US / 306 AC en Notion) **no es legible desde aquí**: sin token de Notion el corpus es la única fuente, y cubre 19 HU / 224 AC. Las 8 HU y 82 AC restantes están sin auditar.

## 6. Trabajo restante de Backend

Ordenado por lo que desbloquea, no por lo que es más fácil.

**A. Desbloqueo de datos (dueño DATA) — sin esto no hay más AC movibles.** 78 filas dependen de DATA; 11 brechas son exclusivamente suyas: lector autorizado de catálogo (`G-20`), de perfiles/capacidades (`G-21`), de despliegues (`G-23`), de telemetría de estado (`G-24`), de excepciones e identidad histórica (`G-25`), resolución documento-vs-ítem (`G-27`), compromisos e intentos (`G-28`), identidad de bloqueos (`G-30`), causa/impacto (`G-31`), resolución confirmada (`G-33`), y procedencia/versión/vigencia (`G-35`).

**B. Contrato (dueño TEL) — 11 filas.** Ratificar la rúbrica de definición y su autoridad validadora (`G-22`, `Q-03-02`); decidir sobre los deltas **D1–D4** de procedencia (fuente `postgresql:oms` vs. sintético, `observed_at` nulo); decidir si `contents: R/W` con merge por API es aceptable o el merge queda humano.

**C. Rutas y proyecciones (Backend/TEL).** `http.mjs` solo sirve colecciones `/v1/{projects,tasks}` más `supervision`: faltan rutas por ítem (`G-26`), por compromiso (`G-28`), por bloqueo (`G-29`, `G-32`), de referencias (`G-34`) y de apertura de fuente autorizada (`G-37`).

**D. Seguridad (SEC) — 36 filas.** Prueba de revocación selectiva por recurso y estado de consulta recuperable (`G-38`); hoy solo existe la frontera de sesión.

**E. Decisiones de Dirección pendientes.** (1) `B-I1-DUAL`: dos implementaciones del portal, Node en PR #7 y Python en ramas sin fusionar — hay que elegir una; **no se ha fusionado nada**. (2) `B-I1-NOTION`: sin acceso a Notion no se puede cerrar la cobertura de las 8 HU / 82 AC no auditadas. (3) `B-I1-OMS`: no hay `DATABASE_URL` ni lector de OMS, así que toda la capa de datos sigue siendo sintética.

## 7. Lo que NO se ha hecho, a propósito

- No se ha fusionado ninguna rama ni se ha tocado PR #7.
- No se ha implementado ninguna funcionalidad nueva durante la conciliación.
- No se ha usado el PAT comprometido después de la directiva P0.
- No se ha purgado ningún rastro del secreto: las copias en `/proc/*/environ` y en las transcripciones siguen ahí, **inertes una vez revocado el token**. Purgarlas requiere rotar el sandbox (Dirección) o purgar sesiones de la app en ejecución.
- No se ha escrito en Notion: sin credencial disponible en este entorno (ver §9 del registro de incidente).

## 8. Verificación reproducible

```bash
cd SAM && node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs
./artifacts/fb-be-i1/restore.sh /tmp/sam-restored      # restauración real, verificada
sha256sum -c artifacts/fb-be-i1/MANIFEST.sha256        # 84 OK
node --input-type=module -e 'const m=await import("./SAM/apps/sam-oms-portal-api/src/contract.mjs");console.log(m.RESOURCES, m.PAGINATION)'
```

## 9. Aceptación por TEL

- [ ] Recibir y custodiar `artifacts/fb-be-i1/` (2 bundles + `restore.sh` + 2 snapshots de PR #7 + manifiesto **84/84 OK**).
- [ ] Recibir el paquete **FB-I1-R01** (`artifacts/fb-i1-r01/`): bundle saneado y restaurable, inventario, matriz HU/AC/PT y banco I1-R06. Ver `docs/handoffs/FB-I1-R01.md`.
- [ ] Leer `docs/handoffs/FB-RECON-BE-01.md`: la conciliación contra `d56383e` con la superficie real, el defecto de preservación corregido y el trabajo restante.
- [ ] **Bloqueante:** conseguir la revocación real del PAT (`GET /user` → 401). Hoy devuelve 200; el incidente no está cerrado.
- [ ] Decidir `B-I1-DUAL` (Node vs. Python) antes de cualquier trabajo nuevo.
- [ ] Regenerar `trace-matrix` contra `d56383e` y publicar la cobertura real (0 DIRECT / 27 CONDITIONAL / 197 BLOCKED).
- [ ] Asignar `G-20…G-38` a DATA/TEL/SEC con fechas, o declarar formalmente el alcance reducido.
