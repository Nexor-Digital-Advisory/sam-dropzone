// OMS read source for the DATA layer.
//
// It declares exactly which object each operation needs, whether that object is in the
// baseline, and which privilege the caller must hold. It never invents a function or a
// grant: when a grant is absent the read returns `unavailable` and names the
// authorization it needs, instead of an empty page that would look like "no data".
//
// SQL is a fixed template per read; parameters are always bound, never interpolated.

import { fail } from "./errors.mjs";
import { OMS_TABLES, assertRows, OUTCOME_WORK_ITEM_LINK } from "./oms-shape.mjs";

const SELECT = "SELECT";

function read(object, { columns = null, note = null } = {}) {
  return Object.freeze({
    object, privilege: SELECT, columns: columns ?? OMS_TABLES[object] ?? [],
    status: OMS_TABLES[object] ? "requires_grant" : "not_in_baseline", note,
  });
}

/**
 * One entry per operation. `reads` are all required; the first object is the primary.
 * `baseline_available` means the baseline ships the function; `requires_grant` means the
 * table exists but no SELECT grant is confirmed; `not_in_baseline` means the operation
 * has no admitted source at all.
 */
export const READ_PLAN = Object.freeze({
  "identity.principal": { reads: [read("oms.principal")], note: "The runtime authenticates; this reads the directory row for the verified principal." },
  "authorization.scope": { reads: [read("oms.workspace_membership")] },
  "authorization.revocation": { reads: [read("oms.workspace_membership")], note: "Revocations are runtime state; the table is read for membership vigency." },
  "informational.states": { reads: [], note: "Pure projection: no source read." },
  "traceability.events": { reads: [read("oms.work_item_event"), read("oms.principal")] },
  "directory.actors.list": { reads: [read("oms.principal"), read("oms.agent_profile")] },
  "directory.actors.get": { reads: [read("oms.principal"), read("oms.agent_profile")] },
  "directory.definition.get": { reads: [read("oms.agent_profile")], note: "Definition needs an accredited rubric and evidence, which the baseline does not carry." },
  "directory.deployments.list": { reads: [read("oms.agent_deployment")] },
  "directory.operations.get": { reads: [read("oms.agent_deployment")], note: "Runtime health is not in the baseline; deployment status is not health." },
  "directory.exceptions.list": { reads: [read("oms.agent_profile"), read("oms.agent_deployment")] },
  "projects.list": { reads: [read("oms.project")] },
  "projects.resolve": { reads: [read("oms.project")] },
  "projects.detail": { reads: [read("oms.project"), read("oms.work_item"), read("oms.blocker")] },
  "work-items.list": { reads: [read("oms.work_item"), read("oms.execution_attempt")] },
  "work-items.resolve": { reads: [read("oms.work_item"), read("oms.execution_attempt")] },
  "work-items.detail": { reads: [read("oms.work_item"), read("oms.execution_attempt"), read("oms.acceptance_criterion")] },
  "blockers.list": { reads: [read("oms.blocker"), read("oms.work_item")] },
  "blockers.resolve": { reads: [read("oms.blocker"), read("oms.work_item")] },
  "blockers.detail": { reads: [read("oms.blocker"), read("oms.work_item"), read("oms.work_item_relation")] },
  "blockers.ownership": { reads: [read("oms.blocker"), read("oms.approval_request"), read("oms.approval_decision"), read("oms.audit_event")] },
  "blockers.resolution": { reads: [read("oms.blocker"), read("oms.audit_event")] },
  "references.list": { reads: [read("oms.document_ref"), read("oms.evidence_ref")] },
  "references.detail": { reads: [read("oms.document_ref"), read("oms.document_version")] },
  "evidence.detail": { reads: [read("oms.evidence_ref"), read("oms.outcome_assessment"), read("oms.execution_attempt")], note: OUTCOME_WORK_ITEM_LINK.note },
  "references.open": { reads: [read("oms.document_ref")], note: "Opening also needs an authorization policy that the baseline does not carry." },
  "recovery.read": { reads: [], note: "A recovery reuses the source of the requested resource; it stores nothing." },
  "task.read.status": { reads: [], function: "oms.get_task_status", status: "baseline_available", note: "The only read function confirmed in the baseline inventory." },
  "task.attempt.start": { reads: [], function: "oms.register_attempt", status: "baseline_available", note: "Write function; the DATA layer never calls it." },
});

export const REQUIRED_GRANTS = Object.freeze(
  [...new Set(Object.values(READ_PLAN).flatMap((plan) => plan.reads.map((entry) => `${entry.privilege} ${entry.object}`)))].sort(),
);

/** Operations whose source is not in the baseline, with the missing object. */
export function operationsWithoutBaselineSource() {
  const missing = [];
  for (const [operation, plan] of Object.entries(READ_PLAN)) {
    const absent = plan.reads.filter((entry) => entry.status === "not_in_baseline").map((entry) => entry.object);
    if (absent.length > 0) missing.push({ operation, objects: absent });
  }
  return missing;
}

export function authorizationRequirements() {
  return Object.freeze(READ_PLAN_SIZED());
}

function READ_PLAN_SIZED() {
  return Object.fromEntries(Object.entries(READ_PLAN).map(([operation, plan]) => [operation, {
    reads: plan.reads.map((entry) => `${entry.privilege} ${entry.object}`),
    operator: plan.status === "baseline_available" ? `FUNCTION ${plan.function}` : null,
    grant_required: plan.reads.length > 0,
  }]));
}

/**
 * @param {object} options
 * @param {(request: {sql: string, params: unknown[], operation: string}) => Promise<Array>} options.query
 *        Server-side transport. It is injected, never created here.
 * @param {string[]} options.grants  granted privileges, e.g. "SELECT oms.project"
 * @param {string[]} options.allow   optional operation allowlist (default deny)
 */
export function createOmsReadSource({ query = null, grants = [], allow = null } = {}) {
  if (grants !== null && !Array.isArray(grants)) throw new TypeError("grants must be an array");
  const granted = new Set(grants ?? []);
  const allowed = allow === null ? null : new Set(allow);

  function planFor(operation) {
    const plan = READ_PLAN[operation];
    if (!plan) fail("unavailable", { reason: "operation_not_in_read_plan" });
    return plan;
  }

  /** What this source would need to serve one operation, without reading anything. */
  function requirements(operation) {
    const plan = planFor(operation);
    const missing = plan.reads.filter((entry) => !granted.has(`${entry.privilege} ${entry.object}`));
    return Object.freeze({
      operation,
      allowed: allowed === null || allowed.has(operation),
      missing_grants: missing.map((entry) => `${entry.privilege} ${entry.object}`),
      operator: plan.function ? `FUNCTION ${plan.function}` : null,
      baseline_available: plan.status === "baseline_available" || missing.length === 0,
    });
  }

  /**
   * Read one operation. A missing grant or source returns an explicit `unavailable`
   * result; it never throws a "no rows" answer that a caller could read as a zero.
   */
  async function readOperation(operation, params = {}) {
    const plan = planFor(operation);
    if (allowed !== null && !allowed.has(operation)) {
      return Object.freeze({ state: "unavailable", reason: "operation_not_allowed", operation });
    }
    const missing = plan.reads.filter((entry) => !granted.has(`${entry.privilege} ${entry.object}`));
    if (missing.length > 0) {
      return Object.freeze({
        state: "unavailable",
        reason: "authorization_required",
        operation,
        authorization_required: missing.map((entry) => ({ privilege: entry.privilege, object: entry.object })),
        rows: null,
      });
    }
    if (query === null) {
      return Object.freeze({ state: "unavailable", reason: "transport_not_configured", operation, rows: null });
    }

    const rows = await Promise.all(plan.reads.map(async (entry) => {
      const request = Object.freeze({
        operation,
        sql: `SELECT ${entry.columns.join(", ")} FROM ${entry.object}`,
        params: [],
        object: entry.object,
      });
      const result = await query(request);
      assertRows(entry.object, result);
      return Object.freeze({ object: entry.object, rows: result });
    }));

    return Object.freeze({
      state: "confirmed",
      operation,
      source: "postgresql:oms",
      sets: Object.freeze(rows),
      primary: rows[0]?.rows ?? [],
      observed_at: typeof params.observedAt === "string" ? params.observedAt : null,
    });
  }

  return Object.freeze({ requirements, read: readOperation, grants: Object.freeze([...granted]) });
}
