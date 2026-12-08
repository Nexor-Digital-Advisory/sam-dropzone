/**
 * Generates the Phase 2 trace matrix from acs-corpus.json + mapping.mjs.
 *
 * Deterministic: same corpus and mapping -> byte-identical output, so the
 * verification test can regenerate and compare.
 *
 *   node docs/FB-BE-CAM01/phase-2/build-matrix.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { SURFACES, UNIT_BY_HU, rowFor } from './mapping.mjs';

const HERE = import.meta.dirname;
const CORPUS = path.join(HERE, 'acs-corpus.json');

export function build() {
  const corpus = JSON.parse(readFileSync(CORPUS, 'utf8'));
  const rows = corpus.acs.map((ac) => ({
    ...rowFor(ac),
    title: ac.title,
    then: ac.then.replace(/^Then\s+/, ''),
  }));

  const byHu = new Map();
  for (const row of rows) byHu.set(row.hu, (byHu.get(row.hu) ?? 0) + 1);

  const summary = {
    generated_at: '2026-12-06',
    source_sha: 'df4db08271f578d85249596048a9454e80de1ce9',
    total_ac: rows.length,
    total_hu: byHu.size,
    by_epic: {
      'EP-03': rows.filter((r) => r.hu.startsWith('HU-03')).length,
      'EP-04': rows.filter((r) => r.hu.startsWith('HU-04')).length,
      'EP-05': rows.filter((r) => r.hu.startsWith('HU-05')).length,
      'EP-08': rows.filter((r) => r.hu.startsWith('HU-08')).length,
      'EP-09': rows.filter((r) => r.hu.startsWith('HU-09')).length,
      'EP-10': rows.filter((r) => r.hu.startsWith('HU-10')).length,
    },
    by_class: Object.fromEntries(
      [...new Set(rows.map((r) => r.class))].sort().map((c) => [c, rows.filter((r) => r.class === c).length]),
    ),
    by_testability: Object.fromEntries(
      ['DIRECT', 'CONDITIONAL', 'BLOCKED'].map((t) => [t, rows.filter((r) => r.testability === t).length]),
    ),
    by_surface: Object.fromEntries([...byHu].sort().map(([hu, n]) => [SURFACES[hu].surface, n])),
  };

  return { summary, rows };
}

function table(rows) {
  const head = '| # | AC | Unit | Surface | Class | Module at SHA | Gap | Testability |';
  const sep = '| --- | --- | --- | --- | --- | --- | --- | --- |';
  const body = rows.map(
    (r) =>
      `| ${r.id.slice(-2)} | ${r.id} | ${r.unit} | ${r.surface} | ${r.class} | ${r.module} | ${r.gap.split(' ')[0]} | ${r.testability} |`,
  );
  return [head, sep, ...body].join('\n');
}

function document({ summary, rows }) {
  const surfaces = Object.entries(SURFACES)
    .map(
      ([hu, s]) =>
        `### ${hu} — ${s.surface}\n\n- Module at SHA: \`${s.module}\`\n- Reuse: ${s.reuse}\n- Gap: ${s.gap}\n- Dependency: ${s.dependency}\n- Owner: ${s.owner}\n- Testability: **${s.testability}**`,
    )
    .join('\n\n');

  const units = Object.entries(UNIT_BY_HU)
    .reduce((acc, [hu, unit]) => {
      acc[unit] ??= [];
      acc[unit].push(hu);
      return acc;
    }, {});

  return `# FB-BE-CAM01 · Phase 2 — I1 remaining 19 HU / 224 AC backend trace

Generated from Notion (notion-fetch, 2026-12-06) and the reference SHE
\`${summary.source_sha}\` inspection copy. Proposed AC only: nothing here is
approved, ratified, or executed.

- Total: **${summary.total_ac} AC / ${summary.total_hu} HU**
- Epics: ${Object.entries(summary.by_epic).map(([k, v]) => `${k}=${v}`).join(', ')}
- Testability: ${Object.entries(summary.by_testability).map(([k, v]) => `${k}=${v}`).join(', ')}
- Classes: ${Object.entries(summary.by_class).map(([k, v]) => `${k}=${v}`).join(', ')}

## Unit ownership

${Object.entries(units).map(([u, hus]) => `- **${u}**: ${hus.join(', ')}`).join('\n')}

## Surfaces

${surfaces}

## Trace matrix

${table(rows)}
`;
}

const result = build();
writeFileSync(path.join(HERE, 'trace-matrix.json'), `${JSON.stringify(result, null, 1)}\n`);
writeFileSync(path.join(HERE, 'trace-matrix.md'), document(result));
console.log(
  `trace-matrix: ${result.summary.total_ac} AC / ${result.summary.total_hu} HU; ` +
    Object.entries(result.summary.by_testability)
      .map(([k, v]) => `${k}=${v}`)
      .join(' '),
);
