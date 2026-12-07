import { readFileSync } from 'node:fs';

import { CONTRACT, DEFAULT_LIMIT, MAX_LIMIT, PAGE_ORDER, assertEmittable, defFor } from './contract.mjs';
import { stableUuid } from './ids.mjs';

/** Fixture vocabulary -> contract vocabulary. Only the local double uses this.
 * Every mapping is explicit; a value that cannot be mapped fails loudly rather
 * than being silently replaced by a plausible-looking enum member.
 */
const PROJECT_STATUS = Object.freeze({
  todo: 'proposed',
  in_progress: 'active',
  review: 'awaiting_approval',
  blocked: 'blocked',
  done: 'completed',
});

const TASK_STATUS = Object.freeze({
  todo: 'planned',
  in_progress: 'in_progress',
  review: 'in_review',
  blocked: 'blocked',
  done: 'done',
});

const PRIORITIES = Object.freeze(CONTRACT.$defs.priority?.enum ?? CONTRACT.$defs.project.properties.priority.enum);
const WORK_TYPES = Object.freeze(CONTRACT.$defs.task.properties.work_type.enum);

/** The synthetic workspace every fixture row is placed in. It is derived from
 * a reserved literal, so it is reproducible and never collides with an OMS id.
 */
export const SYNTHETIC_WORKSPACE_ID = stableUuid('workspace', 'demo');

/** Wording copied from DATA's own synthetic fixtures: invented, but explicit. */
export const SYNTHETIC_SCOPE_LABEL = 'Synthetic fixture scope; no real workspace';

const WORKSPACE_SCOPE_LABEL = SYNTHETIC_SCOPE_LABEL;

const truncate = (value, max) => (value.length > max ? value.slice(0, max) : value);
const asDateTime = (value) => (value && !value.includes('T') ? `${value}T00:00:00Z` : value);

function mapped(table, value, field) {
  const result = table[value];
  if (!result) throw new TypeError(`Fixture value not mappable for ${field}`);
  return result;
}

function priorityOf(value, field) {
  if (value === undefined || value === null) return 'normal';
  if (!PRIORITIES.includes(value)) throw new TypeError(`Fixture value not mappable for ${field}`);
  return value;
}

/** Projects and tasks in contract shape, ready for structural validation. */
export function mapFixture(fixture) {
  const projectId = (id) => stableUuid('project', id);
  const taskId = (id) => stableUuid('task', id);
  const projectDef = CONTRACT.$defs.project.properties;
  const taskDef = CONTRACT.$defs.task.properties;

  const projects = fixture.projects.map((project) => ({
    id: projectId(project.id),
    workspace_id: SYNTHETIC_WORKSPACE_ID,
    portfolio_id: null,
    code: truncate(project.id, projectDef.code.maxLength),
    name: truncate(project.name, projectDef.name.maxLength),
    objective: truncate(project.summary ?? '', projectDef.objective.maxLength),
    status: mapped(PROJECT_STATUS, project.status, `projects.${project.id}.status`),
    priority: priorityOf(project.priority, `projects.${project.id}.priority`),
    owner_principal_id: null,
    owner_label: truncate(project.owner, projectDef.owner_label.maxLength ?? 120),
    target_date: null,
    updated_at: asDateTime(project.updatedAt),
  }));

  const tasks = fixture.tasks.map((task) => ({
    id: taskId(task.id),
    workspace_id: SYNTHETIC_WORKSPACE_ID,
    project_id: task.projectId ? projectId(task.projectId) : null,
    code: truncate(task.id, taskDef.code.maxLength),
    title: truncate(task.title, taskDef.title.maxLength),
    status: mapped(TASK_STATUS, task.status, `tasks.${task.id}.status`),
    priority: priorityOf(task.priority, `tasks.${task.id}.priority`),
    work_type: WORK_TYPES.includes('task') ? 'task' : WORK_TYPES[0],
    owner_id: null,
    owner_label: task.owner ? truncate(task.owner, taskDef.owner_label.maxLength ?? 120) : null,
    target_at: task.dueAt ? asDateTime(task.dueAt) : null,
    updated_at: asDateTime(task.updatedAt),
  }));

  return { projects, tasks };
}

/** Provenance for a synthetic read.
 *
 * Vocabulary fixed by the 2026-11-30 instruction: `mode=synthetic`,
 * `authorization=none`, `observed_at=null` (nothing was observed, so no
 * timestamp is claimed) and `counts.basis=unavailable`. Values are
 * contract-shaped but never claim an OMS source, an observation or an
 * authorized session; the four unrepresentable fields are reported as deltas
 * D1-D4 in `contract.mjs`. No token, cookie or identity is consulted here.
 */
export function createProvenance() {
  return {
    source: 'synthetic:fixture',
    contract_version: CONTRACT['x-sam'].contract_version,
    mode: 'synthetic',
    authorization: 'none',
    scope: { label: WORKSPACE_SCOPE_LABEL, workspace_id: SYNTHETIC_WORKSPACE_ID },
    observed_at: null,
    read_only: true,
  };
}

function fixturePath() {
  return new URL('../../sam-oms-portal/data/fixture.json', import.meta.url);
}

/** Reads the UI fixture and proves the projection is contract-shaped before
 * the store is handed out. Test-time validation, not a database read.
 */
export function loadFixture() {
  const fixture = JSON.parse(readFileSync(fixturePath(), 'utf8'));
  if (fixture.meta?.mode !== 'mock' || fixture.meta?.source !== 'local-fixture') {
    throw new TypeError('Only the local sample fixture may back this service.');
  }
  const rows = mapFixture(fixture);
  const provenance = createProvenance();
  for (const resource of Object.keys(rows)) {
    const defName = defFor(resource);
    const probe = {
      contract_version: CONTRACT['x-sam'].contract_version,
      resource,
      // `generated_at` is when this service built the response; it is not an
      // observation of OMS data, which is why `observed_at` stays null.
      generated_at: new Date().toISOString(),
      provenance,
      pagination: { limit: DEFAULT_LIMIT, returned: 0, has_more: false, next_cursor: null, order: PAGE_ORDER },
      counts: { total: null, basis: 'unavailable' },
      truncated: false,
      items: rows[resource].slice(0, MAX_LIMIT),
    };
    assertEmittable(probe, defName);
  }
  return { rows, provenance };
}
