import test from "node:test";
import assert from "node:assert/strict";

import * as OF from "../src/operational-facts.mjs";
import { STATE } from "../src/informational.mjs";

test("createOperationalFact preserves value, source, observed_at, authorization and state", () => {
  const fact = OF.createOperationalFact({
    id: "f1",
    subject_id: "blocker-1",
    kind: "impact",
    value: 3,
    source: "postgresql:oms",
    observed_at: "2026-12-09T10:00:00.000Z",
    authorization: { granted: true, basis: "oms.blocker" },
    state: STATE.CONFIRMED,
    basis: "oms.blocker.work_item_id",
    reason: null,
    provenance: { source: "postgresql:oms", tables: ["oms.blocker"] },
  });
  assert.equal(fact.value, 3);
  assert.equal(fact.source, "postgresql:oms");
  assert.equal(fact.observed_at, "2026-12-09T10:00:00.000Z");
  assert.equal(fact.state, STATE.CONFIRMED);
  assert.equal(fact.authorization.granted, true);
  assert.equal(fact.provenance.source, "postgresql:oms");
  assert.equal(fact.kind, "impact");
  // frozen
  assert.throws(() => { fact.value = 9; });
});

test("createOperationalFact does not coerce missing value to 0/false/empty", () => {
  const fact = OF.createOperationalFact({ source: "s", state: STATE.UNKNOWN });
  assert.equal(fact.value, null);
  assert.equal(fact.state, STATE.UNKNOWN);
  const v = OF.validateOperationalFact(fact);
  assert.equal(v.valid, true);
});

test("aliases exist", () => {
  assert.equal(typeof OF.normalizeOperationalFact, "function");
  assert.equal(typeof OF.operationalFact, "function");
  assert.equal(typeof OF.buildOperationalFact, "function");
});

test("validateOperationalFact rejects bad state", () => {
  const r = OF.validateOperationalFact({ state: "bogus", source: "s", observed_at: null });
  assert.equal(r.valid, false);
  assert.ok(r.errors.length > 0);
});

test("isValidOperationalFact", () => {
  const f = OF.createOperationalFact({ source: "s", state: STATE.CONFIRMED, value: 1, observed_at: "2026-12-09T10:00:00.000Z" });
  assert.equal(OF.isValidOperationalFact(f), true);
  assert.equal(OF.isValidOperationalFact({}), false);
});

test("accreditedImpact: partial impact accredited from confirmed condition, no root cause required", () => {
  const cond = OF.createOperationalFact({ kind: "condition", value: "blocked", source: "oms.blocker", state: STATE.CONFIRMED, observed_at: "2026-12-09T10:00:00.000Z" });
  const imp = OF.accreditedImpact({ condition: cond, basis: "oms.blocker.blocker_type" });
  assert.equal(imp.accredited, true);
  assert.equal(imp.partial, true);
  assert.equal(imp.requires_root_cause, false);
  // impact never invented
  assert.equal(imp.declared_impact.state, STATE.UNKNOWN);
  assert.equal(imp.impact_state, STATE.CONFIRMED);
});

test("accreditedImpact: not accredited when condition unknown", () => {
  const cond = OF.createOperationalFact({ kind: "condition", value: null, source: "oms.blocker", state: STATE.UNKNOWN });
  const imp = OF.accreditedImpact({ condition: cond });
  assert.equal(imp.accredited, false);
  assert.equal(imp.impact_state, STATE.UNKNOWN);
});

test("accreditedImpact aliases", () => {
  assert.equal(typeof OF.impactCondition, "function");
  assert.equal(typeof OF.partialImpact, "function");
});

test("detectDiscrepancy: no conflict when values equal", () => {
  const f1 = OF.createOperationalFact({ subject_id: "x", kind: "cause", value: "dep", source: "srcA", state: STATE.CONFIRMED, observed_at: "2026-12-09T10:00:00.000Z" });
  const f2 = OF.createOperationalFact({ subject_id: "x", kind: "cause", value: "dep", source: "srcB", state: STATE.CONFIRMED, observed_at: "2026-12-09T11:00:00.000Z" });
  const d = OF.detectDiscrepancy({ subject_id: "x", facts: [f1, f2] });
  assert.equal(d.has_discrepancy, false);
  assert.equal(d.discrepancy_state, OF.DISCREPANCY_STATE.NONE);
  assert.equal(d.resolved, false);
  assert.equal(d.facts.length, 2);
});

test("detectDiscrepancy: conflict preserved, both values kept, not resolved", () => {
  const f1 = OF.createOperationalFact({ subject_id: "x", kind: "cause", value: "dep", source: "srcA", state: STATE.CONFIRMED, observed_at: "2026-12-09T10:00:00.000Z" });
  const f2 = OF.createOperationalFact({ subject_id: "x", kind: "cause", value: "quota", source: "srcB", state: STATE.CONFIRMED, observed_at: "2026-12-09T11:00:00.000Z" });
  const d = OF.detectDiscrepancy({ subject_id: "x", facts: [f1, f2] });
  assert.equal(d.has_discrepancy, true);
  assert.equal(d.discrepancy_state, OF.DISCREPANCY_STATE.CONFLICT);
  assert.equal(d.resolved, false);
  assert.equal(d.resolution, null);
  assert.equal(d.conflicting_pairs.length, 1);
  // both values preserved
  const vals = d.facts.map((f) => f.value);
  assert.deepEqual(vals, ["dep", "quota"]);
  // provenances preserved
  assert.equal(d.provenances[0].source ?? d.facts[0].source, "srcA");
});

test("preserveDiscrepantValues keeps both", () => {
  const f1 = OF.createOperationalFact({ subject_id: "x", value: "a", source: "s1", state: STATE.CONFIRMED });
  const f2 = OF.createOperationalFact({ subject_id: "x", value: "b", source: "s2", state: STATE.CONFIRMED });
  const p = OF.preserveDiscrepantValues([f1, f2]);
  assert.equal(p.preserved, true);
  assert.deepEqual(p.values, ["a", "b"]);
});

test("detectDiscrepancy accepts array input", () => {
  const f1 = OF.createOperationalFact({ value: 1, source: "s1", state: STATE.CONFIRMED });
  const f2 = OF.createOperationalFact({ value: 2, source: "s2", state: STATE.CONFIRMED });
  const d = OF.detectDiscrepancy([f1, f2]);
  assert.equal(d.has_discrepancy, true);
});

test("operationalFactsFromSources normalizes", () => {
  const facts = OF.operationalFactsFromSources([{ value: 5, source: "s", state: STATE.CONFIRMED }, { value: 6, source: "s2" }]);
  assert.equal(facts.length, 2);
  assert.equal(facts[0].value, 5);
  assert.equal(facts[1].state, STATE.UNKNOWN);
});

test("createOperationalFactReader", () => {
  const f1 = OF.createOperationalFact({ subject_id: "x", value: 1, source: "s1", state: STATE.CONFIRMED });
  const f2 = OF.createOperationalFact({ subject_id: "x", value: 2, source: "s2", state: STATE.CONFIRMED });
  const r = OF.createOperationalFactReader({ facts: [f1, f2] });
  assert.equal(r.facts.length, 2);
  const d = r.detectDiscrepancy("x");
  assert.equal(d.has_discrepancy, true);
});

test("discrepancy unavailable when source unavailable and no conflict", () => {
  const f1 = OF.createOperationalFact({ value: null, source: "s1", state: STATE.UNAVAILABLE });
  const d = OF.detectDiscrepancy({ facts: [f1] });
  assert.equal(d.discrepancy_state, OF.DISCREPANCY_STATE.UNAVAILABLE);
});

test("frozen exports", () => {
  assert.ok(Object.isFrozen(OF.DISCREPANCY_STATE));
  assert.ok(Object.isFrozen(OF.IMPACT_ACCREDITATION));
});

test("default export", () => {
  assert.equal(typeof OF.default.createOperationalFact, "function");
});
