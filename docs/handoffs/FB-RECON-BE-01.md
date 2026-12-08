# FB-RECON-BE-01 — Conciliación de Backend

| Campo | Valor |
|---|---|
| Asignación | **FB-RECON-BE-01** |
| De | Director de asignación (agente) |
| A | Dirección · Codex TEL |
| Fecha | 2026-12-08 |
| Objeto | Conciliar lo **entregado** contra lo **exigido** en el head real, sin fusionar ramas ni modificar la canónica |
| Head conciliado | `d56383e104260241561ae37f5ed7f28296f515cd` (rama `freebuff/fb-be-i1-supervision-overview`) |
| Base | `4801a15b86d3dbd416cbaa356224bab9a6865be2` (`main`) |
| Autoridad | Ninguna. No aprueba AC, ni contrato, ni gates. No fusiona, no publica, no escribe en el remoto |

> Este documento no repite el inventario de FB-BE-I1: lo **re-verifica** contra el head y registra lo que cambió. Las cifras de aquí son medidas en `d56383e`, no heredadas del handoff anterior.

---

## 1. Método

1. El head no existía en el repo de trabajo (clon superficial, `HEAD` sin commits). Se restauró desde el bundle preservado a un directorio limpio y se comprobó `rev-parse HEAD == d56383e`.
2. Se comparó el árbol restaurado con el árbol de trabajo local: **0 diferencias** en `apps/sam-oms-portal-api/src`.
3. Las afirmaciones de superficie se comprobaron **por consulta al contrato y al código**, no por lectura de la matriz histórica:
   - recursos servidos = `RESOURCES` derivado de `x-sam.operations` con `availability === 'snapshot_available'`;
   - rutas aceptadas = lectura de `http.mjs` (`segments.length !== 2` ⇒ no hay rutas por ítem);
   - tests = ejecución real de las 9 suites.
4. La matriz de 224 AC se conserva **como artefacto fechado** (`generated_at 2026-12-06`, `source_sha df4db08`) y se re-valida su clasificación contra el head, sin reescribirla.

## 2. Estado del entregable — sin cambios

| Elemento | Estado verificado |
|---|---|
| Commits | 3: `1605a7f` → `81425f5` → `d56383e` |
| PR #7 | `open`, no draft, `head=d56383e`, `base=main`, 3 commits, 42 archivos, +6808/−0 (snapshot del 2026-12-07) |
| Rama canónica | `main@4801a15`, intacta |
| Fusiones | **0** |
| Archivos del árbol en el head | **61** (`apps/`, `docs/`, `reference/`, `tests/`, `portal-baseline-manifest.json`) |

## 3. Inventario Node.js medido en `d56383e`

| Métrica | Valor |
|---|---|
| Módulos de producción | **14** |
| LOC de producción | **2 379** |
| Suites de prueba | **9** archivos `.test.mjs` |
| LOC de prueba | **2 129** |
| Dependencias externas | **0** (solo stdlib, `type: module`) |
| Runtime | Node ≥ 22 (probado en v24.22.3) |
| Contrato | `portal.v1`: 10 operaciones, 4 lecturas / 6 escrituras, 33 `$defs` |

> Corrección al handoff anterior: allí constaban **1 911 LOC** de pruebas. La cifra medida en el head es **2 129**; la anterior no incluía el directorio `http-harness/`.

Reparto por módulo (LOC, medido con `wc -l` sobre el árbol restaurado): `issuer.mjs` 443 · `store.mjs` 248 · `rotate-secret.mjs` 244 · `rotate-and-restart.mjs` 241 · `session.mjs` 215 · `contract.mjs` 214 · `http.mjs` 206 · `doubles.mjs` 146 · `health-probe.mjs` 104 · `issue-session.mjs` 98 · `server.mjs` 74 · `issuer-server.mjs` 73 · `errors.mjs` 59 · `ids.mjs` 14.

## 4. Superficie realmente servida

`RESOURCES` no es una lista escrita a mano: se deriva del contrato. En el head resuelve a **`projects`, `tasks`, `supervision`** — las tres lecturas `snapshot_available` cuyo documento de respuesta existe.

| Operación del contrato | Tipo | Servida | Motivo si no |
|---|---|---|---|
| `projects.list` | read | **sí** | — |
| `tasks.list` | read | **sí** | — |
| `supervision.overview` | read | **sí** | — |
| `settings.catalog` | read | **no** | el contrato no declara documento de respuesta para ella; se deja ausente en vez de aproximarla |
| 6 escrituras (`project.create/update`, `task.create/update/assign`, `task.criteria.publish`) | write | **no** | fuera del alcance de la historia; el gateway es de lectura |

Paginación: `opaque_cursor`, 50 por defecto, máximo 200, orden `updated_at desc, id asc`. `supervision.overview` **no** es colección: es un documento de atención acotado con conteos del ámbito autorizado.

**Rutas:** `http.mjs` exige `segments.length === 2` y `isResource(segments[1])`. Consecuencia verificada en el head: **no existe ninguna ruta por ítem**. `/v1/projects/{id}` responde 404, igual que cualquier subrecurso.

## 5. `supervision.overview` — lo que la matriz anterior no reflejaba

La matriz es del `2026-12-06` y es **anterior** a `81425f5`. Por eso no contiene ninguna fila de `supervision`. Qué significa para la cobertura:

- **Ninguna de las 19 HU del corpus es la de supervisión.** El corpus cubre HU-03-01…06, HU-04-03, HU-05-02/03, HU-08-01…05, HU-09-01…04, HU-10-01. `supervision.overview` es una capacidad transversal de lectura, no una HU del corpus.
- Por tanto el número de filas **no cambia**: sigue habiendo 224. Lo que cambia es que existe una tercera superficie servida que la matriz no describe.
- Verificado en el head: 12 casos en `tests/portal-api/supervision.test.mjs`, que prueban límite y truncamiento, determinismo del orden, frontera de sesión, aislamiento por workspace, rechazo de escrituras y de paginación inválida, 404 en rutas desconocidas y ausencia de secretos en la respuesta.

**Riesgo de lectura:** un lector que tome «0 DIRECT» y «3 recursos servidos» como contradictorios se equivoca. Servir una operación no acredita ningún AC: los 224 AC describen catálogo de agentes, perfiles, despliegues, telemetría, compromisos, bloqueos, referencias, evidencia y continuidad de consulta. `supervision.overview` no es ninguno de esos.

## 6. Cobertura de AC — re-validada, no reescrita

| Métrica | Valor en el corpus | ¿Cambia con el head? |
|---|---|---|
| HU | 19 | no |
| AC | 224 | no |
| `DIRECT` | **0** | no |
| `CONDITIONAL` | **27** | no |
| `BLOCKED` | **197** | no |

La clasificación de cada fila depende de dos hechos que **sí** se pueden re-verificar en el head, y ambos se mantienen:

1. **No existe recurso de contrato para ninguna de las 19 superficies.** El contrato del head solo define `projects`, `tasks`, `settings`, `supervision` y las mutaciones. Ni catálogo de agentes, ni perfiles, ni despliegues, ni telemetría, ni excepciones, ni bloqueos, ni referencias, ni evidencia. Los 197 `BLOCKED` siguen bloqueados por fuente autorizada ausente, no por código de transporte.
2. **No existe ruta por ítem** (`segments.length !== 2`). Los 27 `CONDITIONAL` —que sí tienen forma de contrato para su documento— siguen sin ser direccionables por HTTP. Es exactamente el bloqueador `B-P2-05`, sin cambios.

Lo que **no** hace este documento: re-derivar las 224 filas una por una. Eso exigiría el corpus de Notion vivo y un revisor independiente; aquí solo se acredita que la conclusión agregada no se ha movido y que el motivo declarado sigue siendo cierto en el código.

## 7. Defecto de preservación detectado y corregido

Hallazgo durante la conciliación, no previsto: **`artifacts/fb-be-i1/fb-be-i1.bundle` no restaura**.

- `git bundle verify` informa «records a complete history», pero `git clone` del bundle aborta:
  `Could not read cd8fca25…` → `Failed to traverse parents of commit 4801a15…` → `did not send all necessary objects`.
- Causa: el repositorio de origen es un **clon superficial** (`.git/shallow` = `4801a15`). El bundle contiene los objetos alcanzables, pero no los padres anteriores a la frontera, y **no transporta la marca de shallow**; al restaurar, git intenta recorrerlos y falla. La afirmación «historia completa» del handoff anterior era incorrecta.
- Además, el bundle arrastra refs ajenas (11 ramas `upstream/*`) cuyos padres tampoco están, lo que añade ruido y modos de fallo.

**Corrección aplicada**, sin tocar el bundle original (se conserva como evidencia):

| Artefacto nuevo | Contenido |
|---|---|
| `artifacts/fb-be-i1/fb-be-i1-restore.bundle` | Solo los dos refs necesarios: `main@4801a15` y `fb-be-i1-supervision-overview@d56383e` |
| `artifacts/fb-be-i1/restore.sh` | Restauración que escribe la frontera shallow antes del fetch, y **verifica** `HEAD == d56383e` y 61 archivos |

Verificación ejecutada: `./artifacts/fb-be-i1/restore.sh /tmp/fb-restore-test` → `HEAD d56383e…`, `files 61`, `restauración verificada`, exit 0. El árbol restaurado coincide **byte a byte** con el árbol de trabajo local en `apps/sam-oms-portal-api/src`.

**Límite que no se puede cerrar sin red autenticada:** la historia anterior a `4801a15` no está en el bundle ni se puede reconstruir offline. Lo preservado es la base `4801a15` y los tres commits del entregable, que es lo que la directiva exige. Recuperar el historial previo requiere un `fetch --unshallow` con credencial válida.

## 8. Trabajo restante de Backend (delta respecto al handoff)

Lo de FB-BE-I1 sigue vigente. Cambios de esta conciliación:

| # | Trabajo | Antes | Ahora |
|---|---|---|---|
| 1 | Revocación real del PAT | «pendiente» | **bloqueante y abierto**: el token responde `200` (ver §11 del registro de incidente). Sin esto no hay credencial de escritura ni conectividad autenticada |
| 2 | Acceso a BSM desde la VPS | «pendiente» | **bloqueado**: no hay binario `bws` ni `BWS_ACCESS_TOKEN`; `@bitwarden/bws` no existe en npm |
| 3 | Re-derivar las 224 filas contra el corpus vivo | pendiente | igual — requiere Notion; el corpus es del 2026-12-06 |
| 4 | Rutas por ítem (`B-P2-05`) | pendiente | igual, re-verificado en el head |
| 5 | Fuentes DATA `G-20…G-38` | pendiente | igual, 78 filas dependen de DATA |
| 6 | Equivalencia Node↔Python | no medible | igual — sin `python3` en el host, sigue siendo afirmación de autor |
| 7 | Decisión `B-I1-DUAL` (Node vs. Python) | pendiente | igual, decisión de Dirección; no se ha fusionado nada |

## 9. Verificación reproducible

```bash
# restauración del head
./artifacts/fb-be-i1/restore.sh /tmp/fb-restore-test

# contrato: recursos servidos (debe imprimir projects, tasks, supervision)
cd /tmp/fb-restore-test && node --input-type=module -e \
  'const m=await import("./apps/sam-oms-portal-api/src/contract.mjs");console.log(m.RESOURCES)'

# rutas por ítem: debe seguir rechazando
grep -n "segments.length !== 2" /tmp/fb-restore-test/apps/sam-oms-portal-api/src/http.mjs

# pruebas (árbol de trabajo local, idéntico al head)
cd SAM && node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs
```

Resultado de la última ejecución: `tests 103 · pass 101 · fail 0 · skipped 2 · duration 20.1 s`. Los 2 `skipped` son marcadores `BLOCKED` preexistentes (HTTP-06 y HTTP-08), no fallos silenciados.

## 10. Límites de esta conciliación

- No se ha ejecutado el producto: no hay `DATABASE_URL`, ni lector de OMS, ni despliegue. Toda la capa de datos sigue siendo sintética.
- No se ha auditado el universo completo en Notion (27 US / 306 AC según el registro maestro): el corpus legible son 19 HU / 224 AC.
- No hay conectividad autenticada con GitHub en este momento; el snapshot de PR #7 es del 2026-12-07 y no se ha refrescado.
- La equivalencia funcional Node↔Python no es medible aquí.
- `0 DIRECT` no es un juicio sobre la calidad del código: es la ausencia de fuente autorizada y de contrato para las 19 superficies.
