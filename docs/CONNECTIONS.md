# Conexiones

Estado y criterio de autenticación para los diez servicios.

La decisión **OAuth vs API key se toma por integración**, no en bloque: depende de si la
credencial actúa en tu nombre o en nombre de otras personas, de si el proveedor ofrece OAuth
para ese uso y de si puedes exponer un callback HTTPS público.

## Matriz por servicio

Las dos vías son válidas y conviven: la tabla de abajo describe el acceso **directo a la
API** (scripts propios); la sección *MCP remoto* describe la vía **MCP**, donde el
proveedor ya exige OAuth en los diez casos.

| Servicio | Propósito en el agente | Permisos mínimos | Auth recomendada | Variables |
|---|---|---|---|---|
| **Slack** | Canal del agente de soporte (Socket Mode) | `chat:write`, `im:history`, `im:write`, `app_mentions:read`, `reactions:write`, `assistant:write`, `users:read` | OAuth de app ya resuelto por el Slack CLI (instalación) | `SLACK_BOT_TOKEN`, `SLACK_APP_ID`, `SLACK_TEAM_ID` |
| **Notion** | Leer runbooks y documentación interna | Solo lectura sobre páginas compartidas con la integración | API token (integración **interna**). OAuth solo si terceros instalan tu integración en *sus* workspaces | `NOTION_TOKEN` |
| **GitHub** | Leer issues/PRs y estado de repos | `repo:status`, `read:org`, `read:user`; issues de lectura | OAuth app si habrá login de terceros; si no, fine-grained PAT de lectura | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_REDIRECT_URI`, `GITHUB_TOKEN` |
| **Jira** | Consultar y crear tickets | `read:jira-work`, `write:jira-work` (Cloud: `read:jira-user` si hace falta) | API token + email (Basic). OAuth 2.0 3LO solo por política de la organización o multi-usuario | `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` |
| **Figma** | Leer archivos y comentarios de diseño | `file_content:read`, `file_comments:read` | API token personal. OAuth exige app pública y revisión para varios scopes | `FIGMA_TOKEN` |
| **Stripe** | Consultar balance y eventos | Restricted key `rk_` con `balance_read` (y lo mínimo extra) | API key. **OAuth aquí es Stripe Connect** (cuentas conectadas de terceros): no aplica a tu propia cuenta | `STRIPE_SECRET_KEY` |
| **Linear** | Leer/crear issues del equipo | `read`, `issues:create` sobre los equipos implicados | API key personal. OAuth exige PKCE + registro de app: innecesario para uso propio | `LINEAR_API_KEY` |
| **Sentry** | Leer errores y proyectos | `org:read`, `project:read`, `event:read` | Auth token de organización. OAuth es para *Sentry Apps* publicables (revisión + callback) | `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` |
| **Vercel** | Estado de despliegues | Lectura de proyecto y deployments | Access token acotado a un team. OAuth es para *Vercel Integrations* publicables | `VERCEL_TOKEN` |
| **Supabase** | Consultas a la base de datos | `anon` para lectura pública; `service_role` **solo** en servidor | API key. **No hay OAuth para la Data API**; `SUPABASE_ACCESS_TOKEN` es para la Management API | `SUPABASE_URL`, `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` |

Resumen de la decisión por integración:

- **OAuth ya resuelto:** Slack (instalación de app).
- **OAuth disponible y razonable si hay terceros:** GitHub, Notion.
- **OAuth disponible pero caro para uso propio:** Jira, Figma, Linear.
- **OAuth no aplica a tu cuenta:** Stripe (es Connect), Supabase (Data API), Sentry/Vercel
  (solo como integración publicable con revisión).

## MCP remoto: soporte OAuth verificado

Sonda del 2026-11-19 (`node .tools/mcp-oauth-probe.mjs`): un `initialize` sin
credenciales a cada endpoint devuelve `401` con `WWW-Authenticate` y metadatos, así que
**los diez servidores MCP remotos funcionan con OAuth**; la API key es la alternativa, no
al revés.

| Servicio | Endpoint | Registro dinámico (DCR) | PKCE | Nota |
|---|---|---|---|---|
| Slack | `mcp.slack.com/mcp` | **no** | S256 | requiere cliente propio: ya existe en `.mcp.json` (`clientId`, callback 3118) |
| Notion | `mcp.notion.com/mcp` | sí | S256 | no ofrece ruta de API key |
| GitHub | `api.githubcopilot.com/mcp/` | **no** | S256 | app OAuth de GitHub (la que ya creaste) |
| Jira | `mcp.atlassian.com/v2/mcp` | sí | S256 | el antiguo `/v1/sse` quedó sin soporte |
| Figma | `mcp.figma.com/mcp` | sí | S256 | scope `mcp:connect` |
| Stripe | `mcp.stripe.com` | sí | S256 | emisor `access.stripe.com/mcp` |
| Linear | `mcp.linear.app/mcp` | sí | S256 | variante de solo lectura en `/mcp/readonly` |
| Sentry | `mcp.sentry.dev/mcp` | sí | S256 | admite acotar org/proyecto por URL |
| Vercel | `mcp.vercel.com` | sí | S256 | |
| Supabase | `mcp.supabase.com/mcp` | sí | S256 | |

Ocho de diez se pueden autorizar sin registrar ninguna app (DCR + PKCE S256). Slack y
GitHub necesitan un cliente previamente registrado.

### Flujo implementado (pegar el código, sin túnel)

```bash
node scripts/mcp-login.mjs list           # npm run mcp:list
node scripts/mcp-login.mjs login notion    # npm run mcp:login notion
node scripts/mcp-login.mjs logout notion   # npm run mcp:logout notion
```

`login` descubre el `resource_metadata` del endpoint, sigue el documento del servidor de
autorización y:

1. registra el cliente por DCR (o usa `GITHUB_CLIENT_ID` / `SLACK_MCP_CLIENT_ID` si el
   proveedor no lo permite);
2. imprime la URL de autorización con PKCE S256, `state` y `resource`;
3. espera a que pegues la URL de retorno (`http://127.0.0.1:3118/callback?code=…&iss=…`)
   o solo el `code`;
4. valida `state` e `iss` (RFC 9207) e intercambia el código por tokens;
5. verifica con un `initialize` autenticado y guarda en `.secrets/mcp/<servicio>.json`
   (`600`, escritura atómica, en `.gitignore`).

No hace falta túnel ni callback escuchando: el navegador termina en una dirección que no
carga y de ahí copias la URL. El agente carga los servicios autorizados al arrancar cada
conversación (`loadOAuthMcpServers`), refresca el token vencido con `refreshAuthorization`
y cierra las conexiones en un `finally`; un servidor caído se registra y no tumba la
respuesta.

### Bloqueo conocido en el agente (2026-11-30)

El `.env` del proyecto ya **no contiene `OPENAI_API_KEY`** (solo `OPENAI_BASE_URL`,
`OPENAI_AGENTS_DISABLE_TRACING`, `LOG_LEVEL` y las claves de GitHub). El router
`http://100.73.243.107:20128/v1` exige credencial: sin encabezado devuelve `AUTH_002
Authentication required` y con un valor de relleno `AUTH_002 Invalid API key`. Consecuencia:
`new OpenAI()` aborta con `Missing credentials` en la primera respuesta, así que el servicio
arranca y loguea `Casey is running!` pero no puede contestar ningún mensaje. MCP no tiene
que ver: la autorización y el transporte funcionan sin el modelo.

Verificado el 2026-11-30 con tokens de la sesión anterior ya vencidos: el refresco
funcionó solo y el handshake MCP respondió **Notion 77 herramientas** y **GitHub 46
herramientas**. Un código inválido en Sentry llegó al token endpoint y devolvió
`Invalid authorization code format`, lo que confirma el cableado del intercambio.

Pendiente: Jira, Figma, Stripe, Linear, Vercel, Supabase y Sentry necesitan que alguien
autorice en el navegador una vez (`login <servicio>`). GitHub ya está autorizado con su
cliente prerregistrado (`Ov23li…`) y refresco automático; Slack sigue por token del CLI.

## Detalle por servicio

**Notion** — integración interna. El token solo ve lo que compartas explícitamente con la
integración desde el menú `···` de cada página o base de datos.

**GitHub** — OAuth app creada. `GITHUB_TOKEN` es lo que usa el verificador: puede ser el
`access_token` que devuelve tu flujo OAuth (expira en 8 h, necesita refresh token) o un
fine-grained PAT para trabajo local. Los tres `GITHUB_CLIENT_*` son para el flujo de login.

**Jira** — Atlassian Cloud con API token + email en Basic auth. OAuth 2.0 (3LO) existe pero
solo vale la pena si tu app actúa por otros usuarios; requiere callback y scopes granulares.

**Slack** — app `A0CKDHPGKA4` en el workspace `T0CC59YMXH9`. El `SLACK_BOT_TOKEN`
(`xoxb-…`) sale de *OAuth & Permissions*; los scopes y eventos ya quedaron definidos en el
manifest del app. El proyecto Bolt se genera con el Slack CLI (ver abajo).

**Figma** — personal access token; hereda los permisos de tu cuenta, así que revócalo si
se filtra. OAuth solo si otros usuarios deben autorizar acceso a sus archivos.

**Stripe** — usa una **restricted key** (`rk_…`) con permisos mínimos en producción, no la
secret key completa. El verificador solo lee el balance.

**Linear** — personal API key, va en la cabecera `Authorization` sin prefijo `Bearer`.
OAuth en Linear exige PKCE y registro de app: innecesario para uso propio.

**Sentry** — auth token de organización con scope `org:read` mínimo. `SENTRY_ORG` se usa
para las llamadas concretas a proyectos/eventos.

**Vercel** — access token de cuenta; acótalo a un team si trabajas en uno.

**Supabase** — `anon` para cliente, `service_role` **solo** en servidor (salta RLS).
`SUPABASE_ACCESS_TOKEN` es aparte: sirve para la Management API, no para la base de datos.

## Verificar

```bash
cp .env.example .env   # rellena tus credenciales
npm run check
```

Salida esperada: `✓` por servicio conectado, `–` por lo que aún no tiene credenciales y
`✗` con el motivo cuando una credencial está mal. El script solo hace llamadas de lectura.

## Prueba técnica del agente en Slack

**Estado: prueba técnica superada. Todavía no es una PoC de búsqueda de empleo**: la
respuesta la produjo el agente genérico de soporte (Casey), no un flujo de búsqueda.

| Dato | Valor |
|---|---|
| Canal | DM `D0CJDTLT7PX` (app `A0CKDHPGKA4`, workspace `T0CC59YMXH9`) |
| Mensaje del usuario | `1795051915.460759` — 2026-11-19 01:31:55 UTC |
| Respuesta del bot | `1795051929.590749` — 2026-11-19 01:32:09 UTC, `streaming_state: completed` |
| Cadena verificada | Slack → Bolt (Socket Mode) → agente Casey → OmniRoute → mensaje en Slack |
| Modelo real y costo | **No verificado** (ver abajo) |
| Ruta de inferencia | `http://100.73.243.107:20128/v1`, modelo `auto/best-free` (sin cambios) |

El modelo y el costo de esa solicitud **no se pudieron asociar a un registro**: el
endpoint de OmniRoute `/api/logs` exige un token de gestión distinto del de inferencia
(responde `403 Invalid management token`), y el log local de Bolt no registra modelo ni
uso. Queda como *costo no verificado*; no se repitió la prueba para obtenerlo.

## Servicio supervisado (proceso de Slack)

El bot corre bajo un supervisor propio (`scripts/supervise-slack.mjs`) lanzado con `setsid`,
así que sobrevive al cierre de la sesión y reinicia el proceso si muere.

```bash
npm run service:status    # activo/detenido, reinicios, nº de app.js vivos
npm run service:logs      # últimas líneas de /workspace/logs/slack-service.log
npm run service:start
npm run service:stop      # detiene el grupo completo y limpia huérfanos
npm run service:restart
```

Garantías y límites:

- Reinicio ante caída, con backoff 2 s → 60 s.
- Chequeo de salud cada 15 s: si `slack run` sigue vivo pero su hijo `app.js` desapareció se
  reinicia el wrapper. Es el modo de fallo que sí ocurrió en este contenedor (el CLI quedó
  colgado tras un `EAGAIN` al lanzar `node`).
- Alcance: un solo proceso del bot. Reiniciar el servicio no toca el resto del sistema.
- Logs en `/workspace/logs/slack-service.log`, nivel `info` (`LOG_LEVEL`): no se vuelcan
  cuerpos de mensajes ni payloads. Verificado: el archivo no contiene `xoxb-`, `xapp-`,
  `xoxe-` ni claves `sk-`.

## Slack CLI

El binario oficial quedó instalado en `.tools/slack/bin/slack` (fuera de git) y verificado
con `_fingerprint`. El plugin de skills vive en `.agents/skills/` y el MCP en `.mcp.json`.

```bash
# el CLI necesita el bundle de CAs (este entorno no tiene /etc/ssl/certs)
export SSL_CERT_FILE="$PWD/.tools/ca-node.pem"
./.tools/slack/bin/slack auth list
```

## Notas del entorno

- Sin `sudo`: no hay `apt`, ni `git` del sistema, ni `curl`, ni `python3`. Hay Node 24.
- `git` real está en `.tools/node_modules/dugite/git/bin` pero **no puede clonar por HTTPS**
  (le falta `libcurl.so.4`). Sirve para operaciones locales.
- Node no puede hacer `POST` a `slack.com` en este contenedor (aborta con SIGABRT); las
  llamadas a la Web API se hacen con el CLI de Slack, que sí funciona.
- Bitwarden: el CLI `bw` no está instalado y no hay navegador. Se puede añadir
  (`npm i @bitwarden/cli`) y harías `bw login`/`bw unlock` tú, escribiendo la contraseña
  maestra en la terminal; nunca en el chat.
