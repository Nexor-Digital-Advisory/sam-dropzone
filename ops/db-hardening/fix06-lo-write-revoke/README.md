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

Every step runs as `sam_admin`, with `psql -1`, an evidence reference and an active human principal.

1. `fix06_revoke_public_lo_write.sql` (**apply**). Revokes the PUBLIC EXECUTE grants and records
   `large_object_write.public_revoked`.
2. `fix06_confirm.sql` (**confirm**). Mandatory, and run in a new transaction right after the apply. It either
   records `large_object_write.public_confirmed` or performs a safe rollback and records
   `large_object_write.public_restored`.
3. `fix06_verify.sql` (read-only). Reports one of these statuses:
   - `applied`, only after the confirmation;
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
- **Concurrent changes:** `pg_proc` and `pg_largeobject_metadata` are locked in SHARE mode.
- **Quiet window:** the apply refuses while any other client session holds a write transaction or waits on
  `pg_largeobject_metadata`. It checks this before the REVOKE and again before commit.
- **Large objects:** it refuses when any large object exists.
- **Unscannable code:** it refuses when the `lo` extension or `lo_manage` is present, when non-system C or internal
  routines exist (aggregate stubs excepted), or when superuser-owned SECURITY DEFINER routines exist.

### Complete dependency detection (FIX-06c)

Built-in functions are pinned, so `pg_depend` records nothing about who calls them. The same scan runs in the apply
and in the confirmation, and a contract test checks that both copies are byte-identical. It combines four checks:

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

1. It waits for every other transaction of the database that was open when the confirmation started. It identifies
   each one by `pid`, `backend_start` and `xact_start`, and refreshes `pg_stat_activity` each time. Since the apply
   had already committed, this covers every statement that could have passed the old check. If those transactions
   do not end within `confirm_wait_seconds` (1–600), nothing changes and the confirmation fails; it can be re-run.
2. Under SHARE locks it re-checks that no large object exists and re-runs the full dependency scan.
3. If both checks are clean, it records `public_confirmed`. Otherwise it performs a **safe rollback** in the same
   transaction:
   - it restores exactly the recorded pre-state ACLs, so the owner of any such object keeps its normal write path;
   - it records `public_restored` with the reasons.

ACL drift since the apply is refused without changes. A confirmation that already ran is refused (no replay), and
so is a confirmation of an apply that was restored.

## Rollback

The rollback picks the latest apply by its recorded `txid`. It validates the event payload against the fixed
candidate list, re-filters the GRANT list and restores exactly the recorded pre-state.

It refuses:

- an event that is not the latest apply;
- an apply that was already restored (no replay);
- any ACL drift since the apply.

## Residual risks (MEDIUM/LOW of review d4459470, documented separately; not addressed by FIX-06c)

| # | Finding (severity) | Status | Mitigation / why it is accepted |
|---|---|---|---|
| M1 | `prepared_large_object_transactions` (medium) | Not handled | Live has `max_prepared_transactions = 0`, so prepared transactions cannot exist. If that setting changes, check `pg_prepared_xacts` before the apply. |
| M2 | `concurrent_dependency_ddl` (medium) | Mitigated | The confirmation re-runs the full dependency scan after the apply and restores safely if a caller appeared. A caller created after the confirmation is ordinary later DDL, and its first call fails visibly. |
| M3 | `rollback_event_payload_validation` (medium) | Partly | The payload is validated structurally, but `executed_by` comes from the payload itself. Forging an event requires `sam_oms_owner` or superuser access, and anyone with that access can change ACLs directly anyway. |
| M4 | `rollback_latest_event_order` (medium) | Not handled | The latest event is chosen by `txid` within this cluster. After a logical restore into a new cluster, the txids of old events are not comparable. Re-run `fix06_verify.sql` and, if needed, start from a new apply. |
| M5 | `audit_txid_validation` (medium) | Not handled | A `txid` outside the bigint range, or a duplicate, can make the rollback or the verifier fail; neither changes anything. Only someone with `sam_oms_owner` or superuser access can write such events. |
| M6 | `verify_false_applied` (medium) | Partly | `applied` now also requires the confirmation. The verifier still does not validate the payload or compare ACLs with the recorded post-state, so the confirmation and the rollback remain the authoritative checks. |
| L1 | `ownership_and_extension_deletion` (low) | Accepted | `DROP OWNED` only affects objects that already exist. The apply refuses when any exists, and the confirmation restores the pre-state if one appears. |
| L2 | `verify_partial_rollback_status` (low) | Accepted | After a rollback to a baseline where only some functions granted PUBLIC EXECUTE, the verifier reports `inconsistent`. Live has the full baseline (8/8). |
| L3 | `cross_database_lock_wait` (low) | Accepted | A wait on `pg_largeobject_metadata` in another database can cause a spurious refusal. That fails closed, and the apply can be retried. |
| L4 | `dump_restore_coverage` (low) | Partly | The full dump and restore keeps the 8 revokes (D1). The harness does not check the restore exit status, the `lo_import` ACLs or the audit lifecycle. A dump taken with `--no-acl`, or schema-filtered, does not carry the revokes; re-run `fix06_verify.sql` after any restore. |

Further residual risk: SQL built dynamically by concatenating fragments of a function name (`EXECUTE`) cannot be
detected by any scan. Live has 11 OMS plpgsql routines that mention `execute`, and none mentions a write function.

## Validation on a clone of live

The clone runs with `--network none`, on tmpfs, with `sam_admin` as the bootstrap superuser, as on live. Result:
`fix06c-clone.log`, 72 PASS / 0 FAIL.

- **Refusals:**
  - N1–N17 and R1, as before;
  - N18: a quoted function name with a comment in a plpgsql body;
  - N19: an argument default;
  - N20: an aggregate whose transition function is `lowrite`;
  - N21: an operator whose function is `lowrite`.
- **Confirmation:**
  - K0–K1: the status is `pending_confirmation` until the confirmation runs, then `confirmed`.
  - K2: the race is real, and the confirmation detects the object and restores. The owner then unlinks its object.
  - K3: an open older transaction makes the confirmation time out without changes; it confirms once that transaction
    ends; replay is refused; the status becomes `applied`; a confirmed apply can still be rolled back.
  - K4: a view created after the apply leads to a safe rollback at confirmation.
- **Earlier checks:** the held-open apply, concurrency, forgery, txid ordering and dump/restore checks still pass.

Static contract tests: `test_fix06_sql_contract.py`, 20 tests. They detect 7 targeted mutations of the FIX-06c
changes.
