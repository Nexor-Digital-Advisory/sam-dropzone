import test from "node:test";
import assert from "node:assert/strict";

import {
  assertNewProjectOwner, auditLegacyProjectOwner, CREATION_OWNER_RULE, deriveCreationOwner,
} from "../src/creation-invariant.mjs";
import { IDS, NOW, principalFor } from "./support/synthetic.mjs";

const principal = principalFor();

test("DEF-01: a new project owner is derived from the verified requesting user", () => {
  const derived = deriveCreationOwner({ principal, now: () => NOW });
  assert.equal(derived.owner.state, "confirmed_unnamed");
  assert.equal(derived.owner.ref, IDS.HUMAN);
  assert.equal(derived.derived_from, IDS.HUMAN);
  assert.equal(derived.executor_used_as_owner, false);
  assert.equal(derived.hardcoded_person, false);
  assert.equal(derived.rule, CREATION_OWNER_RULE.id);
  // The stored owner is a reference, never a display name.
  assert.equal(derived.owner.label, null);

  const named = deriveCreationOwner({ principal, label: "Synthetic Human", labelAuthorized: true, now: () => NOW });
  assert.equal(named.owner.state, "confirmed_named");
  assert.equal(named.owner.label_authorized, true);
});

test("DEF-01: an executor, a body-supplied owner or a non-human requester is rejected", () => {
  assert.throws(() => deriveCreationOwner({ principal, requestedOwnerRef: IDS.HUMAN2, now: () => NOW }),
    (error) => error.code === "conflict" && error.reason === "owner_must_match_requester");
  assert.throws(() => deriveCreationOwner({ principal, requestedOwnerRef: IDS.HUMAN2, executorRef: IDS.HUMAN2, now: () => NOW }),
    (error) => error.code === "conflict");
  assert.throws(() => deriveCreationOwner({ principal: principalFor(IDS.AGENT_PRINCIPAL, { kind: "agent" }), now: () => NOW }),
    (error) => error.code === "not_authorized" && error.reason === "human_requester_required");
  assert.throws(() => deriveCreationOwner({ principal: { ...principal, status: "declared" }, now: () => NOW }),
    (error) => error.code === "identity_unverifiable");
  assert.throws(() => deriveCreationOwner({ principal, label: "Synthetic", labelAuthorized: false, now: () => NOW }),
    (error) => error.code === "invalid_query" && error.reason === "label_requires_authorization");
});

test("DEF-01: absence, unknown and unavailable are not permitted new-project states", () => {
  const base = { code: "PRJ-NEW", name: "New project" };
  for (const state of ["absence_confirmed", "unknown", "unavailable"]) {
    const owner = state === "absence_confirmed"
      ? { state, ref: null, label: null, evidence_ref: "oms.project.owner_id" }
      : { state, ref: null, label: null, evidence_ref: null };
    assert.throws(() => assertNewProjectOwner({ ...base, owner }, { principal }),
      (error) => error.code === "conflict" && error.reason === "owner_required_for_new_project", state);
  }
  const valid = { ...base, owner: { state: "confirmed_unnamed", ref: IDS.HUMAN, executor_used_as_owner: false }, created_by: IDS.HUMAN };
  const verdict = assertNewProjectOwner(valid, { principal });
  assert.equal(verdict.valid, true);
  assert.equal(verdict.owner_ref, IDS.HUMAN);

  assert.throws(() => assertNewProjectOwner({ ...base, owner: { state: "confirmed_unnamed", ref: IDS.HUMAN2 } }, { principal }),
    (error) => error.reason === "owner_must_match_requester");
  assert.throws(() => assertNewProjectOwner({ ...base, owner: { state: "confirmed_unnamed", ref: IDS.HUMAN, executor_used_as_owner: true } }, { principal }),
    (error) => error.reason === "executor_is_not_owner");
});

test("DEF-01: legacy absence is reported as an integrity exception, never backfilled", () => {
  const absent = auditLegacyProjectOwner({ owner: { state: "absence_confirmed" } });
  assert.equal(absent.status, "integrity_exception");
  assert.equal(absent.backfill, false);
  const unknown = auditLegacyProjectOwner({ owner: { state: "unknown" } });
  assert.equal(unknown.status, "unverified");
  assert.equal(unknown.backfill, false);
  const missing = auditLegacyProjectOwner({});
  assert.equal(missing.status, "integrity_exception");
  assert.equal(missing.repairable, false);
  const conforming = auditLegacyProjectOwner({ owner: { state: "confirmed_named", ref: IDS.HUMAN } });
  assert.equal(conforming.status, "conforming");
});
