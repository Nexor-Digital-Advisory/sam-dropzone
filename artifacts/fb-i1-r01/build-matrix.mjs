#!/usr/bin/env node
/**
 * FB-I1-R01 — matriz HU/AC/PT.
 *
 * Entradas (todas locales, ninguna credencial):
 *   docs/FB-BE-CAM01/phase-2/trace-matrix.json   clasificación de los 224 AC
 *   docs/FB-BE-CAM01/phase-2/acs-corpus.json     enunciados G/W/T por AC
 *   SAM/tests/portal-api/**                      casos declarados (PT)
 *
 * Salidas:
 *   artifacts/fb-i1-r01/matrix/HU-AC-PT.json
 *   artifacts/fb-i1-r01/matrix/HU-AC-PT.md
 *
 * Regla de honestidad: una prueba de transporte no acredita un AC. La columna
 * PT de cada AC vale "none" mientras no exista un caso que afirme ese AC; las
 * pruebas que sí existen se listan aparte, por capacidad implementada, y no se
 * reparten entre AC por parecido temático.
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const read = (p) => JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));

const matrix = read('docs/FB-BE-CAM01/phase-2/trace-matrix.json');
const corpus = read('docs/FB-BE-CAM01/phase-2/acs-corpus.json');

/** Casos declarados por suite: `test(` en posición de sentencia, no en comentario. */
function declaredCases() {
  const dirs = ['SAM/tests/portal-api', 'SAM/tests/portal-api/http-harness'];
  const out = [];
  for (const dir of dirs) {
    for (const file of readdirSync(resolve(ROOT, dir)).filter((f) => f.endsWith('.test.mjs')).sort()) {
      const path = `${dir}/${file}`;
      const source = readFileSync(resolve(ROOT, path), 'utf8');
      const count = source.split('\n').filter((line) => /^\s*test\(/.test(line)).length;
      out.push({ path, cases: count });
    }
  }
  return out;
}

const suites = declaredCases();
const PT_TOTAL = suites.reduce((n, s) => n + s.cases, 0);

/** Capacidades implementadas en d56383e y las suites que las ejercitan.
 *  Ninguna de ellas corresponde a una HU del corpus: se declara, no se fuerza.
 */
const IMPLEMENTED = [
  {
    feature: 'Carga y validación del contrato portal.v1 (incluye deltas D1–D4)',
    operations: ['contract.load', 'contract.validate'],
    modules: ['src/contract.mjs'],
    suites: ['SAM/tests/portal-api/contract.test.mjs'],
  },
  {
    feature: 'Frontera de sesión (workspace derivado en servidor, 401 por defecto)',
    operations: ['session.verify'],
    modules: ['src/session.mjs', 'src/issue-session.mjs'],
    suites: ['SAM/tests/portal-api/session.test.mjs'],
  },
  {
    feature: 'Emisión de sesiones y servidor emisor',
    operations: ['issuer.issue', 'issuer.serve'],
    modules: ['src/issuer.mjs', 'src/issuer-server.mjs'],
    suites: ['SAM/tests/portal-api/issuer.test.mjs'],
  },
  {
    feature: 'Rotación de secreto de sesión en caliente',
    operations: ['secret.init', 'secret.rotate', 'secret.finalize'],
    modules: ['src/rotate-secret.mjs', 'src/rotate-and-restart.mjs'],
    suites: ['SAM/tests/portal-api/rotate-secret.test.mjs', 'SAM/tests/portal-api/rotate-and-restart.test.mjs'],
  },
  {
    feature: 'Sonda de salud operativa (/healthz, fuera del contrato de datos)',
    operations: ['healthz'],
    modules: ['src/health-probe.mjs', 'src/server.mjs'],
    suites: ['SAM/tests/portal-api/health-probe.test.mjs'],
  },
  {
    feature: 'Lecturas projects.list / tasks.list con envoltura, cursor y ámbito',
    operations: ['projects.list', 'tasks.list'],
    modules: ['src/http.mjs', 'src/store.mjs', 'src/doubles.mjs'],
    suites: ['SAM/tests/portal-api/api.test.mjs'],
  },
  {
    feature: 'supervision.overview (documento de atención acotado)',
    operations: ['supervision.overview'],
    modules: ['src/store.mjs'],
    suites: ['SAM/tests/portal-api/supervision.test.mjs'],
  },
  {
    feature: 'Arnés HTTP aislado (transporte real sobre app inyectada)',
    operations: ['transport'],
    modules: ['SAM/tests/portal-api/http-harness/harness.mjs'],
    suites: ['SAM/tests/portal-api/http-harness/http-contract.test.mjs'],
  },
  {
    feature: 'Identidad, ámbito, revocación selectiva y disponibilidad (BE-01..BE-04)',
    operations: ['session.verify', 'session.revoke', 'resource.resolve'],
    modules: ['src/session.mjs', 'src/revocation.mjs', 'src/revoke-session.mjs', 'src/http.mjs'],
    suites: ['SAM/tests/portal-api/authorization.test.mjs'],
  },
];

const casesOf = (suite) => suites.find((s) => s.path === suite)?.cases ?? 0;

/** HU del corpus -> ¿su superficie está servida en d56383e? No: todas las
 *  superficies del corpus son distintas de las tres operaciones servidas.
 */
const SERVED_OPERATIONS = ['projects.list', 'tasks.list', 'supervision.overview'];
const CORPUS_SURFACES = [...new Set(matrix.rows.map((r) => r.surface))].sort();
/** Una superficie del corpus solo cuenta como servida si es literalmente una de
 * las tres operaciones con documento de respuesta. `project-detail` no lo es:
 * `/v1/projects/{id}` responde 404 porque `http.mjs` exige `segments.length === 2`
 * (bloqueador B-P2-05, verificado en el head).
 */
const servedSurface = (surface) => SERVED_OPERATIONS.includes(surface);

const acRows = matrix.rows.map((row) => {
  const c = corpus.acs.find((a) => a.id === row.id);
  return {
    id: row.id,
    spec: row.spec,
    hu: row.hu,
    epic: row.hu.slice(0, 5).replace('HU', 'EP'),
    surface: row.surface,
    class: row.class,
    testability: row.testability,
    owner: row.owner,
    gap: row.gap,
    dependency: row.dependency,
    given: c?.given ?? null,
    when: c?.when ?? null,
    then: row.then,
    surfaceServed: false,
    pt: 'none',
    ptReason: 'Ninguna prueba del árbol afirma este AC; las suites ejercitan transporte, no criterios de aceptación.',
  };
});

const huRows = [...new Set(acRows.map((r) => r.hu))].sort().map((hu) => {
  const rows = acRows.filter((r) => r.hu === hu);
  const count = (t) => rows.filter((r) => r.testability === t).length;
  return {
    hu,
    epic: rows[0].epic,
    title: matrix.rows.find((r) => r.hu === hu)?.title ?? null,
    ac: rows.length,
    direct: count('DIRECT'),
    conditional: count('CONDITIONAL'),
    blocked: count('BLOCKED'),
    surfaces: [...new Set(rows.map((r) => r.surface))].sort(),
    owners: [...new Set(rows.map((r) => r.owner))].sort(),
    gaps: [...new Set(rows.map((r) => (r.gap.match(/^G-\d+/) ?? [''])[0]).filter(Boolean))].sort(),
    pt: 'none',
  };
});

const implemented = IMPLEMENTED.map((f) => {
  const suiteCases = f.suites.reduce((n, s) => n + casesOf(s), 0);
  return {
    ...f,
    suiteCases,
    hu: [],
    ac: [],
    huNote: 'Sin HU en el corpus de 19: ninguna de sus 19 superficies es una colección projects/tasks ni supervision.overview.',
    served: f.operations.some((op) => SERVED_OPERATIONS.includes(op)),
  };
});

const total = (t) => acRows.filter((r) => r.testability === t).length;
const out = {
  generated_at: new Date().toISOString(),
  head_sha: 'd56383e104260241561ae37f5ed7f28296f515cd',
  base_sha: '4801a15b86d3dbd416cbaa356224bab9a6865be2',
  sources: {
    trace_matrix: { path: 'docs/FB-BE-CAM01/phase-2/trace-matrix.json', generated_at: matrix.summary.generated_at, source_sha: matrix.summary.source_sha },
    corpus: { path: 'docs/FB-BE-CAM01/phase-2/acs-corpus.json', fetched_at: corpus.fetched_at, aps: corpus.acs.length },
  },
  scope: {
    ac_total: acRows.length,
    hu_total: huRows.length,
    direct: total('DIRECT'),
    conditional: total('CONDITIONAL'),
    blocked: total('BLOCKED'),
    corpus_surfaces: CORPUS_SURFACES,
    served_operations: SERVED_OPERATIONS,
    corpus_surfaces_served: CORPUS_SURFACES.filter(servedSurface),
    corpus_surfaces_unserved: CORPUS_SURFACES.filter((s) => !servedSurface(s)),
    item_routes: false,
    ac_with_pt: acRows.filter((r) => r.pt !== 'none').length,
  },
  pt: {
    suites,
    declared_cases: PT_TOTAL,
    executed: { total: 123, pass: 121, fail: 0, skipped: 2, command: 'cd SAM && node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs', when: '2026-12-08T20:3xZ' },
    note: '123 casos declarados = 123 ejecutados por el runner (121 pass, 2 skipped preexistentes HTTP-06/HTTP-08).',
  },
  implemented,
  hu: huRows,
  ac: acRows,
};

mkdirSync(resolve(HERE, 'matrix'), { recursive: true });
writeFileSync(resolve(HERE, 'matrix/HU-AC-PT.json'), `${JSON.stringify(out, null, 2)}\n`);

const md = [];
md.push('# Matriz HU/AC/PT — FB-I1-R01', '');
md.push(`Generada: \`${out.generated_at}\``, '');
md.push(`Head: \`${out.head_sha}\` · Base: \`${out.base_sha}\``, '');
md.push(`Corpus: \`${matrix.summary.generated_at}\` / \`${matrix.summary.source_sha}\` · ${acRows.length} AC · ${huRows.length} HU`, '');
md.push('## 1. Agregado', '');
md.push('| Métrica | Valor |', '|---|---|');
md.push(`| HU | ${huRows.length} |`);
md.push(`| AC | ${acRows.length} |`);
md.push(`| AC con PT que lo afirme | **${out.scope.ac_with_pt}** |`);
md.push(`| DIRECT | ${out.scope.direct} |`);
md.push(`| CONDITIONAL | ${out.scope.conditional} |`);
md.push(`| BLOCKED | ${out.scope.blocked} |`);
md.push(`| Superficies del corpus servidas por el head | **${out.scope.corpus_surfaces_served.length}** de ${CORPUS_SURFACES.length} |`);
md.push(`| Casos PT declarados / ejecutados | ${PT_TOTAL} / 123 |`);
md.push('');
md.push('## 2. HU', '');
md.push('| HU | AC | DIRECT | CONDITIONAL | BLOCKED | Superficies | Brechas | PT |', '|---|---|---|---|---|---|---|---|');
for (const h of huRows) {
  md.push(`| ${h.hu} | ${h.ac} | ${h.direct} | ${h.conditional} | ${h.blocked} | ${h.surfaces.join(', ')} | ${h.gaps.join(' ') || '—'} | none |`);
}
md.push('');
md.push('## 3. Capacidades implementadas — trazabilidad real', '');
md.push('| Capacidad | Operaciones | Módulos | Suites | Casos | HU | AC |', '|---|---|---|---|---|---|---|');
for (const f of implemented) {
  md.push(`| ${f.feature} | ${f.operations.join(', ')} | ${f.modules.join(', ')} | ${f.suites.map((s) => s.split('/').pop()).join(', ')} | ${f.suiteCases} | — | — |`);
}
md.push('');
md.push('> Ninguna capacidad implementada corresponde a una HU del corpus. No es un defecto de las pruebas: el corpus de 19 HU describe catálogo, perfiles, despliegues, telemetría, compromisos, bloqueos, referencias y continuidad de consulta; el head sirve tres lecturas de proyectos, tareas y supervisión.');
md.push('');
md.push('## 4. AC', '');
md.push('| AC | HU | Superficie | Clase | Testabilidad | Dueño | PT |', '|---|---|---|---|---|---|---|');
for (const r of acRows) md.push(`| ${r.id} | ${r.hu} | ${r.surface} | ${r.class} | ${r.testability} | ${r.owner} | none |`);
md.push('');
writeFileSync(resolve(HERE, 'matrix/HU-AC-PT.md'), md.join('\n'));

console.log(`AC ${acRows.length} · HU ${huRows.length} · PT ${PT_TOTAL} casos en ${suites.length} suites`);
console.log(`corpus surfaces served: ${out.scope.corpus_surfaces_served.length}/${CORPUS_SURFACES.length}`);
console.log(`+ matrix/HU-AC-PT.json`);
console.log(`+ matrix/HU-AC-PT.md`);
