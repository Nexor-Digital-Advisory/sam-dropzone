-- =============================================================================
-- OMS-010 targeted rollback — PROPOSAL. NOT APPROVED. NOT DEPLOYED.
--
-- Removes only what OMS-010 created: the 4 public oms.portal_* functions (owner
-- sam_oms_api), the oms_private.portal_assert_reader guard (owner
-- sam_oms_owner) with its EXECUTE grant to sam_oms_api, the reader group's
-- USAGE on schema oms, and the ledger row '010'. Touches no table, column or
-- operational row other than one new immutable audit event. Roles stay; drop
-- them afterwards with oms_010a_portal_roles_rollback.sql.
--
-- Ledger decision (no columns invented). oms.schema_migrations has only
-- version, description, sha256, applied_at, applied_by: it cannot store a
-- reversal state. The reversal is therefore RECORDED first in the existing
-- immutable audit log through the existing helper oms_private.append_audit
-- (event 'schema_migration.reverted', object_type 'schema_migration', the full
-- ledger row and the removed signatures in the payload, the operator's evidence
-- reference and human principal), and only then is the '010' row deleted, so
-- the registry is again exactly 001..009 and 010 can be re-applied. The delete
-- is never silent: it requires the exact applied sha256, an evidence reference
-- and an active human principal, and it runs in the same transaction as the
-- audit insert (both or neither). If the live ledger rejected deletes, the
-- whole transaction would abort with nothing changed.
--
-- Preconditions: verified backup taken before OMS-010; sam-portal-api stopped.
-- Run (live: sam_admin) with all three variables, e.g.
--   psql -X -v ON_ERROR_STOP=1 \
--        -v expected_migration_sha256=<sha256 of the applied 010 row> \
--        -v rollback_evidence_ref=<ticket/Notion URL of the approval> \
--        -v rollback_actor_principal_id=<uuid of the approving human principal> \
--        -f oms_010_rollback.sql
-- A missing variable leaves a literal :'name' and fails with a syntax error
-- before any change.
-- =============================================================================

BEGIN;

SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '2min';
SELECT pg_catalog.set_config('sam.rollback_expected_sha256', :'expected_migration_sha256', true),
       pg_catalog.set_config('sam.rollback_evidence_ref', :'rollback_evidence_ref', true),
       pg_catalog.set_config('sam.rollback_actor', :'rollback_actor_principal_id', true);

SET LOCAL ROLE sam_oms_owner;

DO $pre$
DECLARE v_row oms.schema_migrations;
BEGIN
  IF current_user <> 'sam_oms_owner' THEN
    RAISE EXCEPTION 'SAM02: rollback must run with current_user sam_oms_owner (got %)', current_user USING ERRCODE = 'SAM02';
  END IF;
  IF NOT pg_has_role(session_user, 'sam_oms_api', 'SET') THEN
    RAISE EXCEPTION 'SAM02: session user cannot SET ROLE sam_oms_api (needed to drop the public functions)' USING ERRCODE = 'SAM02';
  END IF;
  SELECT * INTO v_row FROM oms.schema_migrations WHERE version = '010';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM02: 010 is not registered; nothing to roll back' USING ERRCODE = 'SAM02';
  END IF;
  IF v_row.sha256 <> current_setting('sam.rollback_expected_sha256') THEN
    RAISE EXCEPTION 'SAM02: applied 010 sha256 differs from expected_migration_sha256' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version > '010') THEN
    RAISE EXCEPTION 'SAM02: a later migration depends on 010; roll that back first' USING ERRCODE = 'SAM02';
  END IF;
  IF length(btrim(current_setting('sam.rollback_evidence_ref'))) < 8 THEN
    RAISE EXCEPTION 'SAM02: rollback_evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.rollback_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.rollback_actor')::uuid
                    AND principal_type = 'human' AND status = 'active') THEN
    RAISE EXCEPTION 'SAM02: rollback_actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'sam_login_portal_reader') THEN
    RAISE EXCEPTION 'SAM02: sam_login_portal_reader has open sessions; stop sam-portal-api first' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;

-- 1. Record the reversal (immutable audit event, existing helper) before touching the ledger.
SELECT oms_private.append_audit(
  pg_catalog.clock_timestamp(),
  current_setting('sam.rollback_actor')::uuid,
  'schema_migration.reverted',
  'schema_migration',
  NULL,
  'Targeted rollback of OMS-010 (portal read API): functions, guard and reader grants removed; ledger row 010 deleted',
  'oms_010_rollback.sql',
  NULL,
  current_setting('sam.rollback_evidence_ref'),
  pg_catalog.jsonb_build_object(
    'ledger_row', (SELECT pg_catalog.jsonb_build_object('version', version, 'description', description, 'sha256', sha256,
                                                         'applied_at', applied_at, 'applied_by', applied_by)
                   FROM oms.schema_migrations WHERE version = '010'),
    'removed_functions', pg_catalog.jsonb_build_array(
      'oms.portal_authorized_workspaces(uuid)', 'oms.portal_list_projects(uuid,timestamptz,uuid,integer)',
      'oms.portal_project_in_scope(uuid,uuid)', 'oms.portal_list_tasks(uuid,uuid,timestamptz,uuid,integer)',
      'oms_private.portal_assert_reader()'),
    'roles_kept', pg_catalog.jsonb_build_array('sam_portal_reader', 'sam_login_portal_reader')));

-- 2. Public functions: dropped by their owner (grants go with them).
SET LOCAL ROLE sam_oms_api;
DROP FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer);
DROP FUNCTION oms.portal_project_in_scope(uuid, uuid);
DROP FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer);
DROP FUNCTION oms.portal_authorized_workspaces(uuid);

-- 3. Guard, schema USAGE and ledger row: by sam_oms_owner.
SET LOCAL ROLE sam_oms_owner;
DROP FUNCTION oms_private.portal_assert_reader();
REVOKE USAGE ON SCHEMA oms FROM sam_portal_reader;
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
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'schema_migration.reverted'
                   AND object_type = 'schema_migration' AND event_payload -> 'ledger_row' ->> 'version' = '010'
                   AND event_payload -> 'ledger_row' ->> 'sha256' = current_setting('sam.rollback_expected_sha256')) THEN
    RAISE EXCEPTION 'SAM02: reversal audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;

COMMIT;
