/**
 * FB-BE-CAM01 · Phase 2 · BE-P2-01..10
 *
 * Deterministic mapping from the 224 proposed AC (DEL-046..064) to the backend
 * surfaces observed at reference SHA df4db08271f578d85249596048a9454e80de1ce9.
 *
 * Two layers, both explicit:
 *   1. SURFACES  — one row per HU (19), grounded in the modules that exist in
 *                  apps/sam-oms-portal-api at the reference SHA.
 *   2. classify()— per-AC constraint class from the scenario's own wording, so
 *                  a negative/empty/unknown/historical AC is not scored the
 *                  same as a happy-path AC.
 *
 * Nothing here approves an AC, invents one, or claims runtime. "testability"
 * means: could an independent QA write a synthetic fixture and an observable
 * oracle today, with the modules that exist, without a new contract?
 */

/** BE unit that owns each HU (CP10, Phase 2). */
export const UNIT_BY_HU = Object.freeze({
  'HU-03-01': 'BE-P2-01',
  'HU-03-02': 'BE-P2-02',
  'HU-03-03': 'BE-P2-03',
  'HU-03-04': 'BE-P2-04',
  'HU-03-05': 'BE-P2-05',
  'HU-03-06': 'BE-P2-01',
  'HU-04-03': 'BE-P2-06',
  'HU-05-02': 'BE-P2-06',
  'HU-05-03': 'BE-P2-06',
  'HU-08-01': 'BE-P2-07',
  'HU-08-02': 'BE-P2-07',
  'HU-08-03': 'BE-P2-07',
  'HU-08-04': 'BE-P2-07',
  'HU-08-05': 'BE-P2-07',
  'HU-09-01': 'BE-P2-08',
  'HU-09-02': 'BE-P2-08',
  'HU-09-03': 'BE-P2-08',
  'HU-09-04': 'BE-P2-08',
  'HU-10-01': 'BE-P2-09',
});

/**
 * One entry per HU. `module` names the code that exists at the reference SHA
 * and would have to carry the AC; `gap` names what is missing for that surface.
 * `reuse` is deliberately narrow: the portal.v1 envelope, session-derived
 * workspace, cursor and error taxonomy are the only reusable pieces, and only
 * where the AC is about a collection read.
 */
export const SURFACES = Object.freeze({
  'HU-03-01': {
    surface: 'agent-directory',
    module: 'http.mjs + store.mjs (envelope/scope only)',
    reuse: 'portal.v1 read envelope, session-derived workspace filter, cursor order',
    gap: 'G-20 no authorized catalog source or catalog reader; no principal/subagent/skill/rule type projection',
    dependency: 'S05 (HU-27-01/02/03), HU-10-02; Q-03-01/05/07',
    owner: 'TEL (contract) + DATA (source)',
    testability: 'BLOCKED',
  },
  'HU-03-02': {
    surface: 'identity-profile',
    module: 'none',
    reuse: 'session principal projection only (humanId/workspaceId/roleCodes)',
    gap: 'G-21 no profile projection, no matrix hierarchy, no capability/skill association reader',
    dependency: 'HU-03-01; S05; REQ-010 skill relations incomplete',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-03-03': {
    surface: 'definition-state',
    module: 'none',
    reuse: 'none — no rubric, no validator, no state enum in portal.v1',
    gap: 'G-22 definition rubric and validating authority unratified (P02/Q-03-02); no DEFINED/PARTIALLY_DEFINED/UNDEFINED source',
    dependency: 'HU-03-02; P02; S05',
    owner: 'TPO/Director (policy) + TEL',
    testability: 'BLOCKED',
  },
  'HU-03-04': {
    surface: 'deployment',
    module: 'none',
    reuse: 'none — portal.v1 has no deployment resource',
    gap: 'G-23 no deployment/installation reader, no DEPLOYED/RETIRED evidence or platform association',
    dependency: 'HU-03-01; S05; Q-03-03',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-03-05': {
    surface: 'operation-state',
    module: 'none',
    reuse: 'none — freshness fields exist only as generated_at/observed_at in list envelopes',
    gap: 'G-24 no telemetry source, no multidimensional state model, no freshness bound (G-05/G-06)',
    dependency: 'HU-03-04; S05; SEC review',
    owner: 'TEL + SEC',
    testability: 'BLOCKED',
  },
  'HU-03-06': {
    surface: 'catalog-exceptions',
    module: 'none',
    reuse: 'none — no exception/history resource',
    gap: 'G-25 no exception, duplicate, merge or historical-identity reader; no reconciliation writer (and none authorized)',
    dependency: 'HU-03-01/02; S05',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-04-03': {
    surface: 'project-detail',
    module: 'store.mjs + contract.mjs (list only)',
    reuse: 'project fields id/code/name/objective/status/priority/owner_principal_id/owner_label/target_date already exist in $defs.project and synthetic doubles',
    gap: 'G-26 no per-item route: http.mjs accepts only /v1/{projects,tasks} collections, so detail/owner/uncertainty cannot be addressed',
    dependency: 'HU-04-01/02 (approved), HU-05-01; S05',
    owner: 'TEL',
    testability: 'CONDITIONAL',
  },
  'HU-05-02': {
    surface: 'commitment-identity',
    module: 'none (tasks id is not an OMS commitment resolver)',
    reuse: 'task ids and project_id are the only identifiers projected',
    gap: 'G-27 no resolver for document-vs-work-item, attempts, project link confirmation or ambiguity handling',
    dependency: 'HU-05-01, HU-04-02; S05',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-05-03': {
    surface: 'commitment-detail',
    module: 'store.mjs (list only)',
    reuse: 'task fields id/code/title/status/priority/work_type/owner/target_at exist in $defs.task',
    gap: 'G-28 no per-commitment route, no attempts/acceptance projection, no COMPLETED≠acceptance separation',
    dependency: 'HU-05-02; EP-05/EP-07 acceptance; S05',
    owner: 'TEL + TPO',
    testability: 'CONDITIONAL',
  },
  'HU-08-01': {
    surface: 'blocker-list',
    module: 'none',
    reuse: 'portal.v1 collection envelope and cursor (shape only)',
    gap: 'G-29 no blocker/impediment resource, no impact attestation, no coverage semantics',
    dependency: 'S05; DEC-09 AC-10; Q-08',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-08-02': {
    surface: 'blocker-identity',
    module: 'none',
    reuse: 'none',
    gap: 'G-30 no blocker identity/resolver; recurrence and duplicate semantics undefined',
    dependency: 'HU-08-01; S05',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-08-03': {
    surface: 'blocker-context',
    module: 'none',
    reuse: 'none',
    gap: 'G-31 no cause/symptom/impact/affected-work model, no unknown-cause representation',
    dependency: 'HU-08-02; EP-05; S05',
    owner: 'TEL',
    testability: 'BLOCKED',
  },
  'HU-08-04': {
    surface: 'blocker-owner-next',
    module: 'none',
    reuse: 'none',
    gap: 'G-32 no Blocker Owner role separation, no proposed/authorized/executed action lifecycle',
    dependency: 'HU-08-03; S05',
    owner: 'TEL + TPO',
    testability: 'BLOCKED',
  },
  'HU-08-05': {
    surface: 'blocker-resolution',
    module: 'none',
    reuse: 'none',
    gap: 'G-33 no confirmed-resolution/status source; silence/autoreport/time cannot be distinguished from closure',
    dependency: 'HU-08-04; EP-05; S05',
    owner: 'TEL + QA',
    testability: 'BLOCKED',
  },
  'HU-09-01': {
    surface: 'reference-list',
    module: 'none',
    reuse: 'portal.v1 collection envelope (shape only)',
    gap: 'G-34 no reference/evidence_ref reader, no document-vs-operational identity split',
    dependency: 'S04; S05; Q-09-01',
    owner: 'TEL + DATA',
    testability: 'BLOCKED',
  },
  'HU-09-02': {
    surface: 'reference-metadata',
    module: 'none',
    reuse: 'none',
    gap: 'G-35 no provenance/version/vigency metadata; Notion page version and GitHub SHA have no reader',
    dependency: 'HU-09-01; S04; Q-09-02',
    owner: 'TEL',
    testability: 'BLOCKED',
  },
  'HU-09-03': {
    surface: 'evidence-value',
    module: 'none',
    reuse: 'none',
    gap: 'G-36 no verified/expert-accepted separation, no hash-or-limitation rule; REQ-011 evidence_ref is metadata only',
    dependency: 'HU-09-02; EP-05/EP-07; S05',
    owner: 'TEL + QA',
    testability: 'BLOCKED',
  },
  'HU-09-04': {
    surface: 'source-open',
    module: 'none',
    reuse: 'none — no original-source opener exists; L2/L3 have no engine',
    gap: 'G-37 no authorized-source open path; reference metadata does not grant content permission',
    dependency: 'HU-09-01/02; HU-27-01/02/03; S04',
    owner: 'TEL + SEC',
    testability: 'BLOCKED',
  },
  'HU-10-01': {
    surface: 'query-recovery',
    module: 'session.mjs (cookie TTL only)',
    reuse: 'session verification and workspace derivation; no query state is stored anywhere',
    gap: 'G-38 no recoverable query state, no per-resource selective revocation proof (G-02/G-04), no continuity store',
    dependency: 'HU-27-01/02/03 + HU-10-02 approved; S05; DEC-02',
    owner: 'TEL + SEC',
    testability: 'BLOCKED',
  },
});

/**
 * Per-AC class. Order matters: the first rule whose pattern matches wins, so
 * authorization and source-availability wording is never absorbed by the
 * generic happy-path branch.
 */
const RULES = Object.freeze([
  ['UNAVAILABLE', /UNAVAILABLE|fuente indisponible|indisponibilidad/i],
  ['EMPTY_CONFIRMED', /vacío|cero confirmado/i],
  ['HISTORICAL', /históric|histórico|obsolet|no vigente|no actualidad/i],
  ['READ_ONLY', /sin mutación|sin mutacion|sólo lectura|solo lectura|sólo consulta|no reejecución|no se ejecuta|no se modifica|no se crea|no se genera/i],
  ['AUTHZ', /revoc|permiso|protegid|aislamiento|scope|ámbito|credencial|secreto|restringid|denegad|acceso/i],
  ['UNKNOWN', /UNKNOWN|ausencia de (información|evidencia|datos)|no verificable|no conciliad|no demostrad|no confirmad|incertidumbre|insuficiente/i],
  ['COVERAGE', /cobertura/i],
  ['RELATION', /vínculo|vinculo|relación|relaciones|asociación|asociacion|duplicad|fusión|fusion/i],
  ['PROVENANCE', /discrepancia|procedencia|versión|vigencia|fecha|hash/i],
  ['POSITIVE', /./],
]);

export function classify(ac) {
  const haystack = `${ac.title} ${ac.then}`;
  for (const [name, pattern] of RULES) {
    if (pattern.test(haystack)) return name;
  }
  return 'POSITIVE';
}

/** Testability is a property of the surface, not of the scenario wording. */
export function testabilityFor(surface) {
  return surface.testability;
}

export function rowFor(ac) {
  const surface = SURFACES[ac.hu];
  if (!surface) throw new Error(`No surface mapping for ${ac.hu} (${ac.id})`);
  const klass = classify(ac);
  return {
    id: ac.id,
    spec: ac.spec,
    hu: ac.hu,
    unit: UNIT_BY_HU[ac.hu],
    surface: surface.surface,
    class: klass,
    module: surface.module,
    reuse: surface.reuse,
    gap: surface.gap,
    dependency: surface.dependency,
    owner: surface.owner,
    testability: testabilityFor(surface),
  };
}
