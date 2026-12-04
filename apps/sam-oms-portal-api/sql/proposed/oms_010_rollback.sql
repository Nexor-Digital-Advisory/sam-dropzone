-- =============================================================================
-- OMS-010 targeted rollback — PROPOSAL. NOT APPROVED. NOT DEPLOYED.
--
-- Removes only what OMS-010 created: the 4 oms.portal_* functions, the
-- oms_private.portal_assert_reader guard, the reader group's USAGE on schema
-- oms, and the ledger row '010'. Touches no table, column or operational row
-- (OMS-010 never wrote any). Roles stay; drop them afterwards with
-- oms_010a_portal_roles_rollback.sql.
--
-- Ledger decision: the row '010' is DELETED, not compensated. The baseline
-- oms.schema_migrations has no immutability trigger, its primary key is the
-- version, and the reconcile verifier selects profiles only from the exact
-- registry; deleting the row returns the registry exactly to 001..009. If the
-- live table rejects deletes, this transaction aborts atomically (nothing
-- removed) and the decision goes back to the human owner.
--
-- Preconditions: a verified backup taken before OMS-010; sam-portal-api stopped.
-- Run as a login that can SET ROLE sam_oms_owner:
--   psql -X -v ON_ERROR_STOP=1 -f oms_010_rollback.sql
-- =============================================================================

BEGIN;

SET LOCAL ROLE sam_oms_owner;
SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '2min';

DO $pre$
BEGIN
  IF current_user <> 'sam_oms_owner' THEN
    RAISE EXCEPTION 'SAM02: rollback must run with current_user sam_oms_owner (got %)', current_user USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '010') THEN
    RAISE EXCEPTION 'SAM02: 010 is not registered; nothing to roll back' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version > '010') THEN
    RAISE EXCEPTION 'SAM02: a later migration depends on 010; roll that back first' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'sam_login_portal_reader') THEN
    RAISE EXCEPTION 'SAM02: sam_login_portal_reader has open sessions; stop sam-portal-api first' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;

REVOKE ALL ON FUNCTION oms.portal_authorized_workspaces(uuid) FROM sam_portal_reader;
REVOKE ALL ON FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) FROM sam_portal_reader;
REVOKE ALL ON FUNCTION oms.portal_project_in_scope(uuid, uuid) FROM sam_portal_reader;
REVOKE ALL ON FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) FROM sam_portal_reader;
REVOKE USAGE ON SCHEMA oms FROM sam_portal_reader;

DROP FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer);
DROP FUNCTION oms.portal_project_in_scope(uuid, uuid);
DROP FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer);
DROP FUNCTION oms.portal_authorized_workspaces(uuid);
DROP FUNCTION oms_private.portal_assert_reader();

DELETE FROM oms.schema_migrations WHERE version = '010';

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%') THEN
    RAISE EXCEPTION 'SAM02: portal functions remain after rollback' USING ERRCODE = 'SAM02';
  END IF;
  IF has_schema_privilege('sam_portal_reader', 'oms', 'USAGE') THEN
    RAISE EXCEPTION 'SAM02: reader still has USAGE on oms' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '010') THEN
    RAISE EXCEPTION 'SAM02: ledger row 010 remains' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;

COMMIT;
