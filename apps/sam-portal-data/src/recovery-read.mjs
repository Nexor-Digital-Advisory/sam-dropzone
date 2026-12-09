// DEF-02 — bounded recovery read for unexpectedly incomplete coverage (D-I1-03).
//
// When an authorized read returns partial or unknown coverage, this module performs at
// most one recovery read with the same verified scope and the same stable cursor (or an
// independently authoritative total), after revalidating permission. It never retries a
// denial, a revocation, an unavailable source or a permanent error, and it never retries
// a mutation. If coverage is still incomplete it emits one sanitized administrator
// notification and returns the known minimum without inventing a numeric total.
//
// It adds no cache, polling service, SLA or persistence.

import { createHash } from "node:crypto";

import { fail } from "./errors.mjs";
import { countsFor, coverageOf, COVERAGE } from "./coverage.mjs";
import { isPrincipalCurrent } from "./principal.mjs";
import { isPlainObject } from "./validate.mjs";

export const RECOVERY_POLICY = Object.freeze({
  id: "def-02.bounded-recovery.v1",
  source: "D-I1-03",
  trigger: ["partial", "unknown"],
  max_recovery_reads: 1,
  same_verified_scope: true,
  stable_cursor: true,
  independently_authoritative_total: true,
  revalidate_permission: true,
  retry_on: ["incomplete_coverage"],
  no_retry_on: ["denied", "revoked", "unavailable", "permanent_error", "mutation"],
  numeric_total: "only_when_complete_or_independently_accredited",
  notify: "existing_authorized_channel",
  deduplicate_alerts: true,
  sanitized_correlation: true,
  new_polling_service: false,
  sla: null,
  note: "Normal pagination is not an error. A source change is reported, not retried as a mutation.",
});

const INCOMPLETE = new Set([COVERAGE.PARTIAL, COVERAGE.UNKNOWN]);
const CURSOR_KEYS = Object.freeze(["next_cursor", "cursor"]);

/** Read coverage from an envelope, without trusting a missing field as complete. */
export function coverageOfEnvelope(envelope) {
  if (!isPlainObject(envelope)) return COVERAGE.UNKNOWN;
  const coverage = envelope.coverage;
  if (typeof coverage === "string") return coverage;
  if (isPlainObject(coverage) && typeof coverage.coverage === "string") return coverage.coverage;
  if (envelope.truncated === true) return COVERAGE.PARTIAL;
  if (envelope.counts?.basis === "unavailable") return COVERAGE.UNAVAILABLE;
  if (envelope.counts?.basis === "unknown") return COVERAGE.UNKNOWN;
  if (envelope.counts?.basis === "scoped_rows") return COVERAGE.COMPLETE;
  // A page that does not declare coverage is not evidence of completeness.
  return COVERAGE.UNKNOWN;
}

function stableCursor(envelope) {
  for (const key of CURSOR_KEYS) {
    if (typeof envelope?.[key] === "string" && envelope[key].length > 0) return envelope[key];
  }
  const next = envelope?.pagination?.next_cursor;
  return typeof next === "string" && next.length > 0 ? next : null;
}

function accreditedTotal(envelope) {
  return envelope?.counts?.basis === "accredited_total" && Number.isSafeInteger(envelope.counts.total)
    ? envelope.counts.total
    : null;
}

/** Merge confirmed identities by id; the recovery read wins for the same id. */
function deduplicate(items) {
  const seen = new Map();
  const order = [];
  for (const item of items) {
    const id = isPlainObject(item) && typeof item.id === "string" ? item.id : null;
    if (id === null) {
      order.push(item);
      continue;
    }
    if (!seen.has(id)) order.push({ id });
    seen.set(id, item);
  }
  return order.map((entry) => (isPlainObject(entry) && Object.keys(entry).length === 1 && seen.has(entry.id)
    ? seen.get(entry.id)
    : entry));
}

function correlationFor({ resource, coverage, generatedAt, attempt }) {
  return createHash("sha256")
    .update(`${resource}|${coverage}|${generatedAt ?? "unknown"}|${attempt}`)
    .digest("hex")
    .slice(0, 24);
}

/**
 * @param {object} options
 * @param {(principal: object, request: object) => Promise<object>} options.read
 *        authorized read; it must never return rows outside the verified scope
 * @param {(principal: object, request: object) => object|boolean} options.authorize
 *        revalidates current membership; throws or returns false when denied
 * @param {(notification: object) => Promise<void>|void} [options.notifyAdministrator]
 *        existing authorized channel; absent means "no channel connected"
 * @param {() => number} [options.now]
 * @param {Map<string, number>} [options.notified] dedupe store, injectable for tests
 */
export function createRecoveryRead({
  read,
  authorize,
  notifyAdministrator = null,
  now = Date.now,
  notified = new Map(),
} = {}) {
  if (typeof read !== "function") throw new TypeError("A recovery read needs a read function.");
  if (typeof authorize !== "function") throw new TypeError("A recovery read needs an authorization check.");
  if (!(notified instanceof Map)) throw new TypeError("notified must be a Map.");

  function deniedState(error) {
    if (error?.code === "revoked") return "revoked";
    if (error?.code === "not_authorized" || error?.code === "identity_unverifiable") return "scope_changed";
    return "denied";
  }

  function revalidate(principal, request) {
    try {
      const verdict = authorize(principal, request);
      return verdict === false ? { ok: false, state: "scope_changed" } : { ok: true };
    } catch (error) {
      return { ok: false, state: deniedState(error) };
    }
  }

  async function notifyOnce(notification) {
    if (notified.has(notification.correlation_id)) {
      return Object.freeze({ sent: false, duplicate: true, correlation_id: notification.correlation_id });
    }
    // Record before awaiting so two concurrent readers cannot both alert.
    notified.set(notification.correlation_id, notification.detected_at_ms);
    if (typeof notifyAdministrator !== "function") {
      return Object.freeze({
        sent: false, duplicate: false, correlation_id: notification.correlation_id, reason: "no_authorized_channel",
      });
    }
    try {
      await notifyAdministrator(Object.freeze({ ...notification }));
      return Object.freeze({ sent: true, duplicate: false, correlation_id: notification.correlation_id });
    } catch {
      return Object.freeze({
        sent: false, duplicate: false, correlation_id: notification.correlation_id, reason: "channel_failed",
      });
    }
  }

  /**
   * @param {object} principal confirmed principal
   * @param {object} request { resource, workspace_id, query?, cursor?, method?, kind? }
   */
  async function readWithRecovery(principal, request = {}) {
    if (!isPrincipalCurrent(principal, { now })) {
      fail("identity_unverifiable", { reason: "expired" });
    }
    if (!isPlainObject(request)) fail("invalid_query", { reason: "request_not_object" });
    if (request.kind === "write" || (typeof request.method === "string" && request.method.toUpperCase() !== "GET" && request.method.toUpperCase() !== "POST")) {
      fail("invalid_query", { reason: "recovery_is_read_only" });
    }
    if (request.kind === "mutation") fail("invalid_query", { reason: "recovery_is_read_only" });

    const initialAuth = revalidate(principal, request);
    if (!initialAuth.ok) {
      return Object.freeze({
        state: initialAuth.state,
        items: null,
        counts: Object.freeze({ total: null, basis: "withheld" }),
        coverage: COVERAGE.UNAVAILABLE,
        recovery: Object.freeze({ attempted: false, reads: 0, result: "not_attempted", source_changed: false, deduplicated: false }),
        notification: null,
        cache: false,
        stored: false,
      });
    }

    let first;
    try {
      first = await read(principal, { ...request, attempt: "initial" });
    } catch (error) {
      if (error?.code === "revoked" || error?.code === "not_authorized" || error?.code === "identity_unverifiable") {
        return Object.freeze({
          state: deniedState(error),
          items: null,
          counts: Object.freeze({ total: null, basis: "withheld" }),
          coverage: COVERAGE.UNAVAILABLE,
          recovery: Object.freeze({ attempted: false, reads: 0, result: "not_attempted", source_changed: false, deduplicated: false }),
          notification: null,
          cache: false,
          stored: false,
        });
      }
      return Object.freeze({
        state: "unavailable",
        items: null,
        counts: Object.freeze({ total: null, basis: "unavailable" }),
        coverage: COVERAGE.UNAVAILABLE,
        recovery: Object.freeze({ attempted: false, reads: 1, result: "unavailable", source_changed: false, deduplicated: false }),
        notification: null,
        cache: false,
        stored: false,
      });
    }

    const firstCoverage = coverageOfEnvelope(first);
    const firstCounts = countsFor({
      coverage: firstCoverage,
      total: Array.isArray(first?.items) ? first.items.length : null,
      accreditedTotal: accreditedTotal(first),
    });

    if (firstCoverage === COVERAGE.UNAVAILABLE) {
      return Object.freeze({
        state: "unavailable",
        items: null,
        counts: firstCounts,
        coverage: firstCoverage,
        recovery: Object.freeze({ attempted: false, reads: 1, result: "unavailable", source_changed: false, deduplicated: false }),
        notification: null,
        cache: false,
        stored: false,
      });
    }

    if (!INCOMPLETE.has(firstCoverage)) {
      return Object.freeze({
        state: "complete",
        items: Object.freeze([...(first.items ?? [])]),
        counts: firstCounts,
        coverage: firstCoverage,
        recovery: Object.freeze({ attempted: false, reads: 1, result: "complete", source_changed: false, deduplicated: false }),
        notification: null,
        cache: false,
        stored: false,
      });
    }

    // One bounded recovery read, after revalidating the same verified scope.
    const retryAuth = revalidate(principal, request);
    if (!retryAuth.ok) {
      return Object.freeze({
        state: retryAuth.state,
        items: Object.freeze([...(first.items ?? [])]),
        counts: firstCounts,
        coverage: firstCoverage,
        recovery: Object.freeze({ attempted: false, reads: 1, result: "permission_changed", source_changed: false, deduplicated: false }),
        notification: null,
        cache: false,
        stored: false,
      });
    }

    const cursor = stableCursor(first) ?? (typeof request.cursor === "string" ? request.cursor : null);
    const recoveryRequest = { ...request, cursor, attempt: "recovery" };
    let second;
    try {
      second = await read(principal, recoveryRequest);
    } catch (error) {
      if (error?.code === "revoked" || error?.code === "not_authorized" || error?.code === "identity_unverifiable") {
        return Object.freeze({
          state: deniedState(error),
          items: null,
          counts: Object.freeze({ total: null, basis: "withheld" }),
          coverage: COVERAGE.UNAVAILABLE,
          recovery: Object.freeze({ attempted: true, reads: 2, result: "denied", source_changed: false, deduplicated: false }),
          notification: null,
          cache: false,
          stored: false,
        });
      }
      // A permanent error is not retried again.
      second = null;
    }

    const secondCoverage = second === null ? COVERAGE.UNAVAILABLE : coverageOfEnvelope(second);
    const recovered = second !== null && !INCOMPLETE.has(secondCoverage) && secondCoverage !== COVERAGE.UNAVAILABLE;
    const sourceChanged = Boolean(
      second
      && typeof first?.generated_at === "string"
      && typeof second?.generated_at === "string"
      && first.generated_at !== second.generated_at,
    );

    const combined = recovered
      ? deduplicate([...(first.items ?? []), ...(second.items ?? [])])
      : [...(first.items ?? [])];
    const finalCoverage = recovered ? secondCoverage : (second === null ? firstCoverage : secondCoverage);
    const finalCounts = recovered
      ? countsFor({
        coverage: finalCoverage,
        total: combined.length,
        accreditedTotal: accreditedTotal(second),
      })
      : countsFor({
        coverage: finalCoverage,
        total: (first.items ?? []).length,
        accreditedTotal: accreditedTotal(first),
      });

    if (recovered) {
      return Object.freeze({
        state: "recovered",
        items: Object.freeze(combined),
        counts: finalCounts,
        coverage: finalCoverage,
        recovery: Object.freeze({
          attempted: true,
          reads: 2,
          result: "complete",
          source_changed: sourceChanged,
          deduplicated: combined.length < (first.items ?? []).length + (second.items ?? []).length,
        }),
        notification: null,
        cache: false,
        stored: false,
      });
    }

    const detectedAtMs = now();
    const notification = Object.freeze({
      correlation_id: correlationFor({
        resource: request.resource ?? "unknown",
        coverage: finalCoverage,
        generatedAt: first?.generated_at ?? null,
        attempt: "recovery",
      }),
      resource: typeof request.resource === "string" ? request.resource : "unknown",
      coverage: finalCoverage,
      known_minimum: (first.items ?? []).length,
      attempts: 2,
      reason: "coverage_incomplete_after_recovery",
      detected_at: new Date(detectedAtMs).toISOString(),
      detected_at_ms: detectedAtMs,
      sanitized: true,
      includes_identifiers: false,
    });
    const notificationVerdict = await notifyOnce(notification);

    return Object.freeze({
      state: finalCoverage === COVERAGE.PARTIAL ? "partial" : "unknown",
      items: Object.freeze([...(first.items ?? [])]),
      counts: finalCounts,
      coverage: finalCoverage,
      recovery: Object.freeze({
        attempted: true,
        reads: 2,
        result: finalCoverage,
        source_changed: sourceChanged,
        deduplicated: false,
      }),
      notification: notificationVerdict,
      cache: false,
      stored: false,
    });
  }

  return Object.freeze({ read: readWithRecovery, policy: RECOVERY_POLICY });
}
