// Compare the two contract revisions in use and write the consumer compatibility
// report. Reads the revisions from git objects, so no branch is checked out and no
// working-tree contract is modified.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { canConsume, compareContracts, summarizeContract } from "../src/compatibility.mjs";
import { OPERATIONS, SURFACES } from "../src/contract-spec.mjs";
import { loadContracts } from "../src/revisions.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "../../../docs/data/contract-compatibility.md");

const contracts = loadContracts();

const [before, after] = contracts;
const diff = compareContracts(before.contract, after.contract);
const summaries = contracts.map((entry) => ({ ...entry, summary: summarizeContract(entry.contract) }));

const operations = ["projects.list", "tasks.list", "settings.catalog", "supervision.overview"];
const rows = operations.map((operation) => {
  const verdict = canConsume({ producer: before.contract, consumer: after.contract, operation });
  const reverse = canConsume({ producer: after.contract, consumer: before.contract, operation });
  return `| \`${operation}\` | ${verdict.consumable ? "sí" : "no"} | ${reverse.consumable ? "sí" : "no"} | A→B: ${verdict.reason}; B→A: ${reverse.reason} |`;
});

const dataOps = OPERATIONS.map((operation) => `\`${operation.id}\``).join(", ");

const document = `# Compatibilidad contractual f1bc37e ↔ d5492fd

Generado por \`apps/sam-portal-data/scripts/compare-contracts.mjs\` desde los objetos git.
No se hace checkout, no se modifica ningún contrato y no se adopta ningún pin.

- Revisión A: \`${before.commit}\` (${before.consumer}), contrato \`${summaries[0].summary.id}\`, ${summaries[0].summary.resources.length} recursos, ${diff.before.operations} operaciones.
- Revisión B: \`${after.commit}\` (${after.consumer}), contrato \`${summaries[1].summary.id}\`, ${summaries[1].summary.resources.length} recursos, ${diff.after.operations} operaciones.

## Veredicto

Ambas revisiones declaran las mismas ${diff.before.operations} operaciones de escritura y lectura de portal.v1;
ninguna declara las 19 superficies DATA de I1. Por tanto **ningún consumidor puede citar "portal.v1"
para las 27 historias DATA**: el contrato de datos es \`portal-data.v1\` (${SURFACES.length} superficies,
${OPERATIONS.length} operaciones), que es aditivo y no enmienda el pin.

| Operación | A → B legible | B → A legible | Motivo |
| --- | --- | --- | --- |
${rows.join("\n")}

## Cambios estructurales entre A y B

- Operaciones añadidas: ${diff.operations_added.length === 0 ? "ninguna" : diff.operations_added.join(", ")}.
- Operaciones retiradas: ${diff.operations_removed.length === 0 ? "ninguna" : diff.operations_removed.join(", ")}.
- Definiciones sin cambios: ${Object.entries(diff.defs).filter(([, value]) => value.unchanged).map(([name]) => name).join(", ") || "ninguna"}.

${Object.entries(diff.defs)
    .filter(([, value]) => !value.unchanged)
    .map(([name, value]) => `- \`${name}\`: requeridos +[${value.required_added.join(", ")}] −[${value.required_removed.join(", ")}]; rutas añadidas ${value.added_paths.length}, retiradas ${value.removed_paths.length}; enums +[${value.enum_added.join(", ")}] −[${value.enum_removed.join(", ")}].`)
    .join("\n") || "- Sin cambios de forma en las definiciones compartidas."}

## Qué debe hacer cada consumidor

| Consumidor | Contrato que puede citar | Qué no puede asumir |
| --- | --- | --- |
| portal-preview (pin d5492fd) | \`portal.v1\` @ \`d5492fd\` para projects/tasks; \`portal-data.v1\` para las 27 capacidades DATA | Que un consumidor antiguo acepte \`source=synthetic:fixture\`, \`mode=synthetic\` o \`authorization=none\`: A los rechaza |
| node-gateway (f1bc37e) | \`portal.v1\` @ \`f1bc37e\` para projects/tasks | Que exista \`field_provenance\` o el ledger del pin: B los añade y falla cerrado ante un campo no mapeado |
| FB VPS (nuevo) | \`portal-data.v1\` + \`portal.v1\` @ \`d5492fd\` como fuente de verdad de proyectos y compromisos | Que existan operaciones DATA en portal.v1: no existen en ninguna de las dos revisiones |

## Operaciones DATA cubiertas por el contrato nuevo

${dataOps}

## Límites

- La comparación es estructural (requeridos, propiedades, enums, operaciones). No certifica
  comportamiento en runtime ni sustituye una prueba de integración con OMS real.
- \`f1bc37e\` no publica \`field_provenance\`; \`d5492fd\` sí, y falla cerrado ante un campo no mapeado.
  Eso no cambia los bytes de los fixtures de projects/tasks, pero sí cambia lo que un validador acepta.
`;

await mkdir(dirname(out), { recursive: true });
await writeFile(out, document, "utf8");
console.log(`wrote ${out}`);
console.log(`definitions without change: ${Object.entries(diff.defs).filter(([, value]) => value.unchanged).length}/${Object.keys(diff.defs).length}`);
