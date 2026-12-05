# Independent review request — integrated candidate

Candidate branch: `codex/sam-integrated-candidate`
Candidate tip: `628397e`
Base: `codex/portal-v1-baseline` at `27b364b`

## Included reviewed increments

- `694ff1d` — bounded portal session primitive.
- `704985e` — scoped portal reads.
- `3d39d6e` — parameterized OMS read source.
- `4e6babc` — HTTP read adapter corrections.
- `0822b59` — guarded portal create-operation support.

## Explicitly excluded

- UI-06 and all UI branches depending on it: excluded until the DATA pin and
  vendored contract hashes are reconciled independently.
- Synthetic harness-only work: not part of the runtime candidate.

## Validation already performed

- Full portal suite: baseline and candidate both report 25 pass, 3 pre-existing
  failures, 1 skip.
- Suite excluding the pre-existing `project-detail` debt: 24 pass, 0 fail, 1
  documented skip.
- `node --check` passes for the two integrated portal API modules.
- Debt and comparison evidence: `docs/integration/baseline-test-debt.md`.

## Review constraints

Review the candidate diff only; do not merge, deploy, repin DATA, alter OMS,
or change credentials. Start Claude Code through the configured OmniRoute,
verify the active base URL/model before consuming the session, and return
`GO` or `CHANGES REQUIRED` with concrete findings.
