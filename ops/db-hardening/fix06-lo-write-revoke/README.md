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
  `pg_aggregate`, and the role and schema metadata read by the guards: `pg_authid`, `pg_auth_members` and
  `pg_namespace`. As a result no role can be promoted to superuser while the apply or the confirmation runs. No DDL and no GRANT or REVOKE can add a caller or change an ACL between the scan and the commit.
  The confirmation takes the same locks.
- **Quiet window:** the apply refuses while any other client session holds a write transaction or waits on
  `pg_largeobject_metadata`. It checks this before the REVOKE and again before commit.
- **Large objects:** it refuses when any large object exists.
- **Bootstrap exclusion by OID (FIX-06e):** the scan skips only bootstrap objects (`oid < 16384`), never whole schemas.
  A routine installed locally in `pg_catalog` or `information_schema` is scanned like any other.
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

## Restorable contract (FIX-06e, HIGH `forged_prestate_grants_server_file_access`)

Restoration, both in the rollback and in a failed confirmation, can only ever give PUBLIC back one of the 8 write
functions. It never touches `lo_import` or `lo_export`, which read and write files on the server. It does so only
when the recorded pre-state ACL of that function is exactly the allowed default ACL: owner `sam_admin` and PUBLIC
EXECUTE, both granted by `sam_admin`, not grantable.

This is enforced in three places:

- **Before any restore.** A shared check, identical in the confirmation and the rollback, refuses an apply event
  whose `revoked` list contains anything outside the 8 write functions, or whose PUBLIC-executable pre-state is not
  exactly the default ACL.
- **In the GRANT loops.** They re-filter on the 8 write functions and on the default ACL.
- **At apply time.** The apply refuses when PUBLIC can execute a candidate whose ACL a rollback could not restore
  exactly, for example `lo_import` granted to PUBLIC.

As a result, a forged audit history can no longer turn a restore into a grant of server-side file access, nor into
any ACL other than the PostgreSQL default.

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

The latest apply is chosen by `txid`, which must match `^[1-9][0-9]{0,17}$` (no leading zeros, so a textual tie is
also a numeric tie). A tie is refused as ambiguous.

Restore and confirmation markers are validated identically in the confirmation, the rollback and the verifier:

- the provenance check (`session_user` and `policy_ref`);
- the same database;
- a valid `txid`.

## Residual risks (reviews d4459470, 789f4234 and 25c40bf8; documented separately)

| # | Finding | Status after FIX-06e | Residual |
|---|---|---|---|
| H | forged pre-state → PUBLIC on `lo_import` | **Closed** | See "Restorable contract". |
| M1 | prepared transactions | **Enforced** | Requires `max_prepared_transactions = 0` and no prepared transaction (live: 0). |
| M2 | concurrent dependency DDL, role promotion | **Closed** | SHARE locks on every scanned catalog, including `pg_authid`, `pg_auth_members` and `pg_namespace`, from the scan to the commit, in both the apply and the confirmation. |
| M3 | event provenance and markers | **Mitigated** | Events are filtered by the helper-written `session_user` and by `policy_ref`; markers by database and txid, identically on every path. Residual: the `oms.audit_event` owner (`sam_oms_owner`), or a superuser, can still insert rows directly. With the restorable contract, such a row can at worst block or trigger a restore to the PostgreSQL default ACL; it can never grant anything else. |
| M4 | txid ordering after a cross-cluster logical restore | Documented | The old txids are not comparable with new ones. Recovery is a manual, human-approved decision based on `fix06_verify.sql`. |
| M5 | txid validation, ties, leading zeros | **Closed** | `^[1-9][0-9]{0,17}$` everywhere, and a tie is refused (confirmation, rollback) or reported (verifier). |
| M6 | verifier: snapshot, payload, pending status | **Closed** | One REPEATABLE READ snapshot. The payload is validated against the same contract as the confirmation and the rollback, and malformed values give `inconsistent`, never an error. Any unconfirmed apply is `pending_confirmation`, with its conditions listed. |
| — | scan exclusion by schema name | **Closed** | Exclusion by bootstrap OID. |
| L1 | `DROP OWNED` | Accepted | Only affects existing objects. The apply refuses when one exists, and the confirmation restores if one appears. |
| L2 | verifier after a rollback to a partial baseline | Accepted | Reports `inconsistent`. Live has the full baseline (8/8). |
| L3 | lock wait on the same catalog in another database | Accepted | Fails closed; retry. |
| L4 | dump/restore coverage | Partial | The full dump and restore keeps the revokes (D1). A `--no-acl` or schema-filtered dump does not; re-run `fix06_verify.sql` after any restore. |
| — | audit handler, large-object count, verifier output | **Closed** | Only `SAM03` (audit-helper rejections) is caught; the full large-object count is recorded; the verifier prints exactly one JSON object. |

Further residual risk: SQL built dynamically by concatenating fragments of a function name inside `EXECUTE` cannot
be detected by any scan. Live has 11 OMS plpgsql routines that mention `execute`, and none mentions a write
function.

## Validation on a clone of live

The clone runs with `--network none`, on tmpfs, with `sam_admin` as the bootstrap superuser, as on live. Result:
`fix06e-clone.log`, 104 PASS / 0 FAIL.

New in FIX-06e:

- **H1:** a forged apply event, with valid provenance, recording `lo_import(text)` as PUBLIC-executable and revoked.
  Both the rollback and the confirmation refuse it; `lo_import` is never granted, the ACL does not change, and the
  verifier reports the invalid payload.
- **H2:** a forged pre-state with a non-default ACL on a write function is refused, with no ACL change.
- **N23:** a routine installed in `information_schema` is scanned and refused.
- **N24:** the apply refuses when PUBLIC holds `lo_import`.
- **A0d:** a role promotion is blocked while the apply holds its locks.
- **K9:** an unconfirmed apply with a stored caller reports `pending_confirmation`, and the confirmation restores.
- **L1:** the documented verifier command prints exactly one line.
- **M3:** restore markers for another database, or without a valid txid, are ignored by every path.
- **M4:** a txid with a leading zero is neither the latest apply nor a tie.

Every earlier check (N1–N22, K0–K8, V1–V3, P1–P2, F1–F5, concurrency, dump/restore) still passes.

Static contract tests: `test_fix06_sql_contract.py`, 35 tests. They detect 9 targeted mutations of the FIX-06e
changes.
