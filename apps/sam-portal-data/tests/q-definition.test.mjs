import test from "node:test";
import assert from "node:assert/strict";

import {
  applicableElements, assessDefinition, CATEGORIES, DEFINITION_STATES, TYPE_ELEMENTS,
} from "../src/definition-rubric.mjs";
import { createDirectoryReader } from "../src/directory.mjs";
import { IDS, NOW, accessFor, agents, assessments, deployments, principals } from "./support/synthetic.mjs";

const category = CATEGORIES.DETERMINISTIC_SERVICE_WORKER;
const allElements = applicableElements(category).elements;
const present = Object.fromEntries(allElements.map((element) => [element, "present"]));
const base = { rubric_ref: "rubric:definition-v1", evidence_ref: "evidence:definition-1" };
const validation = { validated_by: "Competent owner", validated_at: "2026-12-01T00:00:00Z" };
const record = { version: "2" };

test("DA-14: the ten HU-03-03 oracles keep definition, absence and inference apart", () => {
  // 01 — affirmative inadequacy gives UNDEFINED.
  const inadequate = assessDefinition({
    category, record, assessment: {
      ...base, outcome: "UNDEFINED", evidence_of_inadequacy: true,
      elements: Object.fromEntries(allElements.map((element) => [element, "missing"])),
    },
  });
  assert.equal(inadequate.state, DEFINITION_STATES.UNDEFINED);
  assert.equal(inadequate.pending_elements.length, allElements.length);

  // 02 — recorded required items pending gives PARTIALLY_DEFINED.
  const partial = assessDefinition({
    category, record, assessment: { ...base, elements: { ...present, operating_instructions: "missing" } },
  });
  assert.equal(partial.state, DEFINITION_STATES.PARTIALLY_DEFINED);
  assert.deepEqual([...partial.pending_elements], ["operating_instructions"]);

  // 03 — complete applicable rubric plus recorded validation gives DEFINED.
  const defined = assessDefinition({
    category, record, assessment: { ...base, elements: present, validation },
  });
  assert.equal(defined.state, DEFINITION_STATES.DEFINED);
  assert.equal(defined.version, "2");
  assert.equal(defined.validation.validated_by, "Competent owner");

  // 04 — a label alone cannot certify DEFINED.
  const labelOnly = assessDefinition({ category, record: { ...record, label: "defined" }, assessment: null });
  assert.equal(labelOnly.state, DEFINITION_STATES.UNKNOWN);
  assert.equal(labelOnly.basis, "insufficient_evidence");

  // 05 — a missing applicable rubric yields a limitation, not an asserted state.
  const noRubric = assessDefinition({ category, record, assessment: { evidence_ref: "evidence:1", elements: present, validation } });
  assert.equal(noRubric.state, DEFINITION_STATES.UNKNOWN);
  assert.equal(noRubric.reason, "rubric_not_accredited");

  // 06 — confirmed gaps and version are displayed unchanged.
  const gaps = assessDefinition({
    category, record: { version: "7" }, assessment: { ...base, elements: { ...present, version: "missing", recorded_validation: "missing" } },
  });
  assert.equal(gaps.version, "7");
  assert.deepEqual([...gaps.pending_elements].sort(), ["recorded_validation", "version"]);

  // 07 — insufficient evidence is UNKNOWN, never UNDEFINED.
  const insufficient = assessDefinition({ category, record, assessment: { ...base } });
  assert.equal(insufficient.state, DEFINITION_STATES.UNKNOWN);
  assert.notEqual(insufficient.state, DEFINITION_STATES.UNDEFINED);

  // 08 — DEFINED never implies deployment or health.
  assert.equal(defined.deployment_inferred, false);
  assert.equal(defined.health_inferred, false);
  assert.equal(Object.hasOwn(defined, "deployment"), false);

  // 09 — revoked historical validation is not delivered.
  const revoked = assessDefinition({ category, record, assessment: { ...base, elements: present, validation }, authorization: "revoked" });
  assert.equal(revoked.state, DEFINITION_STATES.WITHHELD);
  assert.equal(revoked.pending_elements.length, 0);

  // 10 — reading never edits or certifies the profile.
  const snapshot = JSON.parse(JSON.stringify({ record, assessment: { ...base, elements: present, validation } }));
  const readOnly = assessDefinition({ category, record: snapshot.record, assessment: snapshot.assessment });
  assert.equal(readOnly.edited, false);
  assert.deepEqual(snapshot, { record, assessment: { ...base, elements: present, validation } });
});

test("DA-14: a recorded outcome cannot override missing validation or recorded gaps", () => {
  const unvalidated = assessDefinition({
    category, record, assessment: { ...base, outcome: "DEFINED", elements: present },
  });
  assert.equal(unvalidated.state, DEFINITION_STATES.UNKNOWN);
  assert.equal(unvalidated.reason, "validation_not_recorded");

  const contradicted = assessDefinition({
    category, record, assessment: { ...base, outcome: "DEFINED", elements: { ...present, mission_objectives: "missing" }, validation },
  });
  assert.equal(contradicted.state, DEFINITION_STATES.UNKNOWN);
  assert.equal(contradicted.reason, "outcome_contradicted_by_recorded_elements");

  const inferredUndefined = assessDefinition({
    category, record, assessment: { ...base, outcome: "UNDEFINED", elements: { ...present, mission_objectives: "missing" } },
  });
  assert.equal(inferredUndefined.state, DEFINITION_STATES.UNKNOWN);
  assert.equal(inferredUndefined.reason, "affirmative_inadequacy_not_recorded");

  const unavailable = assessDefinition({ sourceAvailable: false, category });
  assert.equal(unavailable.state, DEFINITION_STATES.UNAVAILABLE);
});

test("DA-14: type-specific elements apply only to their implementation category", () => {
  assert.equal(TYPE_ELEMENTS[CATEGORIES.DETERMINISTIC_SERVICE_WORKER].includes("model"), false);
  assert.equal(TYPE_ELEMENTS[CATEGORIES.DETERMINISTIC_SERVICE_WORKER].includes("soul_instructions"), false);
  assert.equal(TYPE_ELEMENTS[CATEGORIES.AUTONOMOUS_LLM_AGENT].includes("model"), true);
  assert.equal(TYPE_ELEMENTS[CATEGORIES.INTERACTIVE_ASSISTANT].includes("soul_instructions"), false);

  const reduced = applicableElements(CATEGORIES.AUTONOMOUS_LLM_AGENT, { model: false, tools_mcp: false });
  assert.equal(reduced.elements.includes("model"), false);
  assert.equal(reduced.elements.includes("tools_mcp"), false);
  assert.equal(reduced.elements.includes("platform"), true);

  const unknownCategory = assessDefinition({ category: "invented_type", record, assessment: { ...base, elements: present } });
  assert.equal(unknownCategory.state, DEFINITION_STATES.UNKNOWN);
  assert.equal(unknownCategory.reason, "category_not_established");
});

test("DA-14: the directory reader exposes the rubric verdict without a second evaluator", () => {
  const assessmentRow = {
    agent_profile_id: IDS.AGENT_PROFILE,
    category,
    ...base,
    version: "3",
    elements: present,
    validation,
  };
  const reader = createDirectoryReader({
    principals, agents, assessments: [...assessments, assessmentRow], deployments,
    access: accessFor(), workspaceId: IDS.WS1, now: () => NOW,
  });
  const verdict = reader.definitionState(IDS.AGENT_PROFILE);
  assert.equal(verdict.state, DEFINITION_STATES.DEFINED);
  assert.equal(verdict.rubric_ref, base.rubric_ref);
  assert.equal(verdict.deployment_inferred, false);
});
