-- =============================================================================
-- OMS-010a — portal reader roles (P6-01) — PROPOSAL. NOT APPROVED. NOT DEPLOYED.
--
-- Run by a cluster administrator (CREATEROLE; live: sam_admin), BEFORE
-- oms_010_portal_read_api.sql and outside its transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f oms_010a_portal_roles.sql
--
-- Idempotent: creates the two roles only if absent, re-asserts their flags,
-- session defaults and membership. Never sets or prints a password; the login
-- password is set out of band with a client-side SCRAM verifier and stored
-- only in BSM (policy portal-api). Roles are cluster-wide objects; OMS-010a
-- writes no row to oms.schema_migrations (the ledger entry is OMS-010's).
-- Preflight (before any role DDL): administrator session, ledger contains 009,
-- and any pre-existing portal role is already exactly as intended (flags,
-- memberships, settings, no owned objects); anything else aborts unchanged.
-- Rollback: oms_010a_portal_roles_rollback.sql, only after oms_010_rollback.sql.
-- =============================================================================

-- READ COMMITTED is forced and verified: after the serialization lock, every statement must see the other run's commit.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
-- Serialize every OMS-010a apply and roles rollback cluster-wide for this database (transaction-scoped advisory
-- lock; requires psql -1): a concurrent run waits here and then sees the other's committed audit/roles state.
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.oms010a.portal_roles'));

DO $pre$
DECLARE v_login text := 'sam_login_portal_reader'; v_group text := 'sam_portal_reader';
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'SAM02: must run at READ COMMITTED (got %)', current_setting('transaction_isolation') USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                   AND objid = (pg_catalog.hashtext('sam.oms010a.portal_roles')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'SAM02: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = session_user AND (rolsuper OR rolcreaterole)) THEN
    RAISE EXCEPTION 'SAM02: 010a must run as a cluster administrator (live: sam_admin)' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = 'sam_oms_owner'::regrole) THEN
    RAISE EXCEPTION 'SAM02: 010a must run in the OMS database owned by sam_oms_owner' USING ERRCODE = 'SAM02';
  END IF;
  IF to_regclass('oms.schema_migrations') IS NULL
     OR NOT EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '009') THEN
    RAISE EXCEPTION 'SAM02: 010a requires OMS 009 in the ledger' USING ERRCODE = 'SAM02';
  END IF;
  -- Pre-existing group: must already be the intended NOLOGIN, unprivileged group.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_group AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole
               OR rolreplication OR rolbypassrls OR NOT rolinherit)) THEN
    RAISE EXCEPTION 'SAM02: existing sam_portal_reader is not the intended group; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Pre-existing login: must already be the intended unprivileged LOGIN.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_login AND (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole
               OR rolreplication OR rolbypassrls OR NOT rolinherit)) THEN
    RAISE EXCEPTION 'SAM02: existing sam_login_portal_reader is not the intended login; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Pre-existing roles: unlimited connections and no password expiry (as 010a leaves them).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN (v_group, v_login) AND (rolconnlimit <> -1 OR rolvaliduntil IS NOT NULL)) THEN
    RAISE EXCEPTION 'SAM02: existing portal role has a connection limit or expiry; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Database ACL: the login never holds a direct grant; the group at most the CONNECT 010a grants (owner, not grantable).
  IF EXISTS (SELECT 1 FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
              WHERE d.datname = current_database()
                AND (a.grantee = (SELECT oid FROM pg_roles WHERE rolname = v_login)
                     OR (a.grantee = (SELECT oid FROM pg_roles WHERE rolname = v_group)
                         AND NOT (a.privilege_type = 'CONNECT' AND a.grantor = 'sam_oms_owner'::regrole AND NOT a.is_grantable)))) THEN
    RAISE EXCEPTION 'SAM02: unexpected database privileges on the portal roles; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Roles are cluster-wide: no database other than this one may grant anything to them.
  IF EXISTS (SELECT 1 FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
              WHERE d.datname <> current_database()
                AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN (v_group, v_login))) THEN
    RAISE EXCEPTION 'SAM02: portal roles hold privileges on another database; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Memberships: only login -> group may exist; nothing else in either direction.
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
              WHERE (r.rolname IN (v_group, v_login) OR u.rolname IN (v_group, v_login))
                AND NOT (r.rolname = v_group AND u.rolname = v_login)) THEN
    RAISE EXCEPTION 'SAM02: unexpected membership involving the portal roles; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Settings: no per-database override for either role; group has none at all.
  IF EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
              WHERE r.rolname IN (v_group, v_login) AND (s.setdatabase <> 0 OR r.rolname = v_group)) THEN
    RAISE EXCEPTION 'SAM02: unexpected settings on the portal roles; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- Ownership: the portal roles own nothing.
  IF EXISTS (SELECT 1 FROM pg_shdepend d JOIN pg_roles r ON r.oid = d.refobjid
              WHERE d.refclassid = 'pg_authid'::regclass AND d.deptype = 'o' AND r.rolname IN (v_group, v_login)) THEN
    RAISE EXCEPTION 'SAM02: portal roles own objects; refusing' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_portal_reader') THEN
    CREATE ROLE sam_portal_reader NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_login_portal_reader') THEN
    -- INHERIT so the login can use the group's EXECUTE grants.
    CREATE ROLE sam_login_portal_reader LOGIN INHERIT;
  END IF;
END
$roles$;

-- Re-assert flags (idempotent). The group never logs in; the login is minimal.
ALTER ROLE sam_portal_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;
ALTER ROLE sam_login_portal_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;

-- Session defaults for the login (idempotent).
ALTER ROLE sam_login_portal_reader SET default_transaction_read_only = on;
ALTER ROLE sam_login_portal_reader SET statement_timeout = '3s';
ALTER ROLE sam_login_portal_reader SET lock_timeout = '1s';
ALTER ROLE sam_login_portal_reader SET idle_in_transaction_session_timeout = '5s';

-- Membership: inherit (needed for EXECUTE), no SET ROLE, no admin.
GRANT sam_portal_reader TO sam_login_portal_reader WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;

-- Database CONNECT for the reader group, granted by the database owner like the other OMS groups (the live
-- database grants CONNECT to named groups only, not to PUBLIC). No CREATE/TEMP is granted.
SET LOCAL ROLE sam_oms_owner;
DO $connect$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO sam_portal_reader', current_database());
END
$connect$;
RESET ROLE;

-- Postflight of 010a.
DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_portal_reader' AND NOT rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION 'SAM02: sam_portal_reader flags not as intended' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_login_portal_reader' AND rolcanlogin AND rolinherit
                 AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'SAM02: sam_login_portal_reader flags not as intended' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_auth_members m
                 WHERE m.roleid = 'sam_portal_reader'::regrole AND m.member = 'sam_login_portal_reader'::regrole
                   AND m.inherit_option AND NOT m.set_option AND NOT m.admin_option) THEN
    RAISE EXCEPTION 'SAM02: reader membership not as intended' USING ERRCODE = 'SAM02';
  END IF;
  -- Settings: exactly the four login defaults cluster-wide; no per-database override; nothing on the group.
  IF (SELECT coalesce(array_agg(c ORDER BY c), '{}') FROM pg_db_role_setting s, unnest(s.setconfig) c
       WHERE s.setrole = 'sam_login_portal_reader'::regrole AND s.setdatabase = 0)
     IS DISTINCT FROM ARRAY['default_transaction_read_only=on', 'idle_in_transaction_session_timeout=5s',
                            'lock_timeout=1s', 'statement_timeout=3s']::text[]
     OR EXISTS (SELECT 1 FROM pg_db_role_setting s WHERE s.setrole = 'sam_login_portal_reader'::regrole AND s.setdatabase <> 0)
     OR EXISTS (SELECT 1 FROM pg_db_role_setting s WHERE s.setrole = 'sam_portal_reader'::regrole) THEN
    RAISE EXCEPTION 'SAM02: portal role settings not as intended' USING ERRCODE = 'SAM02';
  END IF;
  -- Database privileges: the login connects through the group; neither role may create in the database.
  IF NOT has_database_privilege('sam_login_portal_reader', current_database(), 'CONNECT')
     OR has_database_privilege('sam_login_portal_reader', current_database(), 'CREATE')
     OR has_database_privilege('sam_login_portal_reader', current_database(), 'TEMP')
     OR has_database_privilege('sam_portal_reader', current_database(), 'CREATE')
     OR EXISTS (SELECT 1 FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
                 WHERE d.datname = current_database()
                   AND (a.grantee = 0 OR a.grantee = 'sam_login_portal_reader'::regrole
                        OR (a.grantee = 'sam_portal_reader'::regrole
                            AND NOT (a.privilege_type = 'CONNECT' AND a.grantor = 'sam_oms_owner'::regrole AND NOT a.is_grantable)))) THEN
    RAISE EXCEPTION 'SAM02: portal database privileges not as intended' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
              WHERE d.datname <> current_database()
                AND a.grantee IN ('sam_portal_reader'::regrole, 'sam_login_portal_reader'::regrole)) THEN
    RAISE EXCEPTION 'SAM02: portal roles hold privileges on another database' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')
              AND (rolconnlimit <> -1 OR rolvaliduntil IS NOT NULL))
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_portal_reader' AND rolinherit) THEN
    RAISE EXCEPTION 'SAM02: portal role limits not as intended' USING ERRCODE = 'SAM02';
  END IF;
  -- The login must not be a member of any other role.
  IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = 'sam_login_portal_reader'::regrole
               AND m.roleid <> 'sam_portal_reader'::regrole) THEN
    RAISE EXCEPTION 'SAM02: reader login has unexpected memberships' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;
