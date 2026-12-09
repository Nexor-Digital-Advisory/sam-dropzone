// Declarative register of the 27 DATA stories assigned to this workstream.
// AC totals are the counts published on each story page (306 in total); the AC
// identifiers are page ordinals (AC-01..AC-NN), because this layer does not restate
// approved Gherkin. `test_names` are asserted against the test files by the
// traceability test, so a story without a test fails the suite.

export const STORIES = Object.freeze([
  {
    da: "DA-01", hu: "HU-27-01", title: "Acceder con identidad verificable", ac: 9,
    module: "./principal.mjs", exports: ["resolvePrincipal", "describeDenial", "isPrincipalCurrent", "attributionOf"],
    capabilities: ["effective principal resolution", "deployment/logical/principal separation", "declaration denial", "safe denial text"],
    surface: "auxiliary", test_file: "tests/a-trust.test.mjs",
    test_names: ["DA-01 verifies the effective principal and denies declarations"],
  },
  {
    da: "DA-02", hu: "HU-27-02", title: "Consultar recursos dentro del ámbito autorizado", ac: 12,
    module: "./scope.mjs", exports: ["createAccessControl", "countBy"],
    capabilities: ["membership authorization", "authorization before count/sort/page/aggregate", "cross-workspace exclusion"],
    surface: "auxiliary", test_file: "tests/a-trust.test.mjs",
    test_names: ["DA-02 applies scope before counts, ordering and pagination"],
  },
  {
    da: "DA-03", hu: "HU-27-03", title: "Revalidar y respetar revocación selectiva", ac: 12,
    module: "./scope.mjs", exports: ["createAccessControl"],
    capabilities: ["selective revocation", "derived-data treatment", "revalidation of prior grants"],
    surface: "auxiliary", test_file: "tests/a-trust.test.mjs",
    test_names: ["DA-03 applies selective revocation to rows and derived aggregates"],
  },
  {
    da: "DA-04", hu: "HU-10-02", title: "Distinguir confirmado, desconocido e indisponible", ac: 12,
    module: "./informational.mjs", exports: ["confirmed", "absent", "unknown", "unavailable", "collectionOf", "freshness", "weakestState"],
    capabilities: ["informational states", "coverage and confirmed absence", "freshness without invented thresholds"],
    surface: "auxiliary", test_file: "tests/a-trust.test.mjs",
    test_names: ["DA-04 keeps confirmed, absent, unknown and unavailable distinct"],
  },
  {
    da: "DA-05", hu: "HU-27-04", title: "Consultar trazabilidad material autorizada", ac: 10,
    module: "./events.mjs", exports: ["createEventReader"],
    capabilities: ["material event projection", "recorded attribution", "payload minimisation"],
    surface: "auxiliary", test_file: "tests/a-trust.test.mjs",
    test_names: ["DA-05 attributes material events and minimises payloads"],
  },
  {
    da: "DA-06", hu: "HU-04-01", title: "Consultar listado autorizado de proyectos", ac: 9,
    module: "./projects.mjs", exports: ["createProjectReader", "projectProjection"],
    capabilities: ["scoped project list", "filters/order/pagination", "DEF-01 owner representation", "coverage"],
    surface: "portal.v1", test_file: "tests/b-projects.test.mjs",
    test_names: ["DA-06 reads scoped projects with coverage and DEF-01 owner semantics"],
  },
  {
    da: "DA-07", hu: "HU-04-02", title: "Identificar inequívocamente un proyecto", ac: 8,
    module: "./projects.mjs", exports: ["createProjectReader"],
    capabilities: ["resolution by id", "resolution by exact code", "no name fusion", "no invented identifiers"],
    surface: "portal.v1", test_file: "tests/b-projects.test.mjs",
    test_names: ["DA-07 resolves a project by id or exact code only"],
  },
  {
    da: "DA-08", hu: "HU-05-01", title: "Consultar work items de un proyecto", ac: 10,
    module: "./work-items.mjs", exports: ["createWorkItemReader"],
    capabilities: ["scoped work-item list", "confirmed project association", "owner semantics", "DEF-01"],
    surface: "portal.v1", test_file: "tests/b-projects.test.mjs",
    test_names: ["DA-08 reads work items scoped to the authorized project set"],
  },
  {
    da: "DA-09", hu: "HU-04-03", title: "Consultar detalle básico del proyecto", ac: 13,
    module: "./projects.mjs", exports: ["createProjectReader"],
    capabilities: ["project detail", "confirmed relations", "coverage and provenance"],
    surface: "portal.v1", test_file: "tests/b-projects.test.mjs",
    test_names: ["DA-09 projects project detail with confirmed relations"],
  },
  {
    da: "DA-10", hu: "HU-05-02", title: "Identificar inequívocamente un compromiso", ac: 12,
    module: "./work-items.mjs", exports: ["createWorkItemReader"],
    capabilities: ["resolution by id", "resolution by exact code", "stable identity across scope"],
    surface: "portal.v1", test_file: "tests/b-projects.test.mjs",
    test_names: ["DA-10 resolves a work item by stable identity"],
  },
  {
    da: "DA-11", hu: "HU-05-03", title: "Consultar detalle y situación del compromiso", ac: 14,
    module: "./work-items.mjs", exports: ["createWorkItemReader", "workItemProjection"],
    capabilities: ["situation/execution/acceptance dimensions", "owner vs executor", "criteria coverage"],
    surface: "portal.v1+auxiliary", test_file: "tests/b-projects.test.mjs",
    test_names: ["DA-11 separates situation, execution and acceptance"],
  },
  {
    da: "DA-12", hu: "HU-03-01", title: "Consultar directorio autorizado", ac: 11,
    module: "./directory.mjs", exports: ["createDirectoryReader"],
    capabilities: ["actor catalog", "filters/order/pagination", "no name merging"],
    surface: "auxiliary", test_file: "tests/c-directory.test.mjs",
    test_names: ["DA-12 lists the authorized directory without name merging"],
  },
  {
    da: "DA-13", hu: "HU-03-02", title: "Consultar identidad y perfil organizacional", ac: 10,
    module: "./directory.mjs", exports: ["createDirectoryReader"],
    capabilities: ["logical identity", "principal", "profile mapping", "confirmed relations"],
    surface: "auxiliary", test_file: "tests/c-directory.test.mjs",
    test_names: ["DA-13 maps logical identity, principal and profile separately"],
  },
  {
    da: "DA-14", hu: "HU-03-03", title: "Comprender el estado de definición", ac: 10,
    module: "./directory.mjs", exports: ["createDirectoryReader"],
    capabilities: ["definition state", "accredited rubric+evidence", "UNKNOWN without authority"],
    surface: "auxiliary", test_file: "tests/c-directory.test.mjs",
    test_names: ["DA-14 keeps definition state unknown without accredited evidence"],
  },
  {
    da: "DA-15", hu: "HU-03-04", title: "Consultar deployments de una identidad", ac: 11,
    module: "./directory.mjs", exports: ["createDirectoryReader"],
    capabilities: ["deployment reader", "deployment identity", "observed freshness"],
    surface: "auxiliary", test_file: "tests/c-directory.test.mjs",
    test_names: ["DA-15 reads deployments with observed freshness"],
  },
  {
    da: "DA-16", hu: "HU-03-05", title: "Comprender la situación operacional", ac: 12,
    module: "./directory.mjs", exports: ["createDirectoryReader"],
    capabilities: ["independent definition/deployment/operational dimensions", "no health inference"],
    surface: "auxiliary", test_file: "tests/c-directory.test.mjs",
    test_names: ["DA-16 keeps operational dimensions independent"],
  },
  {
    da: "DA-17", hu: "HU-03-06", title: "Consultar excepciones e histórico", ac: 11,
    module: "./directory.mjs", exports: ["createDirectoryReader"],
    capabilities: ["exceptions", "conflicts", "history without survivors"],
    surface: "auxiliary", test_file: "tests/c-directory.test.mjs",
    test_names: ["DA-17 reports conflicts and history without survivors"],
  },
  {
    da: "DA-18", hu: "HU-08-01", title: "Consultar listado autorizado de impedimentos", ac: 12,
    module: "./blockers.mjs", exports: ["createBlockerReader"],
    capabilities: ["scoped blocker list", "partiality propagation", "no false zeros", "authorized aggregation"],
    surface: "auxiliary", test_file: "tests/d-blockers.test.mjs",
    test_names: ["DA-18 propagates partiality and avoids false zeros"],
  },
  {
    da: "DA-19", hu: "HU-08-02", title: "Identificar inequívocamente un impedimento", ac: 11,
    module: "./blockers.mjs", exports: ["createBlockerReader"],
    capabilities: ["resolution by id", "confirmed work-item association", "no title resolution"],
    surface: "auxiliary", test_file: "tests/d-blockers.test.mjs",
    test_names: ["DA-19 resolves blockers by identity and confirmed work item"],
  },
  {
    da: "DA-20", hu: "HU-08-03", title: "Comprender motivo, impacto y trabajo afectado", ac: 13,
    module: "./blockers.mjs", exports: ["createBlockerReader"],
    capabilities: ["reason", "impact", "cardinality", "confirmed affected relations"],
    surface: "auxiliary", test_file: "tests/d-blockers.test.mjs",
    test_names: ["DA-20 separates reason, impact and cardinality"],
  },
  {
    da: "DA-21", hu: "HU-08-04", title: "Consultar responsable y siguiente acción", ac: 12,
    module: "./blockers.mjs", exports: ["createBlockerReader"],
    capabilities: ["blocker owner", "proposed/authorized/executed actions", "no inferred responsibility"],
    surface: "auxiliary", test_file: "tests/d-blockers.test.mjs",
    test_names: ["DA-21 separates owner, proposed, authorized and executed"],
  },
  {
    da: "DA-22", hu: "HU-08-05", title: "Comprender estado y resolución confirmada", ac: 13,
    module: "./blockers.mjs", exports: ["createBlockerReader"],
    capabilities: ["status", "result", "closure", "action/result/closure separation"],
    surface: "auxiliary", test_file: "tests/d-blockers.test.mjs",
    test_names: ["DA-22 separates action, result and closure"],
  },
  {
    da: "DA-23", hu: "HU-09-01", title: "Consultar referencias pertinentes", ac: 11,
    module: "./references.mjs", exports: ["createReferenceReader"],
    capabilities: ["project document links", "evidence links", "missing link reported"],
    surface: "auxiliary", test_file: "tests/e-references.test.mjs",
    test_names: ["DA-23 lists authorized references for an element"],
  },
  {
    da: "DA-24", hu: "HU-09-02", title: "Comprender procedencia, versión y vigencia", ac: 12,
    module: "./references.mjs", exports: ["createReferenceReader"],
    capabilities: ["provenance", "revision", "vigency", "recent vs approved"],
    surface: "auxiliary", test_file: "tests/e-references.test.mjs",
    test_names: ["DA-24 distinguishes recent from approved versions"],
  },
  {
    da: "DA-25", hu: "HU-09-03", title: "Comprender el valor probatorio", ac: 12,
    module: "./references.mjs", exports: ["createReferenceReader"],
    capabilities: ["reference/artifact/result/verification/acceptance", "no collapse"],
    surface: "auxiliary", test_file: "tests/e-references.test.mjs",
    test_names: ["DA-25 keeps evidentiary dimensions separate"],
  },
  {
    da: "DA-26", hu: "HU-09-04", title: "Abrir la fuente original autorizada", ac: 12,
    module: "./references.mjs", exports: ["createReferenceReader", "safeUrl"],
    capabilities: ["original resolution", "admissible URL", "independent reauthorization", "no cached grant"],
    surface: "auxiliary", test_file: "tests/e-references.test.mjs",
    test_names: ["DA-26 reauthorizes the original source at open time"],
  },
  {
    da: "DA-27", hu: "HU-10-01", title: "Recuperar información de consulta autorizada", ac: 12,
    module: "./recovery.mjs", exports: ["createRecoveryReader"],
    capabilities: ["authorized recovery", "current identity/scope revalidation", "no cache"],
    surface: "auxiliary", test_file: "tests/f-recovery.test.mjs",
    test_names: ["DA-27 revalidates identity and scope on every recovery"],
  },
]);

export const STORY_COUNT = STORIES.length;
export const AC_TOTAL = STORIES.reduce((sum, story) => sum + story.ac, 0);

/** Stories carried directly by a portal.v1 envelope. */
export const PORTAL_SURFACE = Object.freeze(STORIES.filter((story) => story.surface.startsWith("portal.v1")).map((story) => story.da));

export function byDa(da) {
  return STORIES.find((story) => story.da === da) ?? null;
}
