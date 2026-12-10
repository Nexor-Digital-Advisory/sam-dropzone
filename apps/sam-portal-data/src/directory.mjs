// HU-03-01 ... HU-03-06 — DA-12 ... DA-17.
//
// Directory of principals, logical agent identities and deployments, read from
// OMS-shaped rows (oms.principal, oms.agent_profile, oms.agent_deployment,
// oms.acceptance-style assessments and conflict rows). Nothing is invented:
//  - a logical identity, a deployment and a principal are separate records;
//  - definition state needs an accredited rubric and evidence, otherwise UNKNOWN;
//  - deployment status is not operational health;
//  - conflicts and history never select a surviving identity.

import { fail } from "./errors.mjs";
import * as info from "./informational.mjs";
import { assessDefinition } from "./definition-rubric.mjs";
import { createQuery } from "./query.mjs";
import { containsSecretKey, isDateTime, isPlainObject, isUuid } from "./validate.mjs";

const directoryQuery = createQuery({ filters: ["kind", "status"], searchable: ["search_text"] });
const ACTOR_KINDS = new Set(["human", "agent", "service"]);
const RETIRED = new Set(["retired", "inactive", "disabled", "archived"]);

function safeAttributes(attributes) {
  if (!isPlainObject(attributes)) return info.unknown("no_attributes");
  if (containsSecretKey(attributes)) return info.withheld("attribute_contains_secret_material");
  return info.confirmed(attributes);
}

function principalView(principal) {
  return Object.freeze({
    id: principal.id,
    kind: ACTOR_KINDS.has(principal.principal_type) ? principal.principal_type : "unknown",
    display_name: info.confirmed(principal.display_name),
    status: info.confirmed(principal.status ?? null),
    external_system: principal.external_system ? info.confirmed(principal.external_system) : info.absent("no_external_system"),
    external_id: principal.external_id ? info.confirmed(principal.external_id) : info.absent("no_external_id"),
    attributes: safeAttributes(principal.attributes),
  });
}

function deploymentView(row, { now, staleAfterMs }) {
  return Object.freeze({
    id: row.id,
    agent_profile_id: row.agent_profile_id,
    runtime_instance_id: row.runtime_instance_id,
    deployment_code: row.deployment_code,
    status: info.confirmed(portalDeploymentStatus(row.status ?? null)),
    deployed_version: row.deployed_version ? info.confirmed(row.deployed_version) : info.absent("no_version_recorded"),
    observed_at: row.observed_at ? info.confirmed(row.observed_at) : info.unknown("not_observed"),
    freshness: info.freshness(row.observed_at ?? null, { now, staleAfterMs }),
  });
}

const PORTAL_DEPLOYMENT_STATUS = Object.freeze({
  planned: "planned",
  active: "deployed",
  paused: "paused",
  failed: "failed",
  retired: "retired",
});
function portalDeploymentStatus(value) {
  if (typeof value !== "string") return value;
  return PORTAL_DEPLOYMENT_STATUS[value] ?? value;
}

export function createDirectoryReader({
  principals = null,
  agents = null,
  deployments = null,
  assessments = null,
  exceptions = null,
  access,
  workspaceId,
  now = Date.now,
  staleAfterMs = null,
} = {}) {
  if (!access || typeof access.authorize !== "function") throw new TypeError("A directory reader needs access control.");
  if (!isUuid(workspaceId)) throw new TypeError("A directory reader needs an authorized workspace identifier.");

  const available = Array.isArray(principals) && Array.isArray(agents);
  const principalById = new Map((principals ?? []).filter(isPlainObject).map((row) => [row.id, row]));
  const agentsById = new Map((agents ?? []).filter(isPlainObject).map((row) => [row.id, row]));

  function authorize(principal) {
    return access.authorize(principal, { workspace_id: workspaceId, resource_type: "directory" });
  }

  /**
   * Definition state. A recorded rubric assessment is read through the minimal rubric;
   * an older accredited row keeps the historical projection. Neither path evaluates or
   * edits a profile.
   */
  function definitionState(agentProfileId, options = {}) {
    const agent = agentsById.get(agentProfileId);
    if (!agent) fail("not_found", { reason: "agent_profile_not_found" });
    if (!Array.isArray(assessments)) return info.unknown("no_accredited_assessment");
    const rows = assessments.filter((row) => row.agent_profile_id === agentProfileId);
    const recorded = options.assessment ?? rows.at(-1) ?? null;
    if (recorded && (recorded.elements !== undefined || recorded.category !== undefined
      || recorded.evidence_of_inadequacy !== undefined || recorded.rubric_version !== undefined)) {
      return assessDefinition({
        category: options.category ?? recorded.category ?? agent.category ?? null,
        sourceAvailable: options.sourceAvailable !== false,
        record: options.record ?? agent,
        assessment: recorded,
        authorization: options.authorization ?? "current",
      });
    }
    const accredited = rows.filter((row) => row.rubric_ref && row.evidence_ref && row.outcome);
    if (accredited.length === 0) return info.unknown("no_accredited_evidence");
    const latest = accredited.at(-1);
    return info.confirmed(
      { outcome: latest.outcome, rubric_ref: latest.rubric_ref, evidence_ref: latest.evidence_ref, assessed_at: latest.assessed_at ?? null },
      { basis: "accredited_assessment" },
    );
  }

  function actorOfAgent(agent) {
    const principal = agent.principal_id ? principalById.get(agent.principal_id) ?? null : null;
    const ownDeployments = Array.isArray(deployments) ? deployments.filter((row) => row.agent_profile_id === agent.id) : null;
    const definition = definitionState(agent.id);
    return Object.freeze({
      kind: "agent",
      // Two identities, never merged: the logical profile and the principal.
      agent_profile_id: agent.id,
      principal_id: agent.principal_id ?? null,
      code: info.confirmed(agent.code),
      name: info.confirmed(agent.name),
      declared_status: info.confirmed(agent.status ?? null),
      mandate: agent.mandate ? info.confirmed(agent.mandate) : info.absent("no_mandate"),
      specialty: agent.specialty ? info.confirmed(agent.specialty) : info.absent("no_specialty"),
      principal: principal ? principalView(principal) : (agent.principal_id ? info.unavailable("principal_not_in_source") : info.absent("no_principal_link")),
      definition,
      deployment_count: ownDeployments === null
        ? info.unavailable("deployment_source_not_supplied")
        : info.confirmed(ownDeployments.length, { basis: "oms.agent_deployment" }),
      search_text: [agent.code, agent.name, principal?.display_name ?? ""].join(" "),
    });
  }

  function actorOfPrincipal(principal) {
    return Object.freeze({
      kind: ACTOR_KINDS.has(principal.principal_type) ? principal.principal_type : "unknown",
      agent_profile_id: null,
      principal_id: principal.id,
      code: info.absent("no_logical_identity"),
      name: info.confirmed(principal.display_name),
      declared_status: info.confirmed(principal.status ?? null),
      principal: principalView(principal),
      definition: info.unknown("no_logical_identity"),
      deployment_count: info.absent("not_an_agent"),
      search_text: principal.display_name ?? "",
    });
  }

  function list(principal, raw = {}) {
    authorize(principal);
    if (!available) {
      return Object.freeze({
        resource: "directory",
        items: Object.freeze([]),
        pagination: Object.freeze({ limit: 50, returned: 0, has_more: false, next_cursor: null, order: "updated_at_desc_id_asc" }),
        counts: Object.freeze({ total: null, basis: "unavailable" }),
        coverage: info.collectionOf({ basis: "unavailable", source: "oms.principal" }),
      });
    }
    const linkedPrincipals = new Set(agents.map((row) => row.principal_id).filter(Boolean));
    const actors = [
      ...agents.map(actorOfAgent),
      ...principals.filter((row) => !linkedPrincipals.has(row.id)).map(actorOfPrincipal),
    ];
    const result = directoryQuery.run(actors, raw);
    return Object.freeze({
      resource: "directory",
      items: result.items,
      pagination: result.pagination,
      counts: result.counts,
      coverage: info.collectionOf({
        items: result.items,
        total: result.counts.total,
        basis: "scoped_rows",
        source: "oms.principal+oms.agent_profile",
      }),
    });
  }

  /** Resolve by one namespace at a time; a display name never identifies an actor. */
  function resolve(principal, reference) {
    authorize(principal);
    const hasPrincipal = typeof reference?.principal_id === "string";
    const hasAgent = typeof reference?.agent_profile_id === "string";
    if (hasPrincipal === hasAgent) fail("invalid_query", { reason: "one_identifier_required" });
    if (!hasPrincipal && Object.hasOwn(reference ?? {}, "name")) fail("invalid_query", { reason: "name_is_not_identity" });

    if (hasPrincipal) {
      const row = principalById.get(reference.principal_id);
      if (!row) fail("not_found", { reason: "principal_not_found" });
      const agent = agents.find((item) => item.principal_id === row.id);
      return Object.freeze({ state: "confirmed", matched_by: "principal_id", actor: agent ? actorOfAgent(agent) : actorOfPrincipal(row) });
    }
    const agent = agentsById.get(reference.agent_profile_id);
    if (!agent) fail("not_found", { reason: "agent_profile_not_found" });
    return Object.freeze({ state: "confirmed", matched_by: "agent_profile_id", actor: actorOfAgent(agent) });
  }

  function deploymentsOf(principal, agentProfileId) {
    authorize(principal);
    if (!agentsById.has(agentProfileId)) fail("not_found", { reason: "agent_profile_not_found" });
    if (!Array.isArray(deployments)) {
      return Object.freeze({ state: info.STATE.UNAVAILABLE, reason: "deployment_source_not_supplied", items: Object.freeze([]), total: null });
    }
    const rows = deployments.filter((row) => row.agent_profile_id === agentProfileId);
    return Object.freeze({
      state: info.STATE.CONFIRMED,
      basis: "oms.agent_deployment",
      items: Object.freeze(rows.map((row) => deploymentView(row, { now, staleAfterMs }))),
      total: rows.length,
    });
  }

  /** Independent dimensions: definition, deployment, operational, freshness, evidence. */
  function situation(principal, agentProfileId) {
    authorize(principal);
    if (!agentsById.has(agentProfileId)) fail("not_found", { reason: "agent_profile_not_found" });
    const agent = agentsById.get(agentProfileId);
    const ownDeployments = Array.isArray(deployments)
      ? deployments.filter((row) => row.agent_profile_id === agentProfileId)
      : null;
    const latest = ownDeployments?.at(-1) ?? null;
    const definition = definitionState(agentProfileId);
    const deploymentFact = ownDeployments === null
      ? info.unavailable("deployment_source_not_supplied")
      : ownDeployments.length === 0
        ? info.absent("no_deployment_recorded")
        : info.confirmed(portalDeploymentStatus(latest.status ?? null), { basis: "oms.agent_deployment.status" });
    const evidenceRows = Array.isArray(assessments)
      ? assessments.filter((row) => row.agent_profile_id === agentProfileId && row.evidence_ref)
      : null;
    return Object.freeze({
      agent_profile_id: agentProfileId,
      dimensions: Object.freeze({
        definition,
        deployment: deploymentFact,
        // Runtime health is not in the supplied source; deployment status does not imply it.
        operational: info.unknown("runtime_status_not_in_source"),
        freshness: info.freshness(latest?.observed_at ?? null, { now, staleAfterMs }),
        evidence: evidenceRows === null
          ? info.unavailable("assessment_source_not_supplied")
          : info.confirmed(evidenceRows.map((row) => row.evidence_ref), { basis: "accredited_assessment" }),
      }),
      declared_status: info.confirmed(agent.status ?? null),
      eligibility: info.unknown("runtime_status_not_in_source"),
      eligible: false,
      distinct: true,
      health_inferred: false,
    });
  }

  /** Exceptions, conflicts and history. Never picks a surviving identity. */
  function exceptionsOf(principal) {
    authorize(principal);
    if (!available) return Object.freeze({ state: info.STATE.UNAVAILABLE, reason: "directory_source_not_supplied", items: Object.freeze([]), total: null });
    const detected = [];
    const active = (row) => !RETIRED.has(row.status ?? "") && row.status !== "deleted";
    for (const agent of agents) {
      const own = Array.isArray(deployments) ? deployments.filter((row) => row.agent_profile_id === agent.id && active(row)) : [];
      if (own.length > 1) {
        detected.push(Object.freeze({
          id: `conflict:multiple-active-deployments:${agent.id}`,
          kind: "conflict",
          subject_type: "agent_profile",
          subject_id: agent.id,
          detail: "More than one active deployment is recorded for this logical identity.",
          detected_at: own.at(-1)?.observed_at ?? null,
          survivor: null,
          merged: false,
        }));
      }
      if (!agent.principal_id || !principalById.has(agent.principal_id)) {
        detected.push(Object.freeze({
          id: `orphan:principal:${agent.id}`,
          kind: "orphan",
          subject_type: "agent_profile",
          subject_id: agent.id,
          detail: "The logical identity has no principal that this source can confirm.",
          detected_at: null,
          survivor: null,
          merged: false,
        }));
      }
      if (RETIRED.has(agent.status ?? "") && own.length > 0) {
        detected.push(Object.freeze({
          id: `conflict:retired-with-deployment:${agent.id}`,
          kind: "conflict",
          subject_type: "agent_profile",
          subject_id: agent.id,
          detail: "A retired logical identity still has an active deployment.",
          detected_at: own.at(-1)?.observed_at ?? null,
          survivor: null,
          merged: false,
        }));
      }
    }
    for (const row of Array.isArray(exceptions) ? exceptions : []) {
      detected.push(Object.freeze({
        id: row.id,
        kind: row.kind ?? "declared",
        subject_type: row.subject_type ?? "unknown",
        subject_id: row.subject_id ?? null,
        detail: row.detail ?? null,
        detected_at: row.detected_at ?? null,
        survivor: null,
        merged: false,
      }));
    }
    return Object.freeze({
      state: info.STATE.CONFIRMED,
      basis: "recorded_conflicts",
      items: Object.freeze(detected),
      total: detected.length,
      source_complete: Array.isArray(deployments),
      survivor_inference: false,
    });
  }

  function history(principal, agentProfileId) {
    authorize(principal);
    if (!agentsById.has(agentProfileId)) fail("not_found", { reason: "agent_profile_not_found" });
    if (!Array.isArray(deployments)) return Object.freeze({ state: info.STATE.UNAVAILABLE, reason: "deployment_source_not_supplied", items: Object.freeze([]) });
    const rows = deployments
      .filter((row) => row.agent_profile_id === agentProfileId)
      .slice()
      .sort((a, b) => String(b.observed_at ?? "").localeCompare(String(a.observed_at ?? "")));
    return Object.freeze({
      state: info.STATE.CONFIRMED,
      basis: "oms.agent_deployment",
      items: Object.freeze(rows.map((row) => deploymentView(row, { now, staleAfterMs }))),
      selected_survivor: null,
      merged: false,
      distinct_versions: true,
    });
  }

  return Object.freeze({ list, resolve, definitionState, deployments: deploymentsOf, situation, exceptions: exceptionsOf, history });
}
