import schema from "./snapshot-schema.mjs";

export const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function validate(value, rule, path = "snapshot") {
  if (rule.$ref) {
    const name = rule.$ref.split("/").at(-1);
    return validate(value, schema.$defs[name], path);
  }
  const fail = () => { throw new TypeError(`Snapshot rejected: invalid field ${path}.`); };
  if (Object.hasOwn(rule, "const") && JSON.stringify(value) !== JSON.stringify(rule.const)) fail();
  if (rule.enum && !rule.enum.includes(value)) fail();
  if (!rule.type) return;
  const types = Array.isArray(rule.type) ? rule.type : [rule.type];
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value;
  if (!types.includes(actual)) fail();
  if (value === null) return;
  if (actual === "object") {
    for (const key of rule.required ?? []) if (!Object.hasOwn(value, key)) throw new TypeError(`Snapshot rejected: missing ${path}.${key}.`);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(rule.properties ?? {}, key)) {
        if (rule.additionalProperties === false) throw new TypeError(`Snapshot rejected: unexpected field at ${path}.`);
      } else validate(value[key], rule.properties[key], `${path}.${key}`);
    }
  } else if (actual === "array") {
    if (rule.maxItems !== undefined && value.length > rule.maxItems) fail();
    value.forEach((item, index) => validate(item, rule.items ?? {}, `${path}[${index}]`));
  } else if (actual === "string") {
    if (rule.maxLength !== undefined && [...value].length > rule.maxLength) fail();
    if (rule.format === "uuid" && !UUID.test(value)) fail();
    if (rule.format === "date-time" && (!DATE_TIME.test(value) || !Number.isFinite(Date.parse(value)))) fail();
    if (rule.format === "date" && (!DATE.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) fail();
  } else if (actual === "integer" && (!Number.isSafeInteger(value) || value < (rule.minimum ?? -Infinity))) fail();
}

export function validateSnapshot(value) {
  validate(value, schema);
  const collections = ["projects", "tasks", "agents", "approvals", "blockers", "communications", "changelog"];
  for (const name of collections) {
    const ids = new Set();
    for (const record of value[name]) {
      const identity = name === "changelog" ? `${record.source_table}:${record.id}` : record.id;
      if (ids.has(identity)) throw new TypeError(`Snapshot rejected: duplicate identifier in ${name}.`);
      ids.add(identity);
    }
  }
  const workspaceIds = new Set(value.overview.workspaces.map((row) => row.id));
  for (const name of ["projects", "tasks", "approvals", "blockers", "communications"]) {
    for (const record of value[name]) {
      if (value.scope.workspace_id && record.workspace_id !== value.scope.workspace_id) throw new TypeError("Snapshot rejected: a record is outside the selected workspace.");
      if (!value.overview.truncated.workspaces && !workspaceIds.has(record.workspace_id)) throw new TypeError("Snapshot rejected: record workspace is not included in scope.");
    }
  }
  const counts = {
    workspaces: value.scope.authorized_workspace_count,
    projects: value.overview.project_count,
    tasks: value.overview.task_count,
    agents: value.overview.scoped_agent_count,
    communications: value.overview.communication_count,
    changelog: value.overview.changelog_count,
  };
  for (const [name, total] of Object.entries(counts)) {
    const rows = name === "workspaces" ? value.overview.workspaces : value[name];
    const limit = value.overview.row_limits[name];
    if (rows.length > total || value.overview.truncated[name] !== (total > limit)
      || rows.length !== Math.min(total, limit)) throw new TypeError(`Snapshot rejected: inconsistent count in ${name}.`);
  }
  const projects = new Map(value.projects.map((row) => [row.id, row]));
  const tasks = new Map(value.tasks.map((row) => [row.id, row]));
  for (const name of ["tasks", "approvals", "blockers", "communications"]) {
    for (const record of value[name]) {
      const project = projects.get(record.project_id);
      if (record.project_id && !project && !value.overview.truncated.projects) throw new TypeError("Snapshot rejected: related project is missing.");
      if (project && project.workspace_id !== record.workspace_id) throw new TypeError("Snapshot rejected: relationship is outside the workspace.");
      if (record.task_id) {
        const task = tasks.get(record.task_id);
        if (!task && !value.overview.truncated.tasks) throw new TypeError("Snapshot rejected: related task is missing.");
        if (task && task.workspace_id !== record.workspace_id) throw new TypeError("Snapshot rejected: task is outside the workspace.");
      }
    }
  }
  return value;
}

export function normalizeSnapshot(value, { fileName = "Local snapshot" } = {}) {
  validateSnapshot(value);
  const data = structuredClone(value);
  const projectMap = new Map(data.projects.map((row) => [row.id, row]));
  const taskMap = new Map(data.tasks.map((row) => [row.id, row]));
  return {
    meta: {
      schemaVersion: "1.0", mode: "snapshot", source: data.source, generatedAt: data.captured_at,
      timezone: "Europe/London", acceptedProduction: false, readOnly: true,
      label: "Local snapshot selected by the operator · not live", scope: data.scope,
      overview: data.overview, fileName, authorizationBoundary: data.authorization_boundary,
    },
    projects: data.projects.map((row) => ({
      id: row.id, code: row.code, name: row.name, status: row.status, priority: row.priority,
      summary: null, phase: null, owner: row.owner_label, updatedAt: row.updated_at,
    })),
    tasks: data.tasks.map((row) => ({
      id: row.id, code: row.code, projectId: row.project_id, title: row.title,
      description: null, status: row.status, priority: row.priority, owner: row.owner_label,
      agentId: null, assignmentKnown: false, dueAt: row.target_at, updatedAt: row.updated_at,
      dependencies: null, evidence: null, workType: row.work_type,
    })),
    agents: data.agents.map((row) => ({
      id: row.id, code: row.code, name: row.name, role: null, state: `declared_${row.declared_status}`,
      health: "unknown", assignmentCount: row.active_assignment_count, scope: null, updatedAt: row.updated_at,
    })),
    approvals: [
      ...data.approvals.map((row) => ({
        id: row.id, type: "approval", title: row.requested_action, status: row.status,
        projectId: row.project_id, taskId: null, owner: row.requested_by_label, ownerKind: "Requester",
        reason: null, nextStep: null, updatedAt: row.requested_at,
        subjectType: row.subject_type, subjectId: row.subject_id, dueAt: row.due_at,
      })),
      ...data.blockers.map((row) => ({
        id: row.id, type: "blocker", title: row.title, status: row.status,
        projectId: row.project_id, taskId: row.task_id, owner: row.owner_label,
        reason: null, nextStep: null, updatedAt: row.updated_at, blockerType: row.blocker_type,
      })),
    ],
    communications: data.communications.map((row) => ({
      id: row.id, projectId: row.project_id, taskId: row.task_id, subject: row.subject,
      channel: `${row.source_system} · ${row.communication_type}`, author: row.sender_label,
      body: null, createdAt: row.created_at,
    })),
    changes: data.changelog.map((row) => ({
      id: row.id, sourceTable: row.source_table, objectType: row.object_type, objectId: row.object_id,
      projectId: row.object_type === "project" ? row.object_id : row.object_type === "work_item" ? taskMap.get(row.object_id)?.project_id ?? null : null,
      taskId: row.object_type === "work_item" && taskMap.has(row.object_id) ? row.object_id : null,
      kind: row.object_type === "blocker" ? "blocker" : row.object_type === "work_item" ? "task" : "record",
      summary: row.action, actor: row.actor_label, occurredAt: row.occurred_at,
      referencedName: row.object_type === "project" ? projectMap.get(row.object_id)?.name ?? null : null,
    })),
  };
}

export async function readSnapshotFile(file) {
  if (!file || typeof file.text !== "function" || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_SNAPSHOT_BYTES) {
    throw new TypeError("Choose a local JSON file up to 5 MiB.");
  }
  let value;
  try { value = JSON.parse(await file.text()); }
  catch { throw new TypeError("The file does not contain valid JSON."); }
  return normalizeSnapshot(value, { fileName: file.name ?? "Local snapshot" });
}
