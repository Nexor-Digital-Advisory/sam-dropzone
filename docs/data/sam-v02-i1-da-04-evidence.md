# SAM-V02-I1-DA-04 — Complete SQL–DATA integration (evidence)

Date: 2026-12-09. Candidate base: `549fc5e59ffd59fd0e7363f42146aae6be806b0f`
(`sam/freebuff/data/sql-01`, continuing `64be8315`). Published contract: **portal.v1.1**,
unchanged (0 shape changes, 0 identifier or route conflicts).

## 1. Delivered SQL package

| Item | Value |
| --- | --- |
| ZIP | `.freebuff/imports/i1/sql-artifacts-OMS-I1-READ-ENABLEMENT-001.zip` |
| SHA-256 observed | `d0197ab876e091c9153e41a58dff1e65f1911c5579a1b7e4dade2f3ef46e3c8e` |
| SHA-256 declared by Dirección | `d0197ab876e091c9153e41a58dff1e65f1911c5579a1b7e4dade2f3ef46e3c8e` — **match** |
| Entries | 46 files, no path traversal, no absolute paths, zip integrity OK |
| Declared candidate | `bc2527dc3ffe62f59a2938a87f5b48162fe8697e` |
| Base schema reference | `df4db08271f578d85249596048a9454e80de1ce9` |
| `candidate-v1.up.sql` SHA-256 | `1b62f7eab3083cd10440f50a5652b041e2058e7f852b385ef1dc5d8993a722c8` |

The candidate digest equals the one the package's own `evidence/author-results.json`
declares, so the bytes reconciled here are the bytes the isolated validation ran.
The artifacts are committed under `infra/vps/migrations/proposals/portal-v1/i1-read/`
with `PROVENANCE.md`; nothing was applied to any database.

## 2. What changed in the DATA layer

New adapter `apps/sam-portal-data/src/i1-reader.mjs` binds the 27 DATA operations to the
single delivered function:

```sql
SELECT oms.portal_i1_read($1::uuid,$2::uuid,$3::uuid,$4::text,$5::integer,
                          $6::uuid,$7::uuid,$8::uuid,$9::text,$10::text) AS result
```

- One function, 27 operation ids (`DA-01` … `DA-27`); no second contract and no new SQL.
- The binding, the actor and the workspace come from the trusted server session; a
  client-supplied `workspace_id` that differs is a denial (`workspace_outside_session`).
- `42501`/`SAM02` map to `not_authorized`, `22023`/`SAM03` to `invalid_query`, anything
  else to `unavailable`; no database message reaches the wire.
- The function returns rows by `id` ascending. The adapter fetches the authorized set
  through the function and applies the published `updated_at_desc_id_asc` order and
  cursor at the serialisation boundary, so `portal.v1.1` is honoured without changing
  the SQL (residual R6). A set above the 2000-row page budget is reported as partial
  coverage, never as a complete page.
- Every response is rendered by the **existing** `VIEWS` and validated against the
  existing `portal-data.v1` schema; the published `portal.v1.1` transform is validated
  separately by `build-contract --check`. A schema failure throws instead of shipping.

## 3. Reconciliation of the 27 operations

| Metric | Value |
| --- | --- |
| Operations reconciled | **27 / 27** |
| Served through `oms.portal_i1_read` | **26** |
| Bound by design (no SQL needed: `data.informational.states`) | **1** |
| Without a reader path | **0** |
| Verdict `compatible` | **18** |
| Verdict `compatible_with_declared_unknowns` | **9** (DA-14, 16, 17, 20, 21, 22, 25, 26, 27) |
| Identifier conflicts | 0 |
| Contract shape changes | 0 |
| Direct `SELECT` over the 18 OMS tables | 0 |

The nine operations keep the UNKNOWN dimensions the package itself declares (rubric,
telemetry, history, impediment impact, action ledger, accepted closure, probative value,
provider authorization, recovered query). The adapter returns those states; it never
promotes them to confirmed values.

## 4. Verification actually run

```text
cd apps/sam-portal-data
node --test                        → 104 tests, 104 pass, 0 fail
node scripts/build-contract.mjs --check → 113 files, 27 operations, portal.v1.1, 79 definitions, 27 paths
node scripts/verify-i1-integration.mjs  → compatible, 27/27, 0 conflicts
node scripts/verify-backend.mjs         → compatible_additive, 0/27 routes mounted
```

The 90 previous tests are preserved (14 new ones added). The SQL proof is an in-process
emulation of the function (same ten arguments, scope filter, id-ascending keyset, jsonb
result) — it validates the adapter, **not** PostgreSQL.

## 5. Residuals

Closed: **R1** (filters stay adapter-side), **R2** (27/27 bound), **R3** (isolated
PostgreSQL 16.16 run per TEL checkpoint), **R4** (undeclared fields dropped and
schema-validated), **R5** (package delivered and hashed, function and result contract
bound).

Open:

| ID | Severity | Detail |
| --- | --- | --- |
| R6 | medium | Reader order is `id` asc; the adapter reorders to the published `updated_at_desc_id_asc` and owns the cursor. No SQL change. |
| R7 | low | The package's bundled `evidence/postgres-status.json` says BLOCKED/NOT RUN (captured 2026-12-08) while the TEL checkpoint records the successful 2026-12-09 run. The package bytes were not regenerated. |
| R8 | medium | Runtime in this clone: **NOT RUN** — no PostgreSQL server, reader role or `oms.integration_binding` row here. Live proof is the checkpoint, not this suite. |
| R9 | medium | Nine operations carry declared UNKNOWN dimensions until the missing sources (rubric, telemetry, history, action ledger, acceptance) are bound. |

## 6. Not claimed

- OMS real is **not** integrated: the migration remains proposal-only and no binding
  exists in this environment.
- No merge, push, deploy or production change; no OMS table was read directly.
- The checkpoint's isolated run is cited, not re-executed, per the instruction not to
  repeat the PostgreSQL validation.
