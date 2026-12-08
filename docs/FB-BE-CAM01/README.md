# FB-BE-CAM01 — Backend campaign, consolidated status

Campaign: 5 phases, 50 units (BE-P1-01 … BE-P5-10).
Mode: documentary design + executable models, with functional, security and
performance verification of the artifacts. **No product implementation, no OMS
write, no Notion write, no deployment, no AC approval.**

Last run: 2026-12-06 · 47/47 tests passing.

```
node --test $(find docs/FB-BE-CAM01 -name '*.test.mjs' | sort)
```

## Phase status

| Phase | Units | Deliverable | Verification | State |
| --- | --- | --- | --- | --- |
| 1 — I0/I1 baseline | 10 | invariants I-01…I-27, alternatives B1–B8, SEP, WP02 design, D-10…D-16 | documentary (delivered in conversation) | **COMPLETE** (BE-P1-01 PARTIAL: no BE-D01/D02 artifact) |
| 2 — I1 19 HU | 10 | 224-AC trace matrix, surfaces, gaps, owners | 7 integrity tests | **COMPLETE** |
| 3 — I2 workspace | 10 | chat/room/recovery design, WF-002, context minimization | 10 model tests | **COMPLETE (design)** |
| 4 — I3 collaboration | 10 | lease/fence/correlation state machine, 2-specialist sequence | 11 model tests | **COMPLETE (design)** |
| 5 — I4/I5 governed ops | 10 | exactly-once effect, reconciliation, readback, rollback map | 11 model tests | **COMPLETE (design)** |
| — cross-cutting | — | security + performance checks | 8 tests | **PASS** |

## Test inventory (47)

| Suite | Tests | What it proves |
| --- | --- | --- |
| `phase-2/verify-phase2.test.mjs` | 7 | 224 AC complete, unique, equal to the DEL-065 register, reproducible, 19 HU/9 units covered, no invented AC |
| `phase-3/verify-phase3.test.mjs` | 10 | private room, restart recovery, close≠delete, cross-scope denial, ref revocation, re-auth, no replay, context limits, 32 KiB cap, exact resolver, denominator |
| `phase-4/verify-phase4.test.mjs` | 11 | 2-specialist correlation, one commitment per correlation, stale fence, expiry, idempotent ack, attribution, result≠acceptance, waiting≠blocked, unknown stops retry, no silent loss, bounded context |
| `phase-5/verify-phase5.test.mjs` | 11 | proposal≠approval, self-approval refused, exactly-once, idempotency conflict, rejection, unauthorized effect, revocation, unknown+reconcile, readback, crash recovery, double approval, 10k replay bound |
| `verify-campaign.test.mjs` | 8 | no secrets in artifacts, fail-closed defaults, cross-scope non-leak, token non-persistence, stale fence/unknown effect, 3 measured performance bounds |

Security checks are **design-surface** checks (fail-closed, scope isolation,
secret scan). They are not a penetration test of a running service.
Performance checks are bounded, measured limits on the models (matrix build
<1.5 s; 10k-message context build <1 s; 10k-dispatch sweep <1 s; 10k idempotent
replays <2 s), not service benchmarks.

## Decisive finding: there is no authorized execution pin

At the reference SHA `df4db08271f578d85249596048a9454e80de1ce9`, the API
contains only `session.mjs` (7,088 B, in-memory opaque sessions),
`oms-read-source.mjs` and `http-read-client.mjs`. `http.mjs`, `store.mjs`,
`contract.mjs` and the test tree exist only in the local review-pending
baseline under `SAM/` (14 source files, 9 test files). The two `session.mjs`
files are different designs (opaque cookie manager vs stateless signed token).

Therefore: design and model claims are about the **local baseline**; the SHA is
used as documentary reference only. Any statement "verified at rev X" is
unsupported until TEL fixes a pin.

## Artifacts

```
docs/FB-BE-CAM01/
├── README.md                     ← this file
├── verify-campaign.test.mjs      ← security + performance
├── phase-2/
│   ├── README.md                 ← 10 units, findings, decisions, blockers
│   ├── acs-corpus.json           ← 224 AC verbatim + Notion provenance
│   ├── mapping.mjs               ← surface table + classifier
│   ├── build-matrix.mjs          ← deterministic generator
│   ├── trace-matrix.json/.md     ← the matrix
│   └── verify-phase2.test.mjs
├── phase-3/
│   ├── README.md                 ← criteria, lifecycles, sequences, alternatives
│   ├── model.mjs                 ← executable invariant model
│   └── verify-phase3.test.mjs
├── phase-4/
│   ├── README.md                 ← principals, state machine, sequence
│   ├── model.mjs
│   └── verify-phase4.test.mjs
└── phase-5/
    ├── README.md                 ← boundaries, exactly-once, rollback
    ├── model.mjs
    └── verify-phase5.test.mjs
```

## Blockers for a future implementation phase

| ID | Blocker |
| --- | --- |
| B-00 | No authorized execution pin (SHA ≠ local baseline) |
| B-P2-01 | No catalog source/reader (EP-03, 65 AC) |
| B-P2-02 | No OMS schema/ACL authority for commitments and blockers (EP-05/08, 87 AC) |
| B-P2-03 | No telemetry/freshness source; `truncated:false` and `observed_at=now()` |
| B-P2-04 | No reference/evidence reader or source opener (EP-09, 47 AC) |
| B-P2-05 | No per-item routes (`segments.length !== 2`) |
| B-P2-06 | No query-continuity store; cookie-only revocation |
| B-P4-01 | No verified specialist channel; H-PILOT-00 NOT RUN |
| B-P4-02 | `controller_lease/checkpoint` semantics unverified |
| B-P5-01 | No writer contract/ACL; `controller_effect` unverified |
| B-P5-02 | No canonical SAM v0.2 OMS project id |

## What this campaign does NOT claim

- No AC is PASS or approved; all remain NOT RUN / proposed.
- No product behavior was executed: the models are pure in-process
  demonstrations of invariants, with in-memory doubles only.
- No security certification, no load test, no durability proof, no concurrency
  proof beyond the modeled single-process transitions.
- WP02/WP03, DoR, gates and release scope remain unauthorized.
