# DA-03 — Decisión de contrato público: portal.v1.1

- **Unidad:** SAM-V02-I1-DA-03. **Rol:** Data & APIs. **Fecha:** 2026-12-08.
- **Base:** `portal.v1` @ `d5492fdef2ab563595fcfac0aea4eefdb22486c0`
  (sha256 `00ab8d0a7311becc9df20a207d11b7fa20ef50778d08d7923c6060760861a9ea`),
  10 operaciones y 33 definiciones.
- **Módulo interno preservado:** `portal-data.v1`, 19 superficies, 27 operaciones y
  46 definiciones. No se publica como API competidora.
- **Decisión:** **portal.v1.1 aditivo**. No se usa `portal.v2.0` porque no existe un
  cambio incompatible demostrado.

## 1. Prueba de compatibilidad

| Comprobación | Resultado |
| --- | --- |
| Operaciones de `portal.v1` conservadas byte a byte | 10/10 |
| Definiciones de `portal.v1` conservadas byte a byte | 33/33 |
| Deriva estructural en definiciones originales (`diffDefinition`) | 0 |
| Operaciones legibles por un consumidor `portal.v1` (`canConsume`) | 4/4 con respuesta declarada |
| Operaciones añadidas | 27, prefijo `data.` |
| Rutas publicadas | 27, prefijo `/v1/data` |
| Colisiones de nombre en `$defs` | 0 (46 definiciones prefijadas `data_`) |
| Colisiones método+ruta | 0 |
| Cambios incompatibles declarados | 0 |

Las seis operaciones de escritura de `portal.v1` (`project.create`, `project.update`,
`task.create`, `task.update`, `task.assign`, `task.criteria.publish`) no declaran
definición de respuesta en el pin; su compatibilidad se acredita porque su entrada
publicada es idéntica, no con `canConsume`.

## 2. Por qué portal.v1.1 y no portal.v2.0

`portal.v2.0` se reserva para un cambio incompatible del contrato externo. Aquí:

- ninguna operación existente cambia de id, forma o ruta;
- ninguna definición existente se reescribe;
- las capacidades nuevas usan un namespace (`data.*`) y un prefijo de ruta
  (`/v1/data`) que no estaban ocupados;
- un consumidor antiguo puede seguir validando sus payloads contra el documento
  nuevo, como demuestra `tests/n-public-contract.test.mjs`.

Por tanto la revisión es aditiva y la versión correcta es `portal.v1.1`. Amendar
`portal.v1` en el sitio habría exigido un repin sin ratificación; publicar `v2.0`
habría declarado una ruptura inexistente.

## 3. Qué contiene el documento público

`contract/public/portal.v1.1.json`:

- las 10 operaciones y 33 definiciones de `portal.v1`, sin cambios;
- las 27 operaciones DATA con su ruta, parámetros, errores, autoridad y respuesta;
- las 19 superficies DATA con sus historias y tablas OMS;
- `x-sam.invariants.new_project_owner` (D-I1-02);
- `x-sam.policies.recovery_read` (D-I1-03);
- `x-sam.definition_rubric` (D-I1-06);
- `x-sam.policies.source_opening` (D-I1-07);
- la decisión de compatibilidad y el pin interno.

`contract/public/portal.v1.1.openapi.json` se genera desde ese mismo documento:
OpenAPI 3.1, 27 rutas, 79 componentes. Las 10 operaciones de `portal.v1` no declaran
ruta en el pin, así que se listan en `x-portal-operations` con `path: null`; el
generador no inventa rutas.

`contract/public/examples/` contiene 27 pares solicitud/respuesta ejecutables,
producidos por los lectores reales y validados contra el esquema público.
`manifest.json` fija el sha256 de cada artefacto.

## 4. Por qué se conserva portal-data.v1

El esquema interno sigue siendo la fuente de las 27 respuestas del módulo y de su
prueba de contrato. Se conserva como esquema de módulo, no como API pública: el
documento que un consumidor debe citar es `portal.v1.1`. El generador construye ambos
desde la misma especificación (`src/contract-spec.mjs`), de modo que no hay dos
fuentes divergentes.

## 5. Límites y ratificación

- `portal.v1.1` es **candidato** seleccionado por TPO conforme D-I1-04; no es baseline
  de ejecución ratificado.
- La adopción requiere el manifiesto candidato y la verificación de compatibilidad ya
  incluida, más ratificación TEL/Dirección y el repin conjunto cuando corresponda.
- No se certifica comportamiento en runtime ni integración OMS real.
- Las rutas `/v1/data` son una decisión de contrato; el montaje HTTP corresponde a FB
  VPS y no se ha modificado el Backend.

## 6. Reproducción

```bash
cd apps/sam-portal-data
node scripts/build-contract.mjs --check
node --test tests/n-public-contract.test.mjs
```

Salida esperada: `113 files, 27 operations validated`; `portal.v1.1, 79 definitions,
27 paths`; 7 pruebas contractuales en verde.
