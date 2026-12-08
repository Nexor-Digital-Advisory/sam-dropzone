# FB-BE-CAM01 · Phase 2 — I1 remaining 19 HU

Status: **executed, verified at artifact level, product runtime NOT RUN.**
Reference inspection SHA: `df4db08271f578d85249596048a9454e80de1ce9` (historical
reference, not an implementation pin).
Sources: Notion `notion-fetch`, 2026-12-06 — DEL-046…DEL-064, each read
individually; counts cross-checked against DEL-065 §2 master register.
Authority: proposed AC only. Nothing here approves requirements, contracts,
WP02/WP03, DoR or gates.

## Result in one table

| Measure | Value |
| --- | --- |
| Specs read | 19 (DEL-046…DEL-064) |
| AC extracted | **224**, unique, none invented |
| HU covered | 19 |
| Epics | EP-03 65 · EP-04 13 · EP-05 26 · EP-08 61 · EP-09 47 · EP-10 12 |
| Testable end-to-end today (`DIRECT`) | **0** |
| Conditional on an unratified contract (`CONDITIONAL`) | 27 |
| Blocked by a missing source/route (`BLOCKED`) | 197 |

Reproduce:

```
node docs/FB-BE-CAM01/phase-2/build-matrix.mjs
node --test docs/FB-BE-CAM01/phase-2/verify-phase2.test.mjs
```

Artifacts: `acs-corpus.json` (verbatim AC + provenance), `mapping.mjs`
(surface table + classifier), `trace-matrix.json` / `.md` (the 224-row matrix),
`verify-phase2.test.mjs` (7 integrity tests, all passing).

## Why 197 AC are blocked

The reference service is a **collection-only read gateway**: `http.mjs` accepts
exactly `GET /v1/{projects,tasks}`, and `store.mjs` paginates projected rows.
`session.mjs` derives the workspace. There is no detail route, no resolver, no
catalog, no deployment/telemetry source, no blocker model, no reference or
evidence reader, no source opener, and no query-continuity store. Of the 19
surfaces, only two have contract-shaped data at the SHA:

- **HU-04-03 project detail** — `$defs.project` already carries
  `objective`, `status`, `priority`, `owner_principal_id`, `owner_label`,
  `target_date`, and the synthetic doubles populate them. What is missing is
  the *route*: `segments.length !== 2` rejects `/v1/projects/{id}` as 404.
- **HU-05-03 commitment detail** — same shape for `$defs.task`; no per-item
  route, and no attempts/acceptance projection.

Everything else needs a source that does not exist in the repository or a
contract that is not ratified. That is a feasibility finding, not a defect.

## Units

### BE-P2-01 · DEL-046…051, 65 AC mapped (EP-03)

Six surfaces: `agent-directory` (11 AC), `identity-profile` (10),
`definition-state` (10), `deployment` (11), `operation-state` (12),
`catalog-exceptions` (11). All 65 are `BLOCKED`. The dominant invariant is that
logical identity, definition, deployment and operation are four independent
axes (S01); the specs make it explicit that no axis may be inferred from
another (AC-HU03-01-05, -03-03-08, -03-04-06, -03-05-06). A backend that
projects one row per "agent" cannot satisfy this. Candidate model recorded in
`mapping.mjs` surfaces: four separately sourced projections keyed by logical
identity, joined only by confirmed references, never by name or platform.

### BE-P2-02 · identity vs profile vs deployment separation

Separation is required at three levels: (a) identifier — logical identity has
one id and many deployments (AC-HU03-01-04); (b) storage — profile attributes
and deployment evidence come from different sources with different provenance;
(c) authority — a documented profile grants no execution right
(AC-HU03-02-10). Backend consequence: no write-through join, no dedupe by
`name`/platform, no `agent` table. The existing `principal` in `session.mjs`
(`humanId`, `workspaceId`, `roleCodes`) is an *authenticated human* principal,
not a catalog agent identity; conflating them would violate AC-HU03-02-10.
**Decision D-17:** keep session principal and catalog identity as distinct
types with no implicit mapping.

### BE-P2-03 · definition rubric and authority gaps

`DEFINED` may only be asserted with (i) applicable requirements complete and
(ii) validation confirmed by the competent authority (AC-HU03-03-03); a label
without evidence must not certify `DEFINED` (-04); an absent rubric yields no
invented requirements and no adjudicated state (-05); absence of evidence is
`UNKNOWN`, not `UNDEFINED` (-07). Backend consequence: definition state is a
*derived, evidence-bound* value with the rubric version and validator identity
attached — not an enum a service may compute. Gap G-22; policy owner TPO/
Director, contract owner TEL. No evaluator engine may be introduced.

### BE-P2-04 · deployment lifecycle and historical relationships

Required states are evidenced and scoped: `DEPLOYED` (-05), restricted/
maintenance (-07), `RETIRED` independent of the identity (-08), source-value
preservation where equivalence is unvalidated (-09), and credential/scope
non-exposure (-10). Two negative rules matter for storage design:
zero deployments is only reportable as a *complete authorized* result
(-03), and absence of evidence is never zero or `NOT_DEPLOYED` (-04). Same
rule yields `UNAVAILABLE` on source failure (-11). Backend consequence:
deployment history is append-only evidence with a validity interval; the
current state is a projection, not a mutable column.

### BE-P2-05 · operation telemetry and freshness

`STANDBY`/`ACTIVE`/`QUEUED`/`WAITING`/`BLOCKED`/`OFFLINE` must each be
evidenced (-01…-05), `WAITING` must not become `BLOCKED` (-04), missing
telemetry is `UNKNOWN` and not `OFFLINE` (-06), `N/A` is distinct from
`UNKNOWN` (-07), and multiple sources must not be collapsed into one state
(-08). This is exactly where the reference code is weakest: `observed_at` is
set to `generated_at = now()` and `truncated` is hard-coded `false`
(G-05/G-06 from Phase 1). Any telemetry surface inherits that defect unless
freshness becomes a first-class field per source. Gap G-24.

### BE-P2-06 · DEL-052…054, 39 AC (EP-04 13 + EP-05 26)

Detail, resolver and attempt boundaries. Project detail (13 AC) is the only
surface where the contract already has the fields; it fails only on routing.
Commitment identity (12 AC) requires document-vs-work-item distinction, a
duplicate/ambiguity path that does not leak candidate existence (-08), and
`UNAVAILABLE` rather than "not found" (-10). Commitment detail (14 AC)
requires `COMPLETED ≠ accepted` (-08), a finished attempt not substituting the
commitment state (-09), and project state independence (-10). **Boundary:** a
resolver answers "which commitment is this?" and must never create an id
(-12); an attempt is evidence about work, never the commitment's state.
27 AC here are `CONDITIONAL` — writable as synthetic fixtures today, but
unaddressable over HTTP.

### BE-P2-07 · DEL-055…059, 61 AC (EP-08)

Blocker retrieval and relationships. Five surfaces: list (12), identity (11),
context (11ish), owner/next action (12), resolution (13). The hard invariants:
impact must be attested and cause may be unknown (AC-HU08-03-03/04); Blocker
Owner ≠ executor, and proposal/authorization/execution/closure are four
distinct states (AC-HU08-04-07…09); silence or elapsed time never closes a
blocker (AC-HU08-05-04); a completed task does not close its blocker, and
closure does not propagate (-07/-08). All 61 are `BLOCKED`: no blocker
resource exists in `portal.v1` or the code.

### BE-P2-08 · DEL-060…063, 47 AC (EP-09)

Reference metadata and original access. Four surfaces: reference list (11),
reference metadata (12), evidence value (12), source open (12). Distinct
concepts that the backend must not merge: document identity vs operational
identity (AC-HU09-01-02); source revision vs mutable branch
(AC-HU09-02-03); verified vs accepted (AC-HU09-03-06/07); and a derived
summary never proves the original was read (AC-HU09-04-12). Opening a source
is an authorization act: a URL or a document instruction grants nothing
(-02/-03), and reading does not execute embedded instructions (-10).
Gaps G-34…G-37; L2/L3 have no engine.

### BE-P2-09 · DEL-064, 12 AC (EP-10)

Continuity and current authorization. Recovery is limited by *current*
authority: identity change (-04) must not inherit the previous grant, scope
change (-05) limits to the current scope, selective revocation (-06) returns
only the separable permitted subset, an unverifiable permission (-07) denies
even previously accessible data, and an expired session (-08) forces
re-authentication. Explicitly out of scope: workflow durability (-03) and
re-execution (-12). The reference `session.mjs` stores sessions in an
in-memory `Map` with a 900 s TTL and revokes only by cookie, so selective
per-resource revocation is **not implementable** on it (G-02/G-04/G-38).
**Decision D-18:** recovery state is a new, separate store; it must not be
attached to the session record.

### BE-P2-10 · consolidation

224 AC, 19 HU, 9 analytical units, 0 new AC, 0 approvals. The matrix carries
`surface`, `module`, `reuse`, `gap`, `dependency`, `owner`, `class`,
`testability` per row, generated deterministically from the corpus. Class
distribution: POSITIVE 88 · AUTHZ 30 · PROVENANCE 22 · HISTORICAL 18 · UNKNOWN
16 · RELATION 16 · UNAVAILABLE 13 · READ_ONLY 12 · EMPTY_CONFIRMED 5 ·
COVERAGE 4.

## Decisions raised (not approved)

- **D-17** session principal and catalog identity are distinct types.
- **D-18** query-recovery state is its own store, never session-attached.
- **D-19** detail routes are required for HU-04-03 / HU-05-03; shape depends on
  the still-open `/v1` vs `/api/v1` question (D-11).
- **D-20** catalog/deployment/telemetry sources must be named before any
  contract work; owner TEL/DATA.
- **D-21** blocker, reference/evidence and source-open surfaces have no
  existing resource; a contract decision is prerequisite.
- **D-22** definition state is evidence-derived with rubric + validator
  identity; no evaluator engine.

## Blockers (technical, reported as required)

| ID | Blocker | Consequence |
| --- | --- | --- |
| B-P2-01 | No authorized catalog source/reader | EP-03 (65 AC) cannot be built |
| B-P2-02 | No OMS schema authority for commitments/blockers | EP-05/EP-08 (87 AC) blocked |
| B-P2-03 | No telemetry/freshness source; `truncated:false` fixed | EP-03 operation AC blocked |
| B-P2-04 | No reference/evidence reader; L2/L3 without engine | EP-09 (47 AC) blocked |
| B-P2-05 | No per-item routes (`segments.length !== 2`) | 27 CONDITIONAL AC unaddressable |
| B-P2-06 | No query-continuity store; sessions in-memory, cookie-only revoke | EP-10 (12 AC) blocked |

## Limitations

- Verification proves **artifact integrity** (counts, uniqueness,
  reproducibility, mapping completeness), not product behavior. No AC is
  claimed PASS; all are NOT RUN.
- Mapping is per-HU surfaces plus a deterministic per-AC classifier; it is a
  feasibility reading, not an independent QA oracle.
- Notion specs were read through the connector; content was not re-audited by
  an independent reviewer.
