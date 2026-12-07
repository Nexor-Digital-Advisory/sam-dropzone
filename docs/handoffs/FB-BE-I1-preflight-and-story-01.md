# FB-BE-I1 — Preflight, admission and story 01 (`supervision.overview`)

- **Run date (UTC):** 2026-12-07
- **Runtime:** Debian GNU/Linux 12 container, user `freebuff`, cwd `/workspace`, Node v24.22.3.
  No `python3`, no `curl`, no `psql`, no `systemd`. General egress works (`api.github.com` 200).
- **Assignment:** implement the Director-approved backend backlog (27 US / 306 AC) from
  `https://app.notion.com/p/42fd2390f50881b6b7d2cc9abcd958bd`.
- **Outcome:** **1 story implemented, tested, reviewed and published (PR #7).**
  The Notion backlog itself was **unreachable**, so the 27/306 register could not be read or
  updated. Every claim below is limited to what was actually executed.

## 1. Preflight (bounded, one pass)

| Question | Finding | How established |
| --- | --- | --- |
| Is the backlog readable? | **No.** `app.notion.com` returns the Notion login wall; `api.notion.com/v1/users/me` → `401`; `.env` has `NOTION_TOKEN` **present but empty**; `.mcp.json` declares a Notion MCP server but **no Notion tool is exposed** to this runtime. | HTTP probes + env key inspection (names only, values never read) |
| Is there a Git baseline? | **No commits locally.** `/workspace/.git` has an empty `refs/heads`; `.git/refs/remotes` and `.git/logs` are **root-owned**, so `git fetch` cannot write refs. | `git status`, `git log`, `ls -la .git` |
| Is there a publish channel? | **Yes.** `origin` = `Nexor-Digital-Advisory/sam-dropzone`; credential comes from a `url.*.insteadof` rewrite. Read and write both work. | `git ls-remote` (23 refs), verified push |
| What is the implementation baseline? | The **review-pending Node gateway** at `SAM/apps/sam-oms-portal-api` (14 src files, 9 test files, contract pinned `f1bc37e`). **82 tests passing.** Published **nowhere** — it existed only as a local tree plus `pv1-svc-01-r3.patch`. | `node --test`, remote tree inspection |
| Is the OMS reachable? | **No.** No `DATABASE_URL`/`OMS_DATABASE_URL`, no client library, no `psql`. `reference/oms/baseline_schema.sql` is schema reference only. | env key inspection, runtime probe |
| Is Python available? | **No.** `python3: command not found`, so the **Python** portal-api on `claude-code-vps/p6-01-portal-backend` could not be executed or tested. | `python3 --version` |

### 1.1 Path collision (recorded, not resolved)

`apps/sam-oms-portal-api` holds a **Python** implementation on the unmerged branches
`claude-code-vps/p6-01-portal-backend` and `claude-code-vps/portal-v1-api`. The local baseline is a
**Node** implementation at the same path. `main` contains **neither**. Choosing between them is a
Director decision; this run publishes the Node baseline additively against `main` and documents the
collision in the PR body.

## 2. Admission: which story could be implemented

The Notion register was unreachable, so stories could not be admitted from it. Admission was
therefore restricted to work that is **derivable from the pinned contract already in the tree** —
not invented backlog.

Inspection of `contract/v1/portal-contract.v1.json` (`x-sam.operations`) found:

| Operation | Availability | Served before this run |
| --- | --- | --- |
| `projects.list` | `snapshot_available` | yes |
| `tasks.list` | `snapshot_available` | yes |
| `supervision.overview` | `snapshot_available` | **no — 404** |
| `settings.catalog` | `proposed` (`PV1-DATA-06`) | no (correctly absent) |
| `project.create/update`, `task.*` | `proposed` (`PV1-DATA-04/05`) | no (correctly absent) |

`supervision.overview` is a **contracted, snapshot-available read with a fully defined
`supervisionResponse` and `attentionItem` schema** that the gateway did not serve. That is the one
admissible story: implementing it needs no OMS, no credentials and no contract change.

**Rejected candidates and why** (so the record shows the boundary was tested, not assumed):

| Candidate | Verdict |
| --- | --- |
| Per-item reads `/v1/projects/{id}`, `/v1/tasks/{id}` (CAM01 B-P2-05) | **Rejected.** The contract defines no item-level response document. Serving one would require emitting a shape the pin does not define, which `assertEmittable` exists to prevent. |
| `settings.catalog` | **Rejected.** Operation is `proposed`, blocked by `PV1-DATA-06`. |
| Write endpoints (`project.create`, …) | **Rejected.** `proposed`, blocked by `PV1-DATA-04/05`; two tests already mark this `BLOCKED`. |
| Real OMS reads / counts | **Rejected.** No database, no reader functions. |
| Contract repair for provenance deltas D1–D4 | **Rejected.** Contract is DATA's authority; not repinned silently. |

## 3. Story delivered

**Serve `supervision.overview` per the pinned contract.**

Changes (3 files, +441/−12):

- `src/contract.mjs` — the served resource set is now derived from `x-sam.operations`
  (`kind=read`, `availability=snapshot_available`, response definition present) instead of the
  hardcoded `['projects','tasks']`; added `isCollectionResource`.
- `src/store.mjs` — projects `supervisionResponse`: bounded attention list + summary counts, scoped
  by the session workspace; `resources()` reports the contract-declared surface.
- `tests/portal-api/supervision.test.mjs` — 12 new tests.
- `tests/portal-api/contract.test.mjs` — resource-set assertion updated.

### 3.1 Design decisions (defensible, and their rejected alternatives)

| Decision | Rejected alternative | Reason |
| --- | --- | --- |
| `summary.basis = "scoped_rows"` with integer counts | `"unavailable"` with all counts `null` | The counts **are** measured over the rows the store holds in the session's workspace — that is exactly what the enum value means. The `provenance` block still declares `source: synthetic:fixture` with deltas D1–D4, so no PostgreSQL read or OMS measurement is claimed. |
| Emit only `blocked_project`, `blocked_task`, `pending_approval`, `overdue_task` | Also emit `open_blocker` | `open_blocker` needs a blocker source this story does not read. Simulating it would fabricate rows. Verified absent in test. |
| `priority: null` on every attention row | Assign `high`/`normal` by category | The source rows declare no attention priority; the contract allows `null`. Inventing one is a claim the data does not make. |
| Blocked task reported once, as blocked | Also as overdue | Precedence is explicit and tested; double-reporting inflates the list. |

### 3.2 Criteria and evidence

These are criteria **derived from the contract and the session boundary**, not from the unreachable
Notion register. Vocabulary: **PASS** = behaviour observed by an executed test or live request;
**NOT RUN** = deliberately not executed.

| # | Criterion | Status | Evidence |
| --- | --- | --- | --- |
| 1 | `GET /v1/supervision` returns 200 for a valid session | **PASS** | `supervision is served as a contract document`; live smoke 200 |
| 2 | Response validates against `supervisionResponse` | **PASS** | Same test: residual errors == the 4 provenance deltas only |
| 3 | Every item validates against `attentionItem` | **PASS** | `every attention row satisfies…`; key set + enums + UUID formats |
| 4 | Counts equal the scoped rows | **PASS** | `summary counts are measured over the rows in the session scope` |
| 5 | Anonymous request → 401, closed envelope | **PASS** | Test + live smoke (`unauthenticated`) |
| 6 | Session for an unknown workspace → 403, no leakage | **PASS** | Asserts no workspace id, `summary` or `items` in the refusal body |
| 7 | Non-GET → 405 + `Allow: GET` | **PASS** | Test + live smoke |
| 8 | Request body refused before parsing | **PASS** | 400 `invalid_request`, "Request bodies are not accepted." |
| 9 | `limit` validated (0, -1, abc, 1.5, 201) → 400 `field=limit` | **PASS** | Table-driven test + live smoke |
| 10 | Unknown sub-resources/paths → 404 | **PASS** | `/v1/supervision/extra`, `/v1/agents`, `/v1/supervisionx` |
| 11 | `items_limit` bounded by contract maximum (50), `truncated` correct | **PASS** | `bounded by items_limit and reports truncation` |
| 12 | Deterministic ordering across identical reads | **PASS** | `two reads … emit the same attention sequence` |
| 13 | No secret/token/stack leakage in body or logs | **PASS** | Scans body for token, `Bearer`, `postgres`, stack paths; log keys allowlisted |
| 14 | Overdue rows only once the target is past | **PASS** | Two clocks over the same rows (0 vs >0) |
| 15 | Honest provenance | **PASS** | Document deviates only in D1–D4; `accepted_production=false` |
| 16 | Real OMS read behind the counts | **NOT RUN** | No database in this runtime |

## 4. Test results (executed)

```
node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs
```

| | Baseline commit `1605a7f` | Head `81425f5` |
| --- | --- | --- |
| tests | 91 | 103 |
| pass | 89 | **101** |
| fail | 0 | **0** |
| skipped | 2 | 2 |

The baseline was **reconstructed and re-verified independently** before its commit (91 tests, 89 pass,
`supervision → not_found`), so the delta between the two commits is exactly this story and not an
artifact of a stale tree. The 2 skips are **pre-existing, deliberate `BLOCKED` markers** for the
write surface (`HTTP-06`, `HTTP-08`) — contract writes are `proposed`. They were not introduced,
skipped or weakened by this run.

**Live smoke** (`node src/server.mjs` on `127.0.0.1:8791`, real issuer-minted session):

```
anon   /v1/supervision           401  unauthenticated
authed /v1/supervision           200  summary {3,1,1,1,1} basis=scoped_rows, 7 attention rows
authed /v1/supervision?limit=2   200  items_limit=2
POST   /v1/supervision           405  invalid_request, Allow: GET
authed /v1/supervision?limit=0   400  invalid_request, field=limit
log    route=v1/supervision      200  request_id + status + duration_ms only
```

## 5. Publication (verified by readback)

| Item | Value |
| --- | --- |
| Branch | `freebuff/fb-be-i1-supervision-overview` |
| Commits | `1605a7f` baseline import · `81425f5` feature |
| Push | succeeded; `ls-remote` reports `81425f5…` = local `HEAD` **exactly** |
| PR | **#7** `https://github.com/Nexor-Digital-Advisory/sam-dropzone/pull/7` |
| PR readback | `state=open`, `merged=false`, `commits=2`, `changed_files=41`, all `added`, base `main`@`4801a15`, head `81425f5` |
| Merge | **not performed** (`mergeable_state=blocked`); merging is not authorized |

## 6. Blockers (exact)

| ID | Blocker | Impact |
| --- | --- | --- |
| **B-I1-NOTION** | No Notion credential or tool. `NOTION_TOKEN` empty in `.env`; no `.secrets/` token; Notion MCP server declared but not exposed to this runtime; the page URL is behind the login wall. | **The 27 US / 306 AC register could not be read, admitted story-by-story, or updated.** Only contract-derived work could be admitted. §3.2 criteria are therefore *not* the Notion ACs. |
| **B-I1-PIN** | No authorized execution pin: local baseline ≠ any remote tip; `main` has no `apps/sam-oms-portal-api`. | Prior "verified at rev X" claims remain unsupported; this run publishes its own reproducible pin (`81425f5`). |
| **B-I1-DUAL** | Two incompatible implementations at `apps/sam-oms-portal-api` (Node local vs Python on two unmerged branches). | Either may merge alone; both cannot. Director decision required. |
| **B-I1-PY** | No `python3` in the runtime. | The Python portal-api cannot be executed or tested here; the Node baseline was the only executable one. |
| **B-I1-OMS** | No database, no OMS reader functions. | Real reads, counts, writes and idempotency remain **NOT RUN** (unchanged from P6-04/SVC-01). |
| **B-I1-CRED** | The GitHub PAT is stored **in plaintext** in `/workspace/.git/config` via an `insteadOf` rewrite, and it was surfaced in one command's output during this run. | **Rotate the PAT.** Not fixed here: changing a shared credential is outside this assignment's authorization. |

No security, production or repository control was bypassed. The remote-tracking ref failure
(`.git/refs/remotes` root-owned) was worked around by publishing from a **separate** git dir bound to
an **isolated work tree**; `/workspace` and its `.git` were left untouched.

## 7. Notion evidence block (paste-ready — NOT WRITTEN)

> Notion could not be written (§6 B-I1-NOTION). This block is the authoritative source to paste.

```
FB-BE-I1 / story 01 — supervision.overview
Status: IMPLEMENTED · TESTED · PUBLISHED (PR #7) · NOT MERGED
Evidence:
  branch  freebuff/fb-be-i1-supervision-overview
  commit  81425f5 (feature) on 1605a7f (baseline import)
  PR      #7 open, 41 files added, 2 commits
  tests   103 total / 101 pass / 0 fail / 2 pre-existing BLOCKED
  live    401 anon · 200 authed · 405 POST · 400 limit=0
  honesty provenance deviates only in D1-D4; accepted_production=false
Not claimed: OMS read, real counts, AC approval, merge, deployment.
Blocked:  27 US / 306 AC register unreadable (no Notion access).
```

## 8. Lessons learned

1. **A contracted operation can be silently absent.** `RESOURCES` was a hardcoded pair while the
   contract declared three snapshot reads. Deriving the surface from `x-sam.operations` removes the
   class of defect, not just this instance — and a test now pins the operation list.
2. **Check the contract before accepting a backlog item.** The plausible next story (per-item reads)
   is unimplementable without a contract change; verifying that first avoided inventing a response
   shape.
3. **"Preserve existing work" needs proof.** Reconstructing and re-running the baseline before its
   commit turned an import into a verifiable two-commit delta.
4. **An unreachable register must not be substituted by an invented one.** Deriving criteria from the
   contract kept the work real without pretending to know 306 ACs.
5. **Environment gaps are findings.** The root-owned `.git/refs/remotes`, the absent `python3` and the
   empty `NOTION_TOKEN` each changed what could be delivered; each is recorded rather than worked
   around silently.
