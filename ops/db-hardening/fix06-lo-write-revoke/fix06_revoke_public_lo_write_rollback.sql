-- =============================================================================
-- FIX-06 rollback — restore PUBLIC EXECUTE on exactly the large-object write
-- functions revoked by ONE recorded FIX-06 apply. PROPOSAL. NOT APPROVED.
--
-- expected_apply_event_id must be the LATEST 'large_object_write.public_revoked'
-- audit event of this database (ordered by its recorded txid, not by clock), not
-- already consumed by a restore (no replay). The event payload is validated
-- before use: its candidate and 'pre' lists must be exactly the fixed candidate
-- list, and 'revoked' exactly the candidates whose recorded pre-state granted
-- PUBLIC EXECUTE. Every function's current ACL must still be exactly its recorded
-- pre-state minus PUBLIC (any drift, e.g. a grant added after the apply, is
-- refused); pg_proc is locked in SHARE mode so no GRANT/REVOKE can interleave.
-- Afterwards each ACL equals the recorded pre-state ACL exactly (expanded form: a
-- default NULL ACL comes back as the equivalent explicit {owner=X, =X}). The
-- restore is recorded as the immutable audit event 'large_object_write.public_restored'
-- in the same transaction as the GRANTs (both or neither).
--   psql -X -v ON_ERROR_STOP=1 -1 -U sam_admin -d sam_operational \
--        -v expected_apply_event_id=<uuid of the FIX-06 apply audit event> \
--        -v rollback_evidence_ref=<ticket/Notion URL of the approval> \
--        -v rollback_actor_principal_id=<uuid of the approving active human principal> \
--        -f fix06_revoke_public_lo_write_rollback.sql
-- A missing variable leaves a literal :'name' and fails before any change.
-- =============================================================================

SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
-- Every lock wait (advisory, principal row, catalogs) is bounded; a timeout aborts without any change.
SET LOCAL lock_timeout = '30s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public')),
       pg_catalog.set_config('sam.fix06_txn', pg_catalog.txid_current()::text, true);
LOCK TABLE pg_catalog.pg_proc IN SHARE MODE;
SELECT pg_catalog.set_config('sam.fix06_expected_event', :'expected_apply_event_id', true),
       pg_catalog.set_config('sam.fix06_evidence_ref', :'rollback_evidence_ref', true),
       pg_catalog.set_config('sam.fix06_actor', :'rollback_actor_principal_id', true),
       pg_catalog.set_config('sam.fix06_write', '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]', true),
       pg_catalog.set_config('sam.fix06_default_acl', '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]', true),
       pg_catalog.set_config('sam.fix06_candidates',
         '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]',
         true);

DO $pre$
DECLARE latest uuid; ev jsonb; e jsonb; o oid; cur jsonb; expected jsonb; k bigint; cand jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'FIX06: must run at READ COMMITTED (got %)', current_setting('transaction_isolation') USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_txn', true) IS DISTINCT FROM pg_catalog.txid_current()::text THEN
    RAISE EXCEPTION 'FIX06: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  k := pg_catalog.hashtext('sam.fix06.lo_write_public')::bigint;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                   AND mode = 'ExclusiveLock' AND objsubid = 1
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                   AND classid = ((k >> 32) & 4294967295)::oid AND objid = (k & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FIX06: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  IF current_database() <> 'sam_operational' THEN
    RAISE EXCEPTION 'FIX06: only for database sam_operational (got %)', current_database() USING ERRCODE = 'SAM02';
  END IF;
  IF session_user <> 'sam_admin' OR current_user <> 'sam_admin'
     OR (SELECT usename FROM pg_stat_activity WHERE pid = pg_backend_pid()) IS DISTINCT FROM 'sam_admin'
     OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = 'sam_admin') THEN
    RAISE EXCEPTION 'FIX06: must run as sam_admin (superuser, no SET ROLE / SET SESSION AUTHORIZATION)' USING ERRCODE = 'SAM02';
  END IF;
  IF length(btrim(current_setting('sam.fix06_evidence_ref'))) < 8 THEN
    RAISE EXCEPTION 'FIX06: rollback_evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active' FOR SHARE) THEN
    RAISE EXCEPTION 'FIX06: rollback_actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  -- BEGIN APPLY EVENT SELECTION (identical in confirm and rollback)
  -- Provenance: written through the audit helper by a sam_admin session (the helper stores session_user itself and
  -- rejects it as a caller key) from the apply script; txid within bigint; latest by txid; a tie is refused.
  SELECT id INTO latest FROM oms.audit_event
   WHERE event_type = 'large_object_write.public_revoked' AND object_type = 'database_acl'
     AND policy_ref = 'fix06_revoke_public_lo_write.sql' AND event_payload ->> 'session_user' = 'sam_admin'
     AND event_payload ->> 'database' = current_database() AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
   ORDER BY CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$' THEN (event_payload ->> 'txid')::bigint END DESC NULLS LAST LIMIT 1;
  IF latest IS NOT NULL AND (SELECT count(*) FROM oms.audit_event x
        WHERE x.event_type = 'large_object_write.public_revoked' AND x.object_type = 'database_acl'
          AND x.policy_ref = 'fix06_revoke_public_lo_write.sql' AND x.event_payload ->> 'session_user' = 'sam_admin'
          AND x.event_payload ->> 'database' = current_database() AND x.event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
          AND x.event_payload ->> 'txid' = (SELECT event_payload ->> 'txid' FROM oms.audit_event WHERE id = latest)) > 1 THEN
    RAISE EXCEPTION 'FIX06: ambiguous latest FIX-06 apply (duplicate txid); refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- END APPLY EVENT SELECTION
  IF latest IS NULL THEN
    RAISE EXCEPTION 'FIX06: no FIX-06 apply is recorded; nothing to roll back' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_expected_event') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR current_setting('sam.fix06_expected_event')::uuid <> latest THEN
    RAISE EXCEPTION 'FIX06: expected_apply_event_id is not the latest FIX-06 apply (%)', latest USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_restored'
               AND object_type = 'database_acl' AND event_payload ->> 'restores_event' = latest::text
               AND event_payload ->> 'database' = current_database() AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
               AND event_payload ->> 'session_user' = 'sam_admin'
               AND policy_ref IN ('fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql')) THEN
    RAISE EXCEPTION 'FIX06: that apply was already rolled back (no replay)' USING ERRCODE = 'SAM02';
  END IF;
  -- Validate the event payload before using it.
  SELECT event_payload INTO ev FROM oms.audit_event WHERE id = latest;
  cand := current_setting('sam.fix06_candidates')::jsonb;
  IF ev -> 'candidates' IS DISTINCT FROM cand
     OR jsonb_typeof(ev -> 'pre') IS DISTINCT FROM 'array' OR jsonb_typeof(ev -> 'revoked') IS DISTINCT FROM 'array'
     OR (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)) IS DISTINCT FROM cand
     OR (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)
          WHERE (x ->> 'public_execute')::boolean) IS DISTINCT FROM ev -> 'revoked'
     OR jsonb_array_length(ev -> 'revoked') = 0
     OR ev ->> 'executed_by' IS DISTINCT FROM 'sam_admin' THEN
    RAISE EXCEPTION 'FIX06: apply event % payload is inconsistent with the fixed candidate list; refusing', latest USING ERRCODE = 'SAM02';
  END IF;
  -- BEGIN RESTORABLE CHECK (identical in confirm and rollback)
  -- A restore may only give PUBLIC back one of the 8 write functions, and only from exactly the allowed default ACL
  -- (owner + PUBLIC EXECUTE, granted by sam_admin): a forged pre-state can never yield lo_import/lo_export or any
  -- other grant.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev -> 'revoked') f WHERE NOT current_setting('sam.fix06_write')::jsonb ? f)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(ev -> 'pre') x
                 WHERE x ->> 'public_execute' = 'true'
                   AND (NOT current_setting('sam.fix06_write')::jsonb ? (x ->> 'function')
                        OR x -> 'acl' IS DISTINCT FROM current_setting('sam.fix06_default_acl')::jsonb)) THEN
    RAISE EXCEPTION 'FIX06: apply event % records a pre-state that is not restorable (only the 8 write functions, from exactly the default ACL); refusing',
      latest USING ERRCODE = 'SAM02';
  END IF;
  -- END RESTORABLE CHECK
  -- No drift since the apply: every recorded function is exactly at its post-apply ACL.
  FOR e IN SELECT jsonb_array_elements(ev -> 'pre') LOOP
    o := to_regprocedure(e ->> 'function');
    IF o IS NULL OR (SELECT pronamespace FROM pg_proc WHERE oid = o) <> 'pg_catalog'::regnamespace THEN
      RAISE EXCEPTION 'FIX06: recorded function % no longer exists in pg_catalog', e ->> 'function' USING ERRCODE = 'SAM02';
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
  -- Only validated entries: members of the fixed candidate list recorded as PUBLIC-executable before the apply.
  FOR c IN SELECT x ->> 'function' FROM oms.audit_event, jsonb_array_elements(event_payload -> 'pre') x
            WHERE id = current_setting('sam.fix06_event')::uuid AND (x ->> 'public_execute')::boolean
              AND current_setting('sam.fix06_write')::jsonb ? (x ->> 'function')   -- never lo_import/lo_export
              AND x -> 'acl' = current_setting('sam.fix06_default_acl')::jsonb LOOP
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
