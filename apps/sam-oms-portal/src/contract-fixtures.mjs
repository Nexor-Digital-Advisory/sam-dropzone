/* Provisional portal.v1 contract fixtures (PV1-UI-04, PV1-DATA-FIX-01).
   The DATA candidate pinned in data/contract-v1/pin.json is not accepted yet and SVC-03 is
   pending, so this module reads only the synthetic fixtures committed beside the portal. It
   never calls a network API, never accepts a write, and renders provenance from the fixture
   document rather than stamping a hard-coded sample label.
   portal.v1 $defs.counts allows counts.total=null only with basis=unavailable; the model keeps
   the basis so the preview can say the total is unavailable instead of printing a number. */

const RESOURCES = Object.freeze([
  "snapshot", "meta", "projects", "tasks", "agents", "approvals", "communications", "changes",
]);
const DOCUMENT_FIELDS = [
  "contract_version", "resource", "generated_at", "provenance", "pagination", "counts", "truncated", "items",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(message) {
  throw new TypeError(message);
}

function requireProvenance(provenance, resource) {
  if (!provenance || typeof provenance !== "object") fail(`The ${resource} fixture has no provenance.`);
  if (provenance.contract_version !== "portal.v1") fail(`The ${resource} fixture provenance has another contract version.`);
  if (provenance.read_only !== true) fail("The fixture provenance is not a read-only portal.v1 projection.");
  if (!provenance.scope || typeof provenance.scope.label !== "string" || !provenance.scope.label.trim()) {
    fail(`The ${resource} fixture provenance has no scope label.`);
  }
  const workspaceId = provenance.scope.workspace_id ?? null;
  if (workspaceId !== null && !UUID.test(workspaceId)) fail("The fixture workspace identifier is invalid.");

  if (provenance.source === "synthetic:fixture") {
    if (provenance.mode !== "synthetic") fail("A synthetic fixture must declare mode=synthetic.");
    if (provenance.authorization !== "none") fail("A synthetic fixture must declare authorization=none.");
    if (provenance.observed_at !== null) fail("A synthetic fixture must not claim an observation time.");
  } else if (provenance.source === "postgresql:oms") {
    if (!["snapshot", "live"].includes(provenance.mode)) fail("A real fixture must declare mode=snapshot or live.");
    if (!["server_authorized_scope", "trusted_operator_projection"].includes(provenance.authorization)) {
      fail("A real fixture must declare a real authorization.");
    }
    if (typeof provenance.observed_at !== "string" || !Number.isFinite(Date.parse(provenance.observed_at))) {
      fail("A real fixture must declare a valid observed_at.");
    }
  } else {
    fail("The fixture provenance source is not part of portal.v1.");
  }

  return Object.freeze({
    source: provenance.source,
    mode: provenance.mode,
    authorization: provenance.authorization,
    observedAt: provenance.observed_at ?? null,
    scopeLabel: provenance.scope.label,
    workspaceId,
    readOnly: true,
  });
}

function provenanceKey(provenance) {
  return [provenance.source, provenance.mode, provenance.authorization, provenance.observedAt, provenance.workspaceId].join("\u0000");
}

/** portal.v1 $defs.counts: total is an integer, or null only when basis is unavailable.
 *  A scoped_rows total must match the rows of this complete page. */
function requireCounts(counts, resource, itemCount) {
  if (!counts || typeof counts !== "object") fail(`The ${resource} fixture has no counts.`);
  if (counts.basis === "unavailable") {
    if (counts.total !== null) fail(`The ${resource} fixture declares basis=unavailable with a total.`);
    return "unavailable";
  }
  if (counts.basis !== "scoped_rows") fail(`The ${resource} fixture counts declare an unknown basis.`);
  if (counts.total !== itemCount) fail(`The ${resource} fixture counts do not match the included rows.`);
  return "scoped_rows";
}

function requireDocument(document, resource) {
  if (!document || typeof document !== "object") fail(`Missing portal.v1 ${resource} fixture document.`);
  for (const field of DOCUMENT_FIELDS) {
    if (!Object.hasOwn(document, field)) fail(`portal.v1 ${resource} fixture is missing ${field}.`);
  }
  if (document.contract_version !== "portal.v1") fail(`Unsupported contract version in the ${resource} fixture.`);
  if (document.resource !== resource) fail(`The ${resource} fixture declares another resource.`);
  const provenance = requireProvenance(document.provenance, resource);
  const items = document.items;
  if (!Array.isArray(items)) fail(`The ${resource} fixture has no items array.`);
  const pagination = document.pagination;
  if (!pagination || pagination.returned !== items.length) fail(`The ${resource} pagination does not match the returned rows.`);
  if (pagination.has_more !== false) fail(`The ${resource} fixture must hold one complete page; this sample does not paginate.`);
  if (document.truncated !== false) fail(`The ${resource} fixture must hold one complete page; this sample does not paginate.`);
  const countsBasis = requireCounts(document.counts, resource, items.length);
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !UUID.test(item.id)) fail(`The ${resource} fixture has an invalid record identifier.`);
    if (provenance.workspaceId && item.workspace_id !== provenance.workspaceId) fail(`A ${resource} record is outside the fixture workspace.`);
  }
  return { document, provenance, countsBasis };
}

function requireFixtureFile(file, resource) {
  if (!file?.fixture || file.fixture.resource !== resource || file.fixture.kind !== "response") {
    fail(`The ${resource} file is not a portal.v1 response fixture.`);
  }
  return requireDocument(file.document, resource);
}

/** Read the declared provenance, never a label guessed by the UI. */
export function provenanceSummary(provenance) {
  if (!provenance) return null;
  const synthetic = provenance.source === "synthetic:fixture";
  const modeWord = provenance.mode === "synthetic" ? "Synthetic" : provenance.mode === "live" ? "Live" : "Snapshot";
  return {
    synthetic,
    badge: synthetic ? "Synthetic fixture" : `${modeWord} · declared`,
    dataMode: `${modeWord} · read only`,
    detail: synthetic ? "SYNTHETIC FIXTURE · NO OMS RECORD" : `${modeWord.toUpperCase()} · DECLARED · NOT LIVE`,
    values: `${provenance.source} · mode ${provenance.mode} · authorization ${provenance.authorization} · observed_at ${provenance.observedAt ?? "none"}`,
    observation: synthetic
      ? "No observation time. This fixture records no OMS read, workspace session or authorization."
      : `Observed at ${provenance.observedAt}. Provenance is declared by the file, not certified by this preview.`,
  };
}

/** Map the pinned portal.v1 response documents onto the portal model.
 * Fields the contract does not carry stay null so the UI can say "not included" instead of
 * inventing a value; nothing here is treated as accepted production data. */
export function normalizeContractFixtures({ pin, projects, tasks }) {
  if (!pin || pin.contract !== "portal.v1" || typeof pin.commit !== "string" || !/^[0-9a-f]{40}$/i.test(pin.commit)
    || typeof pin.branch !== "string" || typeof pin.schema !== "string") {
    fail("The contract pin is incomplete; the sample needs a pinned portal.v1 commit.");
  }
  const projectFixture = requireFixtureFile(projects, "projects");
  const taskFixture = requireFixtureFile(tasks, "tasks");
  if (provenanceKey(projectFixture.provenance) !== provenanceKey(taskFixture.provenance)) {
    fail("The project and task fixtures declare different provenance.");
  }
  const projectDocument = projectFixture.document;
  const taskDocument = taskFixture.document;
  const provenance = projectFixture.provenance;
  const shortCommit = pin.commit.slice(0, 7);
  return {
    meta: {
      schemaVersion: "1.0",
      mode: "contract-fixture",
      source: `portal.v1 fixtures · ${shortCommit}`,
      generatedAt: projectDocument.generated_at,
      timezone: "Europe/London",
      acceptedProduction: false,
      readOnly: true,
      provenance,
      label: `${provenance.source === "synthetic:fixture" ? "Synthetic" : "Declared"} portal.v1 fixture · ${provenance.source} · pinned ${shortCommit} · not live`,
      contract: { version: pin.contract, commit: pin.commit, branch: pin.branch, schema: pin.schema, status: pin.status, note: pin.note },
      counts: { projects: projectDocument.counts.total, tasks: taskDocument.counts.total },
      // counts.total is null only with basis=unavailable; keep the basis next to the value so
      // the views never present an unavailable total as a measured number.
      countBasis: { projects: projectFixture.countsBasis, tasks: taskFixture.countsBasis },
      // R-UI-03: declare which collections these documents actually carry. The pinned fixtures
      // include projects and tasks only, so the other collections stay unknown rather than zero.
      collections: Object.freeze({
        projects: "included", tasks: "included",
        agents: "not_included", approvals: "not_included",
        communications: "not_included", changes: "not_included",
      }),
    },
    projects: projectDocument.items.map((row) => ({
      id: row.id,
      code: row.code ?? null,
      name: row.name,
      status: row.status,
      priority: row.priority,
      summary: row.objective || null,
      phase: null,
      owner: row.owner_label,
      portfolioId: row.portfolio_id ?? null,
      targetDate: row.target_date ?? null,
      updatedAt: row.updated_at,
    })),
    tasks: taskDocument.items.map((row) => ({
      id: row.id,
      code: row.code ?? null,
      projectId: row.project_id ?? null,
      title: row.title,
      description: null,
      status: row.status,
      priority: row.priority,
      owner: row.owner_label,
      agentId: null,
      assignmentKnown: false,
      dueAt: row.target_at ?? null,
      updatedAt: row.updated_at,
      dependencies: null,
      evidence: null,
      workType: row.work_type,
    })),
    agents: [],
    approvals: [],
    communications: [],
    changes: [],
  };
}

async function readJson(name, signal) {
  const response = await fetch(new URL(`../data/contract-v1/${name}`, import.meta.url), {
    method: "GET", mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store", signal,
  });
  if (!response.ok) throw new Error(`Could not read the portal.v1 fixture ${name} (${response.status}).`);
  return response.json();
}

export async function loadContractFixtures({ signal } = {}) {
  const [pin, projects, tasks] = await Promise.all([
    readJson("pin.json", signal), readJson("projects.response.json", signal), readJson("tasks.response.json", signal),
  ]);
  return normalizeContractFixtures({ pin, projects, tasks });
}

/** GET-only adapter with the same shape as the mock adapter: request({ method, resource, id, signal }). */
export function createContractFixtureAdapter({ loadFixtures = loadContractFixtures } = {}) {
  let pending;
  return Object.freeze({
    mode: "contract-fixture",
    source: "portal.v1-fixtures",
    async request({ method = "GET", resource = "snapshot", id, signal } = {}) {
      if (method !== "GET") throw new TypeError("Only GET is allowed. Writes are disabled.");
      if (!RESOURCES.includes(resource)) throw new TypeError("Unknown read resource.");
      if (id !== undefined && (typeof id !== "string" || ["snapshot", "meta"].includes(resource))) {
        throw new TypeError("Invalid read identifier.");
      }
      if (signal?.aborted) throw signal.reason ?? new DOMException("Read cancelled", "AbortError");
      pending ??= Promise.resolve().then(() => loadFixtures({ signal })).catch((error) => {
        pending = undefined;
        throw error;
      });
      const snapshot = await pending;
      const resourceValue = resource === "snapshot" ? snapshot : snapshot[resource];
      if (id === undefined) return structuredClone(resourceValue);
      const record = resourceValue.find((item) => item.id === id);
      if (!record) throw new RangeError("Sample record not found.");
      return structuredClone(record);
    },
  });
}
