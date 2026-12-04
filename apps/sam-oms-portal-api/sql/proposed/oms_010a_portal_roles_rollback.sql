-- =============================================================================
-- OMS-010a rollback — drop the portal reader roles. PROPOSAL. NOT APPROVED.
--
-- Run by a cluster administrator ONLY AFTER oms_010_rollback.sql succeeded
-- (no oms.portal_* function and no 010 ledger row may remain), and only when no
-- sam-portal-api process is connected:
--   psql -X -v ON_ERROR_STOP=1 -1 -f oms_010a_portal_roles_rollback.sql
-- =============================================================================

SET LOCAL search_path TO pg_catalog, pg_temp;

DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '010') THEN
    RAISE EXCEPTION 'SAM02: run oms_010_rollback.sql first (010 still registered)' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%') THEN
    RAISE EXCEPTION 'SAM02: portal functions still present' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'sam_login_portal_reader') THEN
    RAISE EXCEPTION 'SAM02: sam_login_portal_reader has open sessions' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;

DROP ROLE IF EXISTS sam_login_portal_reader;
DROP ROLE IF EXISTS sam_portal_reader;
