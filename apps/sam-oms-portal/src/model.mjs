export const STATUS = Object.freeze({
  todo: { label: "Pending", tone: "neutral" },
  in_progress: { label: "In progress", tone: "blue" },
  review: { label: "In review", tone: "purple" },
  blocked: { label: "Blocked", tone: "red" },
  done: { label: "Completed", tone: "green" },
  pending: { label: "Awaiting human review", tone: "amber" },
  resolved: { label: "Resolved", tone: "green" },
  assigned: { label: "Assigned", tone: "blue" },
  waiting: { label: "Waiting", tone: "amber" },
  idle: { label: "Unassigned", tone: "neutral" },
  proposed: { label: "Proposed", tone: "neutral" },
  discovery: { label: "Discovery", tone: "blue" },
  awaiting_approval: { label: "Awaiting approval", tone: "amber" },
  approved: { label: "Approved", tone: "green" },
  active: { label: "Active", tone: "blue" },
  on_hold: { label: "On hold", tone: "amber" },
  completed: { label: "Completed", tone: "green" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  archived: { label: "Archived", tone: "neutral" },
  intake: { label: "Intake", tone: "neutral" },
  triage: { label: "Triage", tone: "neutral" },
  planned: { label: "Planned", tone: "neutral" },
  ready: { label: "Ready", tone: "blue" },
  in_review: { label: "In review", tone: "purple" },
  partially_accepted: { label: "Partially accepted", tone: "amber" },
  awaiting_final_approval: { label: "Awaiting final approval", tone: "amber" },
  rejected: { label: "Rejected", tone: "red" },
  expired: { label: "Expired", tone: "neutral" },
  open: { label: "Open", tone: "red" },
  working: { label: "Being addressed", tone: "amber" },
  accepted: { label: "Accepted", tone: "neutral" },
  closed: { label: "Closed", tone: "neutral" },
  declared_draft: { label: "Draft (declared)", tone: "neutral" },
  declared_approved: { label: "Approved (declared)", tone: "neutral" },
  declared_active: { label: "Active (declared)", tone: "blue" },
  declared_paused: { label: "Paused (declared)", tone: "amber" },
  declared_retired: { label: "Retired (declared)", tone: "neutral" },
});

export const PRIORITY = Object.freeze({
  critical: { label: "Critical", rank: 0, tone: "red" },
  high: { label: "High", rank: 1, tone: "amber" },
  normal: { label: "Normal", rank: 2, tone: "neutral" },
  low: { label: "Low", rank: 3, tone: "neutral" },
});

export function normalizeText(value) {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("en-GB").trim();
}

export function workTypeLabel(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  return value.trim().replace(/_/g, " ").replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

export function taskPlacement(snapshot, task, { contractSample = false } = {}) {
  if (task.projectId) {
    return snapshot.projects.find((project) => project.id === task.projectId)?.name ?? `Project not included (${task.projectId})`;
  }
  return contractSample && task.code ? `Standalone work item · ${task.code}` : "No linked project";
}

export function filterTasks(snapshot, { query = "", status = "all", projectId = "all", priority = "all", workType = "all" } = {}) {
  const terms = normalizeText(query).split(/\s+/).filter(Boolean);
  const projects = new Map(snapshot.projects.map((project) => [project.id, project.name]));
  return snapshot.tasks.filter((task) => {
    const text = normalizeText([task.id, task.title, task.description, task.owner, projects.get(task.projectId)].join(" "));
    return (status === "all" || task.status === status)
      && (projectId === "all" || task.projectId === projectId)
      && (priority === "all" || task.priority === priority)
      && (workType === "all" || task.workType === workType)
      && terms.every((term) => text.includes(term));
  }).sort((a, b) => PRIORITY[a.priority].rank - PRIORITY[b.priority].rank || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

/** R-UI-03: a source that declares its collections keeps an absent collection distinct from an empty one.
 * Absent means unavailable, never a measured zero. */
export function collectionUnavailable(snapshot, name) {
  const collections = snapshot?.meta?.collections;
  return Boolean(collections) && collections[name] !== "included";
}

export function projectSummary(snapshot, projectId) {
  const tasks = snapshot.tasks.filter((task) => task.projectId === projectId);
  const done = tasks.filter((task) => task.status === "done").length;
  return {
    total: tasks.length,
    done,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    completion: snapshot.meta.mode === "snapshot" && snapshot.meta.overview.truncated.tasks ? null : tasks.length ? Math.round(done / tasks.length * 100) : 0,
    partial: snapshot.meta.mode === "snapshot" && snapshot.meta.overview.truncated.tasks,
    pendingDecisions: collectionUnavailable(snapshot, "approvals")
      ? null
      : snapshot.approvals.filter((item) => item.projectId === projectId && isDecisionPending(item)).length,
  };
}

export function portalSummary(snapshot) {
  const partial = snapshot.meta.mode === "snapshot" && snapshot.meta.overview.truncated.tasks;
  const overview = snapshot.meta.overview;
  return {
    projects: overview?.project_count ?? snapshot.projects.length,
    openTasks: partial ? null : snapshot.tasks.filter((task) => !["done", "cancelled", "archived"].includes(task.status)).length,
    pendingDecisions: overview
      ? overview.pending_approval_count + overview.open_blocker_count
      : collectionUnavailable(snapshot, "approvals") ? null : snapshot.approvals.filter(isDecisionPending).length,
    blocked: partial ? null : snapshot.tasks.filter((task) => task.status === "blocked").length,
    done: partial ? null : snapshot.tasks.filter((task) => task.status === "done").length,
    total: overview?.task_count ?? snapshot.tasks.length,
  };
}

export function taskDetail(snapshot, id) {
  const task = snapshot.tasks.find((item) => item.id === id);
  if (!task) return null;
  return {
    task,
    project: snapshot.projects.find((item) => item.id === task.projectId),
    agent: snapshot.agents.find((item) => item.id === task.agentId) ?? null,
    dependencies: task.dependencies?.map((dependencyId) => snapshot.tasks.find((item) => item.id === dependencyId)) ?? null,
    decisions: snapshot.approvals.filter((item) => item.taskId === id),
  };
}

export function isDecisionPending(record) {
  return record.type === "blocker" ? ["blocked", "open", "working"].includes(record.status) : record.status === "pending";
}

export function safeHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function formatDate(value, { dateOnly = false } = {}) {
  if (!value) return "No date set";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium", ...(dateOnly ? {} : { timeStyle: "short" }), timeZone: "Europe/London",
  }).format(date);
}
