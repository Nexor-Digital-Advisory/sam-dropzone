# Registro de mutaciones — SAM-V02-I1-DA-02

Fecha: 2026-12-08. Cada mutación se aplicó sobre el árbol de trabajo, se ejecutó la suite
correspondiente, se restauró el archivo desde una copia y se verificó con `cmp`.

| # | Mutación | Comando | Resultado esperado | Resultado real |
| --- | --- | --- | --- | --- |
| M1 | `owner.label_authorized` exigido como `false` en `confirmed_named` | `node scripts/build-contract.mjs --check` | exit 1 | **exit 1** |
| M2 | Anulada la comprobación de concesión (`if (false && missing.length > 0)`) | `node --test tests/k-oms.test.mjs` | ≥1 fail | **1 fail / 6** |
| M3 | Forzada cobertura `complete` en el lector de impedimentos | `node --test tests/d-blockers.test.mjs` | ≥1 fail | **1 fail / 5** |

## Salidas

### M1

```
contract examples failed (1):
  - data.blockers.list: $.items[0].owner expected exactly one oneOf branch, matched 0
```

El ejemplo generado por el lector deja de validar en cuanto el esquema deja de aceptar la
etiqueta autorizada. Restaurado con `cmp` byte idéntico.

### M2

```
ℹ tests 6
ℹ pass 5
ℹ fail 1
```

La prueba que exige `authorization_required` falla porque el adaptador devuelve una
página vacía en vez de nombrar la concesión faltante. Restaurado con `cmp` byte idéntico.

### M3

```
ℹ tests 5
ℹ pass 4
ℹ fail 1
    actual: 0,
    expected: null,
```

Un impedimento con fuente parcial pasa a reportar `total: 0` en lugar de `null`: es
exactamente el falso cero que DEF-02 prohíbe. Restaurado con `cmp` byte idéntico.

## Intento descartado

Un primer intento de mutar `countsFor` con `sed` no aplicó (la cadena no coincidía con el
archivo), por lo que la suite permaneció verde y la mutación no probaba nada. Se
sustituyó por M3, que muta la propagación real en el lector. Se registra porque un
"verde" tras una mutación no aplicada no es evidencia.

## Estado final

`cd apps/sam-portal-data && node --test` → **56 tests · 56 pass · 0 fail · 0 skip**.
`node scripts/build-contract.mjs --check` → **56 archivos corrientes, 27 operaciones validadas**.
