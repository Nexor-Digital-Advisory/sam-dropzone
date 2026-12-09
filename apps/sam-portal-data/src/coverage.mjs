// DEF-02 — per-collection coverage (HU-08-01 AC-08, HU-08-01 AC-05/07, HU-04-03 AC-09).
//
// `counts.basis ∈ {scoped_rows, unavailable}` cannot express "partially known": a
// truncated source had no representable state, so its page size read as a definitive
// total. This module adds coverage per collection and makes a definitive total
// impossible while the collection is not complete.
//
// Rules:
//   1. coverage != complete forbids `counts.total` with basis `scoped_rows`.
//   2. truncated:true implies coverage partial and total null unless the source
//      itself accredits a total.
//   3. `0` is a confirmed zero only with coverage complete.
//   4. unavailable is never rendered as 0.
//   5. Coverage is per collection: a partial blocker source does not degrade projects.

import { fail } from "./errors.mjs";
import { isNonNegativeInteger } from "./validate.mjs";

export const COVERAGE = Object.freeze({
  COMPLETE: "complete",
  PARTIAL: "partial",
  UNKNOWN: "unknown",
  UNAVAILABLE: "unavailable",
});

const COVERAGE_SET = new Set(Object.values(COVERAGE));
const ACCREDITED = "accredited_total";

function coverageError(reason) {
  fail("invalid_document", { reason });
}

/**
 * @param {object} input
 * @param {boolean} input.sourceAvailable  false when the source was not obtained
 * @param {boolean|null} input.complete    false when the source is known to be incomplete,
 *                                         null when its completeness is not established
 * @param {boolean} input.truncated        the source returned a bounded page
 */
export function coverageOf({ sourceAvailable = true, complete = true, truncated = false } = {}) {
  if (sourceAvailable === false) return COVERAGE.UNAVAILABLE;
  if (truncated === true) return COVERAGE.PARTIAL;
  if (complete === true) return COVERAGE.COMPLETE;
  if (complete === false) return COVERAGE.PARTIAL;
  return COVERAGE.UNKNOWN;
}

/**
 * Counts that respect coverage. A numeric total is only emitted when the collection is
 * complete, or when a partial source accredited its own total.
 *
 * @param {object} input
 * @param {string} input.coverage
 * @param {number|null} input.total            rows measured inside this scope
 * @param {number|null} input.accreditedTotal  total asserted by the source itself
 */
export function countsFor({ coverage, total = null, accreditedTotal = null } = {}) {
  if (!COVERAGE_SET.has(coverage)) coverageError("coverage_invalid");

  if (coverage === COVERAGE.COMPLETE) {
    if (!isNonNegativeInteger(total)) coverageError("complete_coverage_requires_total");
    return Object.freeze({ total, basis: "scoped_rows" });
  }
  if (coverage === COVERAGE.PARTIAL) {
    if (isNonNegativeInteger(accreditedTotal)) {
      return Object.freeze({ total: accreditedTotal, basis: ACCREDITED });
    }
    return Object.freeze({ total: null, basis: "unknown" });
  }
  // unknown and unavailable never carry a number.
  if (coverage === COVERAGE.UNAVAILABLE) return Object.freeze({ total: null, basis: "unavailable" });
  return Object.freeze({ total: null, basis: "unknown" });
}

/**
 * Readability of a zero. `0` means "confirmed empty" only under complete coverage.
 */
export function zeroIsConfirmed(coverage, total) {
  return coverage === COVERAGE.COMPLETE && total === 0;
}

/** Render token for a count, so no consumer prints a total it does not have. */
export function countDescriptor({ coverage, total, accreditedTotal = null } = {}) {
  const counts = countsFor({ coverage, total, accreditedTotal });
  if (counts.total === null) {
    return Object.freeze({
      kind: coverage === COVERAGE.PARTIAL ? "at_least" : "unknown",
      total: null,
      basis: counts.basis,
      // A partial collection still knows a floor: the rows it did measure.
      floor: coverage === COVERAGE.PARTIAL && isNonNegativeInteger(total) ? total : null,
    });
  }
  return Object.freeze({
    kind: "exact",
    total: counts.total,
    basis: counts.basis,
    floor: counts.total,
  });
}

/** Merge the coverage of several collections read together: the weakest wins. */
export function weakestCoverage(coverages) {
  const order = [COVERAGE.COMPLETE, COVERAGE.PARTIAL, COVERAGE.UNKNOWN, COVERAGE.UNAVAILABLE];
  let worst = 0;
  for (const coverage of coverages) {
    const index = order.indexOf(coverage);
    if (index === -1) coverageError("coverage_invalid");
    if (index > worst) worst = index;
  }
  return order[worst];
}
