import test from "node:test";
import assert from "node:assert/strict";

import { createReferenceReader } from "../src/references.mjs";
import { STATE } from "../src/informational.mjs";
import {
  IDS, NOW, principalFor, accessFor, documents, versions, evidenceRows, outcomes, principals,
} from "./support/synthetic.mjs";

const principal = principalFor();
const access = accessFor();
const allowAll = { canOpen: () => true };

function reader(options = {}) {
  return createReferenceReader({
    documents, versions, evidence: [...evidenceRows], outcomes,
    principals, access, workspaceId: IDS.WS1, authorizations: allowAll,
    now: () => NOW, ...options,
  });
}

test("DA-23 lists authorized references for an element", () => {
  const result = reader().forElement(principal, { project_id: IDS.PROJECT_A, work_item_id: IDS.TASK_A });
  assert.equal(result.state, STATE.CONFIRMED);
  assert.equal(result.documents.state, STATE.CONFIRMED);
  assert.equal(result.documents.total, 2);
  assert.equal(result.documents.items[0].id, IDS.DOC_1);
  assert.equal(result.evidence.total, 1);
  assert.equal(result.evidence.items[0].relation.value, IDS.TASK_A);
  assert.equal(result.work_item_document_link.state, STATE.UNKNOWN, "the baseline has no document-to-work-item relation");
  assert.equal(result.work_item_document_link.reason, "no_relation_in_baseline_schema");

  const insecure = reader().forElement(principal, { project_id: IDS.PROJECT_B });
  assert.equal(insecure.documents.items[0].canonical_url.state, STATE.WITHHELD, "a non-https reference is not projected as openable");

  assert.throws(() => reader().forElement(principal, {}), (error) => error.code === "invalid_query");
  const missing = reader({ documents: null }).forElement(principal, { project_id: IDS.PROJECT_A });
  assert.equal(missing.state, STATE.UNAVAILABLE);
});

test("DA-24 distinguishes recent from approved versions", () => {
  const provenance = reader().provenance(principal, IDS.DOC_1);
  assert.equal(provenance.versions.total, 3);
  assert.equal(provenance.current.value.version_label, "v3", "the most recent captured version");
  assert.equal(provenance.approved.value.version_label, "v1", "the approved version is a different fact");
  assert.equal(provenance.recent_is_approved.value, false);
  assert.equal(provenance.multiple_approved, false);
  assert.equal(provenance.vigent.state, STATE.CONFIRMED);
  assert.equal(provenance.vigent.value, true);
  assert.equal(provenance.document.canonical_url.state, STATE.CONFIRMED);
  assert.equal(provenance.provenance.tables.includes("oms.document_version"), true);

  const noVersions = reader().provenance(principal, IDS.DOC_2);
  assert.equal(noVersions.current.state, STATE.ABSENT);
  assert.equal(noVersions.approved.state, STATE.ABSENT);
  assert.equal(noVersions.recent_is_approved.state, STATE.UNKNOWN);
  assert.equal(noVersions.vigent.state, STATE.UNKNOWN);

  const missing = reader({ versions: null }).provenance(principal, IDS.DOC_1);
  assert.equal(missing.versions.state, STATE.UNAVAILABLE);
  assert.throws(() => reader().provenance(principal, "90000000-0000-4000-8000-0000000009ff"), (error) => error.code === "not_found");
});

test("DA-25 keeps evidentiary dimensions separate", () => {
  const value = reader().evidentiaryValue(principal, IDS.EVIDENCE_1);
  assert.equal(value.dimensions.reference.state, STATE.CONFIRMED);
  assert.equal(value.dimensions.artifact.state, STATE.CONFIRMED);
  assert.equal(value.dimensions.artifact.value.url, "https://example.test/run-1");
  assert.equal(value.dimensions.reported_result.state, STATE.UNKNOWN, "a reported result is not recorded in the baseline");
  assert.equal(value.dimensions.verification.state, STATE.CONFIRMED);
  assert.equal(value.dimensions.verification.value.verified_by, IDS.HUMAN2);
  assert.equal(value.dimensions.acceptance.state, STATE.CONFIRMED);
  assert.equal(value.dimensions.acceptance.value, false);
  assert.equal(value.distinct, true);
  assert.equal(value.collapsed, false);
  assert.equal(value.artifact_is_acceptance, false, "an artifact never implies acceptance");

  const noOutcomes = reader({ outcomes: null }).evidentiaryValue(principal, IDS.EVIDENCE_1);
  assert.equal(noOutcomes.dimensions.acceptance.state, STATE.UNKNOWN);

  assert.throws(() => reader().evidentiaryValue(principal, "90000000-0000-4000-8000-0000000009ff"), (error) => error.code === "not_found");
});

test("DA-26 reauthorizes the original source at open time", () => {
  const opened = reader().resolveOriginal(principal, IDS.DOC_1);
  assert.equal(opened.state, "authorized");
  assert.equal(opened.href, "https://www.notion.so/synthetic/doc-1");
  assert.equal(opened.provider, "notion");
  assert.equal(opened.navigation, "launched");
  assert.equal(opened.content_read, false, "opening a tab is not proof that content was read");
  assert.equal(opened.instructions_are_data, true);
  assert.equal(opened.basis, "independent_reauthorization");
  assert.equal(opened.cached, false);
  assert.equal(opened.checked_at, new Date(NOW).toISOString());

  assert.throws(
    () => reader({ authorizations: { canOpen: () => false } }).resolveOriginal(principal, IDS.DOC_1),
    (error) => error.code === "not_authorized" && error.reason === "open_denied",
  );
  assert.throws(
    () => reader().resolveOriginal(principal, IDS.DOC_2),
    (error) => error.code === "not_authorized" && error.reason === "rag_excluded",
  );
  assert.throws(
    () => reader().resolveOriginal(principal, IDS.DOC_HTTP),
    (error) => error.code === "invalid_reference" && error.reason === "url_not_admissible",
  );
  assert.throws(
    () => reader({ authorizations: null }).resolveOriginal(principal, IDS.DOC_1),
    (error) => error.code === "not_authorized" && error.reason === "no_open_policy",
  );

  const throwingPolicy = reader({ authorizations: { canOpen: () => { throw new Error("policy unavailable"); } } });
  assert.throws(() => throwingPolicy.resolveOriginal(principal, IDS.DOC_1), (error) => error.code === "not_authorized",
    "a failing policy denies instead of opening");
});
