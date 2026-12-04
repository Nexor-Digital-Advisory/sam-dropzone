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
-- FIX-06f: the restore policy (8 write functions, default ACL) is literal in this script, the apply event is loaded
-- once (row locked) into a local variable, and the audit helper is only called after its code path matched the
-- pinned hash; no session setting is trusted after that call.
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
SELECT pg_catalog.set_config('sam.fix06_expected_event', :'expected_apply_event_id', true),
       pg_catalog.set_config('sam.fix06_evidence_ref', :'rollback_evidence_ref', true),
       pg_catalog.set_config('sam.fix06_actor', :'rollback_actor_principal_id', true);

DO $rollback$
DECLARE
  k bigint; latest uuid; ev jsonb; apply_tx bigint; e jsonb; o oid; cur jsonb; expected jsonb; c text;
  v_expected text; v_evidence text; v_actor uuid; v_restore jsonb; v_restored boolean; v_confirmed boolean; n_restored bigint; n_confirmed bigint;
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
    RAISE EXCEPTION 'FIX06: rollback_evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active' FOR SHARE) THEN
    RAISE EXCEPTION 'FIX06: rollback_actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  v_actor := current_setting('sam.fix06_actor')::uuid;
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
    RAISE EXCEPTION 'FIX06: that apply was already rolled back (no replay)' USING ERRCODE = 'SAM02';
  END IF;
  -- The apply must have committed in an earlier transaction (its txid precedes this rollback's): otherwise the
  -- restore marker would not sort after it.
  IF apply_tx >= pg_catalog.txid_current() OR pg_catalog.txid_status(apply_tx) IS DISTINCT FROM 'committed' THEN
    RAISE EXCEPTION 'FIX06: the apply has not committed in an earlier transaction; nothing to roll back here' USING ERRCODE = 'SAM02';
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
  -- Record the restore first (immutable audit event, pinned helper called as sam_admin, no role switch), then change the ACLs.
  PERFORM oms_private.append_audit(pg_catalog.clock_timestamp(), v_actor, 'large_object_write.public_restored', 'database_acl', NULL,
    'FIX-06 rollback: PUBLIC EXECUTE restored on the large-object write functions revoked by the referenced apply',
    'fix06_revoke_public_lo_write_rollback.sql', NULL, v_evidence,
    pg_catalog.jsonb_build_object('database', current_database(), 'executed_by', session_user,
      'txid', pg_catalog.txid_current()::text, 'restores_event', latest::text, 'restored', v_restore,
      'pre', ev -> 'pre'));   -- the pre-state ACLs being restored
  -- BEGIN AFTER AUDIT CALL (identical in apply, confirm and rollback)
  EXECUTE 'RESET ROLE';
  EXECUTE 'SET LOCAL search_path TO pg_catalog, pg_temp';
  IF session_user <> 'sam_admin' OR current_user <> 'sam_admin' THEN
    RAISE EXCEPTION 'FIX06: identity changed during the audit call; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- END AFTER AUDIT CALL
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
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_restored'
                   AND object_type = 'database_acl' AND event_payload ->> 'txid' = pg_catalog.txid_current()::text
                   AND evidence_ref = v_evidence AND actor_id = v_actor) THEN
    RAISE EXCEPTION 'FIX06: rollback audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$rollback$;
