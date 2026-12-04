-- =============================================================================
-- FIX-06 rollback — restore PUBLIC EXECUTE on exactly the large-object write
-- functions revoked by ONE recorded FIX-06 apply. PROPOSAL. NOT APPROVED.
--
-- expected_apply_event_id must be the LATEST 'large_object_write.public_revoked'
-- audit event of this database, not already consumed by a restore (no replay).
-- Every function's current ACL must still be exactly its recorded pre-state minus
-- PUBLIC (any drift, e.g. a grant added after the apply, is refused). Afterwards
-- each ACL equals the recorded pre-state ACL exactly (expanded form: a default
-- NULL ACL comes back as the equivalent explicit {owner=X, =X}). The restore is
-- recorded as the immutable audit event 'large_object_write.public_restored' in
-- the same transaction as the GRANTs (both or neither).
--   psql -X -v ON_ERROR_STOP=1 -1 -U sam_admin -d sam_operational \
--        -v expected_apply_event_id=<uuid of the FIX-06 apply audit event> \
--        -v rollback_evidence_ref=<ticket/Notion URL of the approval> \
--        -v rollback_actor_principal_id=<uuid of the approving active human principal> \
--        -f fix06_revoke_public_lo_write_rollback.sql
-- A missing variable leaves a literal :'name' and fails before any change.
-- =============================================================================

SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public'));
SELECT pg_catalog.set_config('sam.fix06_expected_event', :'expected_apply_event_id', true),
       pg_catalog.set_config('sam.fix06_evidence_ref', :'rollback_evidence_ref', true),
       pg_catalog.set_config('sam.fix06_actor', :'rollback_actor_principal_id', true);

DO $pre$
DECLARE latest uuid; e jsonb; o oid; cur jsonb; expected jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'FIX06: must run at READ COMMITTED (got %)', current_setting('transaction_isolation') USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                   AND objid = (pg_catalog.hashtext('sam.fix06.lo_write_public')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FIX06: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  IF current_database() <> 'sam_operational' THEN
    RAISE EXCEPTION 'FIX06: only for database sam_operational (got %)', current_database() USING ERRCODE = 'SAM02';
  END IF;
  IF session_user <> 'sam_admin' OR current_user <> session_user
     OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    RAISE EXCEPTION 'FIX06: must run as sam_admin (superuser, no SET ROLE)' USING ERRCODE = 'SAM02';
  END IF;
  IF length(btrim(current_setting('sam.fix06_evidence_ref'))) < 8 THEN
    RAISE EXCEPTION 'FIX06: rollback_evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active') THEN
    RAISE EXCEPTION 'FIX06: rollback_actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  SELECT id INTO latest FROM oms.audit_event
   WHERE event_type = 'large_object_write.public_revoked' AND object_type = 'database_acl'
     AND event_payload ->> 'database' = current_database()
   ORDER BY occurred_at DESC, id DESC LIMIT 1;
  IF latest IS NULL THEN
    RAISE EXCEPTION 'FIX06: no FIX-06 apply is recorded; nothing to roll back' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_expected_event') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR current_setting('sam.fix06_expected_event')::uuid <> latest THEN
    RAISE EXCEPTION 'FIX06: expected_apply_event_id is not the latest FIX-06 apply (%)', latest USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_restored'
               AND object_type = 'database_acl' AND event_payload ->> 'restores_event' = latest::text) THEN
    RAISE EXCEPTION 'FIX06: that apply was already rolled back (no replay)' USING ERRCODE = 'SAM02';
  END IF;
  -- No drift since the apply: every recorded function is exactly at its post-apply ACL.
  FOR e IN SELECT jsonb_array_elements(event_payload -> 'pre') FROM oms.audit_event WHERE id = latest LOOP
    o := to_regprocedure(e ->> 'function');
    IF o IS NULL THEN
      RAISE EXCEPTION 'FIX06: recorded function % no longer exists', e ->> 'function' USING ERRCODE = 'SAM02';
    END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
      INTO cur FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    IF (e ->> 'public_execute')::boolean THEN
      SELECT coalesce(jsonb_agg(x ORDER BY ord), '[]'::jsonb) INTO expected
        FROM jsonb_array_elements(e -> 'acl') WITH ORDINALITY t(x, ord) WHERE x ->> 'grantee' <> 'PUBLIC';
    ELSE
      expected := e -> 'acl';
    END IF;
    IF cur IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'FIX06: ACL drift on % since the apply (got %, expected %); refusing', e ->> 'function', cur, expected
        USING ERRCODE = 'SAM02';
    END IF;
  END LOOP;
  PERFORM set_config('sam.fix06_event', latest::text, true);
END
$pre$;

SET LOCAL ROLE sam_oms_owner;
SELECT oms_private.append_audit(
  pg_catalog.clock_timestamp(),
  current_setting('sam.fix06_actor')::uuid,
  'large_object_write.public_restored',
  'database_acl',
  NULL,
  'FIX-06 rollback: PUBLIC EXECUTE restored on the large-object write functions revoked by the referenced apply',
  'fix06_revoke_public_lo_write_rollback.sql',
  NULL,
  current_setting('sam.fix06_evidence_ref'),
  pg_catalog.jsonb_build_object(
    'database', current_database(),
    'executed_by', session_user,
    'txid', pg_catalog.txid_current()::text,
    'restores_event', current_setting('sam.fix06_event'),
    'restored', (SELECT event_payload -> 'revoked' FROM oms.audit_event WHERE id = current_setting('sam.fix06_event')::uuid)));
RESET ROLE;

DO $grant$
DECLARE c text;
BEGIN
  FOR c IN SELECT jsonb_array_elements_text(event_payload -> 'revoked') FROM oms.audit_event
            WHERE id = current_setting('sam.fix06_event')::uuid LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', to_regprocedure(c)::oid::regprocedure);
  END LOOP;
END
$grant$;

DO $post$
DECLARE e jsonb; o oid; cur jsonb;
BEGIN
  FOR e IN SELECT jsonb_array_elements(event_payload -> 'pre') FROM oms.audit_event
            WHERE id = current_setting('sam.fix06_event')::uuid LOOP
    o := to_regprocedure(e ->> 'function');
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
      INTO cur FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    IF cur IS DISTINCT FROM e -> 'acl' THEN
      RAISE EXCEPTION 'FIX06: ACL of % not restored to its recorded pre-state (got %, expected %)', e ->> 'function', cur, e -> 'acl'
        USING ERRCODE = 'SAM02';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_restored'
                   AND object_type = 'database_acl' AND event_payload ->> 'txid' = pg_catalog.txid_current()::text
                   AND evidence_ref = current_setting('sam.fix06_evidence_ref')
                   AND actor_id = current_setting('sam.fix06_actor')::uuid) THEN
    RAISE EXCEPTION 'FIX06: rollback audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;
