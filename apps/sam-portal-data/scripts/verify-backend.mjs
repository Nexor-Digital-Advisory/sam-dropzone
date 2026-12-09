// Write the static DATA ↔ Node.js Backend compatibility report.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeBackend, renderBackendReport } from "../src/backend-compatibility.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "../../../docs/data/da-03-backend-compatibility.md");

const analysis = analyzeBackend();
await mkdir(dirname(out), { recursive: true });
await writeFile(out, renderBackendReport(analysis), "utf8");

console.log(`wrote ${out}`);
console.log(`decision: ${analysis.decision}; data ops served as data.*: ${analysis.data_operations_served_as_data}/${analysis.data_operations}; conflicts: ${analysis.conflicts.length}`);
