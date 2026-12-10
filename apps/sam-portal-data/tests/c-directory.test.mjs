import test from "node:test";
import assert from "node:assert/strict";

import { createDirectoryReader } from "../src/directory.mjs";
import { STATE } from "../src/informational.mjs";
import {
  IDS, NOW, principalFor, accessFor, principals, agents, deployments, assessments,
} from "./support/synthetic.mjs";

const principal = principalFor();
const access = accessFor();

function reader(options = {}) {
  return createDirectoryReader({
    principals, agents, deployments, assessments, exceptions: [],
    access, workspaceId: IDS.WS1, now: () => NOW, ...options,
  });
}

test("DA-12 lists the authorized directory without name merging", () => {
  const page = reader().list(principal);
  assert.equal(page.resource, "directory");
  assert.equal(page.counts.total, 5, "two logical agents plus three principals without a profile");
  assert.equal(page.counts.basis, "scoped_rows");
  assert.equal(page.coverage.complete, true);

  const agentsOnly = reader().list(principal, { kind: "agent" });
  assert.equal(agentsOnly.items.length, 2);
  const humans = reader().list(principal, { kind: "human" });
  assert.equal(humans.items.length, 2);

  const search = reader().list(principal, { q: "Agent Alpha" });
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].agent_profile_id, IDS.AGENT_PROFILE);

  const paged = reader().list(principal, { limit: 2 });
  assert.equal(paged.pagination.returned, 2);
  assert.equal(paged.pagination.has_more, true);
  assert.equal(paged.counts.total, 5);

  assert.throws(() => reader().list(principalFor(IDS.HUMAN2)), (error) => error.code === "not_authorized");
  assert.throws(() => reader().list(principal, { unexpected: "x" }), (error) => error.code === "invalid_query");

  const missing = createDirectoryReader({ access, workspaceId: IDS.WS1, now: () => NOW }).list(principal);
  assert.equal(missing.coverage.state, STATE.UNAVAILABLE);
  assert.equal(missing.counts.total, null);
});

test("DA-13 maps logical identity, principal and profile separately", () => {
  const byPrincipal = reader().resolve(principal, { principal_id: IDS.AGENT_PRINCIPAL });
  assert.equal(byPrincipal.matched_by, "principal_id");
  assert.equal(byPrincipal.actor.kind, "agent");
  assert.equal(byPrincipal.actor.agent_profile_id, IDS.AGENT_PROFILE);
  assert.equal(byPrincipal.actor.principal.id, IDS.AGENT_PRINCIPAL);
  assert.equal(byPrincipal.actor.principal.attributes.state, STATE.WITHHELD, "an attribute carrying a secret is not projected");

  const byProfile = reader().resolve(principal, { agent_profile_id: IDS.AGENT_PROFILE });
  assert.equal(byProfile.matched_by, "agent_profile_id");
  assert.equal(byProfile.actor.principal_id, IDS.AGENT_PRINCIPAL);

  const human = reader().resolve(principal, { principal_id: IDS.HUMAN });
  assert.equal(human.actor.kind, "human");
  assert.equal(human.actor.agent_profile_id, null);
  assert.equal(human.actor.principal_id, IDS.HUMAN);

  const orphanProfile = reader().resolve(principal, { agent_profile_id: IDS.AGENT_RETIRED });
  assert.equal(orphanProfile.actor.principal.state, STATE.ABSENT, "no principal link is a confirmed absence on the profile");

  assert.throws(() => reader().resolve(principal, { name: "Agent Alpha" }), (error) => error.code === "invalid_query");
  assert.throws(() => reader().resolve(principal, {}), (error) => error.code === "invalid_query");
  assert.throws(() => reader().resolve(principal, { principal_id: "90000000-0000-4000-8000-0000000009ff" }), (error) => error.code === "not_found");
});

test("DA-14 keeps definition state unknown without accredited evidence", () => {
  const accredited = reader().definitionState(IDS.AGENT_PROFILE);
  assert.equal(accredited.state, STATE.CONFIRMED);
  assert.equal(accredited.value.outcome, "met");
  assert.equal(accredited.value.rubric_ref, "rubric:agent-v1");

  const unaccredited = reader().definitionState(IDS.AGENT_RETIRED);
  assert.equal(unaccredited.state, STATE.UNKNOWN, "an outcome without rubric and evidence does not establish definition");
  assert.equal(unaccredited.value, null);

  const absentSource = reader({ assessments: null }).definitionState(IDS.AGENT_PROFILE);
  assert.equal(absentSource.state, STATE.UNKNOWN);
  assert.equal(absentSource.reason, "no_accredited_assessment");

  assert.throws(() => reader().definitionState("90000000-0000-4000-8000-0000000009ff"), (error) => error.code === "not_found");
});

test("DA-15 reads deployments with observed freshness", () => {
  const one = reader().deployments(principal, IDS.AGENT_PROFILE);
  assert.equal(one.state, STATE.CONFIRMED);
  assert.equal(one.total, 1);
  assert.equal(one.items[0].deployment_code, "dep-alpha-1");
  assert.equal(one.items[0].deployed_version.value, "1.0.0");
  assert.equal(one.items[0].freshness.state, STATE.CONFIRMED);
  assert.equal(one.items[0].freshness.age_ms, 7 * 86_400_000);

  const two = reader().deployments(principal, IDS.AGENT_RETIRED);
  assert.equal(two.total, 2);

  const missingSource = createDirectoryReader({ principals, agents, access, workspaceId: IDS.WS1, now: () => NOW })
    .deployments(principal, IDS.AGENT_PROFILE);
  assert.equal(missingSource.state, STATE.UNAVAILABLE);
  assert.equal(missingSource.total, null);

  assert.throws(() => reader().deployments(principal, "90000000-0000-4000-8000-0000000009ff"), (error) => error.code === "not_found");
});

test("DA-16 keeps operational dimensions independent", () => {
  const situation = reader().situation(principal, IDS.AGENT_PROFILE);
  assert.equal(situation.dimensions.definition.state, STATE.CONFIRMED);
  assert.equal(situation.dimensions.deployment.state, STATE.CONFIRMED);
  assert.equal(situation.dimensions.deployment.value, "deployed");
  assert.equal(situation.dimensions.operational.state, STATE.UNKNOWN, "deployment status does not imply runtime health");
  assert.equal(situation.dimensions.freshness.state, STATE.CONFIRMED);
  assert.equal(situation.dimensions.evidence.state, STATE.CONFIRMED);
  assert.deepEqual(situation.dimensions.evidence.value, ["evidence:agent-v1"]);
  assert.equal(situation.distinct, true);
  assert.equal(situation.health_inferred, false);
  assert.notEqual(situation.dimensions.operational.state, situation.dimensions.deployment.state);

  const retired = reader().situation(principal, IDS.AGENT_RETIRED);
  assert.equal(retired.dimensions.definition.state, STATE.UNKNOWN);
  assert.equal(retired.dimensions.deployment.state, STATE.CONFIRMED);
  assert.equal(retired.declared_status.value, "retired", "the declared status stays visible but does not define the assessment");
});

test("DA-17 reports conflicts and history without survivors", () => {
  const exceptions = reader().exceptions(principal);
  assert.equal(exceptions.state, STATE.CONFIRMED);
  assert.equal(exceptions.total, 3, "two conflicts and one orphan are recorded for the retired profile");
  assert.deepEqual(
    new Set(exceptions.items.map((item) => item.kind)),
    new Set(["conflict", "orphan"]),
  );
  for (const item of exceptions.items) {
    assert.equal(item.survivor, null, "no surviving identity is inferred");
    assert.equal(item.merged, false);
  }
  assert.equal(exceptions.survivor_inference, false);

  const history = reader().history(principal, IDS.AGENT_RETIRED);
  assert.equal(history.state, STATE.CONFIRMED);
  assert.equal(history.items.length, 2);
  assert.equal(history.items[0].id, IDS.DEPLOYMENT_3, "most recent observation first");
  assert.equal(history.items[1].id, IDS.DEPLOYMENT_2);
  assert.equal(history.selected_survivor, null);
  assert.equal(history.merged, false);
  assert.equal(history.distinct_versions, true);

  const missing = createDirectoryReader({ principals, agents, access, workspaceId: IDS.WS1, now: () => NOW })
    .exceptions(principal);
  assert.equal(missing.state, STATE.CONFIRMED);
  assert.equal(missing.source_complete, false, "deployment conflicts cannot be claimed without the deployment source");
  assert.equal(missing.total, 1);
  assert.equal(missing.items[0].kind, "orphan");
  assert.equal(missing.items[0].survivor, null);
});
