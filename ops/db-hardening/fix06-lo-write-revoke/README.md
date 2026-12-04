# FIX-06: revoke PUBLIC EXECUTE on the large-object write functions (sam_operational)

This is a proposal and is not approved. It is independent of OMS-010: it writes no ledger row and does not touch
the portal objects. The reconcile picks its profile from the exact ledger version list, and the OMS-010 rollback
refuses later versions, so a ledger row would interfere with both.

## The problem

PostgreSQL ships every function with a default ACL that grants EXECUTE to PUBLIC. As a result, every role that can
connect to `sam_operational` can create, write, truncate and unlink large objects through `pg_catalog.lo_*`.

Live state, read-only on 2026-12-04 (`fix06_verify.sql`):

- 38 non-superuser roles can do this, giving 304 role/function pairs.
- The database holds no large objects.
- No routine body mentions a write function.
- The `lo` extension is not installed.
- There are no non-system aggregates and no non-system C or internal routines.
- There are no superuser-owned SECURITY DEFINER routines.
- `max_prepared_transactions` is 0.
- There is no `lo_compat_privileges` override.

## Procedure

The apply, the confirmation and the rollback each run as `sam_admin`, with `psql -1`, an evidence reference and an
active human principal. Every lock wait inside them is bounded by `lock_timeout = '30s'`; a timeout aborts the
script with no change. The verifier is read-only: run it as `sam_verify`. It takes no psql variables and opens and
rolls back its own read-only transaction.

1. `fix06_revoke_public_lo_write.sql` (**apply**). Revokes the PUBLIC EXECUTE grants and records
   `large_object_write.public_revoked`.
2. `fix06_confirm.sql` (**confirm**). Mandatory, and run in a new transaction right after the apply commits. It
   refuses to run in the apply's own transaction. It either
   records `large_object_write.public_confirmed` or performs a safe rollback and records
   `large_object_write.public_restored`.
3. `fix06_verify.sql` (read-only). Reports one of these statuses:
   - `applied`, only after the confirmation, with a clean dependency scan and no ACL drift since the apply;
   - `pending_confirmation`;
   - `not_applied`;
   - `inconsistent`, together with the failed conditions.

`fix06_revoke_public_lo_write_rollback.sql` restores the pre-state of the latest apply, whether or not it was
confirmed.

## Apply

The script checks a fixed list of 10 candidate functions:

- the 8 write functions: `lo_creat`, `lo_create`, `lo_from_bytea`, `lowrite`, `lo_put`, `lo_truncate`,
  `lo_truncate64` and `lo_unlink`;
- the two `lo_import` functions, which are already restricted to the owner.

It revokes only the candidates whose real ACL (`aclexplode`) shows EXECUTE granted to PUBLIC. No substitute
privilege is granted. A candidate that already carries a grant to a named role is refused, never revoked here.

The postflight proves two things:

- each ACL is exactly the prior ACL minus the PUBLIC entry;
- no non-superuser role can execute any of the 10 candidates.

Functions left alone:

- the read functions: `lo_open`, `loread`, `lo_get`, `lo_lseek*`, `lo_tell*` and `lo_close`;
- `lo_export`.

Superusers are not affected.

### Guards

- **One transaction:** the exact advisory lock tag must be held, together with a same-transaction txid marker.
- **Isolation:** READ COMMITTED is forced.
- **Identity:** the authenticated role, `session_user` and `current_user` must all be `sam_admin`.
- **Scope:** only database `sam_operational`.
- **Approval:** the principal row is locked `FOR SHARE` until commit.
- **Concurrent changes:** SHARE locks are held until commit on every catalog the dependency scan reads. That is
  every `pg_catalog` table with a `regproc` or `pg_node_tree` column, plus `pg_proc`, `pg_largeobject_metadata`,
  `pg_cast`, `pg_trigger`, `pg_event_trigger`, `pg_language`, `pg_foreign_data_wrapper`, `pg_extension` and
  `pg_aggregate`. No DDL and no GRANT or REVOKE can add a caller or change an ACL between the scan and the commit.
  The confirmation takes the same locks.
- **Quiet window:** the apply refuses while any other client session holds a write transaction or waits on
  `pg_largeobject_metadata`. It checks this before the REVOKE and again before commit.
- **Large objects:** it refuses when any large object exists.
- **Unscannable code and prepared transactions:** these are reasons produced by the shared dependency scan, so the
  apply refuses on them, the confirmation restores on them and the verifier reports them. The cases are:
  - the `lo` extension or `lo_manage` is present;
  - non-system C or internal routines exist (aggregate stubs excepted);
  - superuser-owned SECURITY DEFINER routines exist;
  - an unparsed routine body uses Unicode escapes (`U&`), which PostgreSQL decodes at parse time, so they cannot be
    matched as text;
  - prepared transactions are enabled or exist (`max_prepared_transactions` must be 0).

### Complete dependency detection (FIX-06c)

Built-in functions are pinned, so `pg_depend` records nothing about who calls them. The same scan runs in the
apply, the confirmation and the verifier, and a contract test checks that all three copies are byte-identical. It
combines four checks:

- **Exact OIDs in every parsed expression.** It covers all 16 `pg_node_tree` columns (in 13 catalogs) of PostgreSQL 16:
  - argument defaults and SQL-standard routine bodies;
  - type defaults and partition bounds;
  - column defaults and generated columns;
  - constraints, including domain constraints;
  - index expressions and predicates;
  - extended statistics;
  - rules and views;
  - trigger WHEN clauses;
  - policies;
  - partition keys;
  - publication row filters.

  It looks for `:funcid`, `:opfuncid`, `:aggfnoid`, `:winfnoid`, `:hashfuncid` and `:negfuncid`. Quoting,
  comments and schema qualification cannot hide a call.
- **Every `pg_catalog` column of type `regproc`.** There are 35, including operators, types, range functions,
  access-method support, text search and conversions. The oid-typed function references are checked as well:
  casts, triggers, event triggers, languages and FDWs.
- **`pg_aggregate`.** All 8 support-function columns are checked (HIGH `aggregate_write_dependencies`).
- **Unparsed bodies** (plpgsql, non-atomic SQL). They are matched textually as a superset: any mention of a write
  function name, case-insensitive and with no word boundary or parenthesis required.

## Confirmation after commit (HIGH `concurrent_large_object_creation`)

PostgreSQL checks EXECUTE at the start of each statement. A statement that passed that check before the apply
committed can still create a large object after the commit. The clone reproduces this (K2), with a login that has
no `lock_timeout`; the live agent login has one, which narrows the window further. DDL that does not touch
routines, such as a view, can also add a caller while the apply runs.

`fix06_confirm.sql` closes both windows:

0. It requires the apply to have committed in an earlier transaction: the apply's `txid` must differ from its own,
   and `txid_status` must report it as committed.
1. It waits for every other transaction of the database that was open when the confirmation started. It identifies
   each one by `pid`, `backend_start` and `xact_start`, and refreshes `pg_stat_activity` each time. Since the apply
   had already committed, this covers every statement that could have passed the old check. If those transactions
   do not end within `confirm_wait_seconds` (1–600), nothing changes and the confirmation fails; it can be re-run.
2. Under the same catalog SHARE locks as the apply, it re-checks that no large object exists and re-runs the full
   dependency scan, including the unscannable-code and prepared-transaction reasons.
3. If both checks are clean, it records `public_confirmed`. Otherwise it performs a **safe rollback** in the same
   transaction:
   - it restores exactly the recorded pre-state ACLs, so the owner of any such object keeps its normal write path;
   - it records `public_restored` with the reasons.

   The audit payload is bounded to 10 reasons of up to 160 characters and 10 large objects, plus counts. If the
   audit helper still rejects it (8 KiB limit or redaction checks), a minimal payload with the counts is recorded
   instead, so the diagnostics can never block the safe rollback.

ACL drift since the apply is refused without changes. A confirmation that already ran is refused (no replay), and
so is a confirmation of an apply that was restored.

## Rollback

The rollback picks the latest apply by its recorded `txid`. It validates the event payload against the fixed
candidate list, re-filters the GRANT list and restores exactly the recorded pre-state.

It refuses:

- an event that is not the latest apply;
- an apply that was already restored (no replay);
- any ACL drift since the apply.

## Event provenance

FIX-06 events count only when two conditions hold:

- the audit helper wrote them in a `sam_admin` session. The helper stores `session_user` itself and rejects it as a
  caller-supplied key;
- their `policy_ref` names the FIX-06 script that writes that event type.

The latest apply is chosen by `txid`, which must be a valid bigint. A tie is refused as ambiguous. Restore and
confirmation markers are subject to the same provenance check.

## Residual risks (review d4459470 and 789f4234; MEDIUM/LOW, documented separately)

| # | Finding | Status after FIX-06d | Residual |
|---|---|---|---|
| M1 | prepared transactions | **Enforced** | The scan refuses or restores unless `max_prepared_transactions = 0` and no prepared transaction exists (live: 0). Checking `pg_prepared_xacts` alone would not be enough. |
| M2 | concurrent dependency DDL | **Closed** | SHARE locks on every scanned catalog are held from the scan to the commit, in both the apply and the confirmation. |
| M3 | event provenance and payload | **Mitigated** | Events are filtered by the helper-written `session_user` and by `policy_ref`. Residual: the `oms.audit_event` table owner (`sam_oms_owner`), or a superuser, can still insert a row directly with any payload. Note that `sam_oms_owner` has no authority over the candidate functions' ACLs; they belong to `sam_admin`. |
| M4 | txid ordering after a cross-cluster logical restore | **Documented** | After such a restore, the old events' txids are not comparable with new ones. If the hardened ACL was restored, a new apply refuses ("nothing to revoke"), and a new event can still sort below the old history. Recovery is a manual, human-approved decision: run `fix06_verify.sql` and decide case by case; no automatic procedure is provided. |
| M5 | txid validation and duplicates | **Closed** | `txid` must match `^[0-9]{1,18}$`, and a duplicate at the top is refused as ambiguous in the confirmation, the rollback and the verifier. |
| M6 | verifier false `applied` | **Closed** | `applied` now requires the confirmation, a clean dependency scan (the same scan as the apply), an unambiguous provenance-checked apply and no ACL drift against the recorded post-apply state. |
| — | unbounded lock waits | **Closed** | `lock_timeout = '30s'` in the apply, the confirmation and the rollback; a timeout aborts with no change. |
| — | audit payload limit in the safe rollback | **Closed** | The payload is bounded, with a minimal fallback. |
| L1 | `DROP OWNED` | Accepted | It only affects objects that already exist. The apply refuses when one exists, and the confirmation restores if one appears. |
| L2 | verifier after a rollback to a partial baseline | Accepted | Reports `inconsistent`. Live has the full baseline (8/8). |
| L3 | lock wait on the same catalog in another database | Accepted | Can cause a spurious refusal; the scripts fail closed and can be retried. |
| L4 | dump/restore coverage | Partial | The full dump and restore keeps the revokes (D1). The harness ignores restore errors and does not check the `lo_import` ACLs or the audit lifecycle. A `--no-acl` or schema-filtered dump does not carry the revokes; re-run `fix06_verify.sql` after any restore. |

Further residual risk: SQL built dynamically by concatenating fragments of a function name inside `EXECUTE` cannot
be detected by any scan. Live has 11 OMS plpgsql routines that mention `execute`, and none mentions a write
function.

## Validation on a clone of live

The clone runs with `--network none`, on tmpfs, with `sam_admin` as the bootstrap superuser, as on live. Result:
`fix06d-clone.log`, 88 PASS / 0 FAIL.

- **Refusals:**
  - N1–N21, as before;
  - N22: a plpgsql body that calls `U&"lo\005fcreate"`.
- **Confirmation:**
  - K0–K4, as before, including the reproduced post-commit race, which is restored safely;
  - K5: apply and confirmation in one transaction are refused, and nothing changes;
  - K6: a diagnostic that the audit helper rejects (a synthetic token-like view name) still leads to a restore, with
    the minimal audit payload recorded;
  - K7: a superuser SECURITY DEFINER routine that appears after the apply leads to a restore at confirmation;
  - K8: a lock held for 36 s produces a lock timeout and no change.
- **Verifier:**
  - V1: it reports a stored caller;
  - V2: it reports ACL drift from a named grant to another superuser;
  - V3: it returns to `applied` once both are removed.
- **Provenance:**
  - P1: an apply event written by a non-`sam_admin` session is ignored;
  - P2: a restore marker with a foreign `policy_ref` is ignored.
- **Ambiguity:**
  - F4: a duplicate top txid is refused;
  - F5: the verifier reports the ambiguity.
- **Earlier checks:** the held-open apply, concurrency, forgery, txid ordering and dump/restore checks still pass.

Static contract tests: `test_fix06_sql_contract.py`, 25 tests. They detect 8 targeted mutations of the FIX-06d
changes.
