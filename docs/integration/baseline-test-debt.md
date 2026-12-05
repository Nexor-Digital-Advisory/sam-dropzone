# Baseline test debt — integration gate

Date: 2026-12-05
Candidate: `codex/sam-integrated-candidate`
Baseline: `codex/portal-v1-baseline` (`27b364b`)

## Finding

The portal test suite reports 25 passing tests, 3 failing tests, and 1 documented
skip on both the untouched baseline and the integration candidate. The failures
are therefore pre-existing baseline debt, not regressions introduced by the
reviewed backend increments.

Failing tests:

- `a filtered project list keeps the complete-page count basis`
- `project detail stays keyboard reachable and closes back to the trigger`
- `the contract sample exposes no project phase, health or planned progress`

The failures are assertions against older UI copy/behavior in
`apps/sam-oms-portal/tests/project-detail.test.mjs`; the current `src/app.mjs`
does not contain the obsolete strings those assertions expect.

## Gate decision

These tests are not silently reclassified as passing and no unrelated UI change
is introduced into the integration candidate. They remain a pre-existing debt
item for the portal UI owner. A future UI change must either update the
assertions to the current contract or restore the behavior, with a focused
review and browser evidence.

## UI-06 decision

UI-06 is intentionally excluded from this candidate. Its branch still reports
that the vendored portal contract bytes do not match the accepted DATA pin
(`d5492fd`). UI-06 may be integrated only after DATA publishes a reconciled pin
and an independent check confirms the contract, manifest, validator, ledger,
and fixture hashes are coherent.

## Evidence

The same 25/3/1 result was reproduced on:

- the untouched baseline `27b364b`;
- the candidate after the reviewed backend merges, ending at `cb97c66`.

No merge, deploy, DATA repin, or production mutation was performed.
