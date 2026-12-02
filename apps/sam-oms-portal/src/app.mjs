import { createMockReadAdapter } from "./data.mjs";
import { createContractFixtureAdapter, provenanceSummary } from "./contract-fixtures.mjs";
import { STATUS, PRIORITY, filterTasks, projectSummary, portalSummary, taskDetail, safeHttpUrl, formatDate, isDecisionPending, taskPlacement, workTypeLabel, collectionUnavailable } from "./model.mjs";
import { readSnapshotFile } from "./snapshot.mjs";
import { filterProjects } from "./projects.mjs";
import { pageWorkItems, isOverdue, ownerText } from "./work-items.mjs";

const VIEWS = {
  overview: { title: "A shared view of work", kicker: "COMMAND CENTER", description: "Projects, tasks and pending decisions in a sample workspace." },
  projects: { title: "Projects", kicker: "CONTEXT & PROGRESS", description: "Scope, owners and progress calculated from sample tasks." },
  tasks: { title: "Work items", kicker: "WORK TO REVIEW", description: "Filter the workspace and inspect each work item. All records are fictional." },
  agents: { title: "Agents", kicker: "SAMPLE ASSIGNMENTS", description: "Sample roles and tasks. No agents are connected to this preview." },
  approvals: { title: "Approvals & blockers", kicker: "HUMAN ATTENTION", description: "Sample decisions and dependencies that require review outside this portal." },
  communications: { title: "Communications", kicker: "SHARED CONTEXT", description: "Fictional coordination notes. This view does not send messages." },
  changes: { title: "Change log", kicker: "SAMPLE AUDIT TRAIL", description: "Sample timeline. This is not a live audit trail." },
  settings: { title: "Settings", kicker: "LOCAL PREFERENCES", description: "Presentation, source and scope for this read-only preview." },
};

const content = document.querySelector("#content");
const announcement = document.querySelector("#announcement");
const dialog = document.querySelector("#task-dialog");
const localAdapter = createMockReadAdapter();
const contractAdapter = createContractFixtureAdapter();
let adapter = localAdapter;
const snapshotDescriptions = {
  overview: "A local snapshot selected by the operator. This is not live information.",
  projects: "Projects included in the snapshot. Fields not exported are marked as unknown.",
  tasks: "Filter snapshot tasks. This portal does not execute or modify work.",
  agents: "Declared registry status. Observed health is unknown; no agents are connected to this portal.",
  approvals: "Snapshot requests and blockers. Decisions are made outside this portal.",
  communications: "Exported metadata only. Message bodies are not displayed and no communications are sent.",
  changes: "Events included in the snapshot. One operation may appear in two source tables.",
  settings: "Local presentation and declared source. No server configuration is displayed or changed.",
};
let snapshot;
let returnFocus;
let currentView;
let taskFilters = { query: "", status: "all", projectId: "all", priority: "all", workType: "all" };
let projectFilters = { query: "", status: "all", priority: "all" };
let projectDialogReturnFocus;
let workItemsVisible = 5;
let importSequence = 0;

function isSnapshot() { return snapshot?.meta.mode === "snapshot"; }
function isContractSample() { return snapshot?.meta.mode === "contract-fixture"; }
function provenanceInfo() { return snapshot?.meta?.provenance ? provenanceSummary(snapshot.meta.provenance) : null; }
function copy(mock, captured) { return isSnapshot() ? captured : mock; }
function detailSourceLabel() {
  const info = provenanceInfo();
  if (info) return `DETAIL · ${info.detail}`;
  return copy("DETAIL · SAMPLE DATA", "DETAIL · LOCAL SNAPSHOT · NOT LIVE");
}
function known(value, fallback = "Not included in the snapshot") { return value ?? fallback; }

/** R-UI-04: clearing filters keeps the project scope the view was opened with. */
function clearTaskFilters(filters) {
  return { ...filters, query: "", status: "all", priority: "all", workType: "all" };
}

/** R-UI-04: the URL and the displayed scope move together; All projects clears both. */
function syncProjectScope(projectId) {
  const hash = projectId === "all" ? "#tasks" : `#tasks?project=${encodeURIComponent(projectId)}`;
  if (location.hash !== hash) history.replaceState(null, "", hash);
}

/** Restore the filter controls: secondary filters to All, the project to the preserved scope. */
function resetFilterControls(toolbar, search, projectId) {
  search.value = "";
  for (const select of toolbar.querySelectorAll("select")) {
    const keepsProject = select.id.endsWith("-project") && [...select.options].some((option) => option.value === projectId);
    select.value = keepsProject ? projectId : "all";
  }
}

function el(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function link(text, href, className = "text-link") {
  const element = el("a", className, text);
  element.href = href;
  return element;
}

function badge(value, dictionary = STATUS) {
  const item = dictionary[value] ?? { label: value, tone: "neutral" };
  return el("span", `badge badge-${item.tone}`, item.label);
}

function dateLabel(value, dateOnly = false) {
  if (!value) return el("span", "muted", "No date set");
  const time = el("time", "", formatDate(value, { dateOnly }));
  time.dateTime = value;
  return time;
}

function button(text, onClick, className = "button button-secondary") {
  const element = el("button", className, text);
  element.type = "button";
  element.addEventListener("click", onClick);
  return element;
}

function panel(title, subtitle, action) {
  const section = el("section", "panel");
  const header = el("div", "panel-heading");
  const copy = el("div");
  copy.append(el("h2", "", title));
  if (subtitle) copy.append(el("p", "panel-subtitle", subtitle));
  header.append(copy);
  if (action) header.append(action);
  section.append(header);
  return section;
}

function emptyState(title, description, action) {
  const card = el("div", "state-card");
  card.append(el("span", "empty-symbol", "∅"), el("h3", "", title), el("p", "", description));
  if (action) card.append(action);
  return card;
}

function note(text, tone = "blue") {
  const element = el("p", `view-note view-note-${tone}`, text);
  element.setAttribute("role", "note");
  return element;
}

function projectName(id) {
  return snapshot.projects.find((item) => item.id === id)?.name ?? (id ? `Project not included (${id})` : "No linked project");
}

function taskButton(task, className = "task-link") {
  const element = button(task.title, () => showTask(task.id), className);
  element.setAttribute("aria-label", `View details for ${task.id}: ${task.title}`);
  element.setAttribute("aria-haspopup", "dialog");
  return element;
}

function progress(completion, label) {
  const wrapper = el("div", "progress-wrap");
  const summary = el("div", "progress-summary");
  summary.append(el("span", "", completion === null ? "Progress unavailable · partial list" : label), el("strong", "", completion === null ? "—" : `${completion}%`));
  if (completion === null) { wrapper.append(summary); return wrapper; }
  const bar = el("progress");
  bar.max = 100;
  bar.value = completion;
  bar.setAttribute("aria-label", label);
  wrapper.append(summary, bar);
  return wrapper;
}

function overview() {
  const fragment = document.createDocumentFragment();
  const counts = portalSummary(snapshot);
  const metrics = el("div", "metrics-grid");
  for (const [label, value, description, tone] of [
    ["Projects", counts.projects, copy("in the sample workspace", "total in the exported scope"), "blue"],
    ["Open tasks", counts.openTasks, counts.done === null ? `Partial list · ${counts.total} total tasks` : `${counts.done} of ${counts.total} completed tasks`, "neutral"],
    ["Needs your attention", counts.pendingDecisions, counts.pendingDecisions === null
      ? "Unavailable · decisions not included"
      : copy("pending sample decisions", "pending requests and open blockers"), "amber"],
    ["Blocked tasks", counts.blocked, copy("awaiting a decision", counts.blocked === null ? "Unknown · partial list" : "based on snapshot status"), "red"],
  ]) {
    const card = el("section", `metric metric-${tone}`);
    const top = el("div", "metric-top");
    top.append(el("h2", "", label), el("span", "metric-indicator", "↗"));
    top.lastChild.setAttribute("aria-hidden", "true");
    card.append(top, el("p", "metric-value", value === null ? "—" : String(value)), el("p", "metric-caption", description));
    metrics.append(card);
  }
  fragment.append(metrics);

  const topGrid = el("div", "dashboard-grid");
  const projects = panel("Projects in focus", copy("Sample progress · based on completed tasks", "Progress calculated only when the task list is complete"), link("View projects →", "#projects"));
  const projectList = el("ul", "project-list");
  snapshot.projects.forEach((project, index) => {
    const summary = projectSummary(snapshot, project.id);
    const item = el("li", "project-row");
    const icon = el("span", `project-icon project-color-${index % 3}`, String(index + 1).padStart(2, "0"));
    icon.setAttribute("aria-hidden", "true");
    const body = el("div", "project-row-body");
    const title = el("div", "row-heading");
    title.append(link(project.name, `#tasks?project=${encodeURIComponent(project.id)}`, "project-title"), badge(project.status));
    body.append(title, el("p", "muted", `${known(project.phase, "Phase not exported")} · ${summary.total} ${copy("sample tasks", "included tasks")}`), progress(summary.completion, `${summary.done} of ${summary.total} completed`));
    item.append(icon, body);
    projectList.append(item);
  });
  projects.append(projectList);
  if (!snapshot.projects.length) projects.append(emptyState("No projects included", "The selected source contains no projects in this scope."));

  const attention = panel("Needs your attention", copy("Sample pending decisions", "Pending records included in the snapshot"), link("View all →", "#approvals"));
  const attentionList = el("ul", "attention-list");
  snapshot.approvals.filter(isDecisionPending).slice(0, 3).forEach((item) => {
    const row = el("li", `attention-item attention-${item.type}`);
    row.append(el("span", "eyebrow", `${item.type === "blocker" ? "BLOCKER" : "REVIEW"} · ${copy("SAMPLE", "SNAPSHOT")}`), el("h3", "", item.title), el("p", "muted", known(item.owner)), badge(item.status));
    attentionList.append(row);
  });
  attention.append(attentionList);
  if (!attentionList.children.length) {
    attention.append(collectionUnavailable(snapshot, "approvals")
      ? emptyState("Attention data not included", "The pinned fixtures carry projects and tasks only, so pending decisions are unavailable rather than zero. This does not prove none exist.")
      : emptyState("No pending items included", "There are no pending decisions in the available rows."));
  }
  topGrid.append(projects, attention);
  fragment.append(topGrid);

  const lowerGrid = el("div", "dashboard-grid equal-grid");
  const tasks = panel(copy("Next sample tasks", "Open snapshot tasks"), copy("Sample priority · no automatic execution", "Ordered by priority · no automatic execution"), link("View backlog →", "#tasks"));
  const taskList = el("ul", "compact-list");
  filterTasks(snapshot).filter((task) => !["done", "cancelled", "archived"].includes(task.status)).slice(0, 3).forEach((task) => {
    const item = el("li", "compact-task");
    const copy = el("div");
    copy.append(el("span", "record-id", task.id), taskButton(task), el("p", "muted", projectName(task.projectId)));
    item.append(copy, badge(task.status));
    taskList.append(item);
  });
  tasks.append(taskList);
  if (!taskList.children.length) tasks.append(emptyState("No open tasks included", "There are no open tasks in the available rows."));
  const changes = panel(copy("Latest sample changes", "Latest snapshot changes"), copy("Fictional records · London time", "Exported events · London time"), link("View change log →", "#changes"));
  changes.append(changeList(snapshot.changes.slice(0, 3), true));
  lowerGrid.append(tasks, changes);
  fragment.append(lowerGrid);
  return fragment;
}

function projectsView() {
  if (!snapshot.projects.length) return emptyState("No projects included", "No projects have been exported in this scope.");
  const contract = isContractSample();
  const fragment = document.createDocumentFragment();
  const grid = el("div", "project-cards");
  let visible = snapshot.projects;

  if (!contract) {
    snapshot.projects.forEach((project, index) => grid.append(projectCard(project, index)));
    fragment.append(grid);
    return fragment;
  }

  const projectBasis = snapshot.meta.countBasis.projects;
  const projectBasisNote = projectBasis === "scoped_rows"
    ? "Counts use basis scoped_rows because this fixture holds one complete page."
    : "Counts.total is null with basis unavailable; these rows are one fixture page and are not a scope total.";
  fragment.append(note(`portal.v1 projects fixture · ${provenanceInfo().values}. The contract is provisional (pinned ${snapshot.meta.contract.commit.slice(0, 7)}): DATA is not accepted and no read reaches the OMS until SVC-03. ${projectBasisNote}`, "amber"));

  const toolbar = el("div", "filter-panel contract-toolbar");
  const searchField = el("div", "filter-field search-field");
  const label = el("label", "", "Search projects");
  label.htmlFor = "project-search";
  const search = el("input");
  search.type = "search";
  search.id = "project-search";
  search.placeholder = "Name, code, objective or owner…";
  search.value = projectFilters.query;
  search.maxLength = 200;
  search.autocomplete = "off";
  search.addEventListener("input", () => { projectFilters.query = search.value; update(); });
  searchField.append(label, search);
  toolbar.append(
    searchField,
    selectField("Status", "project-status", [["all", "All statuses"], ...[...new Set(snapshot.projects.map((project) => project.status))].map((key) => [key, STATUS[key].label])], projectFilters.status, (value) => { projectFilters.status = value; update(); }),
    selectField("Priority", "project-priority", [["all", "All priorities"], ...Object.entries(PRIORITY).map(([key, value]) => [key, value.label])], projectFilters.priority, (value) => { projectFilters.priority = value; update(); }),
    button("View all projects", reset, "button button-quiet"),
  );
  const header = el("div", "result-header contract-result-header");
  const count = el("h2");
  header.append(count, el("span", "small muted", `Basis: ${projectBasis === "scoped_rows" ? "scoped_rows · complete fixture page" : "unavailable · page rows only, no scope total"}`));
  const empty = emptyState("No projects match these filters", "Clear the filters to return to the full pinned fixture page.", button("View all projects", reset));
  const section = el("section", "contract-projects");
  section.append(header, grid, empty);
  fragment.append(toolbar, section);
  update();
  return fragment;

  function reset() {
    projectFilters = { query: "", status: "all", priority: "all" };
    search.value = "";
    toolbar.querySelectorAll("select").forEach((select) => { select.value = "all"; });
    update();
    search.focus();
  }

  function update() {
    visible = filterProjects(snapshot.projects, projectFilters);
    count.textContent = `${visible.length} of ${snapshot.projects.length} projects in this fixture page`;
    grid.replaceChildren(...visible.map((project, index) => projectCard(project, index)));
    grid.hidden = visible.length === 0;
    empty.hidden = visible.length > 0;
    announcement.textContent = `${visible.length} projects in the pinned portal.v1 fixture match the filters.`;
  }

  function projectCard(project, index) {
    const summary = projectSummary(snapshot, project.id);
    const card = el("article", "panel project-card");
    const top = el("div", "row-heading");
    top.append(el("span", `project-icon project-color-${index % 3}`, String(index + 1).padStart(2, "0")), badge(project.status));
    if (project.priority) top.append(badge(project.priority, PRIORITY));
    card.append(top, el("p", "record-id", project.code ?? project.id), el("h2", "", project.name), el("p", "project-description", known(project.summary, "Objective not included in this read contract.")));
    const details = el("dl", "metadata");
    addDefinition(details, "Phase", contract ? "Not included in the portal.v1 project document" : known(project.phase));
    addDefinition(details, "Owner", known(project.owner));
    if (project.targetDate !== undefined) {
      addDefinition(details, "Target date", project.targetDate ? dateLabel(project.targetDate, true) : "No target date recorded");
    }
    card.append(details, progress(summary.completion, `${summary.done} of ${summary.total} completed tasks`));
    if (contract) card.append(el("p", "small muted project-basis", `${summary.total} work items · ${summary.done} completed · ${summary.blocked} blocked · basis ${snapshot.meta.countBasis.tasks}`));
    const workItems = snapshot.tasks.filter((task) => task.projectId === project.id);
    card.append(el("h3", "small-heading", `Work items · ${workItems.length}`));
    if (workItems.length) {
      const list = el("ul", "detail-list");
      for (const task of workItems) {
        const row = el("li");
        row.append(taskButton(task), badge(task.status));
        list.append(row);
      }
      card.append(list);
    } else card.append(el("p", "muted", "No work items included for this project in this source."));
    const stats = el("div", "project-stats");
    if (contract) stats.append(el("span", "", `${summary.total} work items in scope`), el("span", "", `${summary.blocked} blocked`));
    else stats.append(el("span", "", `${summary.pendingDecisions} pending decisions ${copy("", "included")}`), el("span", "", `${summary.blocked} blocked tasks ${copy("", "included")}`));
    const footer = el("div", "card-footer");
    if (contract) footer.append(button("View project details", () => showProject(project.id)), link("View work items →", `#tasks?project=${encodeURIComponent(project.id)}`));
    else footer.append(link("View tasks →", `#tasks?project=${encodeURIComponent(project.id)}`), el("span", "small muted", "Sample data"));
    const updated = el("p", "small muted", copy("Sample updated: ", "Recorded update: "));
    updated.append(dateLabel(project.updatedAt));
    card.append(stats, updated, footer);
    return card;
  }
}

function showProject(id) {
  const project = snapshot.projects.find((item) => item.id === id);
  if (!project) return;
  const summary = projectSummary(snapshot, project.id);
  const workItems = snapshot.tasks.filter((task) => task.projectId === project.id);
  const body = document.querySelector("#project-detail");
  const title = el("h2", "", project.name);
  title.id = "project-dialog-title";
  title.tabIndex = -1;
  const badges = el("div", "detail-badges");
  badges.append(badge(project.status), badge(project.priority, PRIORITY));
  body.replaceChildren(el("p", "record-id", project.code ?? project.id), title, badges);
  body.append(el("p", "detail-description", known(project.summary, "Objective not included in this read contract.")));
  const metadata = el("dl", "metadata detail-metadata");
  addDefinition(metadata, "Owner", known(project.owner));
  addDefinition(metadata, "Target date", project.targetDate ? dateLabel(project.targetDate, true) : "No target date recorded");
  addDefinition(metadata, "Phase", "Not included in the portal.v1 project document");
  addDefinition(metadata, "Progress basis", snapshot.meta.countBasis.tasks === "scoped_rows"
    ? "scoped_rows · complete fixture page"
    : "unavailable · page rows only, no scope total");
  addDefinition(metadata, "Last recorded update", dateLabel(project.updatedAt));
  body.append(metadata, progress(summary.completion, `${summary.done} of ${summary.total} completed tasks`), el("p", "small muted project-basis", `${summary.total} work items · ${summary.done} completed · ${summary.blocked} blocked`));
  body.append(el("h3", "small-heading", `Work items included (${workItems.length})`));
  if (workItems.length) {
    const list = el("ul", "detail-list");
    workItems.forEach((task) => {
      const row = el("li");
      row.append(taskButton(task), badge(task.status));
      list.append(row);
    });
    body.append(list);
  } else body.append(el("p", "muted", "No work items for this project are included in the fixture. This does not prove the project has none."));
  body.append(el("p", "small muted", "Health, planned progress and portfolio detail are not part of the portal.v1 project document, so they stay unavailable rather than inferred."));
  const related = link("View work items for this project →", `#tasks?project=${encodeURIComponent(project.id)}`);
  related.addEventListener("click", () => document.querySelector("#project-dialog").close());
  body.append(related);
  if (!document.querySelector("#project-dialog").open) {
    projectDialogReturnFocus = document.activeElement;
    document.querySelector("#project-dialog").showModal();
  }
  title.focus();
}

function selectField(labelText, id, options, value, onChange) {
  const wrapper = el("div", "filter-field");
  const label = el("label", "", labelText);
  label.htmlFor = id;
  const select = el("select");
  select.id = id;
  for (const [optionValue, text] of options) {
    const option = el("option", "", text);
    option.value = optionValue;
    select.append(option);
  }
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));
  wrapper.append(label, select);
  return wrapper;
}

function projectOptions() {
  return [["all", "All projects"], ...snapshot.projects.map((project) => [project.id, project.name])];
}

function tasksView() {
  if (isContractSample()) return contractWorkItemsView();
  const fragment = document.createDocumentFragment();
  const toolbar = el("div", "filter-panel");
  const workTypes = [...new Set(snapshot.tasks.map((task) => task.workType).filter(Boolean))].sort();
  const searchField = el("div", "filter-field search-field");
  const label = el("label", "", "Search tasks");
  label.htmlFor = "task-search";
  const search = el("input");
  search.type = "search";
  search.id = "task-search";
  search.placeholder = "Title, ID, owner or project…";
  search.value = taskFilters.query;
  search.maxLength = 250;
  search.autocomplete = "off";
  search.addEventListener("input", () => { taskFilters.query = search.value; update(); });
  searchField.append(label, search);
  toolbar.append(searchField,
    selectField("Project", "task-project", projectOptions(), taskFilters.projectId, (value) => { taskFilters.projectId = value; syncProjectScope(value); update(); }),
    selectField("Status", "task-status", [["all", "All statuses"], ...[...new Set(snapshot.tasks.map((task) => task.status))].map((key) => [key, STATUS[key].label])], taskFilters.status, (value) => { taskFilters.status = value; update(); }),
    selectField("Priority", "task-priority", [["all", "All priorities"], ...Object.entries(PRIORITY).map(([key, value]) => [key, value.label])], taskFilters.priority, (value) => { taskFilters.priority = value; update(); }),
    ...(workTypes.length ? [selectField("Work type", "task-type", [["all", "All work types"], ...workTypes.map((key) => [key, workTypeLabel(key)])], taskFilters.workType, (value) => { taskFilters.workType = value; update(); })] : []),
    button("Clear filters", reset, "button button-quiet filter-reset"));
  const results = el("section", "panel tasks-panel");
  const resultHeader = el("div", "result-header");
  const count = el("h2");
  resultHeader.append(count, el("span", "small muted", "Order: priority and latest update"));
  const list = el("ul", "task-list");
  const empty = emptyState("No tasks match these filters", "Try another search or reset the local-source filters.", button("Clear filters", reset));
  results.append(resultHeader, list, empty);
  function reset() {
    taskFilters = clearTaskFilters(taskFilters);
    resetFilterControls(toolbar, search, taskFilters.projectId);
    update();
    search.focus();
  }

  function update() {
    const tasks = filterTasks(snapshot, taskFilters);
    count.textContent = `${tasks.length} of ${snapshot.tasks.length} ${copy("sample tasks", "tasks included in the snapshot")}`;
    list.replaceChildren(...tasks.map(taskRow));
    list.hidden = tasks.length === 0;
    empty.hidden = tasks.length > 0;
    announcement.textContent = `${tasks.length} ${copy("sample tasks", "tasks from the snapshot")} match the filters.`;
  }
  update();
  fragment.append(toolbar, results);
  return fragment;
}

function taskRow(task) {
  const row = el("li", "task-row");
  const title = el("div", "task-row-title");
  title.append(el("span", "record-id", task.code ?? task.id), taskButton(task), el("p", "muted", taskPlacement(snapshot, task, { contractSample: isContractSample() })));
  const state = el("div", "task-row-state");
  state.append(badge(task.status), badge(task.priority, PRIORITY));
  if (task.workType) state.append(el("span", "badge badge-neutral", workTypeLabel(task.workType)));
  const owner = el("div", "task-row-owner");
  owner.append(el("span", "field-label", "Owner"), el("span", "", known(task.owner)));
  const due = el("div", "task-row-due");
  due.append(el("span", "field-label", copy("Target date · sample", "Recorded target date")), dateLabel(task.dueAt, true));
  row.append(title, state, owner, due);
  return row;
}

function contractWorkItemsView() {
  const fragment = document.createDocumentFragment();
  fragment.append(note(`portal.v1 work items fixture · ${provenanceInfo().values}. The contract is provisional (pinned ${snapshot.meta.contract.commit.slice(0, 7)}): DATA is not accepted and real reads stay blocked until SVC-03. No My tasks or My team scope is available from a fixture; those views require server-authorized scope.`, "amber"));

  const statusOrder = ["all", ...[...new Set(snapshot.tasks.map((task) => task.status))]];
  const tabs = el("div", "status-tabs");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "Filter work items by status");
  const tabButtons = new Map();
  for (const status of statusOrder) {
    const label = status === "all" ? "All" : (STATUS[status]?.label ?? status);
    const total = status === "all" ? snapshot.tasks.length : snapshot.tasks.filter((task) => task.status === status).length;
    const tab = button(`${label} · ${total}`, () => { taskFilters.status = status; workItemsVisible = 5; update(); }, "status-tab");
    tab.dataset.status = status;
    tabButtons.set(status, tab);
    tabs.append(tab);
  }

  const workTypes = [...new Set(snapshot.tasks.map((task) => task.workType).filter(Boolean))].sort();
  const toolbar = el("div", "filter-panel work-items-toolbar");
  const searchField = el("div", "filter-field search-field");
  const label = el("label", "", "Search work items");
  label.htmlFor = "work-item-search";
  const search = el("input");
  search.type = "search";
  search.id = "work-item-search";
  search.placeholder = "Title, ID, owner, project or type…";
  search.value = taskFilters.query;
  search.maxLength = 250;
  search.autocomplete = "off";
  search.addEventListener("input", () => { taskFilters.query = search.value; workItemsVisible = 5; update(); });
  searchField.append(label, search);
  toolbar.append(
    searchField,
    selectField("Project", "work-item-project", projectOptions(), taskFilters.projectId, (value) => { taskFilters.projectId = value; syncProjectScope(value); workItemsVisible = 5; update(); }),
    selectField("Priority", "work-item-priority", [["all", "All priorities"], ...Object.entries(PRIORITY).map(([key, value]) => [key, value.label])], taskFilters.priority, (value) => { taskFilters.priority = value; workItemsVisible = 5; update(); }),
    ...(workTypes.length ? [selectField("Work type", "work-item-type", [["all", "All work types"], ...workTypes.map((key) => [key, workTypeLabel(key)])], taskFilters.workType, (value) => { taskFilters.workType = value; workItemsVisible = 5; update(); })] : []),
    button("Clear filters", reset, "button button-quiet filter-reset"),
  );

  const results = el("section", "panel tasks-panel");
  const resultHeader = el("div", "result-header work-items-header");
  const count = el("h2");
  const context = el("p", "project-context small muted");
  resultHeader.append(count, context);
  const scroll = el("div", "table-scroll");
  const table = el("table", "work-items-table");
  const caption = el("caption", "sr-only", "Work items included in the pinned portal.v1 fixture");
  const thead = el("thead");
  const headRow = el("tr");
  for (const column of ["Work item", "Project", "Status", "Priority", "Owner", "Target", "Updated"]) {
    const cell = el("th", "", column);
    cell.scope = "col";
    headRow.append(cell);
  }
  thead.append(headRow);
  const tbody = el("tbody");
  table.append(caption, thead, tbody);
  scroll.append(table);
  const empty = emptyState("No work items match these filters", "Clear the filters to return to the full pinned fixture page.", button("Clear filters", reset));
  const footer = el("div", "table-footer");
  const shown = el("p", "small muted");
  const more = button("Show 5 more", () => { workItemsVisible += 5; update(); }, "button button-secondary");
  const end = el("p", "small muted", "End of this fixture page.");
  footer.append(shown, more, end);
  results.append(resultHeader, scroll, footer, empty);
  fragment.append(tabs, toolbar, results);
  update();
  return fragment;

  function reset() {
    taskFilters = clearTaskFilters(taskFilters);
    workItemsVisible = 5;
    resetFilterControls(toolbar, search, taskFilters.projectId);
    update();
    search.focus();
  }

  function update() {
    const tasks = filterTasks(snapshot, taskFilters);
    const page = pageWorkItems(tasks, workItemsVisible);
    count.textContent = snapshot.meta.countBasis.tasks === "scoped_rows"
      ? `${tasks.length} of ${snapshot.tasks.length} work items · ${snapshot.meta.counts.tasks} in the fixture`
      : `${tasks.length} of ${snapshot.tasks.length} work items · total unavailable · basis unavailable`;
    context.textContent = taskFilters.projectId === "all"
      ? "All projects in this fixture"
      : `Project filter: ${projectName(taskFilters.projectId)} · context preserved`;
    for (const [status, tab] of tabButtons) tab.setAttribute("aria-pressed", String(taskFilters.status === status));
    tbody.replaceChildren(...page.rows.map(workItemRow));
    scroll.hidden = tasks.length === 0;
    empty.hidden = tasks.length > 0;
    footer.hidden = tasks.length === 0;
    shown.textContent = `${page.rows.length} of ${tasks.length} shown · page size 5`;
    more.hidden = page.remaining === 0;
    end.hidden = page.remaining > 0;
    announcement.textContent = `${tasks.length} work items in the pinned portal.v1 fixture match the filters. ${page.rows.length} shown.`;
  }
}

function workItemRow(task) {
  const row = el("tr");
  const title = el("th");
  title.scope = "row";
  title.append(el("span", "record-id", task.code ?? task.id), taskButton(task), el("span", "small muted work-type", task.workType ? workTypeLabel(task.workType) : "Work type unknown"));
  const project = el("td", "", taskPlacement(snapshot, task, { contractSample: true }));
  const status = el("td");
  status.append(badge(task.status));
  const priority = el("td");
  priority.append(badge(task.priority, PRIORITY));
  const owner = el("td", "", ownerText(task.owner));
  const target = el("td");
  if (task.dueAt) {
    target.append(dateLabel(task.dueAt));
    if (isOverdue(task.dueAt)) target.append(document.createTextNode(" "), el("span", "badge badge-red", "Overdue"));
  } else target.append(el("span", "muted", "No target date"));
  const updated = el("td");
  updated.append(dateLabel(task.updatedAt));
  row.append(title, project, status, priority, owner, target, updated);
  return row;
}

function agentsView() {
  const fragment = document.createDocumentFragment();
  fragment.append(note(copy("Sample assignments. No live telemetry, executions or heartbeats; this view does not control agents.", "Only declared status and assignment counts from the snapshot. Observed health: unknown. Global registry: unknown. No telemetry or agent control.")));
  const grid = el("div", "agent-cards");
  snapshot.agents.forEach((agent, index) => {
    const card = el("article", "panel agent-card");
    const top = el("div", "row-heading");
    top.append(el("span", `agent-avatar project-color-${index % 3}`, "AI"), badge(agent.state));
    card.append(top, el("p", "record-id", agent.code ?? agent.id), el("h2", "", agent.name), el("p", "agent-role", known(agent.role, "Role not exported")), el("p", "muted", known(agent.scope, "Observed health: unknown. Declared status does not prove execution or availability.")));
    const tasks = snapshot.tasks.filter((task) => task.agentId === agent.id && task.status !== "done");
    card.append(el("h3", "small-heading", copy(`${tasks.length} open tasks · sample`, `${agent.assignmentCount} recorded active assignments`)));
    const list = el("ul", "agent-tasks");
    tasks.forEach((task) => {
      const row = el("li");
      row.append(taskButton(task), badge(task.status));
      list.append(row);
    });
    if (!tasks.length) list.append(el("li", "muted", copy("No open tasks in the sample workspace.", "Individual assignment links were not exported.")));
    const footer = el("p", "small muted agent-update", copy("Sample updated: ", "Recorded update: "));
    footer.append(dateLabel(agent.updatedAt));
    card.append(list, footer);
    grid.append(card);
  });
  fragment.append(snapshot.agents.length ? grid : emptyState("No agents included", "The scope contains no exported agent profiles. Observed health remains unknown."));
  return fragment;
}

function approvalsView() {
  if (collectionUnavailable(snapshot, "approvals")) {
    return emptyState("Approvals not included", "The pinned portal.v1 fixture carries projects and tasks only, so requests and blockers are unavailable rather than zero. This is not evidence that none exist.");
  }
  const fragment = document.createDocumentFragment();
  fragment.append(note(copy("Read only. Approvals and blockers are examples. This portal has no admission, approval or rejection controls.", "Read-only exported records. The requester is not treated as the approver. This portal has no admission, approval or rejection controls."), "amber"));
  const grid = el("div", "decision-list");
  snapshot.approvals.forEach((record) => {
    const card = el("article", `panel decision-card decision-${record.type}`);
    const heading = el("div", "row-heading");
    const label = el("span", "eyebrow", `${record.id} · ${record.type === "blocker" ? "BLOCKER" : "HUMAN REVIEW"}`);
    heading.append(label, badge(record.status));
    card.append(heading, el("h2", "", record.title), el("p", "muted", known(record.reason, "Decision reason and content were not exported.")));
    const details = el("dl", "metadata decision-metadata");
    addDefinition(details, record.ownerKind ?? "Owner", known(record.owner));
    addDefinition(details, "Project", projectName(record.projectId));
    const task = snapshot.tasks.find((item) => item.id === record.taskId);
    if (task) addDefinition(details, "Related task", taskButton(task));
    else if (record.taskId) addDefinition(details, "Related task", `Not included (${record.taskId})`);
    else addDefinition(details, "Related task", "Not specified in the snapshot");
    if (record.subjectId) addDefinition(details, `Object: ${record.subjectType}`, record.subjectId);
    const next = el("div", "next-step");
    next.append(el("span", "field-label", copy("Next step described in the sample", "Next step")), el("p", "", known(record.nextStep, "Not exported. Review requires the authorized human process.")));
    const updated = el("p", "small muted", copy("Sample updated: ", record.type === "approval" ? "Request recorded: " : "Recorded update: "));
    updated.append(dateLabel(record.updatedAt));
    card.append(details, next, updated);
    grid.append(card);
  });
  fragment.append(snapshot.approvals.length ? grid : emptyState("No requests or blockers included", "There are no records from these collections in the exported scope."));
  return fragment;
}

function communicationsView() {
  const fragment = document.createDocumentFragment();
  const toolbar = el("div", "simple-toolbar");
  const list = el("div", "communication-list");
  const result = el("p", "small muted");
  toolbar.append(selectField("Project", "communication-project", projectOptions(), "all", update), result);
  function update(projectId = "all") {
    const records = snapshot.communications.filter((item) => projectId === "all" || item.projectId === projectId);
    result.textContent = `${records.length} ${copy("sample notes", "included communications")}`;
    list.replaceChildren(...records.map((record) => {
      const card = el("article", "panel communication-card");
      const heading = el("div", "row-heading");
      heading.append(el("span", "eyebrow", record.channel), dateLabel(record.createdAt));
      card.append(heading, el("h2", "", record.subject), el("p", "message-body", known(record.body, "Content not exported. Only metadata for this communication is available.")));
      const footer = el("div", "message-footer");
      footer.append(el("span", "", known(record.author, "Sender not exported")), el("span", "", projectName(record.projectId)), el("span", "record-id", record.id));
      card.append(footer);
      return card;
    }));
    if (!records.length) list.append(emptyState("No communications for this project", "The local source contains no communications matching this filter."));
    announcement.textContent = `${records.length} ${copy("sample communications", "communications from the snapshot")} match the filter.`;
  }
  update();
  fragment.append(toolbar, list);
  return fragment;
}

function changeList(records, compact = false) {
  const list = el("ol", compact ? "timeline timeline-compact" : "timeline");
  [...records].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).forEach((record) => {
    const item = el("li", "timeline-item");
    const dot = el("span", `timeline-dot timeline-${record.kind}`);
    dot.setAttribute("aria-hidden", "true");
    const body = el("div", "timeline-body");
    body.append(dateLabel(record.occurredAt), el("p", "timeline-summary", record.summary));
    if (!compact) {
      body.append(el("p", "muted", `${known(record.actor, "Actor not exported")} · ${projectName(record.projectId)}`));
      const task = snapshot.tasks.find((item) => item.id === record.taskId);
      if (task) body.append(taskButton(task));
      if (record.sourceTable) body.append(el("p", "small muted", `Table: ${record.sourceTable} · Object: ${record.objectType} · ${record.objectId ?? "ID not exported"}`));
      body.append(el("span", "record-id timeline-id", record.id));
    }
    item.append(dot, body);
    list.append(item);
  });
  return list;
}

function changesView() {
  const fragment = document.createDocumentFragment();
  const toolbar = el("div", "simple-toolbar");
  const body = panel(copy("Sample changes", "Changes included in the snapshot"), "Absolute dates · Europe/London timezone");
  const recordsContainer = el("div");
  const count = el("p", "small muted");
  const filters = { projectId: "all", kind: "all" };
  toolbar.append(selectField("Project", "change-project", projectOptions(), "all", (value) => { filters.projectId = value; update(); }),
    selectField("Change type", "change-kind", [["all", "All types"], ["task", "Task"], ["review", "Review"], ["blocker", "Blocker"], ["record", "Other record"]], "all", (value) => { filters.kind = value; update(); }), count);
  function update() {
    const records = snapshot.changes.filter((item) => (filters.projectId === "all" || item.projectId === filters.projectId) && (filters.kind === "all" || item.kind === filters.kind));
    count.textContent = `${records.length} ${copy("sample changes", "included changes")}`;
    recordsContainer.replaceChildren(records.length ? changeList(records) : emptyState("No changes match these filters", "Choose another project or change type."));
    announcement.textContent = `${records.length} ${copy("sample changes", "changes from the snapshot")} match the filters.`;
  }
  update();
  body.append(recordsContainer);
  fragment.append(toolbar, body);
  return fragment;
}

function settingsView() {
  const fragment = document.createDocumentFragment();
  fragment.append(note("Presentation and local source only. This page shows no credentials, connection strings or server configuration, and it changes nothing outside this browser."));
  const grid = el("div", "settings-grid");

  const appearance = panel("Appearance", "Non-sensitive preference, stored in this browser");
  const appearanceBody = el("div", "settings-body");
  const options = el("div", "theme-options");
  const currentTheme = () => window.SAMTheme?.current?.() ?? (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const syncTheme = () => options.querySelectorAll("[data-theme-option]").forEach((item) => item.setAttribute("aria-pressed", String(item.dataset.themeOption === currentTheme())));
  for (const [value, text] of [["light", "Light"], ["dark", "Dark"]]) {
    const option = button(text, () => { window.SAMTheme?.set?.(value); syncTheme(); }, "button button-secondary theme-option");
    option.dataset.themeOption = value;
    options.append(option);
  }
  syncTheme();
  appearanceBody.append(options, el("p", "small muted settings-hint", "Same switch as the top bar. Presentation behaviour only; no account, credential or personal data is stored."));
  appearance.append(appearanceBody);

  const source = panel("Data source", "Declared source behind every view");
  const sourceBody = el("div", "settings-body");
  const sourceList = el("dl", "metadata");
  const info = provenanceInfo();
  addDefinition(sourceList, "Mode", info
    ? `portal.v1 pinned ${snapshot.meta.contract.commit.slice(0, 7)} · ${info.badge} · provisional`
    : copy("Sample fixture", "Local snapshot selected by the operator"));
  if (info) addDefinition(sourceList, "Provenance", info.values);
  addDefinition(sourceList, "Records in scope", `${snapshot.projects.length} projects · ${snapshot.tasks.length} tasks · ${collectionUnavailable(snapshot, "approvals") ? "decisions not included" : `${snapshot.approvals.length} decisions`}`);
  addDefinition(sourceList, "Writes", "Disabled. This preview never changes the OMS.");
  sourceBody.append(sourceList, link("Change the local source in the workspace →", "#overview"));
  source.append(sourceBody);

  const knowledge = panel("Knowledge", "External documentation stays in Notion");
  const knowledgeBody = el("div", "settings-body");
  const notion = link("Open the SAM Knowledge Library in Notion ↗", "https://app.notion.com/p/41ed2390f50881a7bc52f55967d80d29");
  notion.target = "_blank";
  notion.rel = "noopener noreferrer";
  notion.append(el("span", "sr-only", " (opens in a new tab)"));
  knowledgeBody.append(notion, el("p", "small muted settings-hint", "No new document store or search service. This portal does not copy, index or search Notion content."));
  knowledge.append(knowledgeBody);

  const pending = panel("Pending in V1", "No route, data or control in this preview");
  const pendingBody = el("div", "settings-body");
  const pendingList = el("ul", "pending-list");
  for (const name of ["Calendar", "Skills library", "Governance", "Configuration"]) {
    const row = el("li");
    row.append(el("span", "", name), el("span", "badge badge-neutral", "Pending"));
    pendingList.append(row);
  }
  pendingBody.append(pendingList, el("p", "small muted settings-hint", "These modules are listed for scope clarity only. None of them is wired to data or actions."));
  pending.append(pendingBody);

  grid.append(appearance, source, knowledge, pending);
  fragment.append(grid);
  return fragment;
}

function addDefinition(list, term, value) {
  const wrapper = el("div");
  const description = el("dd");
  if (typeof value === "string") description.textContent = value;
  else description.append(value);
  wrapper.append(el("dt", "", term), description);
  list.append(wrapper);
}

function showTask(id) {
  const detail = taskDetail(snapshot, id);
  if (!detail) return;
  const { task, project, agent, dependencies, decisions } = detail;
  const body = document.querySelector("#task-detail");
  const title = el("h2", "", task.title);
  title.id = "task-dialog-title";
  title.tabIndex = -1;
  const badges = el("div", "detail-badges");
  badges.append(badge(task.status), badge(task.priority, PRIORITY));
  if (task.workType) badges.append(el("span", "badge badge-neutral", workTypeLabel(task.workType)));
  else if (isContractSample()) badges.append(el("span", "badge badge-neutral", "Work type unknown"));
  document.querySelector("#detail-source-label").textContent = detailSourceLabel();
  body.replaceChildren(el("p", "record-id", task.id), title, badges, el("p", "detail-description", known(task.description, isContractSample() ? "Description is not part of the portal.v1 task document." : "Description not exported in this read contract.")));
  const metadata = el("dl", "metadata detail-metadata");
  addDefinition(metadata, "Project", project?.name ?? taskPlacement(snapshot, task, { contractSample: isContractSample() }));
  addDefinition(metadata, "Owner", known(task.owner));
  addDefinition(metadata, copy("Sample agent", "Assigned agent"), agent?.name ?? copy("No assigned agent", "Assignment link not exported"));
  const targetValue = el("span");
  targetValue.append(dateLabel(task.dueAt, !isContractSample()));
  if (isContractSample() && isOverdue(task.dueAt)) targetValue.append(document.createTextNode(" "), el("span", "badge badge-red", "Overdue"));
  addDefinition(metadata, copy("Sample target date", "Recorded target date"), targetValue);
  addDefinition(metadata, copy("Latest sample update", "Latest recorded update"), dateLabel(task.updatedAt));
  if (isContractSample()) {
    addDefinition(metadata, "Work type", task.workType ?? "Work type unknown");
    addDefinition(metadata, "Assignment", "Not part of the portal.v1 task document — unknown, not unassigned");
    addDefinition(metadata, "Phase", "Not part of the portal.v1 task document — unknown");
  }
  body.append(metadata);
  body.append(el("h3", "small-heading", "Dependencies"));
  if (dependencies?.length) {
    const list = el("ul", "detail-list");
    dependencies.forEach((dependency) => {
      const row = el("li");
      row.append(taskButton(dependency), badge(dependency.status));
      list.append(row);
    });
    body.append(list);
  } else body.append(el("p", "muted", dependencies === null
    ? (isContractSample() ? "Dependencies are not part of the portal.v1 task document; absence is unknown, not none." : "Dependencies were not exported; their absence does not mean none exist.")
    : "No dependencies recorded in the sample workspace."));
  body.append(el("h3", "small-heading", "Human review and blockers"));
  if (decisions.length) {
    const list = el("ul", "detail-list");
    decisions.forEach((decision) => {
      const row = el("li");
      row.append(el("span", "", decision.title), badge(decision.status));
      list.append(row);
    });
    body.append(list);
  } else body.append(el("p", "muted", isContractSample()
    ? "Reviews and blockers are not part of the portal.v1 task document; none are shown."
    : copy("No related decisions in this sample.", "No related blockers included. Per-task approval links are not exported.")));
  body.append(el("h3", "small-heading", copy("Sample references", "References")));
  if (task.evidence?.length) {
    const list = el("ul", "evidence-list");
    task.evidence.forEach((evidence) => {
      const row = el("li");
      const url = safeHttpUrl(evidence.url);
      if (url) {
        const anchor = link(evidence.label, url);
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.append(el("span", "sr-only", " (opens in a new tab)"));
        row.append(anchor);
      } else row.append(el("span", "muted", evidence.label));
      list.append(row);
    });
    body.append(list);
  } else body.append(el("p", "muted", isContractSample()
    ? "Evidence is not part of the portal.v1 task document; absence is unknown, not none."
    : copy("No references in the fixture. No real evidence has been accessed.", "Evidence not exported. No external document has been accessed.")));
  if (!dialog.open) {
    returnFocus = document.activeElement;
    dialog.showModal();
  }
  title.focus();
  dialog.scrollTop = 0;
}

function render({ focus = false } = {}) {
  if (!snapshot) return;
  const [requestedView, query = ""] = location.hash.slice(1).split("?");
  const view = Object.hasOwn(VIEWS, requestedView) ? requestedView : "overview";
  const changedView = currentView !== undefined && currentView !== view;
  if (view === "tasks") {
    const projectId = new URLSearchParams(query).get("project");
    if (projectId && snapshot.projects.some((project) => project.id === projectId)) {
      taskFilters = { query: "", status: "all", projectId, priority: "all", workType: "all" };
    } else if (changedView || query) taskFilters = { query: "", status: "all", projectId: "all", priority: "all", workType: "all" };
    workItemsVisible = 5;
  }
  currentView = view;
  const definition = VIEWS[view];
  document.querySelector("#view-title").textContent = definition.title;
  document.querySelector("#view-kicker").textContent = definition.kicker;
  document.querySelector("#view-description").textContent = isSnapshot() ? snapshotDescriptions[view] : definition.description;
  document.title = `${view === "overview" ? "Overview" : definition.title} · SAM OMS · ${isContractSample() ? provenanceInfo().badge : copy("Sample data", "Local snapshot")}`;
  document.querySelectorAll("#navigation a").forEach((item) => {
    if (item.dataset.view === view) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  const views = { overview, projects: projectsView, tasks: tasksView, agents: agentsView, approvals: approvalsView, communications: communicationsView, changes: changesView, settings: settingsView };
  content.replaceChildren(views[view]());
  content.setAttribute("aria-busy", "false");
  announcement.textContent = `${view === "overview" ? "Overview" : definition.title}. ${isContractSample() ? provenanceInfo().values : copy("Sample data", "Local snapshot, not live")}, read only.`;
  if (focus) document.querySelector("#main").focus({ preventScroll: false });
}

function updateSource() {
  const captured = isSnapshot();
  const contract = isContractSample();
  const info = provenanceInfo();
  const declared = snapshot?.meta?.provenance;
  const shortCommit = contract ? snapshot.meta.contract.commit.slice(0, 7) : null;
  document.querySelector("#preview-badge").textContent = contract
    ? `◈ Preview · ${info.synthetic ? "synthetic fixture" : `declared ${declared.mode}`}`
    : captured ? "◈ Preview · local snapshot" : "◈ Preview · sample data";
  document.querySelector("#preview-source-note").textContent = contract
    ? `${info.synthetic ? "Synthetic" : "Declared"} portal.v1 fixture: ${info.values}. Pinned at ${shortCommit}; the DATA contract is provisional and this is not live information.`
    : captured ? "Local snapshot selected by the operator. This is not live information." : "Local fixture. This does not represent the current OMS state.";
  document.querySelector("#source-label").textContent = contract
    ? `Source: ${declared.source} · ${shortCommit}`
    : captured ? "Declared source: PostgreSQL OMS · local file" : "Source: local fixture";
  document.querySelector("#data-mode-badge").textContent = contract ? info.dataMode : captured ? "Snapshot · read only" : "Sample data";
  document.querySelector("#scenario-time").textContent = `${captured ? "Captured" : "Scenario date"}: ${formatDate(snapshot.meta.generatedAt)} · London`;
  document.querySelector("#footer-source").textContent = contract
    ? `${declared.source} · no OMS connection`
    : captured ? "Local snapshot · no live OMS connection" : "Sample view · no OMS connection";
  document.querySelector("#detail-source-label").textContent = detailSourceLabel();
  document.querySelector("#project-detail-source-label").textContent = contract ? `PROJECT · ${info.detail}` : "PROJECT · PORTAL.V1 FIXTURE";
  document.querySelector("#use-mock").hidden = !(captured || contract);
  const provenance = document.querySelector("#snapshot-provenance");
  provenance.replaceChildren();
  provenance.hidden = !(captured || contract);
  if (contract) {
    provenance.append(el("strong", "", `${info.badge} · ${declared.source}`));
    provenance.append(el("p", "", `Declared by the fixture contract: ${info.values} · read_only ${declared.readOnly}.`));
    provenance.append(el("p", "", info.observation));
    provenance.append(el("p", "", `Scope: ${declared.scopeLabel}.`));
    provenance.append(el("p", "", `Pinned commit ${snapshot.meta.contract.commit}, declared from ${snapshot.meta.contract.branch}. The schema contract is ${snapshot.meta.contract.schema}; the branch is not followed and no newer revision is read.`));
    provenance.append(el("p", "", `Projects: ${snapshot.meta.counts.projects ?? "total unavailable"} · work items: ${snapshot.meta.counts.tasks ?? "total unavailable"}. Every identifier is synthetic; no record was read from the OMS.`));
    provenance.append(el("p", "", "DATA is not accepted and SVC-03 is pending, so real reads stay disabled. Fields the fixture omits are shown as not included rather than assumed."));
  }
  if (captured) {
    provenance.append(el("strong", "", snapshot.meta.scope.label));
    provenance.append(el("p", "", "Provenance is declared by the file; validation does not certify origin, authorization or freshness. No production release has been accepted."));
    const partial = Object.entries(snapshot.meta.overview.truncated).filter(([, value]) => value).map(([name]) => name);
    if (partial.length) provenance.append(el("p", "", `Partial collections: ${partial.join(", ")}.`));
  }
}

async function load() {
  const sequence = ++importSequence;
  content.setAttribute("aria-busy", "true");
  try {
    const result = await adapter.request({ method: "GET", resource: "snapshot" });
    if (sequence !== importSequence) return;
    snapshot = result;
    taskFilters = { query: "", status: "all", projectId: "all", priority: "all", workType: "all" };
    updateSource();
    document.querySelector("#import-status").textContent = "";
    render();
  } catch {
    if (sequence !== importSequence) return;
    snapshot = undefined;
    document.querySelector("#scenario-time").textContent = "Local fixture unavailable · no OMS connection";
    const error = emptyState("Could not load this local source", "Open this folder through the local preview server. OMS has not been contacted.", button("Retry local load", load));
    content.replaceChildren(error);
    content.setAttribute("aria-busy", "false");
    announcement.textContent = "Could not load the local fixture. No OMS data is available.";
  }
}

document.querySelector("#snapshot-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const sequence = ++importSequence;
  const status = document.querySelector("#import-status");
  status.textContent = "Validating the local file; nothing is uploaded to a server…";
  try {
    const result = await readSnapshotFile(file);
    if (sequence !== importSequence) return;
    if (dialog.open) dialog.close();
    snapshot = result;
    taskFilters = { query: "", status: "all", projectId: "all", priority: "all", workType: "all" };
    updateSource();
    render();
    status.textContent = "Local snapshot loaded. Its structure is valid; this does not establish live access or permissions.";
  } catch {
    if (sequence === importSequence) status.textContent = "File rejected: unsupported structure, scope or size. The previous source is preserved.";
  } finally { event.target.value = ""; }
});
document.querySelector("#use-contract").addEventListener("click", () => {
  if (isContractSample()) return;
  if (dialog.open) dialog.close();
  adapter = contractAdapter;
  load();
});
document.querySelector("#use-mock").addEventListener("click", () => {
  if (dialog.open) dialog.close();
  if (document.querySelector("#project-dialog").open) document.querySelector("#project-dialog").close();
  adapter = localAdapter;
  load();
});
document.querySelector("#close-project-dialog").addEventListener("click", () => document.querySelector("#project-dialog").close());
document.querySelector("#close-project-dialog-bottom").addEventListener("click", () => document.querySelector("#project-dialog").close());
document.querySelector("#project-dialog").addEventListener("close", () => { if (projectDialogReturnFocus?.isConnected) projectDialogReturnFocus.focus(); });
document.querySelector("#close-dialog").addEventListener("click", () => dialog.close());
document.querySelector("#close-dialog-bottom").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => { if (returnFocus?.isConnected) returnFocus.focus(); });
window.addEventListener("hashchange", () => { if (dialog.open) dialog.close(); render({ focus: true }); });
document.addEventListener("sam:themechange", (event) => {
  document.querySelectorAll("[data-theme-option]").forEach((item) => {
    item.setAttribute("aria-pressed", String(item.dataset.themeOption === event.detail?.theme));
  });
});
load();
