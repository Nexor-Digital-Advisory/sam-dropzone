// DA-26 / HU-09-04 — simplified original-source opening policy (D-I1-07).
//
// Opening is a governed navigation, not a fetch. The policy validates an HTTPS
// destination, a recognized provider, the absence of credentials and arbitrary
// redirects, and a current independent authorization at the moment of opening. It
// never returns a protected URL when disclosure is denied, never reuses a cached grant
// and never claims that content was read when only navigation was launched.

import { isPlainObject } from "./validate.mjs";

export const PROVIDERS = Object.freeze({
  // `app.notion.com` is admitted as an EXACT hostname only (Director
  // amendment to ASG-005): no blanket `notion.com` suffix and no arbitrary
  // subdomains. The suffix match below is disabled for this entry.
  notion: Object.freeze(["notion.so", "notion.site", "app.notion.com"]),
  github: Object.freeze(["github.com", "gist.github.com", "raw.githubusercontent.com"]),
});

const REDIRECT_PARAMS = Object.freeze(["redirect", "redirect_uri", "redirect_url", "url", "next", "target", "continue", "return"]);

export const OPENING_POLICY = Object.freeze({
  id: "hu-09-04.simplified-opening.v1",
  source: "HU-09-04 / D-I1-07",
  schemes: ["https"],
  recognized_providers: PROVIDERS,
  reject_userinfo: true,
  reject_unrecognized_redirect: true,
  disclosure_requires_authorization: true,
  independent_reauthorization: true,
  cached_grant: false,
  navigation_vs_content: true,
  historical_revision_labelled: true,
  treat_content_as_data: true,
  no_secret_forwarding: true,
  new_proxy: false,
  new_identity_provider: false,
  automated_content_fetch: false,
  document_copy: false,
  write_or_delete: false,
});

function providerOf(value, providers = PROVIDERS) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const hostname = url.hostname.toLowerCase();
  for (const [provider, domains] of Object.entries(providers)) {
    for (const domain of domains) {
      if (domain === "app.notion.com") {
        if (hostname === domain) return provider;
      } else if (hostname === domain || hostname.endsWith(`.${domain}`)) {
        return provider;
      }
    }
  }
  return null;
}

/**
 * Validate a destination without dereferencing it.
 * @returns {{admissible: boolean, reason: string|null, href: string|null, provider: string|null, hostname: string|null}}
 */
export function assessDestination(value, { providers = PROVIDERS } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return Object.freeze({ admissible: false, reason: "destination_missing", href: null, provider: null, hostname: null });
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return Object.freeze({ admissible: false, reason: "destination_not_absolute", href: null, provider: null, hostname: null });
  }
  if (url.protocol !== "https:") {
    return Object.freeze({ admissible: false, reason: "scheme_not_https", href: null, provider: null, hostname: null });
  }
  if (url.username || url.password) {
    return Object.freeze({ admissible: false, reason: "credentials_in_url", href: null, provider: null, hostname: null });
  }
  if (url.port !== "" && url.port !== "443") {
    return Object.freeze({ admissible: false, reason: "port_not_admissible", href: null, provider: null, hostname: null });
  }
  const provider = providerOf(url.href, providers);
  if (provider === null) {
    return Object.freeze({ admissible: false, reason: "provider_not_recognized", href: null, provider: null, hostname: url.hostname });
  }
  for (const name of REDIRECT_PARAMS) {
    const target = url.searchParams.get(name);
    if (target === null) continue;
    // A relative same-origin path is not an arbitrary redirect; anything that parses as
    // an absolute URL to another host is.
    if (target.startsWith("/") && !target.startsWith("//")) continue;
    let parsed = null;
    try {
      parsed = new URL(target, url);
    } catch {
      return Object.freeze({ admissible: false, reason: "arbitrary_redirect", href: null, provider, hostname: url.hostname });
    }
    if (providerOf(parsed.href, providers) !== provider) {
      return Object.freeze({ admissible: false, reason: "arbitrary_redirect", href: null, provider, hostname: url.hostname });
    }
  }
  return Object.freeze({ admissible: true, reason: null, href: url.href, provider, hostname: url.hostname });
}

function denial(reason, { provider = null, checkedAt = null } = {}) {
  return Object.freeze({
    state: "denied",
    reason,
    href: null,
    provider,
    checked_at: checkedAt,
    cached: false,
    navigation: "not_launched",
    content_read: false,
    destination_verified: false,
    instructions_are_data: true,
    secrets_transferred: false,
  });
}

function unavailable(reason, { provider = null, checkedAt = null } = {}) {
  return Object.freeze({
    state: "unavailable",
    reason,
    href: null,
    provider,
    checked_at: checkedAt,
    cached: false,
    navigation: "not_launched",
    content_read: false,
    destination_verified: false,
    instructions_are_data: true,
    secrets_transferred: false,
  });
}

/**
 * Evaluate an opening request. Returns a verdict; the caller maps a denial to a safe
 * error when it owns the HTTP boundary.
 *
 * @param {object} input
 * @param {object} input.principal verified principal
 * @param {object} input.document oms.document_ref-shaped row
 * @param {object} input.authorizations { canOpen, canDisclose? } evaluated now
 * @param {object} [input.access] access control with authorize()
 * @param {() => number} [input.now]
 */
export function evaluateOpen({
  principal,
  document,
  authorizations,
  access = null,
  now = Date.now,
  providers = PROVIDERS,
} = {}) {
  if (!isPlainObject(document)) return denial("document_not_established");
  const checkedAt = new Date(typeof now === "function" ? now() : now).toISOString();

  if (document.broken_link === true) return unavailable("broken_link", { checkedAt });
  if (document.source_available === false) return unavailable("source_unavailable", { checkedAt });
  if (document.status !== undefined && document.status !== null && document.status !== "active") {
    return denial("document_not_active", { checkedAt });
  }
  if (document.rag_eligibility === "excluded") return denial("rag_excluded", { checkedAt });

  if (!isPlainObject(authorizations) || typeof authorizations.canOpen !== "function") {
    return denial("no_open_policy", { checkedAt });
  }

  if (access && typeof access.authorize === "function") {
    try {
      access.authorize(principal, {
        workspace_id: document.workspace_id,
        resource_type: "references",
        resource_id: document.id ?? null,
      });
    } catch (error) {
      return denial(error?.code === "revoked" ? "revocation_at_open" : "authorization_unverifiable", { checkedAt });
    }
  }

  let allowed;
  try {
    allowed = authorizations.canOpen({ principal, document: Object.freeze({ ...document }) }) === true;
  } catch {
    allowed = false;
  }
  if (!allowed) return denial("open_denied", { checkedAt });

  // Disclosure of the destination is a separate authorization from opening it.
  let disclosable = true;
  if (typeof authorizations.canDisclose === "function") {
    try {
      disclosable = authorizations.canDisclose({ principal, document: Object.freeze({ ...document }) }) === true;
    } catch {
      disclosable = false;
    }
  }
  if (!disclosable) return denial("destination_not_disclosable", { checkedAt });

  const destination = assessDestination(document.canonical_url, { providers });
  if (!destination.admissible) return denial(destination.reason, { provider: destination.provider, checkedAt });

  const historical = document.revision_is_current === false || document.current === false;
  return Object.freeze({
    state: "authorized",
    reason: null,
    href: destination.href,
    provider: destination.provider,
    hostname: destination.hostname,
    checked_at: checkedAt,
    cached: false,
    navigation: "launched",
    // Navigation was requested; no content was fetched by SAM.
    content_read: false,
    destination_verified: true,
    historical,
    warning: historical ? "historical_revision_not_current" : null,
    basis: "independent_reauthorization",
    instructions_are_data: true,
    secrets_transferred: false,
    disclosure: "authorized",
  });
}

export { providerOf };
