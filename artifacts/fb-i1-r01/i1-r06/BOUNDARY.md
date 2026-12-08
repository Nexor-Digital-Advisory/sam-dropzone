# I1-R06 — Integración aislada Backend–DATA

| Campo | Valor |
|---|---|
| Asignación | FB-I1-R01, actividad 7 |
| Backend conciliado | `d56383e104260241561ae37f5ed7f28296f515cd` (`portal.v1`, Node, sin dependencias) |
| Fuente de datos | snapshot de DATA conforme a `apps/sam-oms-portal-adapter/snapshot.schema.json` |
| Estado | **Banco listo y verificado**. La fuente autorizada sigue ausente: el gate I1-R06 no se puede cerrar desde aquí |
| Modifica contrato, pin o módulos | **No**. Solo importa `store.mjs`, `http.mjs`, `session.mjs`, `contract.mjs` tal como se publican |

## 1. La costura, en una frase

DATA entrega un documento de snapshot completo y procedente; Backend deriva
`{ rows, provenance }` sin inventar campos, sin recalcular procedencia y sin
nombrar el ámbito desde la petición. Todo lo demás —sesión, filtro por
workspace, paginación, validación de salida— ya existe en `d56383e` y el banco
lo ejercita sin cambios.

```
snapshot.json (DATA)  ──►  data-source.mjs  ──►  createStore  ──►  createApp  ──►  HTTP
     ^                        ^                    (d56383e)                    (d56383e)
     |                        |
     |                        └── declara las 3 ausencias, no las rellena
     └── PostgreSQL OMS  ·  mode=snapshot  ·  read_only  ·  trusted operator boundary
```

## 2. Qué demuestra el banco (7 casos, ejecutados)

```bash
cd /workspace && node --test artifacts/fb-i1-r01/i1-r06/integration.test.mjs
# tests 7 · pass 7 · fail 0
```

| Caso | Qué acredita |
|---|---|
| proyección sin invención | `portfolio_id`, `objective`, `owner_principal_id` salen como ausencia declarada; la procedencia es idéntica al snapshot |
| `projects.list` por HTTP | 200, `source=postgresql:oms`, `mode=snapshot`, `authorization=trusted_operator_projection`, `observed_at=captured_at`; el documento **valida** contra `portal.v1` |
| `supervision.overview` por HTTP | 200, valida contra el contrato; atención ordenada `blocked_project → blocked_task → overdue_task`; una tarea `done` vencida **no** aparece |
| ámbito | una sesión de otro workspace recibe `403 out_of_scope`: el ámbito lo impone la sesión, no la URL |
| rutas por ítem | `/v1/projects/{id}` → `404`: `B-P2-05` sigue abierto, el banco no lo disimula |
| gate de lector autorizado | `createAuthorizedDataSource()` falla con `authorized_reader_absent` |
| deuda de conteos | `counts.basis` sigue en `unavailable` con un snapshot real (ver §4) |

## 3. Brechas de contrato que la costura destapó

Ninguna es un defecto del banco: son diferencias medidas entre lo que DATA
publica y lo que `portal.v1` exige.

| # | Brecha | Evidencia | Dueño |
|---|---|---|---|
| 1 | `$defs.project` de DATA tiene **9** campos; `portal.v1` exige **12**. Faltan `portfolio_id`, `objective`, `owner_principal_id` | `snapshot.schema.json` vs `portal-contract.v1.json` | DATA (añadir) o TEL (aceptar ausencia) |
| 2 | `project.code` admite vacío en el snapshot; `portal.v1` exige `minLength: 1` | `mapRows` falla con `project_code_empty` en vez de inventar | DATA |
| 3 | El snapshot no publica portafolios ni principal del propietario, solo `owner_label` | columnas `portfolio_id`/`owner_principal_id` quedan `null` por diseño | DATA |
| 4 | `counts.basis` está fijado a `unavailable` en `store.mjs`, aunque el contrato admite `scoped_rows` | prueba «deuda declarada» | Backend/TEL |
| 5 | La procedencia se inyecta correctamente, pero el comentario de `supervisionDocument` afirma que «sigue declarando la fuente sintética» | deriva documental, no de comportamiento | Backend |

## 4. Lo que NO se puede hacer todavía

- **No hay lector autorizado de OMS**: no existe cadena de conexión, ni rol, ni
  ámbito aplicado por el servidor de datos. La procedencia `mode: "live"` no es
  emitible hoy; el banco usa `mode: "snapshot"`, que es lo único cierto.
- **No hay aplicación de RLS ni autenticación multiusuario**: la frontera del
  snapshot lo dice literalmente (`trusted operator snapshot; not database RLS or
  multiuser authentication`). Por eso `authorization` es
  `trusted_operator_projection` y no `server_authorized_scope`.
- **No hay validación completa del esquema**: el host no tiene `python3`, así que
  `validate_snapshot.py` no se ejecuta. El banco valida solo el subconjunto de
  invariantes que consume; la conformidad completa del snapshot sigue siendo
  responsabilidad del adaptador Python de DATA.
- **No hay `supervision` con fuentes externas**: `open_blocker` no se produce
  porque la historia no lee bloqueos; el banco lo respeta en vez de simularlo.

## 5. Criterios de salida de I1-R06

1. DATA publica lector autorizado con ámbito aplicado en servidor y entrega
   `{rows, provenance}` con `observed_at` real → sustituir
   `createAuthorizedDataSource()` por esa implementación; el resto del banco no
   cambia.
2. Se cierran las brechas 1–3 en `snapshot.schema.json` o se aceptan por
   contrato con una decisión registrada de TEL.
3. Backend/TEL deciden la brecha 4 (`counts.basis`), que es la única que hoy
   degrada la respuesta aunque el dato sea real.
