# Registro de incidente — PAT de GitHub comprometido en FB-BE-I1

Metadatos para el registro de Notion:

| Campo | Valor |
|---|---|
| Identificador | `FB-BE-I1-CRED` |
| Asignación | FB-BE-I1 (Director) — SAM v0.2 |
| Clasificación | Seguridad / credenciales |
| Severidad | Alta (credencial de larga duración sobre repo público) |
| Estado | **INCIDENTE ABIERTO** — token **ACTIVO** (re-verificado 2026-12-08 01:52Z), copias en claro retiradas del host, sustitución **bloqueada** (sin acceso a BSM) |
| Preparado | 2026-12-08 |
| Actualizado | 2026-12-08 02:00Z — directiva de Dirección (revocación declarada). Resultado: **no revocado**. Ver §11 |
| Fuente de evidencia | API de GitHub con el propio token, filesystem del host, historial git |

> Este documento describe una credencial sin reproducir nunca su valor. El PAT aparece referido como `<PAT>`.

---

## 1. Nombre administrativo del token

**No determinable por API.** GitHub no expone el nombre de un fine-grained PAT en ninguna respuesta: la cabecera `github-authentication-token-expiration` devuelve solo la caducidad, y `GET /user` no incluye metadatos del token (se revisó el volcado completo de cabeceras). Afirmar un nombre sería inventarlo.

Identificación determinista en lugar del nombre — en `https://github.com/settings/tokens?type=beta` (solo el propietario), filtrando por esta huella:

| Discriminante | Valor |
|---|---|
| Expiración (`github-authentication-token-expiration`) | `2027-12-03 22:48:06 UTC` |
| Prefijo / longitud | `github_pat_`, 93 caracteres |
| Campo "Last used" | ≤ 1 semana (esperado) |

El registro debe transcribir el nombre tal cual aparezca en esa página. Es el único campo del expediente que requiere lectura humana.

## 2. Cuenta propietaria

| Campo | Valor |
|---|---|
| Login | `rodolfozamarripatirado` |
| ID | `266161364` |
| Tipo | `User` (cuenta personal, no organización) |
| `site_admin` | `false` |

## 3. Tipo de PAT

**Fine-grained personal access token (beta).** Evidencia: prefijo `github_pat_`; la cabecera `x-oauth-scopes` **no existe** en la respuesta (un classic token siempre la envía); permisos evaluados por repositorio con `x-accepted-github-permissions`; rate limit 5000 req/h.

- Caducidad: `2027-12-03 22:48:06 UTC` (≈12 meses; sin revocar sobrevive casi un año).
- Fecha de creación: no expuesta por API. Cota superior: ya existía el `2026-11-30T21:53Z`.
- Estado: **ACTIVO** (verificado, `GET /user` → 200).

## 4. Repositorios autorizados

`GET /user/repos` con este token devuelve **9 repositorios**; la organización `Nexor-Digital-Advisory` tiene exactamente **1**.

| Repositorio | Visibilidad | Concesión probada |
|---|---|---|
| `Nexor-Digital-Advisory/sam-dropzone` | público | **Sí** — `permissions` = admin/maintain/push/triage/pull, y escritura ejercida (commit `d56383e`, PR #7) |
| `rodolfozamarripatirado/AI-Digital-Transformation-Project`, `Owner`, `pm-case-1995-bam5-pos`, `real-estate-agency-ie`, `register`, `rodolfozamarripatirado`, `sam-speed-dial`, `treoo` | públicos | **Indeterminable** |

**Limitación:** la API no enumera la selección de repositorios de un fine-grained PAT. Los 8 repos personales son públicos y legibles sin concesión, y su objeto `permissions` refleja el rol del *usuario* (propietario), no el del token. La selección real ("Only select repositories" vs. "All repositories") debe leerse en la página de configuración del token.

## 5. Permisos efectivos

Sondas `GET` sin mutación contra `sam-dropzone`:

| Permiso | Resultado | Lectura |
|---|---|---|
| `contents` | 200 | concedido (**read+write**: push real de `d56383e`) |
| `pull_requests` | 200 | concedido (**read+write**: PR #7 creado) |
| `metadata` | 200 | concedido (obligatorio) |
| `issues` | 200 | concedido, al menos lectura |
| `actions` | 200 | concedido, lectura (0 workflows, 0 ejecuciones en el repo) |
| `actions_variables` | 403 | **NO** concedido |
| `secrets` | 403 | **NO** concedido |
| `repository_hooks` (webhooks) | 403 | **NO** concedido |
| `administration` (deploy keys, protector de rama, ajustes de Actions) | 403 | **NO** concedido |
| `members` / `organization_administration` (audit log) | 403 / 404 | **NO** concedido |

Matiz crítico: el objeto `permissions` del repo muestra `admin: true`, pero eso es el **rol del usuario** en el repo, no el alcance del token. El token demuestra tener rol admin y aun así recibe 403 en todo endpoint que exige el permiso `administration`. Alcance real: **contenido y PRs de un repo público, más lectura de issues/actions; sin capacidad de alterar la configuración del repositorio**.

## 6. Fecha y circunstancias de exposición

| Fecha (UTC) | Hecho |
|---|---|
| ≤ 2026-11-30T21:53 | El PAT queda embebido en la URL `remote.origin.url` de los clones (`https://x-access-token:<PAT>@github.com/...`) |
| 2026-11-30T21:53Z | Primera aparición en transcripción: salida rutinaria de `git remote -v` / `git config --get-regexp` la imprime en claro |
| 2026-12-04T23:38Z | Segunda sesión: se compara explícitamente con la variable `GITHUB_PAT_FREEBUFF_VPS` (longitud 93) |
| 2026-12-07T17:03Z | Tercera sesión: nuevo volcado de `git config` con la URL y la regla `url.https://x-access-token:<PAT>@...` |
| 2026-12-07T19:54Z | Remediación: los 3 configs reescritos sin secreto, `0600` |
| 2026-12-08 | Token aún activo |

**Causa raíz:** credencial de larga duración embebida en la URL del remoto — el patrón que hace que cualquier `git remote -v`, `git config --list`, mensaje de error o volcado de diagnóstico la proyecte a la salida.

**Alcance de la fuga:** el repositorio es **público**, pero el PAT **nunca se commiteó** — verificado: 0 coincidencias en los 14 commits de `/tmp/fb-publish.git`, 0 en `docs/handoffs/FB-BE-I1-preflight-and-story-01.md`, 0 releases, 0 tags, 0 forks. La exposición es al host y a las transcripciones, no a Internet.

## 7. Ubicaciones donde quedó registrado

| Ubicación | Estado | Detalle |
|---|---|---|
| `/workspace/.git/config` | **Limpiado** 2026-12-07 19:54, `0600` | sin secreto (0 coincidencias) |
| `/workspace/.freebuff/delivery-clone/.git/config` | **Limpiado**, `0600` | sin secreto |
| `/tmp/fb-publish.git/config` | **Limpiado**, `0600` | sin secreto |
| `~/.config/manicode/projects/workspace/chats/2026-11-30T21-53-39.556Z/` — `chat-messages.json` (4), `log.jsonl` (5), `run-state.json` (5) | **Persiste** | 14 ocurrencias |
| `.../2026-12-04T23-38-51.010Z/` — `chat-messages.json` (3), `log.jsonl` (5) | **Persiste** | 8 ocurrencias |
| `.../2026-12-07T17-03-45.161Z/` — `chat-messages.json` (3), `log.jsonl` (3) | **Persiste** | 6 ocurrencias; el `run-state.json` de esta sesión solo contiene la cadena de ejemplo, 0 valores reales |
| Variable `GITHUB_PAT_FREEBUFF_VPS` | **Persiste** | heredada por **15 de 16** procesos (`/proc/*/environ`); no está en ningún perfil de shell ni en `/etc/environment` |
| `~/.netrc`, `~/.git-credentials`, `~/.bash_history`, `~/.zsh_history` | **Inexistentes** | sin rastro |
| Historial de git (repo público y publish) | **Limpio** | 0 coincidencias |
| `~/.config/git/credentials` (store, `0600`) | **Existe** | único almacén deliberado; es el que la rotación reemplaza |

Total: **28 ocurrencias reales en 7 archivos** de 3 sesiones, más 1 variable de entorno y 15 procesos.

## 8. Procedimiento exacto de revocación y sustitución

### 8.1 Revocación (solo el propietario `rodolfozamarripatirado`)

Orden correcto: **crear → verificar → instalar → revocar**, para no abrir una ventana sin credencial. Solapamiento objetivo < 10 minutos.

**Vía UI (autoritativa):** Developer settings → Personal access tokens → Fine-grained tokens → localizar por la expiración `2027-12-03 22:48:06 UTC` → `Delete`. Irreversible.

**Vía API (deja rastro):**

```
POST https://api.github.com/credentials/revoke
Content-Type: application/json

{"credentials":["<PAT>"]}
```

Endpoint **no autenticado por diseño** (si se envía `Authorization`, responde 403), límite 60/h, revoca un fine-grained token de inmediato. Lo ejecutaba `~/.config/git/rotate-pat.mjs`, **retirado el 2026-12-08**: escribía un store en claro y aceptaba el token por `argv`, ambas cosas prohibidas por la directiva P0.

**Verificación post-revocación (obligatoria):** `GET /user` → **401 Bad credentials**; `git ls-remote origin main` → falla o pide credencial. Si `/user` devuelve 200, la revocación no surtió efecto.

**Efecto sobre los rastros:** las copias en `/proc/*/environ` y en las transcripciones quedan **inertes** (texto muerto) al revocar. No desaparecen; se eliminan rotando el sandbox/anfitrión o purgando las sesiones.

### 8.2 Sustitución con Bitwarden / BSM y mínimo privilegio

**Paso A — Emitir el reemplazo (navegador, propietario).** Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token:

| Campo | Valor exigido |
|---|---|
| Name | `fb-sam-dropzone-20261208` |
| Resource owner | `Nexor-Digital-Advisory` |
| Expiration | 30 días (custom) |
| Repository access | **Only select repositories** → `sam-dropzone` |
| Repository permissions | `Contents: Read and write`, `Pull requests: Read and write`, `Metadata: Read` (obligatorio, automático) |
| **No conceder** | Administration, Actions, Workflows, Secrets, Variables, Webhooks, Deployments, Environments, Issues, Members |

Con ese juego se conserva exactamente la capacidad usada en FB-BE-I1 (push de rama + apertura de PR) y se elimina el resto. `Contents: Read and write` también habilita merge vía API; si el merge lo decide siempre un humano en la UI, no se requiere nada más.

**Paso B — Guardar en BSM (no en el host).** Secrets Manager → proyecto `sam-dropzone` → secreto con el valor del PAT (nombre POSIX: mayúsculas y guiones bajos). Crear *machine account* `fb-vps` con acceso **solo a ese proyecto** y generar su access token. En la VPS se guarda **únicamente** el access token de la machine account:

> **Estado real del secreto (2026-12-08, según Dirección):** nombre `GITHUB_PAT_FREEBUFF_WSL`, UUID `763f55c6-ca5c-4e6b-abf4-b514017a73f8`. El UUID no es sensible. Lo que **no** existe en este host es el *access token* de la machine account (`BWS_ACCESS_TOKEN`) ni el binario `bws`; sin ellos el secreto es ilegible desde aquí (§11.2).

```bash
install -d -m700 ~/.config/bws
install -m600 /dev/stdin ~/.config/bws/access-token   # pegar el access token, no el PAT
```

**Paso C — Sustituir el credential store de git.** El PAT deja de existir en disco; git lo pide a BSM en cada operación:

```bash
# 1. URL del remoto sin credenciales
git remote set-url origin https://github.com/Nexor-Digital-Advisory/sam-dropzone.git

# 2. Helper que solo responde a github.com y a este repositorio
#    (~/.config/git/cred-helper-bws.sh, chmod 700)
#!/usr/bin/env bash
set -euo pipefail
[ "${1:-}" = "get" ] || exit 0
host="" ; path=""
while IFS='=' read -r k v; do
  case "$k" in host) host="$v" ;; path) path="$v" ;; esac
done || true
[ "$host" = "github.com" ] || exit 0
case "$path" in Nexor-Digital-Advisory/sam-dropzone*) ;; *) exit 0 ;; esac
tok="$(BWS_ACCESS_TOKEN="$(cat "$HOME/.config/bws/access-token")" \
       bws secret get "763f55c6-ca5c-4e6b-abf4-b514017a73f8" --output json | jq -r .value)"
printf 'username=x-access-token\npassword=%s\n' "$tok"

# 3. Activar helper y retirar el store en claro
git config --global credential.helper '!/home/freebuff/.config/git/cred-helper-bws.sh'
git config --global --unset-all credential.store 2>/dev/null || true
shred -u ~/.config/git/credentials && rm -f ~/.config/git/credentials
```

El UUID del secreto no es sensible y puede ir literal en el script (`0700`); el *access token* de BSM queda en un único archivo `0600` fuera del repo.

**Paso D — Verificar.**

```bash
git config --get remote.origin.url                 # no debe contener '@'
git -c credential.helper= ls-remote origin main    # DEBE fallar
git ls-remote origin main                          # debe devolver 4801a15...
git push --dry-run origin HEAD                     # exit 0 sin escribir
grep -c 'github_pat_' ~/.config/git/* 2>/dev/null  # 0
```

**Paso E — Cerrar el vector de clase, no solo la instancia.**

- Activar **Secret scanning push protection** en el repo (gratuito en repos públicos): bloquea commitear un PAT aunque alguien lo intente.
- Caducidad de 30 días con recordatorio en calendario; la rotación es un evento, la caducidad es el control.
- Endurecer: para automatización permanente, un **GitHub App instalado solo en `sam-dropzone`** con `Contents: R/W` + `Pull requests: R/W` emite installation tokens de 1 h, no exportables y revocables por instalación. Estado final recomendado; el PAT fine-grained es el paso intermedio.

## 9. Evidencia disponible de usos no autorizados

**Ninguna anomalía observada** en todo lo que el token puede leer. Comprobación de integridad contra la línea base conocida:

| Superficie | Resultado | Veredicto |
|---|---|---|
| Ramas (12) | `main@4801a15`, 5 de `claude-code-vps`, 2 de `freebuff`, 3 `mirror`, `bootstrap`, `freebuff/fb-be-i1-supervision-overview@d56383e` | todas atribuibles a actores conocidos |
| Pull requests (7) | #1 merged por `sam-merge-bot-nexor[bot]`; #2–#7 abiertos por `rodolfozamarripatirado` / `samclaudecodevps` | sin PR ajeno |
| Colaboradores (3) | `rodolfozamarripatirado` (admin), `samclaudecodevps`, `samcodexvps` | **sin adiciones** |
| Commits en `main` (5) | último `4801a15` 2026-12-02T21:55Z, bot + propietario | sin commits posteriores |
| Releases / tags / forks | 0 / 0 / 0 | limpio |
| Workflows / ejecuciones | 0 / 0 | no hay CI que abusar |
| Eventos públicos (92) | último: `PullRequestEvent` 2026-12-07T17:38Z = PR #7 | sin actividad tras la remediación |
| Rate limit | 58/5000 usados | sin consumo anómalo |

**Puntos ciegos que NO se pueden atestar con este token (403/404; requieren token admin o UI):**

- Webhooks del repo (`repository_hooks` 403) — un webhook exfiltraría eventos.
- Deploy keys (`administration` 403) — una clave añadida daría acceso persistente.
- Analítica de tráfico (`traffic` 403).
- Audit log de la organización (404) y membresía (403).
- Variables y secretos de Actions (403).
- Campo **"Last used"** por token: solo en la página de configuración.
- Sin logs de egreso/DNS del sandbox: no hay forma de probar si alguien hizo *pull* del valor.

**Conclusión:** no hay evidencia de uso no autorizado; tampoco hay prueba de ausencia total, por los seis puntos ciegos anteriores. Esa comprobación debe hacerse con un token administrativo tras revocar el comprometido.

## 10. Acciones pendientes

| # | Acción | Responsable | Estado a 2026-12-08 02:00Z |
|---|---|---|---|
| 1 | Emitir el PAT de reemplazo con mínimo privilegio | Propietario (navegador) | **Declarado hecho** por Dirección; valor en BSM como `GITHUB_PAT_FREEBUFF_WSL` |
| 2 | Revocar el comprometido | Propietario / Dirección | **DECLARADO HECHO Y NO EJECUTADO** — el token responde `200` (§11.1) |
| 3 | Retirar el store en claro y el helper de rotación | Agente | **HECHO** — `~/.config/git/credentials` y `rotate-pat.mjs` eliminados; `credential.helper` retirado de `~/.gitconfig` (§11.3) |
| 4 | Migrar la obtención de credenciales a BSM | Agente | **BLOQUEADO** — falta `bws` y `BWS_ACCESS_TOKEN` en el host (§11.2) |
| 5 | Activar push protection y revisar webhooks/deploy keys con token admin | Propietario | Pendiente |
| 6 | Transcribir el nombre administrativo del token desde la página de configuración | Propietario | Pendiente |
| 7 | Rotar el sandbox para purgar las copias inertes en `environ` y transcripciones | Dirección | Pendiente — **y ahora prioritario**, porque la copia no es inerte mientras el token siga vivo |

## 11. Actualización 2026-12-08 — directiva de Dirección

Dirección confirmó por escrito que el PAT comprometido «ha sido revocado» y que el reemplazo está en BSM. La verificación contradice el primer punto y no puede ejercer el segundo desde este host.

### 11.1 El PAT anterior NO está revocado (evidencia)

Dos peticiones independientes, sin reproducir el valor, `GET https://api.github.com/user`:

| Comprobación | Resultado |
|---|---|
| Código HTTP | **200** (no `401 Bad credentials`) |
| `login` | `rodolfozamarripatirado` (mismo propietario) |
| `github-authentication-token-expiration` | **`2027-12-03 22:48:06 UTC`** — idéntica al segundo a la del token comprometido (§1) |
| Prefijo / longitud | `github_pat_`, **93** caracteres |
| Repositorio del incidente | `200` en `GET /repos/Nexor-Digital-Advisory/sam-dropzone` |
| `x-oauth-scopes` | ausente → sigue siendo fine-grained, no classic |

**Conclusión:** la credencial viva en este host **es** el PAT comprometido, no un reemplazo. Caducidad al segundo, longitud y propietario coinciden; un token distinto tendría otra caducidad. La revocación declarada no surtió efecto, o se aplicó a otra credencial.

Por la directiva P0, el token **no se ha vuelto a usar** salvo en estas dos lecturas de verificación, que son precisamente el paso 1 encomendado. **No se ha revocado desde aquí**: la revocación es irreversible y la directiva la asigna a Dirección; queda a una orden de distancia (§11.4).

### 11.2 Recuperación desde BSM — bloqueada por el entorno, no por el secreto

| Requisito | Estado en el host |
|---|---|
| Binario `bws` (Bitwarden Secrets Manager CLI) | **No instalado** (solo hay `bw` como sugerencia en `docs/CONNECTIONS.md`; `bw` **no** lee BSM). Release verificada: `bitwarden/sdk`, tag `bws-v2.1.0`, asset `bws-x86_64-unknown-linux-gnu-2.1.0.zip`. El host **no tiene `unzip`** (solo GNU tar, que no abre ZIP): la extracción necesita un paso externo |
| Paquete npm `@bitwarden/bws` / `@bitwarden/sdk` | **No existen** en el registro (404). `bws` se distribuye como binario de release, no por npm |
| Variable `BWS_ACCESS_TOKEN` | **Ausente** del entorno del proceso |
| Archivo `~/.config/bws/access-token` | **No existe** |
| Cuenta de máquina con acceso al proyecto del secreto | No aprovisionada en este host |

Sin *access token* de machine account, el UUID `763f55c6-ca5c-4e6b-abf4-b514017a73f8` es solo un identificador: no hay forma criptográfica de leer el valor. **No se ha solicitado ni se solicitará la credencial por chat ni por argumento de CLI** (P0). El canal correcto es depositar el access token en `~/.config/bws/access-token` (`0600`) o exportarlo en el entorno del runner.

### 11.3 Saneamiento ejecutado en este host

| Elemento | Acción | Evidencia |
|---|---|---|
| `~/.config/git/credentials` (128 B, `600`) | **Eliminado**; contenía el PAT en claro, idéntico byte a byte al del entorno (`sha256` del archivo `a5b73928…eecc`) | `ls` → no existe |
| Copia de cuarentena creada para peritaje | **Destruida** — respaldar un secreto vivo lo perpetúa; la evidencia es el hash, no el valor | directorio eliminado |
| `~/.gitconfig` (`credential.helper = store --file=…`) | **Sustituido** por comentarios; ya no hay helper de store | `git config --list --show-origin` sin claves `credential.*` |
| `~/.config/git/rotate-pat.mjs` (4 240 B, `600`) | **Eliminado**: escribía el store en claro y recibía el token por `argv` (`sha256 2650ff12…750b`) | `ls` → no existe |
| `remote.origin.url` | Ya estaba limpio: `https://github.com/Nexor-Digital-Advisory/sam-dropzone.git`, sin `@` | `git config --get remote.origin.url` |
| `.env` del proyecto | `GITHUB_TOKEN=` y `NOTION_TOKEN=` con **longitud 0** | lectura de claves, valores vacíos |
| Archivos del proyecto (180 escaneados: `docs/`, `artifacts/`, `SAM/`, `logs/`, `scripts/`, `.agents/`, `.freebuff/`) | **0 coincidencias** del valor exacto y **0** del patrón `github_pat_[A-Za-z0-9_]{20,}` | barrido por contenido |
| `.git/` (config, logs, objetos) | **0** coincidencias del patrón | `grep -rIl` |
| `argv` de procesos | **0** procesos con el token en la línea de comandos | `ps -eo pid,args` |
| `~/.bashrc`, `~/.profile`, `~/.zshrc` | Sin referencias al PAT ni a `GITHUB_TOKEN` | `grep` |

**Vector residual que no puedo cerrar desde dentro:** la variable `GITHUB_PAT_FREEBUFF_VPS` sigue presente en el `environ` del proceso del agente y de sus hijos, inyectada por el runner. Un proceso hijo no puede borrar el entorno de su padre. Se neutraliza (a) revocando el token, (b) rotando el sandbox, o (c) eliminando la variable de la definición del runner. Mientras el token viva, esa copia es utilizable.

**Efecto colateral asumido:** este host queda **sin credencial de escritura** para GitHub. Las lecturas anónimas siguen funcionando porque el repositorio es público (`git ls-remote origin main` → `4801a15…`). Cualquier `push` fallará hasta que BSM esté disponible. Es el estado correcto: sin secreto en claro.

### 11.4 Revocación inmediata — comando preparado, no ejecutado

```bash
# Sin Authorization (el endpoint lo rechaza con 403). Cuerpo = el propio PAT.
curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST https://api.github.com/credentials/revoke \
  -H 'Content-Type: application/json' \
  -H 'User-Agent: fb-be-i1-revoke' \
  -d "{\"credentials\":[\"${GITHUB_PAT_FREEBUFF_VPS}\"]}"
# Esperado: 202. Verificación: GET /user → 401.
```

Ejecutable aquí en un paso, pero **requiere orden explícita de Dirección** por ser irreversible y porque la directiva encomienda verificarla, no ejecutarla.

### 11.5 Consecuencia sobre la conciliación

- El expediente **no se puede cerrar**: el criterio de cierre de §8.1 (`GET /user` → 401) falla.
- Sin credencial de reemplazo accesible, **no hay conectividad autenticada** que validar (§4 de la directiva, imposible) ni ámbito que auditar (§3, imposible).
- Los entregables de FB-BE-I1 **no dependen** del token y siguen intactos: bundles, snapshots de PR #7 y manifiesto 84/84 OK en `artifacts/fb-be-i1/`. La conciliación de Backend (FB-RECON-BE-01) detectó además que el bundle original no restauraba y lo corrigió con `fb-be-i1-restore.bundle` + `restore.sh`; ver `docs/handoffs/FB-RECON-BE-01.md` §7.
- La rama canónica y PR #7 no se han tocado.
