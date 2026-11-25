export const READ_RESOURCES = Object.freeze([
  "snapshot", "meta", "projects", "tasks", "agents", "approvals", "communications", "changes",
]);

const collections = READ_RESOURCES.filter((name) => !["snapshot", "meta"].includes(name));
const validStates = {
  projects: ["todo", "in_progress", "review", "blocked", "done"],
  tasks: ["todo", "in_progress", "review", "blocked", "done"],
  agents: ["assigned", "waiting", "review", "idle"],
  approvals: ["pending", "blocked", "resolved"],
};

function requireString(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Invalid field: ${field}`);
}

function requireDate(value, field, optional = false) {
  if (optional && value === null) return;
  requireString(value, field);
  if (!Number.isFinite(Date.parse(value))) throw new TypeError(`Invalid date: ${field}`);
}

export function validateFixture(snapshot) {
  if (!snapshot || snapshot.meta?.schemaVersion !== "1.0" || snapshot.meta?.mode !== "mock"
    || snapshot.meta?.source !== "local-fixture" || snapshot.meta?.acceptedProduction !== false) {
    throw new TypeError("This preview accepts only the local sample fixture, version 1.0.");
  }
  requireDate(snapshot.meta.generatedAt, "meta.generatedAt");
  requireString(snapshot.meta.label, "meta.label");
  if (snapshot.meta.timezone !== "Europe/London") throw new TypeError("Unsupported scenario timezone.");
  const ids = {};
  for (const name of collections) {
    if (!Array.isArray(snapshot[name])) throw new TypeError(`Required collection: ${name}`);
    ids[name] = new Set();
    for (const record of snapshot[name]) {
      requireString(record.id, `${name}.id`);
      if (ids[name].has(record.id)) throw new TypeError(`Duplicate identifier: ${record.id}`);
      ids[name].add(record.id);
      const state = name === "agents" ? record.state : record.status;
      if (validStates[name] && !validStates[name].includes(state)) throw new TypeError(`Invalid status: ${record.id}`);
      const fields = {
        projects: ["name", "summary", "phase", "owner"],
        tasks: ["title", "description", "owner"],
        agents: ["name", "role", "scope"],
        approvals: ["title", "owner", "reason", "nextStep"],
        communications: ["subject", "channel", "author", "body"],
        changes: ["summary", "actor", "kind"],
      }[name];
      for (const field of fields) requireString(record[field], `${name}.${field}`);
      const dateField = name === "communications" ? "createdAt" : name === "changes" ? "occurredAt" : "updatedAt";
      requireDate(record[dateField], `${name}.${dateField}`);
    }
  }
  const reference = (collection, id, field, optional = false) => {
    if (optional && id === null) return;
    if (!ids[collection].has(id)) throw new TypeError(`Invalid reference: ${field}`);
  };
  for (const name of ["tasks", "approvals", "communications", "changes"]) {
    for (const record of snapshot[name]) reference("projects", record.projectId, `${record.id}.projectId`);
  }
  for (const task of snapshot.tasks) {
    reference("agents", task.agentId, `${task.id}.agentId`, true);
    if (!["critical", "high", "normal", "low"].includes(task.priority)) throw new TypeError(`Invalid priority: ${task.id}`);
    requireDate(task.dueAt, `${task.id}.dueAt`, true);
    if (!Array.isArray(task.dependencies) || !Array.isArray(task.evidence)) throw new TypeError(`Invalid detail: ${task.id}`);
    for (const id of task.dependencies) {
      reference("tasks", id, `${task.id}.dependencies`);
      if (id === task.id) throw new TypeError(`Self-referencing dependency: ${task.id}`);
    }
    for (const item of task.evidence) {
      requireString(item.label, `${task.id}.evidence.label`);
      if (item.url !== null && typeof item.url !== "string") throw new TypeError(`Invalid URL: ${task.id}`);
    }
  }
  for (const record of [...snapshot.approvals, ...snapshot.changes]) {
    reference("tasks", record.taskId, `${record.id}.taskId`);
    if (snapshot.tasks.find((task) => task.id === record.taskId).projectId !== record.projectId) {
      throw new TypeError(`Project and task mismatch: ${record.id}`);
    }
  }
  for (const record of snapshot.approvals) {
    if (!["approval", "blocker"].includes(record.type)) throw new TypeError(`Invalid decision type: ${record.id}`);
  }
  return snapshot;
}

async function loadLocalFixture({ signal } = {}) {
  const fixtureUrl = new URL("../data/fixture.json", import.meta.url);
  const response = await fetch(fixtureUrl, {
    method: "GET", mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store", signal,
  });
  if (!response.ok) throw new Error(`Could not read the local fixture (${response.status}).`);
  return response.json();
}

/** GET-only contract: request({ method: 'GET', resource, id?, signal? }).
 * A future read API must preserve IDs, relations, timestamps and verified provenance.
 * The application explicitly selects this mock; no URL or runtime toggle enables a real API.
 */
export function createMockReadAdapter({ loadFixture = loadLocalFixture } = {}) {
  let pending;
  return Object.freeze({
    mode: "mock",
    source: "local-fixture",
    async request({ method = "GET", resource = "snapshot", id, signal } = {}) {
      if (method !== "GET") throw new TypeError("Only GET is allowed. Writes are disabled.");
      if (!READ_RESOURCES.includes(resource)) throw new TypeError("Unknown read resource.");
      if (id !== undefined && (typeof id !== "string" || ["snapshot", "meta"].includes(resource))) {
        throw new TypeError("Invalid read identifier.");
      }
      if (signal?.aborted) throw signal.reason ?? new DOMException("Read cancelled", "AbortError");
      pending ??= Promise.resolve().then(() => loadFixture({ signal })).then(validateFixture).catch((error) => {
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
