import test from "node:test";
import assert from "node:assert/strict";

import { assessDestination, evaluateOpen, OPENING_POLICY } from "../src/open-policy.mjs";
import { IDS, NOW, principalFor } from "./support/synthetic.mjs";

const principal = principalFor();
const document = Object.freeze({
  id: IDS.DOC_1,
  workspace_id: IDS.WS1,
  canonical_url: "https://www.notion.so/synthetic/doc-1",
  status: "active",
  rag_eligibility: "included",
});

test("DA-26: only an HTTPS destination on a recognized provider is admissible", () => {
  assert.equal(assessDestination("https://www.notion.so/page").provider, "notion");
  assert.equal(assessDestination("https://github.com/org/repo").provider, "github");
  assert.equal(assessDestination("https://gist.github.com/user/1").provider, "github");

  for (const [url, reason] of [
    ["http://www.notion.so/page", "scheme_not_https"],
    ["https://user:pass@www.notion.so/page", "credentials_in_url"],
    ["https://evil.example/page", "provider_not_recognized"],
    ["javascript:alert(1)", "scheme_not_https"],
    ["/relative/page", "destination_not_absolute"],
    ["https://www.notion.so:8443/page", "port_not_admissible"],
    ["https://www.notion.so/page?redirect=https://evil.example/steal", "arbitrary_redirect"],
    ["", "destination_missing"],
  ]) {
    const verdict = assessDestination(url);
    assert.equal(verdict.admissible, false, url);
    assert.equal(verdict.reason, reason, url);
    assert.equal(verdict.href, null, "a rejected destination is never returned");
  }
  assert.equal(assessDestination("https://www.notion.so/page?redirect=/next").admissible, true);
  assert.equal(OPENING_POLICY.automated_content_fetch, false);
});

test("DA-26: a permitted opening reports navigation, not a content read", () => {
  const verdict = evaluateOpen({
    principal, document, authorizations: { canOpen: () => true }, now: () => NOW,
  });
  assert.equal(verdict.state, "authorized");
  assert.equal(verdict.href, "https://www.notion.so/synthetic/doc-1");
  assert.equal(verdict.provider, "notion");
  assert.equal(verdict.navigation, "launched");
  assert.equal(verdict.content_read, false);
  assert.equal(verdict.destination_verified, true);
  assert.equal(verdict.cached, false);
  assert.equal(verdict.instructions_are_data, true);
  assert.equal(verdict.secrets_transferred, false);
  assert.equal(Object.hasOwn(verdict, "content"), false, "no content is fetched or returned");
});

test("DA-26: disclosure, reauthorization and revocation are independent decisions", () => {
  const hidden = evaluateOpen({
    principal, document,
    authorizations: { canOpen: () => true, canDisclose: () => false },
    now: () => NOW,
  });
  assert.equal(hidden.state, "denied");
  assert.equal(hidden.reason, "destination_not_disclosable");
  assert.equal(hidden.href, null, "a protected URL is not disclosed");

  const denied = evaluateOpen({ principal, document, authorizations: { canOpen: () => false }, now: () => NOW });
  assert.equal(denied.reason, "open_denied");
  assert.equal(denied.href, null);

  const noPolicy = evaluateOpen({ principal, document, authorizations: null, now: () => NOW });
  assert.equal(noPolicy.reason, "no_open_policy");

  const throwing = evaluateOpen({ principal, document, authorizations: { canOpen: () => { throw new Error("down"); } }, now: () => NOW });
  assert.equal(throwing.state, "denied");

  const revoked = evaluateOpen({
    principal, document,
    authorizations: { canOpen: () => true },
    access: { authorize: () => { throw Object.assign(new Error("revoked"), { code: "revoked" }); } },
    now: () => NOW,
  });
  assert.equal(revoked.reason, "revocation_at_open");
  assert.equal(revoked.href, null);
});

test("DA-26: broken link, outage and historical revision have distinct safe answers", () => {
  const broken = evaluateOpen({
    principal, document: { ...document, broken_link: true }, authorizations: { canOpen: () => true }, now: () => NOW,
  });
  assert.equal(broken.state, "unavailable");
  assert.equal(broken.reason, "broken_link");
  assert.equal(broken.href, null);

  const outage = evaluateOpen({
    principal, document: { ...document, source_available: false }, authorizations: { canOpen: () => true }, now: () => NOW,
  });
  assert.equal(outage.reason, "source_unavailable");

  const historical = evaluateOpen({
    principal, document: { ...document, revision_is_current: false }, authorizations: { canOpen: () => true }, now: () => NOW,
  });
  assert.equal(historical.state, "authorized");
  assert.equal(historical.historical, true);
  assert.equal(historical.warning, "historical_revision_not_current");

  const inactive = evaluateOpen({
    principal, document: { ...document, status: "archived" }, authorizations: { canOpen: () => true }, now: () => NOW,
  });
  assert.equal(inactive.reason, "document_not_active");

  const excluded = evaluateOpen({
    principal, document: { ...document, rag_eligibility: "excluded" }, authorizations: { canOpen: () => true }, now: () => NOW,
  });
  assert.equal(excluded.reason, "rag_excluded");
});
