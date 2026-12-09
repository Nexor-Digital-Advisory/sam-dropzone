import test from "node:test";
import assert from "node:assert/strict";

import { ownerOf, normalizeLegacyOwner, ownerFacts, displayableOwner, declaredAbsence } from "../src/owner.mjs";
import { coverageOf, countsFor, weakestCoverage, zeroIsConfirmed, COVERAGE } from "../src/coverage.mjs";
import { collectionOf, STATE } from "../src/informational.mjs";
import { IDS } from "./support/synthetic.mjs";

test("DEF-01: the five owner states are explicit and exclusive", () => {
  assert.equal(ownerOf({ state: "unknown" }).state, "unknown");
  assert.equal(ownerOf({ state: "unavailable" }).state, "unavailable");
  assert.equal(ownerOf({ state: "absence_confirmed", evidence_ref: "oms.blocker.owner_id" }).evidence_ref, "oms.blocker.owner_id");
  assert.equal(ownerOf({ state: "confirmed_unnamed", ref: IDS.HUMAN }).label, null);
  assert.equal(ownerOf({ state: "confirmed_named", ref: IDS.HUMAN, label: "Ana", label_authorized: true }).label_authorized, true);

  assert.throws(() => ownerOf({ state: "absence_confirmed" }), { code: "invalid_document" });
  assert.throws(() => ownerOf({ state: "confirmed_named", ref: IDS.HUMAN, label: "Ana" }), { code: "invalid_document" },
    "a label needs an explicit authorization verdict");
  assert.throws(() => ownerOf({ state: "confirmed_unnamed", ref: IDS.HUMAN, label: "Ana", label_authorized: true }), { code: "invalid_document" });
  assert.throws(() => ownerOf({ state: "unknown", label: "Ana", label_authorized: true }), { code: "invalid_document" });
  assert.throws(() => ownerOf({ state: "owner" }), { code: "invalid_document" });
});

test("DEF-01: a null owner is unknown, never an absence", () => {
  const legacy = normalizeLegacyOwner({ owner_principal_id: null, owner_label: null });
  assert.equal(legacy.state, STATE.UNKNOWN);
  assert.equal(legacy.ref, null);
  assert.equal(legacy.evidence_ref, null, "no evidence is claimed for an unrecorded owner");
  assert.equal(legacy.identity_proven, false);

  const unnamed = normalizeLegacyOwner({ owner_principal_id: IDS.HUMAN, owner_label: null });
  assert.equal(unnamed.state, "confirmed_unnamed", "a reference without a name is a confirmed owner");

  const named = normalizeLegacyOwner({ owner_principal_id: IDS.HUMAN, owner_label: "Ana" }, { labelAuthorized: true });
  assert.equal(named.state, "confirmed_named");
  assert.equal(named.label_authorized, true);

  const unauthorized = normalizeLegacyOwner({ owner_principal_id: IDS.HUMAN, owner_label: "Ana" }, { labelAuthorized: false });
  assert.equal(unauthorized.state, "confirmed_named");
  assert.equal(unauthorized.label, "Ana", "the reader keeps the label it must not publish");
  const hidden = displayableOwner(unauthorized);
  assert.equal(hidden.label, null, "an unauthorized name is withheld at serialisation");
  assert.equal(hidden.state, "confirmed_unnamed");
  assert.equal(hidden.ref, IDS.HUMAN);
});

test("DEF-01: an executor is never promoted to owner", () => {
  const facts = ownerFacts({ owner_principal_id: null, owner_label: null });
  assert.equal(facts.state, STATE.UNKNOWN);
  assert.equal(facts.executor_as_owner, false);
  assert.equal(facts.identity_proven, false);
  assert.equal(declaredAbsence("oms.work_item.owner_id").state, "absence_confirmed");
  assert.throws(() => declaredAbsence(""), { code: "invalid_document" });
});

test("DEF-02: coverage is per collection and drives the countable state", () => {
  assert.equal(coverageOf({}), COVERAGE.COMPLETE);
  assert.equal(coverageOf({ complete: false }), COVERAGE.PARTIAL);
  assert.equal(coverageOf({ truncated: true }), COVERAGE.PARTIAL);
  assert.equal(coverageOf({ sourceAvailable: false }), COVERAGE.UNAVAILABLE);
  assert.equal(coverageOf({ complete: null }), COVERAGE.UNKNOWN);
  assert.equal(weakestCoverage([COVERAGE.COMPLETE, COVERAGE.PARTIAL]), COVERAGE.PARTIAL);
  assert.equal(weakestCoverage([COVERAGE.PARTIAL, COVERAGE.UNAVAILABLE]), COVERAGE.UNAVAILABLE);

  assert.equal(zeroIsConfirmed(COVERAGE.COMPLETE, 0), true);
  assert.equal(zeroIsConfirmed(COVERAGE.PARTIAL, 0), false);
  assert.equal(zeroIsConfirmed(COVERAGE.UNAVAILABLE, 0), false);

  const complete = collectionOf({ items: [], total: 0, complete: true });
  assert.equal(complete.coverage, "complete");
  assert.equal(complete.absence, STATE.ABSENT);

  const partial = collectionOf({ items: [], total: 0, complete: false });
  assert.equal(partial.coverage, "partial");
  assert.equal(partial.absence, STATE.UNKNOWN, "an incomplete empty page is not a confirmed zero");
  assert.equal(partial.confirmedEmpty, false);

  const missing = collectionOf({ basis: "unavailable" });
  assert.equal(missing.coverage, "unavailable");
  assert.equal(missing.total, null);
});
