# Saneado del paquete FB-I1-R01

| Campo | Valor |
|---|---|
| Objeto | `artifacts/fb-i1-r01/fb-i1-r01.bundle` y sus archivos acompañantes |
| Criterio | **Lista blanca**: `docs/`, `artifacts/` y el código del incremento Backend (`SAM/apps/sam-oms-portal-api`, `SAM/tests/portal-api`) |
| Verificación | Guardián en `assemble.mjs`, ejecutado antes de commitear. Falla el ensamblado si encuentra una coincidencia |
| Resultado | **50 archivos nuevos, 0 coincidencias** |
| Publicación | Ninguna. El bundle no se ha subido a Dropzone ni a ningún remoto |

## 1. Qué entra

| Origen | Motivo |
|---|---|
| árbol de `d56383e` (61 archivos) | Backend entregado en PR #7: `apps/sam-oms-portal-api`, contrato v1 con pin y manifiesto, despliegue, 9 suites, `reference/oms`, preflight |
| `SAM/apps/sam-oms-portal-api/**` | incremento de FB VPS sobre el head: revocación selectiva, rechazo de campos de actor, 404 vs 503 |
| `SAM/tests/portal-api/**` | las 10 suites, incluida la nueva `authorization.test.mjs` |
| `docs/FB-BE-CAM01/**` | Corpus de campaña (fases 2–5) y matriz de 224 AC |
| `docs/handoffs/**` | Paquete TEL, registro de incidente, conciliación FB-RECON-BE-01 y entrega FB-I1-R01 |
| `artifacts/fb-be-i1/**` | Evidencia del entregable anterior: 2 bundles, `restore.sh`, snapshots de PR #7, manifiesto 84/84 |
| `artifacts/fb-i1-r01/**` | Este paquete: banco I1-R06, matriz HU/AC/PT, ensamblador, restauración, manifiesto |

## 2. Qué queda fuera, y por qué

| Excluido | Contenido | Motivo |
|---|---|---|
| `.env` | 22 credenciales reales (`NOTION_TOKEN`, `GITHUB_TOKEN`, `SLACK_BOT_TOKEN`, `STRIPE_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, …) | Secretos. Solo entra `.env.example`, que se verificó con valores vacíos |
| `.rot-0E5z/portal-api.env` | `PORTAL_API_SESSION_SECRET` y `_PREVIOUS` | Secreto de sesión, aunque sea de laboratorio |
| `logs/` | `slack-service.log` (422 MB) y trazas P6 | Volumen inútil para I1 y riesgo de arrastrar contenido de conversación |
| `.freebuff/`, `.sam-readiness/`, `.agents/` | Clon de entrega, estado del runner, skills | Infraestructura del host, no trabajo del proyecto |
| `proteo-freebuff-vps/`, `pv1-svc-01*.patch`, `gen-patch.mjs`, `scripts/` | Producto Slack y trabajo P6-SVC-01 | Fuera del alcance de I1; se conservan en el host y se declaran aquí |
| `.mcp.json` | Configuración MCP con `clientId` de Slack | Configuración del host; no aporta al entregable |

## 3. Guardián de secretos

Ejecutado sobre cada archivo copiado, antes de cualquier commit:

| Patrón | Objetivo |
|---|---|
| valor literal de `GITHUB_PAT_FREEBUFF_VPS` (comparación en memoria, nunca impreso) | el PAT vigente |
| `github_pat_[A-Za-z0-9_]{20,}` · `ghp_[A-Za-z0-9]{36}` | tokens de GitHub |
| `-----BEGIN … PRIVATE KEY-----` | claves privadas |
| `BWS_ACCESS_TOKEN=<valor ≥20>` · `PORTAL_API_SESSION_SECRET=<valor ≥16>` | secretos con valor literal, no meros nombres citados en documentación |
| `eyJ…\.…` · `xox[baprs]-…` · `secret_…` | JWT, token de Slack, token de Notion |

Resultado del ensamblado: `saneado: 50 archivos, 0 coincidencias`.

Única tolerancia, deliberada: la regla de valor de `PORTAL_API_SESSION_SECRET`
se omite bajo `tests/`, porque la suite de rotación necesita secretos de
fixture (`first-secret-1234567890`) dentro de `.env` sintéticos. No son
credenciales; PAT, claves privadas y tokens siguen fallando también en tests.

Nota de diseño: la primera versión del guardián marcaba `BWS_ACCESS_TOKEN` y
`PORTAL_API_SESSION_SECRET` **como nombres** en prosa y abortaba el paquete sin
motivo. Se ajustó a exigir un valor literal de longitud plausible; los nombres
de variable citados en la documentación son legítimos y necesarios.

## 4. Barrido del host (heredado del cierre de FB-BE-I1, re-verificado)

| Comprobación | Resultado |
|---|---|
| `~/.config/git/credentials` | eliminado |
| `credential.helper` en `~/.gitconfig` | eliminado; el archivo solo conserva comentarios |
| `~/.config/git/rotate-pat.mjs` | eliminado |
| `remote.origin.url` del clon de entrega | limpio (sin usuario, sin token) |
| `github_pat_[A-Za-z0-9_]{20,}` en el proyecto | 0 coincidencias |
| Token en `argv` de procesos | 0 coincidencias |
| `.env` | claves presentes, ninguna se copia al paquete |

**Vector residual que este paquete no puede cerrar:** el PAT sigue en el
`environ` del proceso del agente; un hijo no puede borrar el entorno del padre.
Solo se elimina rotando el sandbox. Y el PAT **sigue vivo** al cierre de este
paquete: ver §8 del handoff `FB-I1-R01`.

## 5. Reproducir el saneado

```bash
node artifacts/fb-i1-r01/assemble.mjs     # falla si encuentra un secreto
```
