# P6-04 — Backend auxiliary service and endpoints (`portal.v1`)

Fecha: 2026-12-02 · Entorno: contenedor FreeBuff VPS, `/workspace/SAM` · Sin `git`, sin PostgreSQL, sin despliegue.
Servicio: `apps/sam-oms-portal-api/` · Contrato pinneado `f1bc37e` (copia vendorizada byte-idéntica).

## 1. Alcance y estado

Se completan los pasos de P6-04 que no requieren OMS ni credenciales:

| Paso de P6-04 | Estado |
|---|---|
| 1. Inspeccionar contrato aceptado y plan de endpoints | **hecho** (contrato, no hay doc de plan de endpoints en el árbol) |
| 2. Confirmar firmas reales de funciones OMS | **hecho, resultado negativo** (§3) |
| 3. Autenticación de request y scope derivado en servidor | **hecho** (`src/session.mjs`, `src/http.mjs`, `src/store.mjs`) |
| 4. GETs y paginación | **ya existía**, ahora con scope de sesión |
| 5. POST/PATCH de estado propuesto | **no implementado**: OMS no ofrece la función (§3) |
| 6. Correlation ID, body acotado, timeout, error envelopes | **hecho** |
| 7. Rate/concurrency limit para un operador | **hecho** |
| 8. Tests con transporte falso y caso de denegación | **hecho** (39/39) |
| 9. Configuración de despliegue sin arrancar producción | **hecho** (`deploy/`), sin desplegar |

`branch`/`HEAD`: **no reportables** — `/workspace/SAM` no tiene `.git` y el entorno no tiene binario `git`.
Entregable publicable: parche generado con `gen-patch.mjs` (ver §7).

## 2. Endpoints que existen de verdad

Verificados ejecutando `node src/server.mjs` en `127.0.0.1:8799` (smoke §6), no por lectura de código.

| Método | Ruta | Auth | Respuesta observada |
|---|---|---|---|
| GET | `/healthz` | pública | `200` `{status, contract_version, contract_status, read_only, accepted_production}` — sin sesión, sin scope, sin topología |
| GET | `/v1/projects` | sesión | `200` página `portal.v1`, filtrada por `workspace_id` de la sesión |
| GET | `/v1/tasks` | sesión | `200` página `portal.v1`, mismo scope |
| GET | `/v1/projects?limit=&cursor=` | sesión | `200` / `400 invalid_request` |
| GET | `/v1/<otro>` | sesión | `404 not_found` |
| POST/PUT/PATCH/DELETE | cualquier `/v1/...` sin body | sesión | `405` + `Allow: GET` |
| cualquiera | cualquier ruta con body | — | `400 invalid_request` ("Request bodies are not accepted.") |

No existen `/v1/projects/:id`, `/v1/tasks/:id`, `/v1/settings`, `/v1/supervision`, `/v1/usage` ni endpoint de chat.

## 3. Uso de OMS

**Lecturas: ninguna función disponible.** `reference/oms/baseline_schema.sql` solo expone funciones de
escritura/auditoría (`attach_evidence`, `record_human_decision`, `record_model_usage`, `record_review_result`,
`record_tool_call`, `register_attempt`, `request_handoff`), triggers y dos vistas (`current_usage`,
`model_cost_rollup`). No hay proyección de lectura de projects/tasks/agents/approvals/blockers/communications/
changelog, ni conexión a base de datos en este entorno. Por eso los datos siguen siendo el fixture sintético y
la procedencia lo declara (§4).

**Escrituras: no implementadas.** P6-04 las permite solo "donde OMS lo soporte"; no hay función de
`propose_project/task` con idempotencia y contexto de auditoría, así que la superficie de escritura queda en
`405` en vez de inventarse. Requisitos ya decididos para cuando exista: `idempotency_key` obligatoria,
actor resuelto en servidor, `correlation_id` de auditoría.

## 4. Autenticación y scope

- `Authorization: Bearer <token>`. Token compacto firmado con HMAC-SHA256:
  `base64url(payload).base64url(hmac(secret, "portal.v1."+payload))`.
  Payload `{sub, workspace_id, role, iat, exp}`, `exp` en segundos.
- **Cerrado por defecto**: sin `PORTAL_API_SESSION_SECRET` (o con menos de 16 caracteres) toda petición `/v1`
  responde `401 unauthenticated`. No hay modo anónimo ni secreto autogenerado.
- El servicio **verifica**, no emite. El emisor (`issueSignedSession` + CLI `src/issue-session.mjs`) vive en la
  superficie privada del operador y comparte el secreto:
  `PORTAL_API_SESSION_SECRET=… npm run session:issue -- --principal <uuid> --workspace <uuid> [--role operator] [--ttl 3600] [--json]`.
  Rechaza UUIDs, rol o TTL inválidos antes de firmar; imprime solo el token (o JSON con `expires_at`) y el
  secreto nunca aparece en la salida. TTL válido: 1–43 200 s.
- **Rotación de claves:** el verificador acepta a la vez la clave actual y `PORTAL_API_SESSION_SECRET_PREVIOUS`.
  Los tokens nuevos siempre se firman con la actual. Secuencia: promover la anterior a `PREVIOUS`, instalar la
  nueva como actual, esperar el TTL máximo (12 h) y retirar `PREVIOUS`. El gateway carga las claves **al
  arrancar**, así que la retirada revoca todo lo firmado con ella en el siguiente reinicio del gateway, no
  antes. Valores vacíos o cortos se ignoran. El arranque del gateway y `/healthz` del emisor reportan
  `single` o `dual`.
- `workspace_id` sale **solo** del token verificado; un parámetro de query que nombre workspace se ignora.
- Denegaciones: sin token / token inválido / caducado → `401 unauthenticated` con
  `WWW-Authenticate: Bearer realm="portal.v1"`; sesión válida en un workspace sin filas → `403 out_of_scope`.
  Una colección vacía **dentro** del scope es `200` con `items: []`.
- `sub`, `workspace_id` deben ser UUID; `exp` no puede estar en el pasado ni a más de 12 h; `iat` admite 60 s
  de desfase.

### 4.1 Entry point privado del emisor

Proceso separado (`src/issuer.mjs` + `src/issuer-server.mjs`, `npm run issuer:start`) para que el operador
obtenga sesiones sin usar el CLI. **También cerrado por defecto:** se niega a arrancar sin
`PORTAL_API_SESSION_SECRET` y `PORTAL_API_ISSUER_TOKEN` (ambos ≥ 16), así que no puede quedar como fábrica
anónima de tokens.

```
POST /v1/sessions
Authorization: Bearer <PORTAL_API_ISSUER_TOKEN>
Content-Type: application/json

{ "principal_id": "<uuid>", "workspace_id": "<uuid>",
  "role": "operator", "ttl_seconds": 3600 }

201 { "token": "…", "token_type": "Bearer", "principal_id": "…",
      "workspace_id": "…", "role": "operator", "expires_at": "…" }
```

- `GET /healthz` → 200 con `service`, `issuing` y `key_rotation` (`single|dual`), sin secretos.
- Credencial ausente o incorrecta → `401 unauthenticated`; cuerpo no JSON → `415`; UUID/rol/TTL inválidos,
campo desconocido, query o cuerpo > 4 KiB → `400 invalid_request`; método incorrecto → `405`; presupuesto
agotado → `429 rate_limited` con `Retry-After`.
- Bind por defecto en loopback (`PORTAL_API_ISSUER_HOST/PORT`); el token emitido siempre se firma con la clave
actual y la respuesta es `Cache-Control: no-store`. Los logs registran `principal_id` y `workspace_id`, nunca
el token ni el secreto.
- **Restricción por IP:** `PORTAL_API_ISSUER_ALLOWED_IPS` acepta direcciones exactas y rangos CIDR IPv4/IPv6
(`10.0.0.0/8`, `2001:db8::/32`), separados por comas. Vacía o ausente = solo loopback (`127.0.0.1`, `::1`),
y `::ffff:127.0.0.1` cuenta como la misma. No hay comodines ni un `/0` implícito. Una regla malformada
impide arrancar al emisor (fallo cerrado); una llamada fuera de la lista recibe `403 ip_not_allowed` antes
de evaluar la credencial. El arranque registra cuántas reglas permite, no sus valores.
- **Recarga sin reinicio:** `PORTAL_API_ISSUER_ALLOWED_IPS_FILE` contiene la misma sintaxis (una regla por
línea o separadas por comas) y tiene prioridad sobre la variable. El emisor comprueba `mtime`/tamaño en cada
petición y recarga solo si cambió; `SIGHUP` fuerza la relectura. Una regla inválida o un archivo eliminado
**conservan la última lista válida** y se registran una vez (`allowlist_reload_rejected`), de modo que un error
de edición no abre ni cierra el emisor por accidente. Al arrancar, un archivo configurado pero ilegible o
inválido impide arrancar (fallo cerrado).

### 4.2 Comando de rotación

`src/rotate-secret.mjs` edita el env de forma atómica (temp en el mismo directorio + rename, conserva el
modo existente) y **nunca imprime las claves**; solo nombres de variables y el siguiente paso.

```bash
npm run secret:init       -- --file /etc/sam/portal-api.env   # primera clave
npm run secret:rotate     -- --file /etc/sam/portal-api.env   # anterior -> PREVIOUS, nueva actual
npm run secret:finalize   -- --file /etc/sam/portal-api.env   # retira PREVIOUS (revoca)
# añadir --dry-run para ver el plan sin escribir, --json para salida de máquina
```

- `--rotate` se niega si `PREVIOUS` sigue puesta: reemplazarla descartaría una clave que aún puede estar
verificando tokens vivos. Hay que ejecutar `--finalize` tras el TTL máximo.
- `--init` solo con el env sin clave; `--finalize` solo con clave anterior; los estados inválidos salen con
código 1 y no tocan el archivo.
- Las demás líneas y comentarios del env se conservan. Ejecutarlo como root para mantener el propietario del
archivo.

### 4.3 Runbook de rotación (con reinicio de ambos servicios)

```bash
# 0. Estado de partida: ambos activos, PREVIOUS vacía, se ejecuta como root.
systemctl is-active portal-api portal-api-issuer
grep -E '^PORTAL_API_SESSION_SECRET' /etc/sam/portal-api.env   # solo nombres, nunca valores

# 1. Plan y rotación atómica: la actual pasa a PREVIOUS y se genera la nueva.
npm run secret:rotate -- --file /etc/sam/portal-api.env --dry-run
npm run secret:rotate -- --file /etc/sam/portal-api.env

# 2. Reiniciar PRIMERO el gateway: carga actual + anterior y acepta ambos.
systemctl restart portal-api
systemctl is-active portal-api

# 3. Reiniciar después el emisor: empieza a firmar con la nueva.
systemctl restart portal-api-issuer
systemctl is-active portal-api-issuer

# 4. Verificar: el log del gateway debe decir dual/2, y /healthz del emisor dual.
#    Un token nuevo debe leer 200; uno viejo también mientras PREVIOUS siga puesta.

# 5. Tras el TTL máximo usado (máximo 12 h), retirar la anterior y reiniciar el gateway.
npm run secret:finalize -- --file /etc/sam/portal-api.env
systemctl restart portal-api
# 6. Verificar: el log dice single/1 y el token viejo pasa a 401.
```

Orden importante: el gateway primero (así acepta nueva y anterior durante la transición) y el emisor
después (así no emite con una clave que el gateway aún no conoce). `--finalize` no reinicia nada por sí
solo: la revocación efectiva ocurre al reiniciar `portal-api`. Rollback de una rotación a medias: restaurar
la copia previa del env y reiniciar ambos en el mismo orden.

Atajo automatizado: `npm run secret:rotate:apply -- --file /etc/sam/portal-api.env` escribe el env,
reinicia gateway → emisor y **verifica** ambos `/healthz` (con reintentos breves para arranques lentos):
el gateway debe reportar `key_rotation`/`accepted_keys` esperados (2 tras rotar, 1 tras finalizar) y el
emisor `key_rotation` + `issuing`. Si la verificación falla, sale ≠ 0 y conserva el env: la rotación está
viva pero no confirmada. `--no-verify` desactiva el paso; `PORTAL_API_GATEWAY_HEALTH_URL` y
`PORTAL_API_ISSUER_HEALTH_URL` apuntan la sonda cuando los servicios no escuchan en loopback. La sonda vive
en `src/health-probe.mjs` (`probeHealth`, `verifyHealth`, `expectedFor`) y se puede reutilizar desde otros
procesos sin arrastrar el runner de systemd.
`npm run secret:finalize:apply -- --file …` finaliza, reinicia y verifica solo el gateway.

Rollback: si falla el reinicio del gateway (el primero de la secuencia), el script restaura el env anterior
byte a byte —o elimina el archivo si esa ejecución lo creó— y no toca el emisor, así nada quedó sirviendo la
configuración nueva. Si falla el emisor, el gateway ya acepta ambas claves y el env nuevo se conserva para
reintentar a mano. También acepta `--dry-run`, `--no-restart` y `--json`; las unidades se cambian con
`PORTAL_API_GATEWAY_UNIT` y `PORTAL_API_ISSUER_UNIT`. Los pasos manuales de arriba quedan para verificar o
para entornos sin systemd.

### 4.4 Ensayo en staging con systemd real (documentado, no ejecutado)

Este entorno no tiene staging ni systemd (`systemctl` ausente, `/run/systemd/system` inexistente): el
script se probó con un `systemctl` simulado y con el runner inyectado, nunca contra las units reales. Para
el primer ensayo en staging:

1. Copiar `deploy/portal-api.service`, `deploy/portal-api-issuer.service` y el env; `systemctl daemon-reload`;
arrancar ambos y comprobar `/healthz` con `key_rotation: single`, `accepted_keys: 1`.
2. Guardar copia del env y `systemctl show -p ActiveEnterTimestamp` de ambas units.
3. `npm run secret:rotate:apply -- --file /etc/sam/portal-api.env --json` → exit 0,
`restarted: [portal-api, portal-api-issuer]`, `verified: [gateway dual, issuer dual]`.
4. Confirmar con `systemctl is-active`, el `listening` de `journalctl -u …` y un token viejo y otro nuevo
contra `/v1/tasks` (200/200).
5. Forzar un fallo del gateway (unit enmascarada o parada) y repetir: exit ≠ 0, mensaje de rollback, env
idéntico byte a byte y emisor sin reiniciar.
6. Tras el TTL máximo, `secret:finalize:apply` → `verified: [gateway single]`; el token viejo pasa a 401.

Aceptación: exit 0 en los pasos 3 y 6, journal sin `issuer_refused`, env con modo 600/640 y ninguna clave
en la salida del script.

## 5. Límites y errores

- Body: **nunca** se lee. `content-length > 0` o `transfer-encoding` → `400 invalid_request` antes de
  autenticar. Cap duro 16 KiB.
- Rate limit: ventana fija por `principal_id`, `PORTAL_API_RATE_LIMIT` por `PORTAL_API_RATE_WINDOW_MS`;
  excedido → `429 rate_limited`, `retryable: true`, `Retry-After` en segundos.
- Concurrencia: `maxConnections=64`, `maxHeadersCount=50`, `headersTimeout=8 s`, `requestTimeout=10 s`,
  `keepAliveTimeout=5 s`.
- Todo error usa el envelope del contrato (`code`, `message`, `field`, `retryable`, `request_id`) y
  `x-request-id` de 36 chars; el cliente puede proponerlo si es UUID.
- Los logs solo llevan `request_id, method, route, status, code, duration_ms`; violaciones de contrato se
  registran por nombre y número de errores. Nunca cuerpos, tokens, SQL ni valores de campo.
- `/healthz` del gateway y del emisor publica `key_rotation` (`single`/`dual`), `accepted_keys` y `issuing`
  como estado operativo, sin datos ni identidad. El script de rotación lo usa para verificar el reinicio.

## 6. Pruebas

```
cd SAM && node --test tests/portal-api/*.test.mjs
82 tests · 82 pass · 0 fail
```

- `session.test.mjs` (9): firma válida, firma manipulada, secreto ajeno, basura, caducado, `exp` excesivo,
  `iat` futuro, claims que no son scope, secreto corto, frontera cerrada, verificador inyectado, emisión.
- `api.test.mjs` (18): envelopes, paginación, cursor por recurso, `404/405`, body rechazado, logs,
  **anónimo → 401**, **token inválido → 401**, **cross-scope → 403**, **rate limit → 429**, filtrado por
  workspace de sesión, `healthz` público, app sin proveedor → cerrada.
- `issuer.test.mjs` (12): cierre por configuración incompleta, healthz sin secretos, 401 anónimo/credencial
errada, emisión con scope exacto, entrada malformada, métodos/rutas/query, presupuesto 429, allowlist de IP
(fuera → `403`, CIDR IPv4/IPv6 y reglas inválidas) y rotación (clave anterior aceptada, revocada al retirarla).
Incluye recarga desde archivo (cambio en caliente, SIGHUP, contenido inválido conserva la última lista) y
rechazo de archivo inválido al arrancar.
- `health-probe.test.mjs` (10): sonda en módulo propio — URLs por defecto y overrides, documento JSON real sobre loopback, `HTTP 503`, timeout de una petición colgada, fallo de transporte, `expectedFor` por rol, verificación sin espera, reintento con `delayMs` entre intentos, fallo final con `VerificationError` (rol, URL y último desajuste) y emisor que no está `issuing`.
- `rotate-secret.test.mjs` (8): init/rotate/finalize, promoción y revocación reales, rechazo de estados
inválidos, `--dry-run`, escritura atómica con modo conservado y salida sin claves.
- `rotate-and-restart.test.mjs` (10): orden gateway → emisor, `finalize` solo gateway, dry-run,
`--no-restart`, rollback byte a byte si falla el gateway (incluido archivo recién creado), env conservado
si falla el emisor, errores de estado antes de reiniciar, verificación con reintento ante arranque lento y
fallo explícito cuando un servicio conserva la clave vieja.
- `contract.test.mjs` (15): pin, hashes, fixtures canónicos, validador no debilitado, deltas D1–D4.

Smoke real contra `node src/server.mjs`:

```
healthz (anon)          200
projects (anon)         401 unauthenticated
projects (expired)      401 unauthenticated
projects (cross-scope)  403 out_of_scope
projects (valid)        200
POST with body          400 invalid_request

issuer healthz                       200 key_rotation=dual
POST /v1/sessions (anónimo)          401 unauthenticated
POST /v1/sessions (credencial)       201, expires_at, sin secreto en la respuesta
projects (token emitido)             200
projects (firmado con clave anterior) 200
after retirar PREVIOUS: actual 200, anterior 401
issuer sin ISSUER_TOKEN              exit 1 (se niega a arrancar)
```

El smoke del gateway y del emisor es real sobre loopback. Sigue sin probarse lectura OMS ni RTO.

## 7. Despliegue y rollback

Artefactos: `deploy/portal-api.service` y `deploy/portal-api-issuer.service` (systemd endurecidos),
`deploy/portal-api.env.example`. Nada se ha desplegado ni arrancado en producción.

Variables por **nombre** (valores solo en `/etc/sam/portal-api.env`, `0640 root:sam-portal`):
`PORTAL_API_HOST`, `PORTAL_API_PORT`, `PORTAL_API_SESSION_SECRET`, `PORTAL_API_SESSION_SECRET_PREVIOUS`,
`PORTAL_API_RATE_LIMIT`, `PORTAL_API_RATE_WINDOW_MS`, `PORTAL_API_ISSUER_HOST`, `PORTAL_API_ISSUER_PORT`,
`PORTAL_API_ISSUER_TOKEN`, `PORTAL_API_ISSUER_ALLOWED_IPS`, `PORTAL_API_ISSUER_ALLOWED_IPS_FILE`,
`PORTAL_API_ISSUER_RATE_LIMIT`, `PORTAL_API_ISSUER_RATE_WINDOW_MS`,
`PORTAL_API_GATEWAY_UNIT`, `PORTAL_API_ISSUER_UNIT`.

```bash
# instalación (sin start)
install -d -o sam-portal -g sam-portal /opt/sam/apps/sam-oms-portal-api
install -m 0644 deploy/portal-api.service /etc/systemd/system/portal-api.service
install -m 0644 deploy/portal-api-issuer.service /etc/systemd/system/portal-api-issuer.service
install -m 0640 -o root -g sam-portal deploy/portal-api.env.example /etc/sam/portal-api.env  # editar valores
systemctl daemon-reload
systemctl enable --now portal-api portal-api-issuer   # decisión explícita del operador, fuera de esta historia
```

Rollback: `systemctl stop portal-api portal-api-issuer && systemctl disable portal-api portal-api-issuer`;
restaurar los artefactos anteriores (parche previo) y `systemctl daemon-reload`. Ninguno escribe estado, así
que no hay datos que revertir. Para rotar el secreto, usar el runbook 4.3 (reiniciar gateway y después
emisor): el gateway verifica con actual + anterior y el emisor firma con la actual.
Binding: ambos `*_HOST` deben ser la interfaz privada; por defecto escuchan en loopback, nunca `0.0.0.0`.

La consola/proxy del operador debe llamar al emisor desde una de las IPs de `PORTAL_API_ISSUER_ALLOWED_IPS`
y con `PORTAL_API_ISSUER_TOKEN`. Pendiente de capa de red (fuera de este repo): autenticación de la consola y
límite por IP en el borde, además del que ya aplica el emisor.

## 8. Bloqueos declarados

1. `git` y rama base ausentes: no hay branch/HEAD ni PR; entrega por parche reproducible.
2. Emisor probado en loopback pero no desplegado: falta decidir qué consola/proxy lo invoca y con qué
   `principal_id` por operador; no se emitió una sesión real fuera del smoke.
3. Sin OMS: lecturas reales, escrituras propuestas y su idempotencia no se pueden implementar ni probar.
4. `accepted_production=false` se mantiene en `/healthz`.
