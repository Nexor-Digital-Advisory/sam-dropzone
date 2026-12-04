-- =============================================================================
-- OMS-010a rollback — drop the portal reader roles. PROPOSAL. NOT APPROVED.
--
-- Run by a cluster administrator ONLY AFTER oms_010_rollback.sql succeeded
-- (no oms.portal_* function and no 010 ledger row may remain), and only when no
-- sam-portal-api process is connected. Requires an evidence reference and the
-- approving active human principal; the removal is recorded as an immutable
-- audit event ('portal_roles.reverted', with the role snapshot and the prior
-- 010 reversal event if any) in the same transaction as the DROPs (both or neither):
-- The roles are tied to the OMS-010 application being reverted: expected_migration_sha256 must equal the
-- sha256 in the LATEST 'schema_migration.reverted' event for version 010, and that reversal must not have been
-- consumed by an earlier roles rollback (no replay). Two explicit, audited modes cover the other cases:
--   never-applied : no 010 reversal exists at all (010a applied, 010 never);
--   roles-only    : the latest 010 reversal was already consumed (roles re-created after a full rollback, 010 not
--                   applied since).
--   psql -X -v ON_ERROR_STOP=1 -1 \
--        -v expected_migration_sha256=<sha256 of the reverted 010 row | never-applied | roles-only> \
--        -v rollback_evidence_ref=<ticket/Notion URL of the approval> \
--        -v rollback_actor_principal_id=<uuid of the approving human principal> \
--        -f oms_010a_portal_roles_rollback.sql
-- A missing variable leaves a literal :'name' and fails before any change.
-- =============================================================================

-- READ COMMITTED is forced and verified: after the serialization lock, every statement must see the other run's commit.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
-- Serialize every OMS-010a apply and roles rollback cluster-wide for this database (transaction-scoped advisory
-- lock; requires psql -1): a concurrent run waits here and then sees the other's committed audit/roles state.
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.oms010a.portal_roles'));
SELECT pg_catalog.set_config('sam.rollback_expected_sha256', :'expected_migration_sha256', true),
       pg_catalog.set_config('sam.rollback_evidence_ref', :'rollback_evidence_ref', true),
       pg_catalog.set_config('sam.rollback_actor', :'rollback_actor_principal_id', true);

DO $pre$
BEGIN
  IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')) <> 2 THEN
    RAISE EXCEPTION 'SAM02: portal roles not both present; nothing to roll back' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'SAM02: must run at READ COMMITTED (got %)', current_setting('transaction_isolation') USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                   AND objid = (pg_catalog.hashtext('sam.oms010a.portal_roles')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'SAM02: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = session_user AND (rolsuper OR rolcreaterole)) THEN
    RAISE EXCEPTION 'SAM02: roles rollback must run as a cluster administrator' USING ERRCODE = 'SAM02';
  END IF;
  IF length(btrim(current_setting('sam.rollback_evidence_ref'))) < 8 THEN
    RAISE EXCEPTION 'SAM02: rollback_evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.rollback_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.rollback_actor')::uuid
                    AND principal_type = 'human' AND status = 'active') THEN
    RAISE EXCEPTION 'SAM02: rollback_actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '010') THEN
    RAISE EXCEPTION 'SAM02: run oms_010_rollback.sql first (010 still registered)' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%') THEN
    RAISE EXCEPTION 'SAM02: portal functions still present' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.rollback_expected_sha256') = 'never-applied' THEN
    IF EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'schema_migration.reverted' AND object_type = 'schema_migration'
                 AND event_payload -> 'ledger_row' ->> 'version' = '010') THEN
      RAISE EXCEPTION 'SAM02: 010 was applied and reverted before; pass its sha256, not never-applied' USING ERRCODE = 'SAM02';
    END IF;
  ELSIF current_setting('sam.rollback_expected_sha256') = 'roles-only' THEN
    IF NOT EXISTS (SELECT 1 FROM oms.audit_event r WHERE r.event_type = 'portal_roles.reverted'
                     AND r.event_payload ->> 'matched_010_reversal_event' = (
                       SELECT a.id::text FROM oms.audit_event a WHERE a.event_type = 'schema_migration.reverted'
                          AND a.object_type = 'schema_migration' AND a.event_payload -> 'ledger_row' ->> 'version' = '010'
                        ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1)) THEN
      RAISE EXCEPTION 'SAM02: roles-only requires the latest 010 reversal to be already consumed; pass its sha256' USING ERRCODE = 'SAM02';
    END IF;
  ELSIF current_setting('sam.rollback_expected_sha256') !~ '^[0-9a-f]{64}$'
     OR (SELECT event_payload -> 'ledger_row' ->> 'sha256' FROM oms.audit_event
          WHERE event_type = 'schema_migration.reverted' AND object_type = 'schema_migration'
            AND event_payload -> 'ledger_row' ->> 'version' = '010'
          ORDER BY occurred_at DESC, id DESC LIMIT 1) IS DISTINCT FROM current_setting('sam.rollback_expected_sha256') THEN
    RAISE EXCEPTION 'SAM02: expected_migration_sha256 does not match the latest 010 reversal' USING ERRCODE = 'SAM02';
  ELSIF EXISTS (SELECT 1 FROM oms.audit_event r WHERE r.event_type = 'portal_roles.reverted'
                  AND r.event_payload ->> 'matched_010_reversal_event' = (
                    SELECT a.id::text FROM oms.audit_event a WHERE a.event_type = 'schema_migration.reverted'
                       AND a.object_type = 'schema_migration' AND a.event_payload -> 'ledger_row' ->> 'version' = '010'
                     ORDER BY a.occurred_at DESC, a.id DESC LIMIT 1)) THEN
    RAISE EXCEPTION 'SAM02: the latest 010 reversal was already consumed by a roles rollback (no replay); use roles-only' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename = 'sam_login_portal_reader') THEN
    RAISE EXCEPTION 'SAM02: sam_login_portal_reader has open sessions' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;

-- Record the removal first (immutable audit event, existing helper, owner session).
SET LOCAL ROLE sam_oms_owner;
SELECT oms_private.append_audit(
  pg_catalog.clock_timestamp(),
  current_setting('sam.rollback_actor')::uuid,
  'portal_roles.reverted',
  'portal_roles',
  NULL,
  'Rollback of OMS-010a: portal reader roles dropped after the OMS-010 rollback',
  'oms_010a_portal_roles_rollback.sql',
  NULL,
  current_setting('sam.rollback_evidence_ref'),
  pg_catalog.jsonb_build_object(
    'roles', (SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('name', rolname, 'login', rolcanlogin)
                ORDER BY rolname), '[]'::jsonb)
              FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')),
    'expected_migration_sha256', current_setting('sam.rollback_expected_sha256'),
    'mode', CASE current_setting('sam.rollback_expected_sha256') WHEN 'never-applied' THEN 'never-applied'
              WHEN 'roles-only' THEN 'roles-only' ELSE 'after-010-reversal' END,
    'matched_010_reversal_event', CASE WHEN current_setting('sam.rollback_expected_sha256') ~ '^[0-9a-f]{64}$' THEN
             (SELECT id FROM oms.audit_event WHERE event_type = 'schema_migration.reverted'
               AND object_type = 'schema_migration' AND event_payload -> 'ledger_row' ->> 'version' = '010'
               AND event_payload -> 'ledger_row' ->> 'sha256' = current_setting('sam.rollback_expected_sha256')
             ORDER BY occurred_at DESC, id DESC LIMIT 1) END));
-- Database CONNECT was granted by the database owner in 010a; revoke it as the owner before the DROP.
DO $connect$
BEGIN
  IF to_regrole('sam_portal_reader') IS NOT NULL THEN
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM sam_portal_reader', current_database());
  END IF;
END
$connect$;
RESET ROLE;

DROP ROLE sam_login_portal_reader;
DROP ROLE sam_portal_reader;

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')) THEN
    RAISE EXCEPTION 'SAM02: portal roles remain after rollback' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'portal_roles.reverted'
                   AND evidence_ref = current_setting('sam.rollback_evidence_ref')
                   AND actor_id = current_setting('sam.rollback_actor')::uuid) THEN
    RAISE EXCEPTION 'SAM02: roles reversal audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;
