// HU-10-02 / DA-04: every projected fact carries an informational state.
//
//   confirmed   the source supplied the value and the source is authoritative for it
//   absent      the source is complete for this fact and records no value (a real zero)
//   unknown     the source does not carry the fact, or does not establish it
//   unavailable the source that would carry the fact was not obtained
//   withheld    the value exists but the current authorization excludes it
//
// A missing value is never coerced to 0, "" or false, and `absent` is only produced
// when the covering collection is complete.

import { isNonNegativeInteger, readClock } from "./validate.mjs";

export const STATE = Object.freeze({
  CONFIRMED: "confirmed",
  ABSENT: "absent",
  UNKNOWN: "unknown",
  UNAVAILABLE: "unavailable",
  WITHHELD: "withheld",
});

const KNOWN = new Set([STATE.CONFIRMED, STATE.ABSENT]);
const ALL = new Set(Object.values(STATE));

function make(state, { value = null, reason = null, basis = null } = {}) {
  return Object.freeze({ state, value, reason, basis });
}

export function confirmed(value, { basis = "scoped_rows" } = {}) {
  return make(STATE.CONFIRMED, { value, basis });
}

/** A confirmed absence: the complete source records no value. */
export function absent(reason = "recorded_absent") {
  return make(STATE.ABSENT, { reason });
}

/** The source does not carry this fact; it is not evidence of absence. */
export function unknown(reason = "not_carried") {
  return make(STATE.UNKNOWN, { reason });
}

/** The source that would carry the fact was not obtained. */
export function unavailable(reason = "source_unavailable") {
  return make(STATE.UNAVAILABLE, { reason });
}

/** The value exists but this read may not project it. */
export function withheld(reason = "not_authorized") {
  return make(STATE.WITHHELD, { reason });
}

export function isKnown(fact) {
  return Boolean(fact) && ALL.has(fact.state) && KNOWN.has(fact.state);
}

export function isAbsent(fact) {
  return fact?.state === STATE.ABSENT;
}

/**
 * A collection with its coverage. `basis` is `scoped_rows` only when the producer
 * measured the rows inside this scope; `unavailable` means the collection was not
 * obtained and its count must stay null.
 */
export function collectionOf({
  items = [],
  total = items.length,
  basis = "scoped_rows",
  source = "portal.v1",
  complete = true,
  withheldCount = 0,
} = {}) {
  if (basis === "unavailable") {
    return Object.freeze({
      state: STATE.UNAVAILABLE,
      items: Object.freeze([]),
      total: null,
      basis,
      source,
      coverage: "unavailable",
      complete: false,
      partial: true,
      absence: STATE.UNAVAILABLE,
      confirmedEmpty: false,
      withheld_count: withheldCount,
    });
  }
  if (!isNonNegativeInteger(total) || !isNonNegativeInteger(withheldCount) || total < items.length) {
    throw new TypeError("A scoped collection needs a non-negative total covering its items.");
  }
  const confirmedEmpty = complete && total === 0;
  return Object.freeze({
    state: STATE.CONFIRMED,
    items: Object.freeze([...items]),
    total,
    basis,
    source,
    // DEF-02: coverage is per collection and is never inferred from completeness alone.
    coverage: complete ? "complete" : "partial",
    complete,
    partial: !complete,
    // An empty page from an incomplete source is not a confirmed zero.
    absence: complete ? (confirmedEmpty ? STATE.ABSENT : STATE.CONFIRMED) : STATE.UNKNOWN,
    confirmedEmpty,
    withheld_count: withheldCount,
  });
}

/**
 * Freshness of an observation. A threshold must be supplied by the caller (no NFR
 * latency or staleness budget is ratified in the stories, so none is invented here).
 */
export function freshness(observedAt, { now = Date.now, staleAfterMs = null } = {}) {
  if (observedAt === null || observedAt === undefined) {
    return Object.freeze({ state: STATE.UNKNOWN, observed_at: null, age_ms: null, stale: null });
  }
  const time = Date.parse(observedAt);
  if (!Number.isFinite(time)) {
    return Object.freeze({ state: STATE.UNKNOWN, observed_at: null, age_ms: null, stale: null });
  }
  const clock = readClock(now);
  if (clock === null) {
    return Object.freeze({ state: STATE.UNKNOWN, observed_at: observedAt, age_ms: null, stale: null });
  }
  const age = Math.max(0, clock - time);
  const stale = Number.isSafeInteger(staleAfterMs) && staleAfterMs > 0 ? age > staleAfterMs : null;
  return Object.freeze({
    state: STATE.CONFIRMED,
    observed_at: observedAt,
    age_ms: age,
    stale,
  });
}

/** Merge facts into the weakest state, so a derived claim cannot be stronger than its inputs. */
export function weakestState(facts) {
  const order = [STATE.CONFIRMED, STATE.ABSENT, STATE.WITHHELD, STATE.UNKNOWN, STATE.UNAVAILABLE];
  let worst = 0;
  for (const fact of facts) {
    const index = order.indexOf(fact?.state);
    if (index > worst) worst = index;
  }
  return order[worst];
}
