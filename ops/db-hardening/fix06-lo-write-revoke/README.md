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
- There is no `lo_compat_privileges` override.

A read-only session default does not prevent it, because the session itself can change that default.

## The change

The script checks a fixed list of 10 candidate functions:

- the 8 write functions: `lo_creat`, `lo_create`, `lo_from_bytea`, `lowrite`, `lo_put`, `lo_truncate`,
  `lo_truncate64` and `lo_unlink`;
- the two `lo_import` functions, which are already restricted to the owner.

It revokes only the candidates whose real ACL (`aclexplode`) shows EXECUTE granted to PUBLIC. No substitute
privilege is granted. After the change, each ACL is exactly the prior ACL minus the PUBLIC entry, and the
postflight verifies this.

Functions left alone:

- the read functions: `lo_open`, `loread`, `lo_get`, `lo_lseek*`, `lo_tell*` and `lo_close`;
- `lo_export`.

Superusers are not affected.

## Guards on apply and rollback

- The script forces READ COMMITTED and takes a shared transaction-scoped advisory lock, so it must run with
  `psql -1`.
- It runs only as `sam_admin` (no SET ROLE) and only in database `sam_operational`.
- It requires an evidence reference and an active human principal.

The apply also refuses in these cases:

- a large object exists;
- a non-system function calls a write function;
- nothing is left to revoke.

## Audit trail

- **Apply:** writes the immutable event `large_object_write.public_revoked`, holding the captured pre-state ACLs
  and the `txid`, in the same transaction as the REVOKEs.
- **Rollback:** takes the id of the latest apply event and restores exactly that set to PUBLIC. It writes the
  event `large_object_write.public_restored` in the same transaction.

The rollback refuses:

- an event that is not the latest apply;
- an apply that was already restored (no replay);
- any ACL drift since the apply.

## Persistence

`pg_dump` emits the REVOKEs, because they differ from `pg_init_privs`. A restore performed by a superuser therefore
keeps the hardening.

## Validation on a clone of live

The clone runs with `--network none`, on tmpfs, with `sam_admin` as the bootstrap superuser, as on live. Result:
`fix06-clone.log`, 38 PASS / 0 FAIL.

- **Baseline:** the login `sam_login_claude_code` can create, write and unlink a large object.
- **Refusals:** each refusal leaves no ACL change and no audit event. The refusal cases are:
  - no `-1`;
  - another superuser;
  - SET ROLE;
  - a missing variable;
  - weak evidence;
  - an invalid actor;
  - an existing large object;
  - code that depends on a write function;
  - another database.
- **Apply:** the 8 functions are denied to the login, including client-side `\lo_import`. The read functions are
  intact, and `sam_admin` still works.
- **Reconcile and ledger:** the installed reconcile captures (007 and 008) are byte-identical before and after, and
  the ledger stays at 001..009. A second apply is refused.
- **Rollback:** it restores the exact pre-state and refuses a wrong event id, drift and replay.
- **Concurrency:** two concurrent rollbacks or two concurrent applies under REPEATABLE READ sessions give one
  success, one refusal and one event.

Static contract tests: `test_fix06_sql_contract.py`.
