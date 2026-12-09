import { CONTRACT, DEFAULT_LIMIT, MAX_LIMIT, PAGE_ORDER, RESOURCES, isCollectionResource, isResource } from './contract.mjs';
import { invalidRequest, notFound, outOfScope } from './errors.mjs';
import { stableUuid } from './ids.mjs';

const encodeCursor = (row, resource) =>
  Buffer.from(JSON.stringify({ r: resource, u: row.updated_at, i: row.id }), 'utf8').toString('base64url');

function decodeCursor(cursor, resource) {
  const reject = () => invalidRequest('cursor', 'Cursor is not valid for this resource.');
  if (typeof cursor !== 'string' || cursor.length === 0) throw reject();
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw reject();
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.r !== resource ||
    typeof parsed.u !== 'string' ||
    typeof parsed.i !== 'string'
  ) {
    throw reject();
  }
  return parsed;
}

/**`supervision.overview` attention projection. */
const SUPERVISION_LIMIT = CONTRACT.$defs.supervisionResponse.properties.items.maxItems;
const ATTENTION_TITLE_MAX = CONTRACT.$defs.attentionItem.properties.title.maxLength;
const DAY_MS = 86_400_000;
/** A task in one of these states is closed for attention purposes. */
const TERMINAL_TASK_STATUS = new Set(['done', 'cancelled', 'archived']);
/** The only task states the contract treats as waiting on a decision. */
const PENDING_APPROVAL_TASK_STATUS = new Set(['awaiting_approval', 'awaiting_final_approval']);
const PENDING_APPROVAL_PROJECT_STATUS = 'awaiting_approval';
/** Fixed emission order, so two identical reads return the same sequence. */
const ATTENTION_ORDER = Object.freeze(['blocked_project', 'blocked_task', 'pending_approval', 'overdue_task']);

const truncate = (value, max) => (value.length > max ? value.slice(0, max) : value);

/** Deterministic identifier for an attention row, derived from its subject.
 * The attention list is computed, not stored, so a row has no id of its own. */
const attentionId = (category, subjectId) => stableUuid('attention', `${category}:${subjectId}`);

/** Whole days between a row's `updated_at` and this response, or null when the
 * stored value is not a usable timestamp. Never negative. */
function ageDays(updatedAt, generatedAt) {
  const from = Date.parse(updatedAt);
  const to = Date.parse(generatedAt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  const days = Math.floor((to - from) / DAY_MS);
  return days >= 0 ? days : 0;
}

/** Contract order: `updated_at desc, id asc` (x-sam.pagination.order). */
function inContractOrder(rows) {
  return [...rows].sort((a, b) => {
    if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
}

/**
 * Read store over projected rows.
 *
 * It paginates and orders; it never joins, enriches or writes. When the HTTP
 * layer passes the workspace derived from the session, the collection is
 * filtered to that workspace only — the caller never names the scope itself.
 * A workspace this store holds no rows for is `out_of_scope`, not an empty page.
 */
export function createStore({ rows, provenance }) {
  const collections = Object.fromEntries(
    Object.entries(rows).map(([resource, list]) => {
      if (!isResource(resource)) throw new TypeError(`Resource not in this story: ${resource}`);
      const ordered = inContractOrder(list);
      const seen = new Set();
      for (const row of ordered) {
        if (seen.has(row.id)) throw new TypeError(`Duplicate identifier in ${resource}`);
        seen.add(row.id);
      }
      return [resource, ordered];
    }),
  );

  const workspaces = new Set(
    Object.values(rows)
      .flat()
      .map((row) => row.workspace_id),
  );

  const visible = (resource, workspaceId) =>
    workspaceId === undefined
      ? collections[resource]
      : collections[resource].filter((row) => row.workspace_id === workspaceId);

  /** Attention rows for the scoped projects and tasks.
   *
   * Only categories the projected rows can actually support are emitted: a
   * `blocked_*` row comes from a blocked status, `pending_approval` from an
   * `awaiting_approval` status, `overdue_task` from a `target_at` already in the
   * past on a non-terminal task. `open_blocker` needs a blocker source this
   * story does not read, so it is never produced rather than simulated.
   * A blocked task is reported once, as blocked, not also as overdue.
   * `priority` stays null: these rows carry no contract-declared priority, and
   * inventing one would be a claim the data does not make.
   */
  function attentionItems({ projects, tasks, generatedAt }) {
    const items = [];
    const add = (category, subjectType, subject, projectId, title, dueAt, updatedAt) =>
      items.push({
        id: attentionId(category, subject.id),
        category,
        subject_type: subjectType,
        subject_id: subject.id,
        project_id: projectId,
        title: truncate(title, ATTENTION_TITLE_MAX),
        priority: null,
        due_at: dueAt,
        age_days: ageDays(updatedAt, generatedAt),
      });

    for (const project of projects) {
      const dueAt = project.target_date ? `${project.target_date}T00:00:00Z` : null;
      if (project.status === 'blocked') {
        add('blocked_project', 'project', project, project.id, project.name, dueAt, project.updated_at);
      } else if (project.status === PENDING_APPROVAL_PROJECT_STATUS) {
        add('pending_approval', 'project', project, project.id, project.name, dueAt, project.updated_at);
      }
    }

    const at = Date.parse(generatedAt);
    for (const task of tasks) {
      if (task.status === 'blocked') {
        add('blocked_task', 'task', task, task.project_id, task.title, task.target_at, task.updated_at);
      } else if (PENDING_APPROVAL_TASK_STATUS.has(task.status)) {
        add('pending_approval', 'task', task, task.project_id, task.title, task.target_at, task.updated_at);
      } else if (task.target_at !== null && !TERMINAL_TASK_STATUS.has(task.status)) {
        const due = Date.parse(task.target_at);
        if (Number.isFinite(due) && Number.isFinite(at) && due < at) {
          add('overdue_task', 'task', task, task.project_id, task.title, task.target_at, task.updated_at);
        }
      }
    }
    return items;
  }

  function inAttentionOrder(rows) {
    const rank = (row) => ATTENTION_ORDER.indexOf(row.category);
    return [...rows].sort((a, b) => {
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.due_at !== b.due_at) {
        if (a.due_at === null) return 1;
        if (b.due_at === null) return -1;
        return a.due_at < b.due_at ? -1 : 1;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  /** One `supervisionResponse`: a bounded attention list plus scoped counts.
   *
   * The counts are measured over the rows this store holds inside the session's
   * workspace, which is exactly what `basis: scoped_rows` means. The provenance
   * block still declares the synthetic source (deltas D1-D4), so no PostgreSQL
   * read or OMS measurement is claimed by publishing them.
   */
  function supervisionDocument({ projects, tasks, generatedAt, limit }) {
    const ordered = inAttentionOrder(attentionItems({ projects, tasks, generatedAt }));
    const itemsLimit = Math.min(limit, SUPERVISION_LIMIT);
    const items = ordered.slice(0, itemsLimit);
    return {
      contract_version: CONTRACT['x-sam'].contract_version,
      resource: 'supervision',
      generated_at: generatedAt,
      provenance: structuredClone(provenance),
      summary: {
        project_count: projects.length,
        active_project_count: projects.filter((row) => row.status === 'active').length,
        task_in_progress_count: tasks.filter((row) => row.status === 'in_progress').length,
        blocked_task_count: tasks.filter((row) => row.status === 'blocked').length,
        pending_decision_count:
          projects.filter((row) => row.status === PENDING_APPROVAL_PROJECT_STATUS).length +
          tasks.filter((row) => PENDING_APPROVAL_TASK_STATUS.has(row.status)).length,
        basis: 'scoped_rows',
      },
      items,
      items_limit: itemsLimit,
      truncated: ordered.length > items.length,
    };
  }

  const page = (resource, { limit, cursor, workspaceId, status, priority, projectId }) => {
    let ordered = visible(resource, workspaceId);
    if (status !== undefined) ordered = ordered.filter((row) => row.status === status);
    if (priority !== undefined) ordered = ordered.filter((row) => row.priority === priority);
    if (resource === 'tasks' && projectId !== undefined) {
      ordered = ordered.filter((row) => row.project_id === projectId);
    }
    let start = 0;
    if (cursor !== undefined) {
      const key = decodeCursor(cursor, resource);
      start = ordered.findIndex((row) => row.updated_at === key.u && row.id === key.i) + 1;
      if (start === 0) throw invalidRequest('cursor', 'Cursor is not valid for this resource.');
    }
    const items = ordered.slice(start, start + limit);
    const hasMore = start + items.length < ordered.length;
    const last = items.at(-1);
    return {
      items,
      total: ordered.length,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeCursor(last, resource) : null,
    };
  };

  return Object.freeze({
    /** The contract-declared read surface this store serves. */
    resources: () => [...RESOURCES],
    provenance: () => structuredClone(provenance),
    limits: Object.freeze({ default: DEFAULT_LIMIT, max: MAX_LIMIT, order: PAGE_ORDER }),
    /** One `portal.v1` document for `resource`: a paginated collection, or the
     * `supervision` summary. Both are filtered by the session's workspace. */
    document(resource, { limit, cursor, generatedAt, workspaceId, status, priority, projectId }) {
      if (!isResource(resource)) throw notFound('Resource not found.');
      if (workspaceId !== undefined && !workspaces.has(workspaceId)) throw outOfScope();
      if (!isCollectionResource(resource)) {
        if (resource !== 'supervision') throw notFound('Resource not found.');
        return supervisionDocument({
          projects: visible('projects', workspaceId),
          tasks: visible('tasks', workspaceId),
          generatedAt,
          limit,
        });
      }
      const { items, total, has_more, next_cursor } = page(resource, {
        limit,
        cursor,
        workspaceId,
        status,
        priority,
        projectId,
      });
      return {
        contract_version: CONTRACT['x-sam'].contract_version,
        resource,
        generated_at: generatedAt,
        provenance: structuredClone(provenance),
        pagination: { limit, returned: items.length, has_more, next_cursor, order: PAGE_ORDER },
        // Synthetic rows are not a measurement of an OMS collection: no total
        // is claimed and the basis says so. `total` above only drives pagination.
        counts: { total: null, basis: 'unavailable' },
        truncated: has_more,
        items: structuredClone(items),
      };
    },
  });
}
