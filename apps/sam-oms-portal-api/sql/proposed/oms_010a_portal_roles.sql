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
-- Rollback: oms_010a_portal_roles_rollback.sql, only after oms_010_rollback.sql.
-- =============================================================================

SET LOCAL search_path TO pg_catalog, pg_temp;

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
  -- The login must not be a member of any other role.
  IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = 'sam_login_portal_reader'::regrole
               AND m.roleid <> 'sam_portal_reader'::regrole) THEN
    RAISE EXCEPTION 'SAM02: reader login has unexpected memberships' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;
