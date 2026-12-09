# SAM-V02-I1-DA-FULL — FB WSL Data & APIs Implementation Evidence

**Date (UTC):** 2026-12-08T19:50:00Z
**Workstream:** FB WSL — DATA & APIs
**Increment:** I1 — Operational Visibility
**Stories:** DA-01 … DA-27 (HU-27-01 … HU-10-01), 306 published acceptance criteria
**Package:** `apps/sam-portal-data/` (new, read-only, zero dependencies)
**Overall state:** IMPLEMENTED · VERIFIED against synthetic fixtures and synthetic OMS-shaped rows. **Not** a story-level PASS, **not** published to a branch/PR, **not** connected to a live OMS.

---

## 1. Status by group

| Group | Stories | AC | State | Evidence |
| --- | --- | ---: | --- | --- |
| A — Identity, authorization, continuity | DA-01 … DA-05 | 55 | IMPLEMENTED · VERIFIED (synthetic) | `tests/a-trust.test.mjs` (5 tests) |
| B — Projects and work items | DA-06 … DA-11 | 66 | IMPLEMENTED · VERIFIED (synthetic) | `tests/b-projects.test.mjs` (6 tests) |
| C — Agent directory | DA-12 … DA-17 | 65 | IMPLEMENTED · VERIFIED (synthetic) | `tests/c-directory.test.mjs` (6 tests) |
| D — Blockers | DA-18 … DA-22 | 61 | IMPLEMENTED · VERIFIED (synthetic) | `tests/d-blockers.test.mjs` (5 tests) |
| E — References and evidence | DA-23 … DA-26 | 47 | IMPLEMENTED · VERIFIED (synthetic) | `tests/e-references.test.mjs` (4 tests) |
| F — Recovery | DA-27 | 12 | IMPLEMENTED · VERIFIED (synthetic) | `tests/f-recovery.test.mjs` (1 test) |
| Contract and traceability | — | — | VERIFIED | `g-contract.test.mjs`, `h-traceability.test.mjs` (5 tests) |

Generated per-story matrix: `docs/data/da-evidence-matrix.md` (27 rows, 306 AC).

---

## 2. Implemented surface

### 2.1 Contracts, validators and fixtures

| Module | Responsibility |
| --- | --- |
| `src/envelope.mjs` | Validates `portal.v1` response envelopes for `projects` and `tasks` against the pinned revision: document fields, provenance rules (synthetic vs OMS), pagination invariants, counts/coverage invariants, exact row field sets, enums and formats. Rejects unknown row fields and a task `description` (not carried by portal.v1). |
| `src/fixtures.mjs` | Loads the pinned synthetic pair, verifies both sha256 digests against `apps/sam-oms-portal/data/contract-v1/pin.json` and refuses to load a mismatch. No network. |
| `src/errors.mjs` | Fixed safe error codes; `reason` restricted to a token, never caller text. |
| `src/validate.mjs` | UUID/date/date-time predicates, safe clock reading, secret-key detection, diacritic-folded search text. |

The pinned digests verified on load:

- contract `00ab8d0a7311becc9df20a207d11b7fa20ef50778d08d7923c6060760861a9ea`
- `projects.response.json` `90641a311b3ebef37641c1250216f9cb3e68a2aacae21541593db1c089977425`
- `tasks.response.json` `38fa9abedd39666de74485d4d5ce211f3bbb7d005e1d4c70bec553e50e93d3a4`

### 2.2 Readers, resolvers and mappings

| Story | Capability | Module |
| --- | --- | --- |
| DA-01 | Effective principal verification; logical identity / deployment / principal separated; declarations denied; credential material never attributed | `src/principal.mjs` |
| DA-02 | Membership authorization applied before filters, counts, ordering, pagination and aggregates | `src/scope.mjs`, `src/query.mjs` |
| DA-03 | Selective revocation per resource and per principal; prior grants revalidated; revoked rows removed from derived aggregates | `src/scope.mjs` |
| DA-04 | `confirmed` / `absent` / `unknown` / `unavailable` / `withheld`, coverage, confirmed zero vs unknown, freshness without an invented threshold | `src/informational.mjs` |
| DA-05 | Material events with recorded attribution only, minimal payloads, secret-bearing payloads withheld | `src/events.mjs` |
| DA-06 | Scoped project list, filters/search/order/cursor pagination, coverage, DEF-01 owner representation | `src/projects.mjs` |
| DA-07 | Resolution by id or exact code; no name resolution; equal codes conflict, never merge | `src/projects.mjs` |
| DA-08 | Scoped work-item list, confirmed project association, owner vs executor, DEF-01 | `src/work-items.mjs` |
| DA-09 | Project detail with confirmed relations and coverage | `src/projects.mjs` |
| DA-10 | Work-item resolution by stable id or exact code | `src/work-items.mjs` |
| DA-11 | Situation / execution / acceptance as independent dimensions; criteria coverage | `src/work-items.mjs` |
| DA-12 | Authorized directory list, kind/status filters, search, pagination | `src/directory.mjs` |
| DA-13 | Logical identity, principal and profile mapped separately; no merge | `src/directory.mjs` |
| DA-14 | Definition state only from an accredited rubric + evidence; otherwise `UNKNOWN` | `src/directory.mjs` |
| DA-15 | Deployments with observed freshness | `src/directory.mjs` |
| DA-16 | Definition / deployment / operational / freshness / evidence kept independent; no health inference | `src/directory.mjs` |
| DA-17 | Exceptions, conflicts and history; no surviving identity, no merge | `src/directory.mjs` |
| DA-18 | Scoped blocker list, partiality propagation, no false zeros, authorized aggregates | `src/blockers.mjs` |
| DA-19 | Blocker resolution by id and confirmed work item; no title resolution | `src/blockers.mjs` |
| DA-20 | Reason, impact, cardinality and confirmed affected relations | `src/blockers.mjs` |
| DA-21 | Blocker owner, proposed / authorized / executed actions; no inferred responsibility | `src/blockers.mjs` |
| DA-22 | Status, result and closure separated from action | `src/blockers.mjs` |
| DA-23 | Project documents and evidence links; missing work-item↔document relation reported as `UNKNOWN` | `src/references.mjs` |
| DA-24 | Provenance, revisions, vigency; recent ≠ approved | `src/references.mjs` |
| DA-25 | Reference, artifact, reported result, verification, acceptance kept separate | `src/references.mjs` |
| DA-26 | Original source resolution; https-only; independent reauthorization at open time; no cached grant | `src/references.mjs` |
| DA-27 | Authorized recovery with current identity/scope revalidation; no cache or persistence added | `src/recovery.mjs` |

### 2.3 Reused work and authority

| Source | Revision | Use |
| --- | --- | --- |
| `portal.v1` contract, ledger, fixtures | `d5492fd` (adopted pin) | Envelope shapes, enums, limits, fixture bytes |
| OMS baseline schema | `27b364b` (`b1d59344…`) | Column names for principals, profiles, deployments, blockers, documents, versions, evidence, events, relations, outcomes |
| Candidate session primitive | `apps/sam-oms-portal-api/src/session.mjs` | Boundary only: identity must be verified by an injected authority; DATA does not issue sessions |
| Candidate OMS read source | `apps/sam-oms-portal-api/src/oms-read-source.mjs` | Naming and scope conventions for workspace-derived authorization; not modified |

No pin, contract, manifest or migration was adopted or modified. `pin.json` was not rewritten.

---

## 3. Files

New (untracked in this clone):

```
apps/sam-portal-data/README.md
apps/sam-portal-data/package.json
apps/sam-portal-data/src/{blockers,directory,envelope,errors,events,fixtures,index,informational,
  principal,projects,query,recovery,references,registry,scope,validate,work-items}.mjs
apps/sam-portal-data/tests/{a-trust,b-projects,c-directory,d-blockers,e-references,f-recovery,
  g-contract,h-traceability}.test.mjs
apps/sam-portal-data/tests/support/synthetic.mjs
apps/sam-portal-data/scripts/{bench-readers,render-evidence}.mjs
docs/data/sam-v02-i1-da-evidence.md
docs/data/da-evidence-matrix.md
```

Not modified: `apps/sam-oms-portal/**` (frontend), `apps/sam-oms-portal-api/**` (runtime),
`apps/sam-oms-portal-adapter/**`, `contracts/**`, `reference/oms/**`, OMS itself.

**Repository / branch / commit / PR:** no commit, branch or PR was created. This clone
has no usable publication credential (the PAT was revoked in the previous increment),
so step 8 of the mandate is **BLOCKED**, not done.

---

## 4. Commands and results (reproducible)

```bash
cd apps/sam-portal-data
node --test
# tests 32 · suites 0 · pass 32 · fail 0 · skipped 0 · duration ≈ 0.55 s · exit 0

node scripts/render-evidence.mjs
# wrote docs/data/da-evidence-matrix.md (27 stories, 306 AC)

node scripts/bench-readers.mjs
# see §5.3
```

Node: `v24.22.3`.

### 4.1 Mutation checks (the suite must fail when behaviour regresses)

| Mutation | Expected | Observed |
| --- | --- | --- |
| Drop the workspace filter in `scope.filterRows` | tests fail | `exit 1`, 31 pass / 1 fail |
| Treat every empty page as a confirmed zero | tests fail | `exit 1`, 30 pass / 2 fail |
| Ignore the `rag_eligibility=excluded` policy when opening a source | tests fail | `exit 1`, 31 pass / 1 fail |
| Restore all three files | tests pass, bytes identical | `cmp` byte-identical; 32 pass / 0 fail |

---

## 5. Evidence

### 5.1 Integrity

- Both pinned fixture files match the pin digests (`g-contract` test); a mutated digest aborts the load.
- `requireEnvelope` rejects: wrong contract version, wrong resource, counts that do not
  match the page, synthetic provenance with `observed_at`, a row outside the envelope
  workspace, an undeclared row field, inconsistent `pagination.returned`, and a task
  `description`.
- Every identifier and relation used in tests is synthetic or reserved for tests.

### 5.2 Security and authorization

- Declaration-only claims (`name`, `role`, `url`, network, `display_name`) are denied
  before any verifier call; a verifier fault, mismatch or expiry denies.
- Confirming identity returns `authorization: "pending"`; it never grants a resource.
- Authorization is applied to rows before counts, sorting, pagination and aggregates;
  a revoked row cannot inflate a total (`DA-03`).
- Revoked resources are excluded from derived aggregates, and their count is reported
  as `withheld`, not silently dropped.
- Event payloads carrying a token/secret key are `withheld`; the serialized result was
  asserted not to contain the secret value.
- Attribute maps carrying credential-like keys are `withheld` in the directory.
- Source opening requires https, no URL credentials, an active document, no RAG
  exclusion, and a fresh positive policy decision; a missing or throwing policy denies.
- No secret is echoed in an error message, and denial text never contains an identifier.

### 5.3 Performance (measurement only)

20,000-row synthetic `projects` envelope, 20 runs per scenario:

| Scenario | p50 | p95 | max | Returned / total |
| --- | ---: | ---: | ---: | --- |
| Unfiltered, `limit=50` | 32.7 ms | 59.9 ms | 59.9 ms | 50 / 20,000 |
| `status+priority+q`, `limit=25` | 35.2 ms | 411.2 ms | 411.2 ms | 0 / 0 |
| Deep cursor page, `limit=50` | 31.6 ms | 254.1 ms | 254.1 ms | 50 / 20,000 |

No NFR latency threshold is ratified for I1; this is recorded as a measurement and
makes no PASS claim. The 20k rows are synthetic.

### 5.4 Functional coverage

32 tests: 27 named per story plus 5 contract/traceability tests. The traceability test
opens every registered module, asserts each declared export exists, and asserts every
story's test name is present in its test file, so a story cannot silently lose its test.

---

## 6. Defects found and corrected during this delivery

1. **Work-item project filter returned zero.** The projection omitted a top-level
   `project_id`, so `?project_id=` matched nothing. Caught by DA-08; field added.
2. **Other-workspace blockers were reported as unresolved scope.** `placed()` collapsed
   "no work item" and "work item in another workspace" into one bucket, hiding the
   cross-workspace signal. Caught by DA-18; now separated into `out_of_scope`.
3. **Aggregate map had a null prototype.** `countBy` returned `Object.create(null)`,
   which fails strict structural comparison and is easy to misuse downstream. Replaced
   with a plain frozen object.
4. **Reader-level `state` was inconsistent.** Some readers returned a fact object where
   the rest returned a state string. Normalised: top-level `state` is always a `STATE`
   string; facts live in named fields.
5. **`vigent.state` used an undefined constant** (`info.CONFIRMED`), so the confirmed
   vigency state serialised as absent. Caught by DA-24; now `info.STATE.CONFIRMED`.
6. **Directory exceptions claimed `unavailable` when only the deployment source was
   missing**, discarding detectable orphans. Now returns the detectable exceptions with
   `source_complete: false`; nothing is claimed about the missing class.
7. **A test helper passed a number where a clock function was expected** (`DA-01`),
   masking `isPrincipalCurrent` coverage. Fixed to a clock function.
8. **A DA-26 test line evaluated the throwing call before its assertion.** Removed;
   the denial is now asserted once.

No defect was "fixed" by weakening an assertion: each fix changed production code or
made the test exercise the intended call.

---

## 7. Criteria not applicable to this layer (justified)

| Criterion class | Why not applicable here |
| --- | --- |
| UI presentation, navigation, accessibility of screens | Owned by FB Móvil; this layer returns data only. |
| HTTP routing, cookies, session issuance, CSRF/origin | Owned by FB VPS (`apps/sam-oms-portal-api`); DATA consumes a confirmed principal. |
| Persisted audit storage and retention | Belongs to the OMS/backend; DA-05 implements attribution and minimisation of what is projected. |
| Write actions (project/task mutations, acceptance) | Explicitly out of the mandate for this layer; no writes are implemented or reachable. |
| Live OMS reads, RLS behaviour, grants | The baseline has 0 RLS tables and no grants; the read functions are not confirmed. Deferred, see §8. |
| NFR latency threshold | None ratified; a measurement is recorded without a PASS. |
| Definition rubrics | No ratified rubric exists in the admitted sources; the projection preserves `UNKNOWN`. |

Acceptance criteria that require live integration remain **NOT RUN**. No AC is marked PASS.

---

## 8. Dependencies and bindings pending

1. **Publication.** Commit/branch/PR require repository authorization and a valid
   credential; none was used. Files are local and untracked.
2. **OMS read surface.** The baseline exposes one read function (`oms.get_task_status`,
   agent-only). `portal_list_projects` and `portal_list_tasks` are referenced by the
   candidate runtime but are not in the baseline; their existence, grants and
   `SECURITY DEFINER` behaviour are unconfirmed. Responsible: TEL + FB VPS.
3. **Session/authentication.** `session.mjs` is a candidate primitive; no real
   authentication provider or principal mapping (`Q-27-01`) is confirmed.
4. **Directory, blockers, references sources.** No admitted API exists for these
   entities. The readers accept OMS-shaped rows; wiring them to a real query is a
   backend binding owned by FB VPS and gated on TEL.
5. **Revocation semantics.** Selective revocation is modelled per principal + resource;
   the authoritative revocation store and its propagation policy are unconfirmed.
6. **QA partition.** The 46 BLOCKED RTM items still lack AC ownership; this layer
   cannot claim AC coverage for them.
7. **DEF-01 / DEF-02.** DEF-01 is implemented as representation semantics (owner vs
   executor, label vs principal). DEF-02 is implemented as partiality propagation and
   refusal of false zeros. Both remain contract-level recommendations pending the
   admitted resolution; no contract bytes were changed.

---

## 9. Final observations

- The DATA layer is deliberately **additive**: it consumes `portal.v1` for projects and
  work items, and uses the OMS baseline columns for entities the contract does not
  cover. It does not redefine `portal.v1`, and it does not publish a new contract.
- Every capability that the baseline cannot support returns `unknown` with a stable
  reason instead of an invented value. This is visible in DA-14 (definition),
  DA-20 (impact), DA-21 (actions), DA-23 (work-item↔document link) and DA-25
  (reported result).
- The suite is offline and dependency-free, so it can run in any QA environment with
  Node ≥ 22.
- Publication and live integration are the only remaining steps, and both are blocked
  outside this workstream's authority.

---

### FB WSL — Data & APIs Implementation Evidence (compact, for story pages)

> 2026-12-08T19:50:00Z · IMPLEMENTED · VERIFIED (synthetic) · **not a story PASS**
> Capability implemented in `apps/sam-portal-data/src/…` and exercised by
> `apps/sam-portal-data/tests/…`. Contract: `portal.v1` pinned `d5492fd` (digests
> verified); OMS columns: baseline `27b364b`. `cd apps/sam-portal-data && node --test`
> → 32 pass / 0 fail. AC remain NOT RUN against a live OMS. No commit, branch or PR.
