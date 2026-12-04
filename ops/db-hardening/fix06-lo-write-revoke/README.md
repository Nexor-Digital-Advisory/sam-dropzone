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
- No OMS code calls these functions.
- The `lo` extension is not installed.
- There is no `lo_compat_privileges` override.

A read-only session default does not prevent it, because the session itself can change that default.

## The change

The script checks a fixed list of 10 candidate functions:

- the 8 write functions: `lo_creat`, `lo_create`, `lo_from_bytea`, `lowrite`, `lo_put`, `lo_truncate`,
  `lo_truncate64` and `lo_unlink`;
- the two `lo_import` functions, which are already restricted to the owner.

It revokes only the candidates whose real ACL (`aclexplode`) shows EXECUTE granted to PUBLIC. No substitute
privilege is granted.

The postflight then proves two things:

- each ACL is exactly the prior ACL minus the PUBLIC entry;
- no non-superuser role can execute any of the 10 candidates, whether or not it was revoked.

A candidate that already carries a grant to a named role other than its owner is refused, never revoked here.

Functions left alone:

- the read functions: `lo_open`, `loread`, `lo_get`, `lo_lseek*`, `lo_tell*` and `lo_close`;
- `lo_export`.

Superusers are not affected.

## Guards on apply and rollback

**One transaction.** The script must run with `psql -1`. Two checks enforce this:

- A transaction-local marker set together with the advisory lock must still equal this transaction's txid.
- The exact advisory lock tag must be held by this backend (database, both key halves, `ExclusiveLock`).

Without `-1`, `LOCK TABLE` already fails before any change.

**Isolation.** READ COMMITTED is forced and verified.

**Identity.** The authenticated role (`pg_stat_activity`), `session_user` and `current_user` must all be
`sam_admin`, which must be a superuser. SET ROLE and SET SESSION AUTHORIZATION are refused.

**Scope and approval.**

- The script runs only in database `sam_operational`.
- It needs an evidence reference.
- It needs an active human principal, whose row is locked `FOR SHARE` until commit.

**Concurrency.**

- `pg_proc` is locked in SHARE mode, so no GRANT, REVOKE or CREATE FUNCTION can interleave with the checks.
- The apply also locks `pg_largeobject_metadata` in SHARE mode.
- `lo_create` releases its catalog lock right after inserting, so the SHARE lock alone does not exclude a large
  object created by a transaction that has not committed yet. The apply therefore refuses while any other client
  session of the database holds a write transaction or waits on `pg_largeobject_metadata`. It checks this twice:
  before the REVOKE and again right before commit. Run it in a quiet window.

**Dependency guards (apply).** Built-in functions are pinned, so `pg_depend` records nothing about who uses them.
The apply instead scans every stored definition:

- routine bodies, including SQL-standard bodies;
- views and rules;
- defaults and generated columns;
- constraints;
- index expressions;
- policies;
- triggers.

It also refuses in these cases:

- non-system C or internal routines exist, because they cannot be scanned;
- superuser-owned SECURITY DEFINER routines exist, because they could be write wrappers;
- the `lo` extension or a `lo_manage` function is present;
- any large object exists;
- nothing is left to revoke.

On live there are 0 non-system C or internal routines and 0 superuser-owned SECURITY DEFINER routines.

## Audit trail

- **Apply:** writes the immutable event `large_object_write.public_revoked`, holding the candidates, the revoked
  list, the captured pre-state ACLs and the `txid`, in the same transaction as the REVOKEs.
- **Rollback:** writes the event `large_object_write.public_restored` in the same transaction as its GRANTs.

The rollback picks the latest apply by its recorded `txid`, never by clock. It then validates the event payload:

- the candidates and the `pre` list must equal the fixed candidate list;
- `revoked` must equal the candidates whose recorded pre-state granted PUBLIC EXECUTE.

It re-filters the GRANT list against the fixed candidates and restores exactly the recorded pre-state ACLs.

The rollback refuses:

- an event that is not the latest apply;
- an apply that was already restored (no replay);
- an inconsistent payload;
- any ACL drift since the apply.

## Residual risk

PostgreSQL checks the EXECUTE privilege at the start of a statement. A statement that passed that check before the
apply committed can still create a large object afterwards. The window lasts milliseconds and is narrowed by the
quiet-window guard.

`fix06_verify.sql` reports any large object, and its `applied` status requires all of the following:

- the database is `sam_operational`;
- the candidate inventory is complete;
- no candidate is executable by PUBLIC or by any non-superuser;
- no large object exists;
- the latest FIX-06 event is an unrestored apply.

Anything else is reported as `inconsistent` together with the failed conditions.

## Persistence

A full, ACL-preserving `pg_dump` restored by a superuser keeps the REVOKEs, because they differ from
`pg_init_privs`. The clone verifies this.

A dump taken with `--no-acl`, or a schema-filtered dump, does not carry them. Re-run `fix06_verify.sql` after any
restore.

## Validation on a clone of live

The clone runs with `--network none`, on tmpfs, with `sam_admin` as the bootstrap superuser, as on live. Result:
`fix06b-clone.log`, 55 PASS / 0 FAIL.

- **Baseline:** the hole is reproduced.
- **Refusals:** each refusal leaves no change. The refusal cases are:
  - N1–N9: the original guards;
  - N3b: SET SESSION AUTHORIZATION;
  - N10: a named grant;
  - N11–N14: a SQL-standard body, a view, a column default and a CHECK constraint that call a write function;
  - N15: the `lo` extension;
  - N16: an internal-language routine;
  - N17: a superuser-owned SECURITY DEFINER routine;
  - R1: a large object created by a transaction still open when the apply starts.
- **While the apply is held open:** a concurrent `lo_create`, a GRANT and an update of the principal row all block
  until commit.
- **Apply and rollback:** they behave as before.
- **Ordering:** a clock-skewed apply event with an older `txid` is not taken as the latest.
- **Forged event:** a forged apply event with an inconsistent payload is refused, and causes no ACL change.
- **Concurrency:** concurrent rollbacks and concurrent applies each give one success and one refusal.
- **Persistence:** a full dump and restore keeps the revokes.

Static contract tests: `test_fix06_sql_contract.py`, 14 tests. They detect 7 targeted mutations of the FIX-06b
guards.
