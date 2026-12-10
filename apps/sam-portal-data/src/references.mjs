// HU-09-01 ... HU-09-04 — DA-23 ... DA-26.
//
// References come from oms.document_ref / oms.document_version, evidence from
// oms.evidence_ref, acceptance from oms.outcome_assessment. The baseline has no
// document-to-work-item relation: only project-level documents and evidence links are
// projected, and the missing link is reported as UNKNOWN rather than guessed.

import { fail } from "./errors.mjs";
import * as info from "./informational.mjs";
import { evaluateOpen } from "./open-policy.mjs";
import { isDateTime, isPlainObject, isUuid } from "./validate.mjs";

const HTTPS = "https:";

function safeUrl(value) {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== HTTPS) return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  return url.href;
}

function versionView(row) {
  return Object.freeze({
    id: row.id,
    version_label: row.version_label,
    content_hash: row.content_hash ? info.confirmed(row.content_hash) : info.absent("no_content_hash"),
    captured_at: info.confirmed(row.captured_at),
    source_edited_at: row.source_edited_at ? info.confirmed(row.source_edited_at) : info.absent("no_source_edit_time"),
    approved: info.confirmed(row.approved === true),
    supersedes_id: row.supersedes_id ? info.confirmed(row.supersedes_id) : info.absent("no_supersedes"),
  });
}

export function createReferenceReader({
  documents = null,
  versions = null,
  evidence = null,
  outcomes = null,
  principals = [],
  access,
  workspaceId,
  authorizations = null,
  now = Date.now,
  staleAfterMs = null,
  options = {},
} = {}) {
  if (!access || typeof access.authorize !== "function") throw new TypeError("A reference reader needs access control.");
  if (!isUuid(workspaceId)) throw new TypeError("A reference reader needs an authorized workspace identifier.");
  const documentsById = new Map((documents ?? []).filter(isPlainObject).map((row) => [row.id, row]));
  const evidenceById = new Map((evidence ?? []).filter(isPlainObject).map((row) => [row.id, row]));
  const principalsById = new Map((principals ?? []).filter(isPlainObject).map((row) => [row.id, row]));

  function authorize(principal, resourceId = null) {
    return access.authorize(principal, { workspace_id: workspaceId, resource_type: "references", resource_id: resourceId });
  }

  function documentRow(id) {
    if (!documents) fail("unavailable", { reason: "document_source_not_supplied" });
    const row = documentsById.get(id);
    if (!row) fail("not_found", { reason: "document_not_found" });
    if (row.workspace_id !== workspaceId) fail("not_authorized", { reason: "outside_scope" });
    return row;
  }

  function documentView(row) {
    const url = safeUrl(row.canonical_url);
    return Object.freeze({
      id: row.id,
      title: info.confirmed(row.title),
      document_type: info.confirmed(row.document_type),
      external_system: info.confirmed(row.external_system),
      external_id: info.confirmed(row.external_id),
      canonical_url: url ? info.confirmed(url) : info.withheld("url_not_admissible"),
      content_hash: row.content_hash ? info.confirmed(row.content_hash) : info.absent("no_content_hash"),
      status: info.confirmed(row.status ?? null),
      classification: info.confirmed(row.classification ?? null),
      owner: row.owner_id
        ? (principalsById.has(row.owner_id) ? info.confirmed(row.owner_id) : info.unknown("owner_not_resolved"))
        : info.absent("no_owner"),
      last_seen_edited_at: row.last_seen_edited_at ? info.confirmed(row.last_seen_edited_at) : info.absent("never_seen"),
      freshness: info.freshness(row.last_seen_edited_at ?? null, { now, staleAfterMs }),
    });
  }

  /** References pertinent to one operational element. */
  function forElement(principal, { work_item_id: workItemId = null, project_id: projectId = null } = {}) {
    authorize(principal);
    if (!workItemId && !projectId) fail("invalid_query", { reason: "missing_element" });
    if (documents === null || evidence === null) {
      return Object.freeze({
        state: info.STATE.UNAVAILABLE,
        reason: "reference_source_not_supplied",
        documents: info.unavailable("document_source_not_supplied"),
        evidence: info.unavailable("evidence_source_not_supplied"),
        work_item_document_link: info.unknown("no_relation_in_baseline_schema"),
      });
    }
    const projectDocs = projectId
      ? documents.filter((row) => row.project_id === projectId && row.workspace_id === workspaceId)
      : [];
    const evidenceRows = workItemId ? evidence.filter((row) => row.work_item_id === workItemId) : [];
    return Object.freeze({
      state: info.STATE.CONFIRMED,
      total: projectDocs.length + evidenceRows.length,
      documents: info.collectionOf({
        items: projectDocs.map(documentView),
        total: projectDocs.length,
        source: "oms.document_ref",
      }),
      evidence: info.collectionOf({
        items: evidenceRows.map((row) => Object.freeze({
          id: row.id,
          evidence_type: row.evidence_type,
          relation: info.confirmed(row.work_item_id, { basis: "oms.evidence_ref.work_item_id" }),
        })),
        total: evidenceRows.length,
        source: "oms.evidence_ref",
      }),
      work_item_document_link: info.unknown("no_relation_in_baseline_schema"),
    });
  }

  /** Provenance, revision and vigency. Recent is not the same as approved. */
  function provenanceOf(principal, documentId) {
    authorize(principal, documentId);
    const row = documentRow(documentId);
    const all = versions === null
      ? null
      : versions.filter((item) => item.document_ref_id === documentId && item.id !== undefined)
        .slice()
        .sort((a, b) => {
          if (a.captured_at !== b.captured_at) return a.captured_at < b.captured_at ? 1 : -1;
          return a.id < b.id ? 1 : -1;
        });
    if (all === null) {
      return Object.freeze({
        document: documentView(row),
        versions: info.unavailable("version_source_not_supplied"),
        current: info.unknown("version_source_not_supplied"),
        approved: info.unknown("version_source_not_supplied"),
      });
    }
    const current = all[0] ?? null;
    const approvedRows = all.filter((item) => item.approved === true);
    const approved = approvedRows.length === 0
      ? info.absent("no_approved_version")
      : info.confirmed(approvedRows[0], { basis: "oms.document_version.approved" });
    const supersededIds = new Set(all.map((item) => item.supersedes_id).filter(Boolean));
    return Object.freeze({
      document: documentView(row),
      versions: info.collectionOf({ items: all.map(versionView), total: all.length, source: "oms.document_version" }),
      current: current ? info.confirmed(versionView(current)) : info.absent("no_version_recorded"),
      approved,
      recent_is_approved: current
        ? info.confirmed(approvedRows.some((item) => item.id === current.id))
        : info.unknown("no_current_version"),
      multiple_approved: approvedRows.length > 1,
      vigent: current
        ? Object.freeze({
          state: info.STATE.CONFIRMED,
          value: !supersededIds.has(current.id),
          basis: "oms.document_version.supersedes_id",
        })
        : info.unknown("no_current_version"),
      authority: info.confirmed(row.external_system, { basis: "oms.document_ref.external_system" }),
      provenance: Object.freeze({
        source: "postgresql:oms",
        tables: ["oms.document_ref", "oms.document_version"],
        observed_at: info.freshness(row.last_seen_edited_at ?? null, { now, staleAfterMs }),
      }),
    });
  }

  /** Reference, artifact, reported result, verification and acceptance stay separate. */
  function evidentiaryValue(principal, evidenceId) {
    authorize(principal, evidenceId);
    if (!evidence) fail("unavailable", { reason: "evidence_source_not_supplied" });
    const row = evidenceById.get(evidenceId);
    if (!row) fail("not_found", { reason: "evidence_not_found" });
    if (row.work_item_id) {
      // Evidence is scoped through its work item; the reader only receives authorized rows.
      access.authorize(principal, { workspace_id: workspaceId, resource_type: "references", resource_id: row.id });
    }
    const artifact = row.url || row.content_hash
      ? info.confirmed(Object.freeze({ url: safeUrl(row.url) ?? null, content_hash: row.content_hash ?? null }))
      : info.absent("no_artifact_recorded");
    const verification = row.verified_by && row.verified_at
      ? info.confirmed(Object.freeze({ verified_by: row.verified_by, verified_at: row.verified_at }))
      : info.absent("not_verified");
    let acceptance;
    if (outcomes === null || outcomes === undefined) {
      acceptance = info.unknown("outcome_source_not_supplied");
    } else {
      const assessed = outcomes.filter((item) => item.execution_attempt_id === row.execution_attempt_id);
      acceptance = assessed.length === 0
        ? info.absent("not_assessed")
        : info.confirmed(assessed.at(-1).accepted === true, { basis: "oms.outcome_assessment.accepted" });
    }
    return Object.freeze({
      evidence_id: row.id,
      dimensions: Object.freeze({
        reference: info.confirmed(Object.freeze({ id: row.id, evidence_type: row.evidence_type })),
        artifact,
        // The baseline records no reported result separate from the artifact.
        reported_result: info.unknown("not_in_schema"),
        verification,
        acceptance,
      }),
      distinct: true,
      collapsed: false,
      artifact_is_acceptance: false,
    });
  }

  /**
   * Resolve the original source. Authorization is checked now, independently of any
   * grant used to obtain the reference; a missing policy denies. The simplified policy
   * validates destination, disclosure and provider without fetching content.
   */
  function resolveOriginal(principal, documentId) {
    authorize(principal, documentId);
    const row = documentRow(documentId);
    const verdict = evaluateOpen({
      principal,
      document: row,
      authorizations,
      access,
      now,
      providers: options.providers,
    });
    if (verdict.state === "unavailable") fail("unavailable", { reason: verdict.reason });
    if (verdict.state !== "authorized") {
      const referenceReasons = new Set([
        "destination_missing", "destination_not_absolute", "scheme_not_https", "credentials_in_url",
        "port_not_admissible", "provider_not_recognized", "arbitrary_redirect",
      ]);
      if (referenceReasons.has(verdict.reason)) fail("invalid_reference", { reason: "url_not_admissible" });
      fail("not_authorized", { reason: verdict.reason });
    }
    return Object.freeze({
      state: verdict.state,
      href: verdict.href,
      document_id: row.id,
      classification: row.classification ?? null,
      checked_at: verdict.checked_at,
      basis: verdict.basis,
      provider: verdict.provider,
      navigation: verdict.navigation,
      content_read: verdict.content_read,
      destination_verified: verdict.destination_verified,
      historical: verdict.historical,
      warning: verdict.warning,
      instructions_are_data: verdict.instructions_are_data,
      secrets_transferred: verdict.secrets_transferred,
      cached: false,
    });
  }

  return Object.freeze({ forElement, provenance: provenanceOf, evidentiaryValue, resolveOriginal });
}

export { safeUrl, isDateTime };
