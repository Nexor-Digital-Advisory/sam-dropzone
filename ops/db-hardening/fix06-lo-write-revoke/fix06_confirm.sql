-- =============================================================================
-- FIX-06 confirmation — run in a NEW transaction right after a successful apply.
-- PROPOSAL. NOT APPROVED.
--
-- Why: PostgreSQL checks EXECUTE at statement start, so a statement that passed
-- its check before the apply committed can still create a large object after the
-- commit, and DDL on non-routine catalogs (a view, a default) can add a caller
-- while the apply runs. This script closes both windows after the fact:
--   1. it waits until every other transaction of this database that was open when
--      the confirmation started has ended (the apply had already committed, so this
--      covers every statement that could have passed the old EXECUTE check);
--      if they do not end within confirm_wait_seconds it changes nothing and fails;
--   2. under SHARE locks on pg_proc and pg_largeobject_metadata it re-checks that no
--      large object exists and re-runs the full dependency scan of the apply;
--   3. clean      -> records 'large_object_write.public_confirmed' (FIX-06 complete);
--      not clean  -> SAFE ROLLBACK in the same transaction: restores exactly the
--                    recorded pre-state ACLs (PUBLIC EXECUTE on the revoked set) and
--                    records 'large_object_write.public_restored' with the reasons,
--                    so the owners of any such object keep their normal write path.
-- The ACLs must still be exactly the post-apply state (drift is refused, nothing
-- changed). The apply event must be the latest (by txid), valid, not restored and
-- not already confirmed.
--   psql -X -v ON_ERROR_STOP=1 -1 -U sam_admin -d sam_operational \
--        -v expected_apply_event_id=<uuid of the FIX-06 apply audit event> \
--        -v evidence_ref=<ticket/Notion URL of the approval> \
--        -v actor_principal_id=<uuid of the approving active human principal> \
--        -v confirm_wait_seconds=120 \
--        -f fix06_confirm.sql
-- FIX-06f: policy literal in the script, one locked load of the apply event into local variables, audit helper
-- called only after its code path matched the pinned hash; no session setting is trusted after that call.
-- The last output line is 'FIX06 CONFIRM: confirmed' or 'FIX06 CONFIRM: restored (<reasons>)'.
-- =============================================================================

SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
-- Every lock wait (advisory, principal row, catalogs) is bounded; a timeout aborts without any change.
SET LOCAL lock_timeout = '30s';
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public')),
       pg_catalog.set_config('sam.fix06_txn', pg_catalog.txid_current()::text, true);
SELECT pg_catalog.set_config('sam.fix06_expected_event', :'expected_apply_event_id', true),
       pg_catalog.set_config('sam.fix06_evidence_ref', :'evidence_ref', true),
       pg_catalog.set_config('sam.fix06_actor', :'actor_principal_id', true),
       pg_catalog.set_config('sam.fix06_wait', :'confirm_wait_seconds', true);

DO $wait$
DECLARE
  k bigint; latest uuid; ev jsonb; apply_tx bigint; e jsonb; o oid; cur jsonb; expected jsonb; c text;
  v_expected text; v_evidence text; v_actor uuid; v_restore jsonb; v_restored boolean; v_confirmed boolean; n_restored bigint; n_confirmed bigint;
  deadline timestamptz; t0 timestamptz; v_older text[];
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
  -- No enabled event trigger may run inside this sam_admin session (GRANT/REVOKE fire ddl_command_* triggers);
  -- pg_event_trigger is SHARE-locked by the catalog locks, so none can be created or enabled until commit.
  IF EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled <> 'D') THEN
    RAISE EXCEPTION 'FIX06: enabled event triggers exist in %; refusing', current_database() USING ERRCODE = 'SAM02';
  END IF;
  v_evidence := current_setting('sam.fix06_evidence_ref');
  IF length(btrim(v_evidence)) < 8 THEN
    RAISE EXCEPTION 'FIX06: evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active' FOR SHARE) THEN
    RAISE EXCEPTION 'FIX06: actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  v_actor := current_setting('sam.fix06_actor')::uuid;
  IF current_setting('sam.fix06_wait') !~ '^[0-9]{1,3}$' OR current_setting('sam.fix06_wait')::int NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'FIX06: confirm_wait_seconds must be 1..600' USING ERRCODE = 'SAM02';
  END IF;
  v_expected := current_setting('sam.fix06_expected_event');
  -- BEGIN APPLY EVENT LOAD (identical in confirm and rollback)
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
    RAISE EXCEPTION 'FIX06: no FIX-06 apply is recorded; nothing to do' USING ERRCODE = 'SAM02';
  END IF;
  IF v_expected !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR v_expected::uuid <> latest THEN
    RAISE EXCEPTION 'FIX06: expected_apply_event_id is not the latest FIX-06 apply (%)', latest USING ERRCODE = 'SAM02';
  END IF;
  -- One load of the payload, row locked until commit; every later step uses this local copy only.
  SELECT event_payload INTO ev FROM oms.audit_event WHERE id = latest FOR SHARE;
  apply_tx := (ev ->> 'txid')::bigint;
  IF jsonb_typeof(ev -> 'pre') IS DISTINCT FROM 'array' OR jsonb_typeof(ev -> 'revoked') IS DISTINCT FROM 'array'
     OR ev -> 'candidates' IS DISTINCT FROM '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb OR ev ->> 'executed_by' IS DISTINCT FROM 'sam_admin' THEN
    RAISE EXCEPTION 'FIX06: apply event % payload is inconsistent with the fixed candidate list; refusing', latest USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(ev -> 'pre') x
              WHERE jsonb_typeof(x) IS DISTINCT FROM 'object' OR jsonb_typeof(x -> 'public_execute') IS DISTINCT FROM 'boolean')
     OR (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)) IS DISTINCT FROM '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb
     OR (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)
          WHERE x -> 'public_execute' = 'true'::jsonb) IS DISTINCT FROM ev -> 'revoked'
     OR jsonb_array_length(ev -> 'revoked') = 0 THEN
    RAISE EXCEPTION 'FIX06: apply event % payload is inconsistent with the fixed candidate list; refusing', latest USING ERRCODE = 'SAM02';
  END IF;
  -- Restorable contract: PUBLIC can only ever get back one of the 8 write functions, from exactly the default ACL.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev -> 'revoked') f WHERE NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? f)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(ev -> 'pre') x
                 WHERE x -> 'public_execute' = 'true'::jsonb
                   AND (NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? (x ->> 'function') OR x -> 'acl' IS DISTINCT FROM '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb)) THEN
    RAISE EXCEPTION 'FIX06: apply event % records a pre-state that is not restorable (only the 8 write functions, from exactly the default ACL); refusing',
      latest USING ERRCODE = 'SAM02';
  END IF;
  v_restore := (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
                  FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)
                 WHERE x -> 'public_execute' = 'true'::jsonb AND '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? (x ->> 'function') AND x -> 'acl' = '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb);
  -- Lifecycle markers: provenance, same database, canonical txid strictly after the apply's, committed and bound to
  -- the row that carries it; more than one marker of a kind for the same apply is refused as ambiguous.
  SELECT count(*) INTO n_restored FROM oms.audit_event
   WHERE event_type = 'large_object_write.public_restored'
                  AND object_type = 'database_acl' AND event_payload ->> 'restores_event' = latest::text
                  AND event_payload ->> 'database' = current_database() AND event_payload ->> 'session_user' = 'sam_admin'
                  AND policy_ref IN ('fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql')
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$' THEN (event_payload ->> 'txid')::bigint END > apply_tx
                  -- the marker's own transaction must be a real, committed one (not in the future, not aborted) ...
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                            AND (event_payload ->> 'txid')::bigint < pg_snapshot_xmax(pg_current_snapshot())::text::bigint
                           THEN coalesce(pg_catalog.txid_status((event_payload ->> 'txid')::bigint), 'committed') END = 'committed'
                  -- ... and the very transaction that inserted the row (claimed txid bound to the row's xmin)
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                           THEN (event_payload ->> 'txid')::bigint % 4294967296 = xmin::text::bigint END;
  SELECT count(*) INTO n_confirmed FROM oms.audit_event
   WHERE event_type = 'large_object_write.public_confirmed'
                  AND object_type = 'database_acl' AND event_payload ->> 'confirms_event' = latest::text
                  AND event_payload ->> 'database' = current_database() AND event_payload ->> 'session_user' = 'sam_admin'
                  AND policy_ref = 'fix06_confirm.sql'
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$' THEN (event_payload ->> 'txid')::bigint END > apply_tx
                  -- the marker's own transaction must be a real, committed one (not in the future, not aborted) ...
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                            AND (event_payload ->> 'txid')::bigint < pg_snapshot_xmax(pg_current_snapshot())::text::bigint
                           THEN coalesce(pg_catalog.txid_status((event_payload ->> 'txid')::bigint), 'committed') END = 'committed'
                  -- ... and the very transaction that inserted the row (claimed txid bound to the row's xmin)
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                           THEN (event_payload ->> 'txid')::bigint % 4294967296 = xmin::text::bigint END;
  IF n_restored > 1 OR n_confirmed > 1 THEN
    RAISE EXCEPTION 'FIX06: duplicate lifecycle markers for apply %; refusing (human decision needed)', latest USING ERRCODE = 'SAM02';
  END IF;
  v_restored := n_restored = 1;
  v_confirmed := n_confirmed = 1;
  -- END APPLY EVENT LOAD
  IF v_restored THEN
    RAISE EXCEPTION 'FIX06: that apply was already rolled back; nothing to confirm' USING ERRCODE = 'SAM02';
  END IF;
  IF v_confirmed THEN
    RAISE EXCEPTION 'FIX06: that apply is already confirmed (no replay)' USING ERRCODE = 'SAM02';
  END IF;
  -- The apply must have COMMITTED in an earlier transaction: otherwise its REVOKE is not yet in force.
  IF apply_tx = pg_catalog.txid_current() OR pg_catalog.txid_status(apply_tx) IS DISTINCT FROM 'committed' THEN
    RAISE EXCEPTION 'FIX06: the apply has not committed in an earlier transaction; run the confirmation in a new transaction after it'
      USING ERRCODE = 'SAM02';
  END IF;
  -- Wait for every other transaction of this database that is open now (all of them started before this
  -- confirmation, hence possibly before the apply committed). Identity = pid + backend_start + xact_start.
  t0 := clock_timestamp();
  deadline := t0 + make_interval(secs => current_setting('sam.fix06_wait')::int);
  -- Inventory by virtual transaction lock: every open transaction holds its own virtualxid lock, whether or not
  -- activity tracking (track_activities) is enabled; every backend of this database counts except autovacuum
  -- workers. Kept in a local array (no CREATE TEMP TABLE: no DDL runs in this session before the checks).
  v_older := ARRAY(SELECT l.pid::text || '/' || l.virtualxid FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                    WHERE l.locktype = 'virtualxid' AND l.granted AND l.pid <> pg_backend_pid()
                      AND a.datname = current_database() AND a.backend_type IS DISTINCT FROM 'autovacuum worker');
  LOOP
    EXIT WHEN NOT EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'virtualxid' AND l.granted
                            AND l.pid::text || '/' || l.virtualxid = ANY (v_older));
    IF clock_timestamp() > deadline THEN
      RAISE EXCEPTION 'FIX06: % transaction(s) older than the confirmation still open after % s; nothing changed, re-run the confirmation',
        (SELECT count(*) FROM pg_locks l WHERE l.locktype = 'virtualxid' AND l.granted AND l.pid::text || '/' || l.virtualxid = ANY (v_older)),
        current_setting('sam.fix06_wait') USING ERRCODE = 'SAM02';
    END IF;
    PERFORM pg_sleep(0.2);
  END LOOP;
  PERFORM set_config('sam.fix06_waited_ms', (extract(epoch FROM clock_timestamp() - t0) * 1000)::bigint::text, true);
END
$wait$;

-- BEGIN CATALOG LOCKS (identical in apply and confirm)
-- SHARE on every catalog the dependency scan reads (all pg_catalog tables with a regproc or pg_node_tree column, the
-- oid-typed function references, pg_extension, pg_aggregate) and on pg_largeobject_metadata: no DDL can add a stored
-- caller, and no GRANT/REVOKE can interleave, between the scan and the commit. Bounded by lock_timeout.
DO $catlocks$
DECLARE t text;
BEGIN
  FOR t IN SELECT DISTINCT pc.relname FROM pg_class pc JOIN pg_attribute a ON a.attrelid = pc.oid
            WHERE pc.relnamespace = 'pg_catalog'::regnamespace AND pc.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
              AND a.atttypid IN ('regproc'::regtype, 'pg_node_tree'::regtype)
           UNION SELECT unnest(ARRAY['pg_proc', 'pg_largeobject_metadata', 'pg_cast', 'pg_trigger', 'pg_event_trigger', 'pg_language',
                                     'pg_foreign_data_wrapper', 'pg_extension', 'pg_aggregate',
                                     -- role and schema metadata read by the guards (no concurrent role promotion/rename)
                                     'pg_authid', 'pg_auth_members', 'pg_namespace'])
           ORDER BY 1 LOOP
    EXECUTE format('LOCK TABLE pg_catalog.%I IN SHARE MODE', t);
  END LOOP;
END
$catlocks$;
-- END CATALOG LOCKS

DO $decide$
DECLARE
  k bigint; latest uuid; ev jsonb; apply_tx bigint; e jsonb; o oid; cur jsonb; expected jsonb; c text;
  v_expected text; v_evidence text; v_actor uuid; v_restore jsonb; v_restored boolean; v_confirmed boolean; n_restored bigint; n_confirmed bigint;
  cand_oids oid[]; reasons text[]; rp record; nref bigint; lo jsonb; lo_n bigint; outcome text;
  p_min jsonb; p_full jsonb; p_use jsonb; etype text; why text;
BEGIN
  -- No enabled event trigger may run inside this sam_admin session (GRANT/REVOKE fire ddl_command_* triggers);
  -- pg_event_trigger is SHARE-locked by the catalog locks, so none can be created or enabled until commit.
  IF EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled <> 'D') THEN
    RAISE EXCEPTION 'FIX06: enabled event triggers exist in %; refusing', current_database() USING ERRCODE = 'SAM02';
  END IF;
  -- Inputs were set by this script before any foreign code ran; read them once.
  v_evidence := current_setting('sam.fix06_evidence_ref');
  v_actor := current_setting('sam.fix06_actor')::uuid;
  v_expected := current_setting('sam.fix06_expected_event');
  -- Single decision load (same contract as the wait block; the row stays locked until commit).
  -- BEGIN APPLY EVENT LOAD (identical in confirm and rollback)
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
    RAISE EXCEPTION 'FIX06: no FIX-06 apply is recorded; nothing to do' USING ERRCODE = 'SAM02';
  END IF;
  IF v_expected !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR v_expected::uuid <> latest THEN
    RAISE EXCEPTION 'FIX06: expected_apply_event_id is not the latest FIX-06 apply (%)', latest USING ERRCODE = 'SAM02';
  END IF;
  -- One load of the payload, row locked until commit; every later step uses this local copy only.
  SELECT event_payload INTO ev FROM oms.audit_event WHERE id = latest FOR SHARE;
  apply_tx := (ev ->> 'txid')::bigint;
  IF jsonb_typeof(ev -> 'pre') IS DISTINCT FROM 'array' OR jsonb_typeof(ev -> 'revoked') IS DISTINCT FROM 'array'
     OR ev -> 'candidates' IS DISTINCT FROM '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb OR ev ->> 'executed_by' IS DISTINCT FROM 'sam_admin' THEN
    RAISE EXCEPTION 'FIX06: apply event % payload is inconsistent with the fixed candidate list; refusing', latest USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(ev -> 'pre') x
              WHERE jsonb_typeof(x) IS DISTINCT FROM 'object' OR jsonb_typeof(x -> 'public_execute') IS DISTINCT FROM 'boolean')
     OR (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)) IS DISTINCT FROM '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb
     OR (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
           FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)
          WHERE x -> 'public_execute' = 'true'::jsonb) IS DISTINCT FROM ev -> 'revoked'
     OR jsonb_array_length(ev -> 'revoked') = 0 THEN
    RAISE EXCEPTION 'FIX06: apply event % payload is inconsistent with the fixed candidate list; refusing', latest USING ERRCODE = 'SAM02';
  END IF;
  -- Restorable contract: PUBLIC can only ever get back one of the 8 write functions, from exactly the default ACL.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(ev -> 'revoked') f WHERE NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? f)
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(ev -> 'pre') x
                 WHERE x -> 'public_execute' = 'true'::jsonb
                   AND (NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? (x ->> 'function') OR x -> 'acl' IS DISTINCT FROM '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb)) THEN
    RAISE EXCEPTION 'FIX06: apply event % records a pre-state that is not restorable (only the 8 write functions, from exactly the default ACL); refusing',
      latest USING ERRCODE = 'SAM02';
  END IF;
  v_restore := (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY ord), '[]'::jsonb)
                  FROM jsonb_array_elements(ev -> 'pre') WITH ORDINALITY t(x, ord)
                 WHERE x -> 'public_execute' = 'true'::jsonb AND '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? (x ->> 'function') AND x -> 'acl' = '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb);
  -- Lifecycle markers: provenance, same database, canonical txid strictly after the apply's, committed and bound to
  -- the row that carries it; more than one marker of a kind for the same apply is refused as ambiguous.
  SELECT count(*) INTO n_restored FROM oms.audit_event
   WHERE event_type = 'large_object_write.public_restored'
                  AND object_type = 'database_acl' AND event_payload ->> 'restores_event' = latest::text
                  AND event_payload ->> 'database' = current_database() AND event_payload ->> 'session_user' = 'sam_admin'
                  AND policy_ref IN ('fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql')
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$' THEN (event_payload ->> 'txid')::bigint END > apply_tx
                  -- the marker's own transaction must be a real, committed one (not in the future, not aborted) ...
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                            AND (event_payload ->> 'txid')::bigint < pg_snapshot_xmax(pg_current_snapshot())::text::bigint
                           THEN coalesce(pg_catalog.txid_status((event_payload ->> 'txid')::bigint), 'committed') END = 'committed'
                  -- ... and the very transaction that inserted the row (claimed txid bound to the row's xmin)
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                           THEN (event_payload ->> 'txid')::bigint % 4294967296 = xmin::text::bigint END;
  SELECT count(*) INTO n_confirmed FROM oms.audit_event
   WHERE event_type = 'large_object_write.public_confirmed'
                  AND object_type = 'database_acl' AND event_payload ->> 'confirms_event' = latest::text
                  AND event_payload ->> 'database' = current_database() AND event_payload ->> 'session_user' = 'sam_admin'
                  AND policy_ref = 'fix06_confirm.sql'
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$' THEN (event_payload ->> 'txid')::bigint END > apply_tx
                  -- the marker's own transaction must be a real, committed one (not in the future, not aborted) ...
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                            AND (event_payload ->> 'txid')::bigint < pg_snapshot_xmax(pg_current_snapshot())::text::bigint
                           THEN coalesce(pg_catalog.txid_status((event_payload ->> 'txid')::bigint), 'committed') END = 'committed'
                  -- ... and the very transaction that inserted the row (claimed txid bound to the row's xmin)
                  AND CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                           THEN (event_payload ->> 'txid')::bigint % 4294967296 = xmin::text::bigint END;
  IF n_restored > 1 OR n_confirmed > 1 THEN
    RAISE EXCEPTION 'FIX06: duplicate lifecycle markers for apply %; refusing (human decision needed)', latest USING ERRCODE = 'SAM02';
  END IF;
  v_restored := n_restored = 1;
  v_confirmed := n_confirmed = 1;
  -- END APPLY EVENT LOAD
  IF v_restored THEN
    RAISE EXCEPTION 'FIX06: that apply was already rolled back; nothing to confirm' USING ERRCODE = 'SAM02';
  END IF;
  IF v_confirmed THEN
    RAISE EXCEPTION 'FIX06: that apply is already confirmed (no replay)' USING ERRCODE = 'SAM02';
  END IF;
  -- The apply must have COMMITTED in an earlier transaction: otherwise its REVOKE is not yet in force.
  IF apply_tx = pg_catalog.txid_current() OR pg_catalog.txid_status(apply_tx) IS DISTINCT FROM 'committed' THEN
    RAISE EXCEPTION 'FIX06: the apply has not committed in an earlier transaction; run the confirmation in a new transaction after it'
      USING ERRCODE = 'SAM02';
  END IF;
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
    IF e -> 'public_execute' = 'true'::jsonb THEN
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
  -- BEGIN DEPENDENCY SCAN (identical in apply, confirm and verify; fills reasons)
  -- Built-in functions are pinned, so pg_depend records nothing about their callers. Exact OID references:
  -- (1) every parsed expression tree (pg_node_tree) for :funcid/:opfuncid/:aggfnoid/:winfnoid/:hashfuncid/:negfuncid;
  -- (2) every pg_catalog column of type regproc, plus the oid-typed function references; (3) pg_aggregate support
  -- functions. Unparsed routine bodies (plpgsql, non-atomic SQL) are matched textually as a superset: any mention of
  -- a write function name, case-insensitive and without word boundaries (quoted names and comments included).
  cand_oids := ARRAY(SELECT to_regprocedure(cj)::oid FROM jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb) cj);
  reasons := ARRAY(
    WITH trees AS (
      SELECT 'pg_proc.proargdefaults ' || p.oid::regprocedure::text AS obj, p.proargdefaults::text AS t FROM pg_proc p WHERE p.proargdefaults IS NOT NULL
      UNION ALL SELECT 'pg_proc.prosqlbody ' || p.oid::regprocedure::text, p.prosqlbody::text FROM pg_proc p WHERE p.prosqlbody IS NOT NULL
      UNION ALL SELECT 'pg_type.typdefaultbin ' || t.oid::regtype::text, t.typdefaultbin::text FROM pg_type t WHERE t.typdefaultbin IS NOT NULL
      UNION ALL SELECT 'pg_class.relpartbound ' || pc.oid::regclass::text, pc.relpartbound::text FROM pg_class pc WHERE pc.relpartbound IS NOT NULL
      UNION ALL SELECT 'pg_attrdef ' || d.adrelid::regclass::text, d.adbin::text FROM pg_attrdef d
      UNION ALL SELECT 'pg_constraint ' || kc.conname, kc.conbin::text FROM pg_constraint kc WHERE kc.conbin IS NOT NULL
      UNION ALL SELECT 'pg_index ' || i.indexrelid::regclass::text, coalesce(i.indexprs::text, '') || coalesce(i.indpred::text, '')
                  FROM pg_index i WHERE i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
      UNION ALL SELECT 'pg_statistic_ext ' || s.stxname, s.stxexprs::text FROM pg_statistic_ext s WHERE s.stxexprs IS NOT NULL
      UNION ALL SELECT 'pg_rewrite ' || r.rulename || ' on ' || r.ev_class::regclass::text, coalesce(r.ev_qual::text, '') || coalesce(r.ev_action::text, '')
                  FROM pg_rewrite r
      UNION ALL SELECT 'pg_trigger ' || g.tgname, g.tgqual::text FROM pg_trigger g WHERE g.tgqual IS NOT NULL
      UNION ALL SELECT 'pg_policy ' || po.polname, coalesce(po.polqual::text, '') || coalesce(po.polwithcheck::text, '') FROM pg_policy po
      UNION ALL SELECT 'pg_partitioned_table ' || pt.partrelid::regclass::text, pt.partexprs::text FROM pg_partitioned_table pt WHERE pt.partexprs IS NOT NULL
      UNION ALL SELECT 'pg_publication_rel ' || pr.prrelid::regclass::text, pr.prqual::text FROM pg_publication_rel pr WHERE pr.prqual IS NOT NULL)
    SELECT DISTINCT 'stored expression calls a write function: ' || trees.obj FROM trees, unnest(cand_oids) f
     WHERE trees.t ~ ('(:funcid|:opfuncid|:aggfnoid|:winfnoid|:hashfuncid|:negfuncid) ' || f::text || '([^0-9]|$)')
    UNION ALL
    SELECT 'routine body mentions a write function: ' || p.oid::regprocedure::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.oid >= 16384 AND p.prosqlbody IS NULL   -- every non-bootstrap routine, whatever its schema
       AND p.prosrc ~* '(lo_creat|lo_create|lo_from_bytea|lowrite|lo_put|lo_truncate|lo_truncate64|lo_unlink|lo_import)'
    UNION ALL
    SELECT 'aggregate uses a write function: ' || a.aggfnoid::regprocedure::text FROM pg_aggregate a
     WHERE ARRAY[a.aggtransfn, a.aggfinalfn, a.aggcombinefn, a.aggserialfn, a.aggdeserialfn, a.aggmtransfn, a.aggminvtransfn,
                 a.aggmfinalfn]::oid[] && cand_oids
    UNION ALL
    SELECT 'catalog reference to a write function: pg_cast ' || x.oid FROM pg_cast x WHERE x.castfunc = ANY (cand_oids)
    UNION ALL SELECT 'catalog reference to a write function: pg_trigger ' || x.tgname FROM pg_trigger x WHERE x.tgfoid = ANY (cand_oids)
    UNION ALL SELECT 'catalog reference to a write function: pg_event_trigger ' || x.evtname FROM pg_event_trigger x WHERE x.evtfoid = ANY (cand_oids)
    UNION ALL SELECT 'catalog reference to a write function: pg_language ' || x.lanname FROM pg_language x
               WHERE ARRAY[x.lanplcallfoid, x.laninline, x.lanvalidator]::oid[] && cand_oids
    UNION ALL SELECT 'catalog reference to a write function: pg_foreign_data_wrapper ' || x.fdwname FROM pg_foreign_data_wrapper x
               WHERE ARRAY[x.fdwhandler, x.fdwvalidator]::oid[] && cand_oids);
  FOR rp IN SELECT pc.relname, a.attname FROM pg_attribute a JOIN pg_class pc ON pc.oid = a.attrelid
             WHERE pc.relnamespace = 'pg_catalog'::regnamespace AND pc.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
               AND a.atttypid = 'regproc'::regtype ORDER BY 1, 2 LOOP
    EXECUTE format('SELECT count(*) FROM pg_catalog.%I WHERE %I::oid = ANY ($1)', rp.relname, rp.attname) INTO nref USING cand_oids;
    IF nref > 0 THEN
      reasons := reasons || ('catalog reference to a write function: ' || rp.relname || '.' || rp.attname || ' (' || nref || ')');
    END IF;
  END LOOP;
  -- Unscannable or wrapping code, and prepared transactions (which outlive pg_stat_activity), are refusal reasons too.
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'lo')
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE p.proname = 'lo_manage' AND p.oid >= 16384) THEN
    reasons := reasons || 'the lo extension (lo_manage) is present'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE p.oid >= 16384
                AND p.prokind <> 'a'   -- aggregates are internal stubs; their support functions are checked via pg_aggregate
                AND p.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('c', 'internal'))) THEN
    reasons := reasons || 'non-system C/internal routines exist and cannot be scanned for large-object writes'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
              WHERE p.prosecdef AND r.rolsuper AND p.oid >= 16384) THEN
    reasons := reasons || 'superuser-owned SECURITY DEFINER routines exist (possible write wrappers)'::text;
  END IF;
  -- U& identifiers/strings are decoded at parse time, so an unparsed body using them cannot be matched textually.
  reasons := reasons || ARRAY(
    SELECT 'routine body uses Unicode escapes (U&) and cannot be scanned: ' || p.oid::regprocedure::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.oid >= 16384 AND p.prosqlbody IS NULL AND p.prosrc ~* 'u&');
  IF current_setting('max_prepared_transactions')::int > 0 OR EXISTS (SELECT 1 FROM pg_prepared_xacts) THEN
    reasons := reasons || 'prepared transactions are enabled or exist (max_prepared_transactions must be 0)'::text;
  END IF;
  -- END DEPENDENCY SCAN
  SELECT coalesce(jsonb_agg(jsonb_build_object('oid', m.oid, 'owner', pg_get_userbyid(m.lomowner)) ORDER BY m.oid), '[]'::jsonb)
    INTO lo FROM (SELECT * FROM pg_largeobject_metadata ORDER BY oid LIMIT 100) m;
  lo_n := (SELECT count(*) FROM pg_largeobject_metadata);
  IF lo_n > 0 THEN
    reasons := reasons || ('large objects exist after the apply: ' || lo_n);
  END IF;
  outcome := CASE WHEN cardinality(reasons) = 0 THEN 'confirmed' ELSE 'restored' END;
  -- BEGIN AUDIT PATH PIN (identical in apply, confirm and rollback)
  -- oms_private.append_audit, its callees, the trigger set and the definition of oms.audit_event execute inside this
  -- sam_admin session. Refuse unless they are exactly the reviewed ones (sha256 over their definitions; the catalogs
  -- are SHARE-locked until commit, so they cannot change between this check and the call).
  IF encode(sha256(convert_to((jsonb_build_object(
      'functions', (SELECT jsonb_agg(jsonb_build_object(
           'fn', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           'owner', pg_get_userbyid(p.proowner), 'secdef', p.prosecdef, 'config', p.proconfig, 'lang', l.lanname,
           'def', encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex')) ORDER BY n.nspname, p.proname)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
        WHERE (n.nspname, p.proname) IN (('oms_private', 'append_audit'), ('oms_private', 'check_text'),
                                         ('oms_private', 'assert_redacted_json'), ('oms', 'reject_immutable_mutation'))),
      'triggers', (SELECT jsonb_agg(jsonb_build_object(
           'name', CASE WHEN t.tgisinternal THEN NULL ELSE t.tgname END, 'internal', t.tgisinternal,
           'fn', tn.nspname || '.' || tp.proname, 'type', t.tgtype, 'enabled', t.tgenabled::text,
           'constrrel', CASE WHEN t.tgconstrrelid = 0 THEN NULL ELSE t.tgconstrrelid::regclass::text END,
           'def', CASE WHEN t.tgisinternal THEN NULL ELSE pg_get_triggerdef(t.oid) END)
           ORDER BY t.tgisinternal, tn.nspname, tp.proname, t.tgtype)
         FROM pg_trigger t JOIN pg_proc tp ON tp.oid = t.tgfoid JOIN pg_namespace tn ON tn.oid = tp.pronamespace
        WHERE t.tgrelid = 'oms.audit_event'::regclass),
      'table', (SELECT jsonb_build_object(
           'owner', pg_get_userbyid(c.relowner), 'rls', c.relrowsecurity, 'force_rls', c.relforcerowsecurity, 'kind', c.relkind::text,
           'access_method', (SELECT am.amname FROM pg_am am WHERE am.oid = c.relam),   -- the INSERT dispatches through it
           'rules', (SELECT count(*) FROM pg_rewrite r WHERE r.ev_class = c.oid),
           'defaults', (SELECT jsonb_agg(a.attname || '=' || pg_get_expr(d.adbin, d.adrelid) ORDER BY a.attnum)
                          FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = c.oid),
           'columns', (SELECT jsonb_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || ty.typtype::text
                                        || ':notnull=' || a.attnotnull::text ORDER BY a.attnum)
                         FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid
                        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
           'constraints', (SELECT jsonb_agg(k.conname || ':' || k.contype::text || ':' || pg_get_constraintdef(k.oid) ORDER BY k.conname)
                             FROM pg_constraint k WHERE k.conrelid = c.oid),
           -- index expressions and predicates are evaluated by the helper's INSERT
           'indexes', (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY pg_get_indexdef(i.indexrelid))
                         FROM pg_index i WHERE i.indrelid = c.oid))
         FROM pg_class c WHERE c.oid = 'oms.audit_event'::regclass)))::text, 'UTF8')), 'hex') IS DISTINCT FROM 'e5be01c899c1b615115fbff8d0e8447dacfe01220cba5a04abbcef48d6ab3033' THEN
    RAISE EXCEPTION 'FIX06: the audit code path (oms_private.append_audit, its callees, oms.audit_event triggers or definition) differs from the pinned one; refusing'
      USING ERRCODE = 'SAM02';
  END IF;
  -- END AUDIT PATH PIN
  -- Audit (pinned helper, owner role). The payload is bounded; if the helper rejects it (SAM03), a minimal payload is
  -- recorded, so a safe rollback is never blocked by its own diagnostics. Other errors (e.g. lock timeout) abort.
  etype := CASE outcome WHEN 'confirmed' THEN 'large_object_write.public_confirmed' ELSE 'large_object_write.public_restored' END;
  why := CASE outcome WHEN 'confirmed' THEN 'FIX-06 confirmation: no large object and no stored caller after the apply'
              ELSE 'FIX-06 confirmation failed: PUBLIC EXECUTE restored (safe rollback)' END;
  p_min := jsonb_build_object('database', current_database(), 'executed_by', session_user, 'txid', pg_catalog.txid_current()::text,
             'outcome', outcome, CASE outcome WHEN 'confirmed' THEN 'confirms_event' ELSE 'restores_event' END, latest::text,
             'restored', CASE outcome WHEN 'confirmed' THEN NULL ELSE v_restore END,
             'pre', CASE outcome WHEN 'confirmed' THEN NULL ELSE ev -> 'pre' END,   -- pre-state ACLs being restored
             'reason_count', cardinality(reasons), 'large_object_count', lo_n,
             'waited_ms', coalesce(current_setting('sam.fix06_waited_ms', true), '0')::bigint);
  p_full := p_min || jsonb_build_object(
    'reasons', (SELECT coalesce(jsonb_agg(left(r, 160) ORDER BY ord), '[]'::jsonb) FROM unnest(reasons) WITH ORDINALITY t(r, ord) WHERE ord <= 10),
    'large_objects', (SELECT coalesce(jsonb_agg(x ORDER BY ord), '[]'::jsonb) FROM jsonb_array_elements(lo) WITH ORDINALITY t(x, ord) WHERE ord <= 10));
  -- Pre-check the payload with the pinned redaction/size check in a subtransaction that inserts nothing, then insert
  -- once in the main transaction, so the marker's txid is the xmin of its own row (the binding the checks rely on).
  BEGIN
    PERFORM oms_private.assert_redacted_json('audit payload', p_full, 8192, 'object');
    p_use := p_full;
  EXCEPTION WHEN SQLSTATE 'SAM03' THEN   -- audit-helper rejections only; lock timeouts and other errors abort
    p_use := p_min || jsonb_build_object('diagnostics', 'truncated: full payload rejected by the audit helper');
  END;
  PERFORM oms_private.append_audit(pg_catalog.clock_timestamp(), v_actor, etype, 'database_acl', NULL, why, 'fix06_confirm.sql', NULL,
    v_evidence, p_use);
  -- BEGIN AFTER AUDIT CALL (identical in apply, confirm and rollback)
  EXECUTE 'RESET ROLE';
  EXECUTE 'SET LOCAL search_path TO pg_catalog, pg_temp';
  IF session_user <> 'sam_admin' OR current_user <> 'sam_admin' THEN
    RAISE EXCEPTION 'FIX06: identity changed during the audit call; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- END AFTER AUDIT CALL
  IF outcome = 'restored' THEN
  -- Restore: only the locally computed, validated set (8 write functions at most, never lo_import/lo_export).
  FOR c IN SELECT jsonb_array_elements_text(v_restore) LOOP
    IF NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? c THEN
      RAISE EXCEPTION 'FIX06: % is not a restorable write function', c USING ERRCODE = 'SAM02';
    END IF;
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', to_regprocedure(c)::oid::regprocedure);
  END LOOP;
  FOR e IN SELECT jsonb_array_elements(ev -> 'pre') LOOP
    o := to_regprocedure(e ->> 'function');
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
      INTO cur FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    IF cur IS DISTINCT FROM (CASE WHEN v_restore ? (e ->> 'function') THEN '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb ELSE e -> 'acl' END) THEN
      RAISE EXCEPTION 'FIX06: ACL of % not restored to its recorded pre-state (got %)', e ->> 'function', cur USING ERRCODE = 'SAM02';
    END IF;
  END LOOP;
  IF has_function_privilege('public', 'pg_catalog.lo_import(text)'::regprocedure, 'EXECUTE')
     OR has_function_privilege('public', 'pg_catalog.lo_import(text,oid)'::regprocedure, 'EXECUTE')
     OR has_function_privilege('public', 'pg_catalog.lo_export(oid,text)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'FIX06: a server-side file function is executable by PUBLIC after the restore; refusing' USING ERRCODE = 'SAM02';
  END IF;
  ELSIF EXISTS (SELECT 1 FROM pg_roles r, jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb) f
                 WHERE NOT r.rolsuper AND has_function_privilege(r.oid, to_regprocedure(f), 'EXECUTE')) THEN
    RAISE EXCEPTION 'FIX06: a non-superuser role can execute a large-object write function' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE object_type = 'database_acl'
                   AND event_type IN ('large_object_write.public_confirmed', 'large_object_write.public_restored')
                   AND event_payload ->> 'txid' = pg_catalog.txid_current()::text
                   AND evidence_ref = v_evidence AND actor_id = v_actor) THEN
    RAISE EXCEPTION 'FIX06: confirmation audit event missing' USING ERRCODE = 'SAM02';
  END IF;
  -- The output line is set last, after the audit call, from local values.
  PERFORM set_config('sam.fix06_out', 'FIX06 CONFIRM: ' || outcome
    || CASE WHEN outcome = 'restored' THEN ' (' || array_to_string(reasons, '; ') || ')' ELSE '' END, true);
END
$decide$;

SELECT current_setting('sam.fix06_out');
