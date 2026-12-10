// In-process emulation of `oms.portal_i1_read` for development and isolated tests.
//
// Same arguments, same scope filter, same id-ascending keyset page and the same
// jsonb result shape as the delivered SQL function. This is a test double, not a
// substitute for the isolated PostgreSQL run recorded in the checkpoint.
//
// Production binds a real query callback (PostgreSQL reader role) instead of
// this transport. Nothing here invents data; it replays the pinned synthetic
// fixture that the DATA package itself uses for its 104 tests.

export const ACTOR = "90000000-0000-4000-8000-000000000501";
export const WS = "78ef26f0-c058-4db0-aa72-8fc375f92e14";
export const BINDING = "90000000-0000-4000-8000-0000000000b1";

const T_NEW = "2026-01-02T00:00:00.000Z";
const T_OLD = "2026-01-01T00:00:00.000Z";
const OWNER = "90000000-0000-4000-8000-000000000301";
const PJ1 = "90000000-0000-4000-8000-00000000a001";
const PJ2 = "90000000-0000-4000-8000-00000000a002";
const PJ3 = "90000000-0000-4000-8000-00000000a003";
const TASK1 = "90000000-0000-4000-8000-00000000b001";
const TASK2 = "90000000-0000-4000-8000-00000000b002";
const B1 = "90000000-0000-4000-8000-00000000c001";
const B2 = "90000000-0000-4000-8000-00000000c002";
const AGENT = "90000000-0000-4000-8000-00000000d001";
const DEPLOY = "90000000-0000-4000-8000-00000000d002";
const EVENT = "90000000-0000-4000-8000-00000000e001";
const CRITERION = "90000000-0000-4000-8000-00000000f001";
const ASSESSMENT = "90000000-0000-4000-8000-00000000f002";
const REF = "90000000-0000-4000-8000-000000000701";
const VERSION = "90000000-0000-4000-8000-000000000702";
const EVIDENCE = "90000000-0000-4000-8000-000000000801";
const ATTEMPT = "90000000-0000-4000-8000-000000000802";
const RELATION = "90000000-0000-4000-8000-000000000901";

const unknownOwner = { state: "unknown", ref: null, label: null, evidence_ref: null, label_authorized: null };
const unnamedOwner = (ref) => ({ state: "confirmed_unnamed", ref, label: null, evidence_ref: null, label_authorized: null });
const project = (id, code, updatedAt, owner) => ({
  id, workspace_id: WS, code, name: `Project ${code}`, objective: "", status: "active", priority: "high",
  owner_principal_id: owner?.ref ?? null, target_date: null, created_at: T_OLD, updated_at: updatedAt,
  ...(owner === undefined ? {} : { owner }),
});

export const BASE = {
  identity: [{ id: ACTOR, principal_type: "human", display_name: "Ana", status: "active", updated_at: T_NEW }],
  projects: [
    project(PJ1, "ZZ-P1", T_NEW, unknownOwner),
    project(PJ2, "ZZ-P2", T_NEW, unnamedOwner(OWNER)),
    project(PJ3, "ZZ-P3", T_OLD, unknownOwner),
    { ...project("90000000-0000-4000-8000-00000000a009", "ZZ-F1", T_NEW, unknownOwner), workspace_id: "00000000-0000-4000-8000-00000000c001" },
  ],
  tasks: [
    { id: TASK1, workspace_id: WS, project_id: PJ1, code: "ZZ-T1", title: "Task one", work_type: "task", status: "in_progress", priority: "high", owner_id: null, target_at: null, updated_at: T_NEW, owner: unknownOwner, evidence_id: EVIDENCE },
    { id: TASK2, workspace_id: WS, project_id: PJ2, code: "ZZ-T2", title: "Task two", work_type: "story", status: "ready", priority: "normal", owner_id: OWNER, target_at: null, updated_at: T_OLD, owner: unnamedOwner(OWNER) },
  ],
  blockers: [
    { id: B1, work_item_id: TASK1, title: "Blocker one", blocker_type: "dependency", status: "open", owner_id: null, opened_at: T_NEW, resolved_at: null, resolution: null, updated_at: T_NEW, owner: unknownOwner },
    { id: B2, work_item_id: TASK2, title: "Blocker two", blocker_type: "approval", status: "done", owner_id: null, opened_at: T_OLD, resolved_at: T_NEW, resolution: "unblocked", updated_at: T_NEW, owner: unknownOwner },
  ],
  agents: [{ id: AGENT, workspace_id: WS, principal_id: OWNER, code: "AG-1", name: "Agent one", mandate: null, specialty: null, status: "active", updated_at: T_NEW }],
  deployments: [{ id: DEPLOY, workspace_id: WS, agent_profile_id: AGENT, runtime_instance_id: null, deployment_code: "DEP-1", status: "active", deployed_version: "1.0", observed_at: T_NEW, updated_at: T_NEW }],
  trace: [{ id: EVENT, work_item_id: TASK1, event_type: "status_changed", previous_status: "ready", new_status: "in_progress", actor_id: OWNER, occurred_at: T_NEW, updated_at: T_NEW }],
  criteria: [{ id: CRITERION, work_item_id: TASK1, criteria_version: "v1", ordinal: 1, criterion_text: "done", required: true, verification_method: "test", created_at: T_NEW, updated_at: T_NEW }],
  assessments: [{ id: ASSESSMENT, execution_attempt_id: ATTEMPT, accepted: true, rework_required: false, assessor_id: OWNER, assessed_at: T_NEW, created_at: T_NEW, updated_at: T_NEW }],
  references: [{ id: REF, workspace_id: WS, project_id: PJ1, external_system: "notion", external_id: "page-1", canonical_url: "https://app.notion.com/p/page-1", document_type: "spec", title: "Spec", status: "active", classification: "internal", last_seen_edited_at: T_NEW, updated_at: T_NEW }],
  versions: [{ id: VERSION, document_ref_id: REF, version_label: "v1", content_hash: "sha256:abc", source_edited_at: T_NEW, captured_at: T_NEW, approved: true, supersedes_id: null, updated_at: T_NEW }],
  evidence: [{ id: EVIDENCE, work_item_id: TASK1, execution_attempt_id: ATTEMPT, evidence_type: "test_run", external_system: "github", external_id: "run-1", url: "https://github.com/x/y", title: "Run", content_hash: "sha256:def", verified_at: T_NEW, created_at: T_NEW, classification: "internal", updated_at: T_NEW }],
  relations: [{ id: RELATION, source_work_item_id: TASK1, target_work_item_id: TASK2, relation_type: "blocks", created_at: T_NEW, updated_at: T_NEW }],
};

const CROSSWALK = {
  "DA-01": "identity", "DA-02": "identity", "DA-03": "identity", "DA-04": "projects",
  "DA-05": "trace", "DA-06": "projects", "DA-07": "projects", "DA-08": "tasks",
  "DA-09": "projects", "DA-10": "tasks", "DA-11": "tasks", "DA-12": "agents",
  "DA-13": "agents", "DA-14": "agents", "DA-15": "deployments", "DA-16": "deployments",
  "DA-17": "agents", "DA-18": "blockers", "DA-19": "blockers", "DA-20": "blockers",
  "DA-21": "blockers", "DA-22": "blockers", "DA-23": "references", "DA-24": "versions",
  "DA-25": "evidence", "DA-26": "references", "DA-27": "projects",
};

const ADMITTED = {
  "DA-05": ["trace", "approvals", "decisions"],
  "DA-09": ["projects", "tasks", "blockers", "references"],
  "DA-11": ["tasks", "attempts", "criteria", "assessments", "blockers", "evidence"],
  "DA-13": ["agents", "deployments"],
  "DA-20": ["blockers", "relations", "tasks"],
  "DA-22": ["blockers", "evidence"],
  "DA-24": ["versions", "references"],
  "DA-25": ["evidence", "assessments", "attempts"],
};

export function readerTransport({ data = BASE, calls = [], denied = null } = {}) {
  const query = async (request) => {
    calls.push(request);
    const [, actor, workspace, operation, limit, after, projectId, id, code, source] = request.params;
    if (denied !== null) throw Object.assign(new Error("denied"), { code: denied });
    if (!(operation in CROSSWALK)) throw Object.assign(new Error("invalid read request"), { code: "22023" });
    const resource = source ?? CROSSWALK[operation];
    const admitted = ADMITTED[operation] ?? [CROSSWALK[operation]];
    if (!admitted.includes(resource)) throw Object.assign(new Error("read unavailable"), { code: "42501" });
    if (actor !== ACTOR || workspace !== WS) throw Object.assign(new Error("read unavailable"), { code: "42501" });
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Object.assign(new Error("invalid"), { code: "22023" });

    const all = (data[resource] ?? []).filter((row) => {
      if (row.workspace_id !== undefined && row.workspace_id !== workspace) return false;
      if (projectId != null && row.project_id !== undefined && row.project_id !== projectId) return false;
      if (id != null && row.id !== id) return false;
      if (code != null && row.code !== code) return false;
      return true;
    });
    all.sort((a, b) => (a.id < b.id ? -1 : 1));
    const after_ = after === null ? all : all.filter((row) => row.id > after);
    const items = after_.slice(0, limit);
    const hasMore = after_.length > items.length;
    return {
      rows: [{
        result: {
          resource,
          items,
          total: all.length,
          has_more: hasMore,
          next_after: hasMore ? items.at(-1).id : null,
          observed_at: "2026-12-09T00:00:00Z",
          coverage: "complete",
          integrity_incomplete: false,
        },
      }],
    };
  };
  return query;
}
