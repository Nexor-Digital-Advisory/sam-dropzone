// HU-08 / HU-10 / DIS-03 — operational facts domain module.
//
// An operational fact is a single, attributed claim about an operational
// condition (impact, cause, status, value, ...). Every fact carries its own
// value, source, observation time, authorization and informational state.
// Facts are never merged, coerced or auto-resolved: a discrepancy between two
// authorized sources is reported, not settled, and both discrepant values plus
// their provenances are preserved.
//
// Impact is "accredited" only when a confirmed condition establishes it; a
// partial impact does not require a resolved root cause, and impact is never
// invented from relations or counts alone.

import * as info from "./informational.mjs";
import { isPlainObject, isDateTime } from "./validate.mjs";

export const STATE = info.STATE;

export const DISCREPANCY_STATE = Object.freeze({
  NONE: "none",
  CONFLICT: "conflict",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown",
});

export const FACT_KIND = Object.freeze([
  "value",
  "impact",
  "cause",
  "status",
  "condition",
]);

export const IMPACT_ACCREDITATION = Object.freeze({
  ACCREDITED: "accredited",
  NOT_ACCREDITED: "not_accredited",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown",
});

const ALL_STATES = new Set(Object.values(info.STATE));

function freeze(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = freeze(v);
    return Object.freeze(out);
  }
  return value;
}

function normalizeAuthorization(value) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) return freeze({ granted: Boolean(value), basis: "provided" });
  return freeze({
    granted: value.granted === undefined ? true : Boolean(value.granted),
    binding_id: value.binding_id ?? value.bindingId ?? null,
    basis: typeof value.basis === "string" ? value.basis : "provided",
    ...value,
  });
}

function normalizeProvenance(value, source, observedAt) {
  if (isPlainObject(value)) return freeze({ source: value.source ?? source ?? null, observed_at: value.observed_at ?? value.observedAt ?? observedAt ?? null, ...value });
  return freeze({ source: source ?? null, observed_at: observedAt ?? null });
}

/**
 * Build a normalized operational fact. Missing fields are preserved as
 * informational states (unknown/unavailable), never coerced to defaults.
 */
export function createOperationalFact(input = {}) {
  if (!isPlainObject(input)) {
    throw new TypeError("createOperationalFact expects a plain object");
  }
  const source = input.source ?? input.source_id ?? null;
  const observedAt = input.observed_at ?? input.observedAt ?? input.observation_time ?? null;
  const state = ALL_STATES.has(input.state) ? input.state : info.STATE.UNKNOWN;
  const value = Object.prototype.hasOwnProperty.call(input, "value") ? input.value : null;
  const authorization = normalizeAuthorization(input.authorization ?? input.auth ?? null);
  const provenance = normalizeProvenance(input.provenance, source, observedAt);
  const fact = {
    id: input.id ?? null,
    subject_id: input.subject_id ?? input.subjectId ?? input.subject ?? null,
    kind: typeof input.kind === "string" ? input.kind : "value",
    value: freeze(value),
    source,
    observed_at: observedAt,
    authorization,
    state,
    basis: typeof input.basis === "string" ? input.basis : (isPlainObject(input.basis) ? freeze(input.basis) : null),
    reason: typeof input.reason === "string" ? input.reason : null,
    provenance,
    // information-state fact wrapper for the value
    info: isPlainObject(input.info) ? freeze(input.info) : Object.freeze({ state, value: freeze(value), reason: typeof input.reason === "string" ? input.reason : null, basis: typeof input.basis === "string" ? input.basis : null }),
  };
  return Object.freeze(fact);
}

export const normalizeOperationalFact = createOperationalFact;
export const operationalFact = createOperationalFact;
export const buildOperationalFact = createOperationalFact;
export const makeOperationalFact = createOperationalFact;

export function isValidOperationalFact(fact) {
  if (!isPlainObject(fact)) return false;
  if (!ALL_STATES.has(fact.state)) return false;
  if (fact.source !== null && typeof fact.source !== "string") return false;
  if (fact.observed_at !== null && !isDateTime(fact.observed_at)) return false;
  if (fact.kind !== undefined && typeof fact.kind !== "string") return false;
  return true;
}

export function validateOperationalFact(fact) {
  const errors = [];
  if (!isPlainObject(fact)) errors.push("fact must be a plain object");
  if (isPlainObject(fact)) {
    if (!ALL_STATES.has(fact.state)) errors.push("state must be a valid informational state");
    if (fact.source !== null && fact.source !== undefined && typeof fact.source !== "string") errors.push("source must be a string or null");
    if (fact.observed_at !== null && fact.observed_at !== undefined && !isDateTime(fact.observed_at)) errors.push("observed_at must be an ISO date-time or null");
    if (fact.kind !== undefined && typeof fact.kind !== "string") errors.push("kind must be a string");
  }
  return Object.freeze({ valid: errors.length === 0, errors: Object.freeze(errors) });
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/**
 * AC-HU08-01-04: impact condition, basis and provenance.
 * Recognises accredited (partial) impact from a confirmed condition without
 * requiring a resolved root cause. Never invents impact: declared_impact stays
 * unknown unless the source supplies it.
 */
export function accreditedImpact(input = {}) {
  if (!isPlainObject(input)) throw new TypeError("accreditedImpact expects a plain object");
  const condition = input.condition ?? input.condition_fact ?? null;
  const conditionState = isPlainObject(condition) ? (condition.state ?? info.STATE.UNKNOWN) : (condition === null ? info.STATE.UNKNOWN : info.STATE.CONFIRMED);
  const accredited = conditionState === info.STATE.CONFIRMED || conditionState === info.STATE.ABSENT;
  const affected = input.affected ?? input.affected_relations ?? null;
  const affectedFact = isPlainObject(affected)
    ? affected
    : (affected === null ? info.absent("no_affected_relations") : info.confirmed(affected, { basis: "provided" }));
  const declaredImpact = isPlainObject(input.declared_impact) ? input.declared_impact : info.unknown("no_impact_field_in_schema");
  const basis = typeof input.basis === "string" ? input.basis : (isPlainObject(condition) && typeof condition.basis === "string" ? condition.basis : "condition");
  const source = input.source ?? (isPlainObject(condition) ? condition.source : null);
  const observedAt = input.observed_at ?? input.observedAt ?? (isPlainObject(condition) ? condition.observed_at : null);
  const provenance = normalizeProvenance(input.provenance ?? (isPlainObject(condition) ? condition.provenance : null), source, observedAt);
  return Object.freeze({
    condition: isPlainObject(condition) ? freeze(condition) : condition,
    impact_state: accredited ? info.STATE.CONFIRMED : conditionState,
    accredited,
    accreditation: accredited ? IMPACT_ACCREDITATION.ACCREDITED : IMPACT_ACCREDITATION.NOT_ACCREDITED,
    partial: true,
    requires_root_cause: false,
    basis,
    declared_impact: freeze(declaredImpact),
    affected: freeze(affectedFact),
    cardinality: isPlainObject(affectedFact) && affectedFact.state === info.STATE.CONFIRMED && Array.isArray(affectedFact.value)
      ? info.confirmed(new Set(affectedFact.value.map((x) => (isPlainObject(x) ? x.other_work_item_id ?? x.id : x))).size, { basis: "oms.work_item_relation" })
      : info.unknown("impact_unavailable"),
    source,
    observed_at: observedAt,
    provenance,
    reason: accredited ? null : (isPlainObject(condition) ? condition.reason ?? "condition_not_confirmed" : "condition_not_confirmed"),
  });
}

export const impactCondition = accreditedImpact;
export const partialImpact = accreditedImpact;
export const accreditedPartialImpact = accreditedImpact;
export const recognizeImpact = accreditedImpact;

/**
 * Detect a discrepancy between authorized sources for the same subject.
 * Preserves every fact's value, source, observation time, authorization and
 * state. Never resolves or picks a winner.
 */
export function detectDiscrepancy(input = {}) {
  const facts = Array.isArray(input) ? input : (Array.isArray(input.facts) ? input.facts : (Array.isArray(input.sources) ? input.sources : []));
  const normalized = facts.map((f) => (isPlainObject(f) && f.state && f.source !== undefined ? f : createOperationalFact(isPlainObject(f) ? f : { value: f })));
  const subjectId = input.subject_id ?? input.subjectId ?? input.subject ?? (normalized[0]?.subject_id ?? null);
  const kind = input.kind ?? (normalized[0]?.kind ?? null);

  // group by (subject, kind) — all supplied are assumed same subject/kind
  const knownFacts = normalized.filter((f) => f.state === info.STATE.CONFIRMED || f.state === info.STATE.ABSENT);
  const conflictingPairs = [];
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      const a = normalized[i];
      const b = normalized[j];
      // conflict only when both are known and values differ
      const aKnown = a.state === info.STATE.CONFIRMED || a.state === info.STATE.ABSENT;
      const bKnown = b.state === info.STATE.CONFIRMED || b.state === info.STATE.ABSENT;
      if (aKnown && bKnown && !valuesEqual(a.value, b.value)) {
        conflictingPairs.push(Object.freeze({
          left_index: i,
          right_index: j,
          left_source: a.source,
          right_source: b.source,
          left_value: freeze(a.value),
          right_value: freeze(b.value),
          left_observed_at: a.observed_at,
          right_observed_at: b.observed_at,
          field: "value",
        }));
      }
    }
  }
  const hasDiscrepancy = conflictingPairs.length > 0;
  const unavailable = normalized.some((f) => f.state === info.STATE.UNAVAILABLE);
  const unknownOnly = normalized.length > 0 && normalized.every((f) => f.state === info.STATE.UNKNOWN);

  let discrepancyState = DISCREPANCY_STATE.NONE;
  if (normalized.length === 0) discrepancyState = DISCREPANCY_STATE.UNKNOWN;
  else if (unavailable && !hasDiscrepancy) discrepancyState = DISCREPANCY_STATE.UNAVAILABLE;
  else if (unknownOnly) discrepancyState = DISCREPANCY_STATE.UNKNOWN;
  else if (hasDiscrepancy) discrepancyState = DISCREPANCY_STATE.CONFLICT;

  return Object.freeze({
    subject_id: subjectId,
    kind,
    has_discrepancy: hasDiscrepancy,
    discrepancy_state: discrepancyState,
    conflict: hasDiscrepancy,
    facts: Object.freeze(normalized.map(freeze)),
    discrepant_values: hasDiscrepancy
      ? Object.freeze(conflictingPairs.map((p) => Object.freeze({ value: p.left_value, source: p.left_source, observed_at: p.left_observed_at })))
      : Object.freeze([]),
    conflicting_pairs: Object.freeze(conflictingPairs),
    resolved: false,
    resolution: null,
    resolution_basis: "not_resolved_by_inference",
    provenances: Object.freeze(normalized.map((f) => freeze(f.provenance))),
    sources: Object.freeze(normalized.map((f) => f.source)),
    observed_times: Object.freeze(normalized.map((f) => f.observed_at)),
    authorizations: Object.freeze(normalized.map((f) => f.authorization)),
    states: Object.freeze(normalized.map((f) => f.state)),
    count: normalized.length,
  });
}

export const findDiscrepancy = detectDiscrepancy;
export const detectConflict = detectDiscrepancy;
export const discrepancyBetween = detectDiscrepancy;
export const discrepancyBetweenSources = detectDiscrepancy;
export const compareOperationalFacts = detectDiscrepancy;
export const conflictingFacts = detectDiscrepancy;

export function preserveDiscrepantValues(input) {
  const result = detectDiscrepancy(input);
  return Object.freeze({
    preserved: true,
    values: Object.freeze(result.facts.map((f) => freeze(f.value))),
    sources: result.sources,
    observed_times: result.observed_times,
    provenances: result.provenances,
    authorizations: result.authorizations,
    states: result.states,
    discrepancy: result,
  });
}

export const preserveDiscrepancy = preserveDiscrepantValues;
export const preserveBothValues = preserveDiscrepantValues;

export function operationalFactsFromSources(input) {
  const sources = Array.isArray(input) ? input : (Array.isArray(input?.sources) ? input.sources : []);
  return Object.freeze(sources.map((s) => {
    if (isPlainObject(s) && s.state && (s.source !== undefined || s.value !== undefined)) {
      // already a fact-like object
      if (s.source !== undefined && s.value !== undefined && s.state) return createOperationalFact(s);
    }
    return createOperationalFact(isPlainObject(s) ? s : { value: s });
  }));
}

export const factsFromSources = operationalFactsFromSources;
export const normalizeFacts = operationalFactsFromSources;

// A tiny reader wrapper for convenience (isolated, no I/O).
export function createOperationalFactReader({ facts = [] } = {}) {
  const normalized = operationalFactsFromSources(facts);
  return Object.freeze({
    facts: normalized,
    list: () => Object.freeze([...normalized]),
    bySubject: (subjectId) => Object.freeze(normalized.filter((f) => f.subject_id === subjectId)),
    detectDiscrepancy: (subjectId = null) => detectDiscrepancy({ subject_id: subjectId, facts: subjectId ? normalized.filter((f) => f.subject_id === subjectId) : normalized }),
    accreditedImpact: (input = {}) => accreditedImpact(input),
  });
}

export default {
  STATE,
  DISCREPANCY_STATE,
  FACT_KIND,
  IMPACT_ACCREDITATION,
  createOperationalFact,
  normalizeOperationalFact,
  operationalFact,
  buildOperationalFact,
  makeOperationalFact,
  isValidOperationalFact,
  validateOperationalFact,
  accreditedImpact,
  impactCondition,
  partialImpact,
  accreditedPartialImpact,
  recognizeImpact,
  detectDiscrepancy,
  findDiscrepancy,
  detectConflict,
  discrepancyBetween,
  discrepancyBetweenSources,
  compareOperationalFacts,
  conflictingFacts,
  preserveDiscrepantValues,
  preserveDiscrepancy,
  preserveBothValues,
  operationalFactsFromSources,
  factsFromSources,
  normalizeFacts,
  createOperationalFactReader,
};
