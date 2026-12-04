# sam-oms-api-reconcile — OMS-010 support (PROPOSAL, not installed)

The installed verifier (`/usr/local/libexec/sam-oms-reconcile/e7940dd1ae1f59eec16e/oms_reconcile_entrypoint.py`,
sha256 `d8b62452f39b809c55a4296dfe167510d0cef9e657e1c072fbfd7232ba29157b`) selects a profile only from the
**exact** migration registry: 001..007 → merge-bot overlay, 001..008 → strict OMS-008 profile, anything else →
failure. Each profile compares the whole protected catalog with a pinned reference captured from a disposable
restore. Since the live registry moved past 008, the service already reports `error_categories: ["registry"]`.

## What this directory proposes

| File | Purpose |
|---|---|
| `oms010_portal_profile.py` | Pure delta profile for what OMS-010/010a add: 5 functions (owners per the pinned convention — 4 public → `sam_oms_api`, guard → `sam_oms_owner` —, SECURITY DEFINER, STABLE, fixed `search_path`, body sha256, exact ACL with grantors), the two reader roles and their flags/config, the single inherit-only membership, reader schema USAGE, no table grants, and no CREATE left with `sam_oms_api`. Error texts start with `Portal`. |
| `capture_oms010_portal.sql` | Read-only, one-line JSON capture for that delta (same field shapes as `capture_oms008_catalog.sql`), run as `sam_verify`. |
| `oms009/` | Reviewed-to-be OMS-009 reference profile, its supplementary controller capture and review manifest (see `oms009/README.md`). |
| `oms_reconcile_entrypoint_oms010.py` | The installed entrypoint with the minimal change below. |
| `entrypoint-oms010.patch` | Unified diff against the installed entrypoint. |

The change keeps 007/008 behaviour unchanged and adds:

- `VERSIONS_009 = 001..009` → profile `oms009` (core capture + pinned controller supplement capture).
- `VERSIONS_010 = 001..010` → profile `oms010` = the **reviewed OMS-009 profile** on a normalized core view
  **plus** this delta profile on its own pinned capture.
- **Normalization (serialization only, documented in `_core_without_portal`)**: the core view handed to the OMS-009
  profile drops exactly the OMS-010 objects — functions `oms.portal_*` (now visible to the pinned 008 capture because
  they are owned by `sam_oms_api`) and `oms_private.portal_assert_reader()` (every `oms_private` function is
  captured), the four `function oms.portal_*` entries of `api_owned_objects`, memberships of the portal roles, and
  the single ACL entry `sam_portal_reader` `USAGE` (grantor `sam_oms_owner`, not grantable) on schema `oms` — no other
  schema ACL entry is touched, so e.g. `CREATE` on `oms` or `USAGE` on `oms_private` for the reader still fails the
  OMS-009 comparison. Each dropped item is asserted exactly by the delta profile (the schema grant via
  `reader_schema_usage`: `oms` true, `oms_private` false). Nothing deployed is changed: the guard keeps its body,
  its call from every public function and its grants.
- Optional inputs pinned in `OPTIONAL_PINS`; they are loaded only when present and matching their pins.
- Fail-closed: without an installed OMS-009 profile a 001..010 registry reports
  `OMS-009 reference profile not installed; a 001..010 registry cannot be verified` (category `registry`), never a
  fallback. A registry that changes between the two captures is `NO_GO`.

## Not done here (needs review and a separate, approved installation)

1. The OMS-009 profile (`oms009/`) is a proposal built from a read-only live capture; it needs independent review
   before installation. Its references are private (see `oms009/README.md`).
2. `OPTIONAL_PINS` pin the four proposed files (OMS-009 profile and capture, OMS-010 delta profile and capture);
   re-pin after review if any of them changes. A registry whose profile is absent fails closed.
3. Installation into a new hash-pinned directory and the systemd drop-in change are deployment steps; not
   performed.
4. If `sam_login_portal_reader` ever receives a `db_login_binding`, the shared hard checks would flag
   `default_transaction_read_only` as an unapproved config key; the portal login is intentionally unbound.

## Evidence

The delta profile and capture were exercised in the disposable PostgreSQL 16.16 run documented in Notion
(R08: pass on applied 010, detects an EXECUTE grant to PUBLIC, passes again after revert; R11b after a full
rollback and re-apply). Unit tests: `tests/test_reconcile_oms010.py`.

## Delta v2 (after the Codex CHANGES review of 8064c49)

- **Function attributes:** each portal function's capture record must have exactly the expected keys. Every
  semantic attribute is pinned per function: strict, leakproof, volatility, parallel, kind, language, cost,
  rows, retset, result, arguments with defaults, config, owner, schema and definer. A STRICT
  `portal_list_projects` (which would answer empty first pages) is now a failure, not a pass.
- **Role settings:** `pg_db_role_setting` rows of both portal roles are captured. Only the four cluster-wide
  login defaults are allowed: no per-database override for the login and no settings on the group.
  `ALTER ROLE ALL IN DATABASE` (setrole=0) is out of scope, because role-specific settings take precedence;
  the round-5 probe T10 proves it.
- **Database CONNECT:** the live database grants CONNECT to named groups only, so 010a grants CONNECT on the
  current database to `sam_portal_reader`, as the database owner `sam_oms_owner`. The delta requires exactly that
  ACL entry, login CONNECT, and no CREATE. The core captures do not include `datacl`, so the core view is unaffected.
- **Missing capture keys:** any missing capture key fails closed.

## Delta v3 (after the Codex CHANGES review of 5e7a7f8)

- `support` (`prosupport`) is pinned per function; a planner support function on a portal function fails.
- Database ACL: any PUBLIC entry fails (named-group-only policy), as does TEMP for the login.
  010a refuses a pre-existing direct database grant on the login, and its postflight requires the same.
- Roles: `connlimit` must be -1, `valid_until` must be null, and the group must be INHERIT. 010a refuses a
  pre-existing limit or expiry, and its postflight checks all three.
- 010a roles rollback: `expected_migration_sha256` must match the latest OMS-010 reversal event. The value
  `never-applied` is accepted only when no 010 reversal exists. The matched event is recorded in the audit.

## Delta v4 (after the Codex CHANGES review of 0c873d3)

- **Capture identity:** the delta checks its own capture identity (`session_user` must be `sam_verify`),
  independently of the core capture.
- **Role flags:** they must be explicit booleans; a missing flag key fails.
- **Other databases:** a database ACL entry for a portal role in any other database of the cluster fails.
  010a's preflight and postflight enforce the same.
- **010a roles rollback, no replay:** a 010 reversal already consumed by an earlier roles rollback is refused.
  The explicit modes `never-applied` (no 010 reversal ever) and `roles-only` (the latest reversal is consumed,
  i.e. roles re-created after a full rollback) are recorded in the audit event (`mode`).
- **Combined entrypoint:** checked on a clone of live. A restored clone cannot match the pinned core
  reference byte for byte (role OIDs drive ACL order, and the CHECK deparse and table ACLs change through
  `pg_dump`), so the check is differential:
  - the normalized core view after 010 equals the view at 009;
  - the 010 objects grafted onto the live core capture pass with no error;
  - a STRICT tamper fails in the portal category only;
  - the proposed entrypoint passes read-only on live at 009.

## Delta v5 (after the Codex CHANGES review of 8049aa6)

- **Grants from the catalogs:** the portal roles' grants are read with `aclexplode` over `pg_class`, `pg_attribute`,
  `pg_default_acl`, `pg_proc` and `pg_namespace` (owned objects via `pg_shdepend`), in every schema. This is
  independent of `sam_verify`'s enabled roles, which was the `information_schema` blind spot. Exactly USAGE on
  schema `oms` from `sam_oms_owner` is allowed; anything else fails.
- **Concurrency:** 010a and its roles rollback take the same transaction-scoped advisory lock before any check,
  and refuse to run unless the lock is held for the whole transaction (psql -1). Concurrent rollbacks serialize,
  so the second one sees the consumed reversal and is refused.

## Delta v6 (FIX-05, broad sweep after the Codex review of 70282f8)

- **Effective reach.** Besides the grant lists, the delta pins what the LOGIN can actually reach by any path
  (its group, PUBLIC, predefined roles), using `has_*_privilege`:
  - schemas with USAGE: exactly `information_schema`, `oms` and `pg_catalog`; no schema with CREATE;
  - no reachable relation or column outside the system catalogs;
  - executable non-trigger functions: exactly the four `oms.portal_*`;
  - no large object granted to the portal roles or PUBLIC, and `lo_compat_privileges=off`;
  - no foreign server, FDW, tablespace CREATE, parameter ACL, user mapping or predefined role.

  These expectations encode the hardened live posture, measured on a clone of live. A deployment where PUBLIC
  regains EXECUTE on an API function, or USAGE on `public`, now fails.
- **010 pre/postflight:** both read the reader roles' table and column grants from the catalogs, not from
  `information_schema`.
- **010a and its roles rollback:**
  - they force and verify READ COMMITTED, so after the serialization lock every statement sees the other run's commit;
  - the rollback requires both roles to be present and drops them without IF EXISTS.
