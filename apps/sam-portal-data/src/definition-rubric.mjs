// DA-14 / HU-03-03 — minimal definition rubric (D-I1-06).
//
// The rubric does not evaluate or score a profile. It reads a recorded assessment and
// reports the state the competent owner recorded, rejecting any promotion that the
// evidence does not support. A label alone is never DEFINED; an absent label is never
// UNDEFINED by inference; a deployment is never inferred from definition.

import { fail } from "./errors.mjs";
import { isNonEmptyString, isPlainObject } from "./validate.mjs";

export const DEFINITION_STATES = Object.freeze({
  UNDEFINED: "UNDEFINED",
  PARTIALLY_DEFINED: "PARTIALLY_DEFINED",
  DEFINED: "DEFINED",
  UNKNOWN: "UNKNOWN",
  UNAVAILABLE: "UNAVAILABLE",
  WITHHELD: "WITHHELD",
});

export const CATEGORIES = Object.freeze({
  AUTONOMOUS_LLM_AGENT: "autonomous_llm_agent",
  INTERACTIVE_ASSISTANT: "interactive_assistant",
  DETERMINISTIC_SERVICE_WORKER: "deterministic_service_worker",
});

const CATEGORY_SET = new Set(Object.values(CATEGORIES));
const STATE_SET = new Set([
  DEFINITION_STATES.UNDEFINED, DEFINITION_STATES.PARTIALLY_DEFINED,
  DEFINITION_STATES.DEFINED, DEFINITION_STATES.UNKNOWN, DEFINITION_STATES.UNAVAILABLE,
]);

/** The five approved P02 groups. These are implementation categories, not a new enum. */
export const RUBRIC_GROUPS = Object.freeze([
  Object.freeze({
    id: "identity",
    title: "Identity and placement",
    elements: Object.freeze(["stable_id", "name", "role_purpose", "team_position"]),
  }),
  Object.freeze({
    id: "mandate",
    title: "Mandate and boundaries",
    elements: Object.freeze(["mission_objectives", "responsibilities", "scope_exclusions"]),
  }),
  Object.freeze({
    id: "authority",
    title: "Capability and authority",
    elements: Object.freeze(["capabilities_skills", "autonomy_authority"]),
  }),
  Object.freeze({
    id: "operation",
    title: "Operation",
    elements: Object.freeze(["inputs_deliverables", "operating_instructions"]),
  }),
  Object.freeze({
    id: "governance",
    title: "Version and validation",
    elements: Object.freeze(["version", "recorded_validation"]),
  }),
]);

/** Applicability by implementation category. No official agent type is introduced. */
export const TYPE_ELEMENTS = Object.freeze({
  [CATEGORIES.AUTONOMOUS_LLM_AGENT]: Object.freeze([
    "platform", "soul_instructions", "model", "tools_mcp", "workflow",
  ]),
  [CATEGORIES.INTERACTIVE_ASSISTANT]: Object.freeze([
    "platform", "role_instructions", "capabilities",
  ]),
  [CATEGORIES.DETERMINISTIC_SERVICE_WORKER]: Object.freeze([
    "runtime_interface", "inputs_outputs", "allowed_operations",
  ]),
});

export const CORE_ELEMENTS = Object.freeze(RUBRIC_GROUPS.flatMap((group) => group.elements));

export const DEFINITION_RUBRIC = Object.freeze({
  id: "definition-rubric.v1",
  source: "HU-03-03 / D-I1-06",
  states: Object.values(DEFINITION_STATES).filter((state) => state !== DEFINITION_STATES.WITHHELD),
  groups: RUBRIC_GROUPS,
  type_specific: TYPE_ELEMENTS,
  rules: Object.freeze({
    defined_requires: ["applicable_p02_complete", "recorded_human_validation"],
    undefined_requires: "affirmative_evidence_of_inadequate_definition",
    partially_defined: "recorded_required_items_or_validation_pending",
    unknown_when: ["evidence_insufficient", "rubric_missing", "label_only"],
    unavailable_when: "source_unavailable",
    automated_scoring: false,
    automated_certification: false,
    edit_or_validation_write: false,
    deployment_inferred: false,
  }),
});

/** Elements required for a category, minus the ones the source declared not applicable. */
export function applicableElements(category, applicability = {}) {
  if (!CATEGORY_SET.has(category)) {
    return Object.freeze({ elements: Object.freeze([]), reason: "category_not_established" });
  }
  const type = TYPE_ELEMENTS[category].filter((element) => applicability?.[element] !== false);
  return Object.freeze({ elements: Object.freeze([...CORE_ELEMENTS, ...type]), reason: null });
}

function stateResult(state, {
  reason = null, basis = null, category = null, pending = [], confirmed = [],
  version = null, validation = null, evidenceRef = null, rubricRef = null,
} = {}) {
  return Object.freeze({
    state,
    reason,
    basis,
    rubric_version: DEFINITION_RUBRIC.id,
    category,
    applicable_elements: Object.freeze([...pending, ...confirmed].sort()),
    pending_elements: Object.freeze([...pending]),
    confirmed_elements: Object.freeze([...confirmed]),
    version,
    validation,
    evidence_ref: evidenceRef,
    rubric_ref: rubricRef,
    deployment_inferred: false,
    health_inferred: false,
    edited: false,
  });
}

function validationOf(assessment) {
  const source = isPlainObject(assessment?.validation) ? assessment.validation : assessment;
  const validatedBy = source?.validated_by ?? null;
  const validatedAt = source?.validated_at ?? null;
  if (!isNonEmptyString(validatedBy, 200) || !isNonEmptyString(validatedAt, 60)) return null;
  return Object.freeze({ validated_by: validatedBy, validated_at: validatedAt, recorded: true });
}

function versionOf(record, assessment) {
  const value = assessment?.version ?? record?.version ?? record?.profile_version ?? null;
  return isNonEmptyString(value, 120) ? value : null;
}

/**
 * Read a recorded definition assessment.
 *
 * @param {object} input
 * @param {string} input.category implementation category
 * @param {boolean} input.sourceAvailable
 * @param {object} input.record profile facts (never edited)
 * @param {object} input.assessment recorded assessment + elements/evidence
 * @param {string} input.authorization "current" | "revoked" | "unverifiable"
 */
export function assessDefinition({
  category = null,
  sourceAvailable = true,
  record = null,
  assessment = null,
  authorization = "current",
} = {}) {
  if (authorization === "revoked" || authorization === "unverifiable") {
    return stateResult(DEFINITION_STATES.WITHHELD, {
      reason: authorization === "revoked" ? "authorization_revoked" : "authorization_unverifiable",
      basis: "permission_denial",
      category,
    });
  }
  if (sourceAvailable === false) {
    return stateResult(DEFINITION_STATES.UNAVAILABLE, {
      reason: "source_unavailable", basis: "source_unavailable", category,
    });
  }
  if (!isPlainObject(assessment)) {
    return stateResult(DEFINITION_STATES.UNKNOWN, {
      reason: "no_recorded_assessment", basis: "insufficient_evidence", category,
    });
  }

  const rubricRef = assessment.rubric_ref ?? null;
  const evidenceRef = assessment.evidence_ref ?? null;
  if (!isNonEmptyString(rubricRef, 500) || !isNonEmptyString(evidenceRef, 500)) {
    // A label without an accredited rubric and evidence never establishes a state.
    return stateResult(DEFINITION_STATES.UNKNOWN, {
      reason: !isNonEmptyString(rubricRef, 500) ? "rubric_not_accredited" : "evidence_not_recorded",
      basis: "insufficient_evidence", category,
    });
  }

  const resolvedCategory = category ?? assessment.category ?? null;
  const applicability = isPlainObject(assessment.applicability) ? assessment.applicability : {};
  const { elements: applicable, reason: categoryReason } = applicableElements(resolvedCategory, applicability);
  if (categoryReason !== null) {
    return stateResult(DEFINITION_STATES.UNKNOWN, {
      reason: categoryReason, basis: "insufficient_evidence", category: resolvedCategory,
    });
  }

  const version = versionOf(record, assessment);
  const validation = validationOf(assessment);
  const recorded = isPlainObject(assessment.elements) ? assessment.elements : null;
  const confirmed = [];
  const pending = [];
  let anyUnknown = false;

  if (recorded) {
    for (const element of applicable) {
      const value = recorded[element];
      if (value === "present") confirmed.push(element);
      else if (value === "missing") pending.push(element);
      else anyUnknown = true;
    }
  }

  const outcome = typeof assessment.outcome === "string" ? assessment.outcome.toUpperCase() : null;
  if (outcome !== null && STATE_SET.has(outcome)) {
    if (outcome === DEFINITION_STATES.DEFINED) {
      const complete = recorded !== null && pending.length === 0 && !anyUnknown && confirmed.length === applicable.length;
      if (!complete) {
        return stateResult(DEFINITION_STATES.UNKNOWN, {
          reason: "outcome_contradicted_by_recorded_elements", basis: "insufficient_evidence",
          category: resolvedCategory, pending, confirmed, version, validation, evidenceRef, rubricRef,
        });
      }
      if (validation === null) {
        return stateResult(DEFINITION_STATES.UNKNOWN, {
          reason: "validation_not_recorded", basis: "insufficient_evidence",
          category: resolvedCategory, pending, confirmed, version, validation, evidenceRef, rubricRef,
        });
      }
      return stateResult(DEFINITION_STATES.DEFINED, {
        reason: null, basis: "recorded_outcome", category: resolvedCategory,
        pending, confirmed, version, validation, evidenceRef, rubricRef,
      });
    }
    if (outcome === DEFINITION_STATES.UNDEFINED) {
      if (assessment.evidence_of_inadequacy !== true) {
        return stateResult(DEFINITION_STATES.UNKNOWN, {
          reason: "affirmative_inadequacy_not_recorded", basis: "insufficient_evidence",
          category: resolvedCategory, pending, confirmed, version, validation, evidenceRef, rubricRef,
        });
      }
      return stateResult(DEFINITION_STATES.UNDEFINED, {
        reason: null, basis: "recorded_outcome", category: resolvedCategory,
        pending: [...new Set([...pending, ...applicable.filter((element) => !confirmed.includes(element))])],
        confirmed, version, validation, evidenceRef, rubricRef,
      });
    }
    if (outcome === DEFINITION_STATES.PARTIALLY_DEFINED) {
      if (pending.length === 0 && validation !== null && !anyUnknown) {
        return stateResult(DEFINITION_STATES.UNKNOWN, {
          reason: "outcome_contradicted_by_recorded_elements", basis: "insufficient_evidence",
          category: resolvedCategory, pending, confirmed, version, validation, evidenceRef, rubricRef,
        });
      }
      return stateResult(DEFINITION_STATES.PARTIALLY_DEFINED, {
        reason: null, basis: "recorded_outcome", category: resolvedCategory,
        pending: pending.length > 0 ? pending : applicable.filter((element) => !confirmed.includes(element)),
        confirmed, version, validation, evidenceRef, rubricRef,
      });
    }
  }

  if (!recorded) {
    return stateResult(DEFINITION_STATES.UNKNOWN, {
      reason: "no_recorded_elements", basis: "insufficient_evidence",
      category: resolvedCategory, version, validation, evidenceRef, rubricRef,
    });
  }

  const allPresent = pending.length === 0 && !anyUnknown && confirmed.length === applicable.length;
  if (allPresent && validation !== null) {
    return stateResult(DEFINITION_STATES.DEFINED, {
      reason: null, basis: "recorded_elements", category: resolvedCategory,
      pending, confirmed, version, validation, evidenceRef, rubricRef,
    });
  }
  if (allPresent) {
    return stateResult(DEFINITION_STATES.PARTIALLY_DEFINED, {
      reason: "validation_pending", basis: "recorded_elements", category: resolvedCategory,
      pending: applicable.filter((element) => !confirmed.includes(element)), confirmed,
      version, validation, evidenceRef, rubricRef,
    });
  }
  if (pending.length > 0 && confirmed.length > 0) {
    return stateResult(DEFINITION_STATES.PARTIALLY_DEFINED, {
      reason: "required_items_pending", basis: "recorded_elements", category: resolvedCategory,
      pending, confirmed, version, validation, evidenceRef, rubricRef,
    });
  }
  if (pending.length > 0 && confirmed.length === 0 && assessment.evidence_of_inadequacy === true) {
    return stateResult(DEFINITION_STATES.UNDEFINED, {
      reason: null, basis: "recorded_elements", category: resolvedCategory,
      pending, confirmed, version, validation, evidenceRef, rubricRef,
    });
  }
  // Missing evidence is not an affirmative finding of an inadequate definition.
  return stateResult(DEFINITION_STATES.UNKNOWN, {
    reason: assessment.evidence_of_inadequacy === true ? "definition_inadequate_but_unconfirmed" : "evidence_insufficient",
    basis: "insufficient_evidence", category: resolvedCategory,
    pending, confirmed, version, validation, evidenceRef, rubricRef,
  });
}

/** Guard used by callers that must never edit or certify a profile. */
export function assertDefinitionReadOnly() {
  fail("invalid_query", { reason: "definition_is_read_only" });
}
