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
       pg_catalog.set_config('sam.fix06_wait', :'confirm_wait_seconds', true),
       pg_catalog.set_config('sam.fix06_write', '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]', true),
       pg_catalog.set_config('sam.fix06_default_acl', '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]', true),
       pg_catalog.set_config('sam.fix06_candidates',
         '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]',
         true);

DO $wait$
DECLARE latest uuid; ev jsonb; k bigint; cand jsonb; deadline timestamptz; t0 timestamptz;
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
    RAISE EXCEPTION 'FIX06: evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active' FOR SHARE) THEN
    RAISE EXCEPTION 'FIX06: actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_wait') !~ '^[0-9]{1,3}$' OR current_setting('sam.fix06_wait')::int NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'FIX06: confirm_wait_seconds must be 1..600' USING ERRCODE = 'SAM02';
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
  IF latest IS NULL OR current_setting('sam.fix06_expected_event') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR current_setting('sam.fix06_expected_event')::uuid <> latest THEN
    RAISE EXCEPTION 'FIX06: expected_apply_event_id is not the latest FIX-06 apply (%)', latest USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_restored'
               AND object_type = 'database_acl' AND event_payload ->> 'restores_event' = latest::text
               AND event_payload ->> 'database' = current_database() AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
               AND event_payload ->> 'session_user' = 'sam_admin'
               AND policy_ref IN ('fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql')) THEN
    RAISE EXCEPTION 'FIX06: that apply was already rolled back; nothing to confirm' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_confirmed'
               AND object_type = 'database_acl' AND event_payload ->> 'confirms_event' = latest::text
               AND event_payload ->> 'database' = current_database() AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
               AND event_payload ->> 'session_user' = 'sam_admin' AND policy_ref = 'fix06_confirm.sql') THEN
    RAISE EXCEPTION 'FIX06: that apply is already confirmed (no replay)' USING ERRCODE = 'SAM02';
  END IF;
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
  -- The apply must have COMMITTED in an earlier transaction: otherwise its REVOKE is not yet in force and nothing
  -- after this point would cover statements that pass the old EXECUTE check before that commit.
  IF (ev ->> 'txid')::bigint = pg_catalog.txid_current()
     OR pg_catalog.txid_status((ev ->> 'txid')::bigint) IS DISTINCT FROM 'committed' THEN
    RAISE EXCEPTION 'FIX06: the apply has not committed in an earlier transaction; run the confirmation in a new transaction after it'
      USING ERRCODE = 'SAM02';
  END IF;
  PERFORM set_config('sam.fix06_event', latest::text, true);
  -- Wait for every other transaction of this database that is open now (all of them started before this
  -- confirmation, hence possibly before the apply committed). Identity = pid + backend_start + xact_start.
  t0 := clock_timestamp();
  deadline := t0 + make_interval(secs => current_setting('sam.fix06_wait')::int);
  CREATE TEMP TABLE fix06_older ON COMMIT DROP AS
    SELECT a.pid, a.backend_start, a.xact_start FROM pg_stat_activity a
     WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND a.xact_start IS NOT NULL;
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN NOT EXISTS (SELECT 1 FROM fix06_older o JOIN pg_stat_activity a
                            ON a.pid = o.pid AND a.backend_start = o.backend_start AND a.xact_start = o.xact_start);
    IF clock_timestamp() > deadline THEN
      RAISE EXCEPTION 'FIX06: % transaction(s) older than the confirmation still open after % s; nothing changed, re-run the confirmation',
        (SELECT count(*) FROM fix06_older o JOIN pg_stat_activity a
            ON a.pid = o.pid AND a.backend_start = o.backend_start AND a.xact_start = o.xact_start),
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
  ev jsonb; e jsonb; o oid; cur jsonb; expected jsonb;
  cand_oids oid[]; reasons text[]; rp record; nref bigint; lo jsonb;
BEGIN
  SELECT event_payload INTO ev FROM oms.audit_event WHERE id = current_setting('sam.fix06_event')::uuid;
  -- The ACLs must still be exactly the post-apply state; otherwise nothing can be decided safely.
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
      RAISE EXCEPTION 'FIX06: ACL drift on % since the apply (got %, expected %); nothing changed', e ->> 'function', cur, expected
        USING ERRCODE = 'SAM02';
    END IF;
  END LOOP;
  -- BEGIN DEPENDENCY SCAN (identical in apply, confirm and verify; fills reasons)
  -- Built-in functions are pinned, so pg_depend records nothing about their callers. Exact OID references:
  -- (1) every parsed expression tree (pg_node_tree) for :funcid/:opfuncid/:aggfnoid/:winfnoid/:hashfuncid/:negfuncid;
  -- (2) every pg_catalog column of type regproc, plus the oid-typed function references; (3) pg_aggregate support
  -- functions. Unparsed routine bodies (plpgsql, non-atomic SQL) are matched textually as a superset: any mention of
  -- a write function name, case-insensitive and without word boundaries (quoted names and comments included).
  cand_oids := ARRAY(SELECT to_regprocedure(cj)::oid FROM jsonb_array_elements_text(current_setting('sam.fix06_candidates')::jsonb) cj);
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
  PERFORM set_config('sam.fix06_lo_n', (SELECT count(*) FROM pg_largeobject_metadata)::text, true);   -- full count
  IF jsonb_array_length(lo) > 0 THEN
    reasons := reasons || ('large objects exist after the apply: ' || (SELECT count(*) FROM pg_largeobject_metadata));
  END IF;
  PERFORM set_config('sam.fix06_outcome', CASE WHEN cardinality(reasons) = 0 THEN 'confirmed' ELSE 'restored' END, true);
  PERFORM set_config('sam.fix06_reasons', to_jsonb(reasons)::text, true);
  PERFORM set_config('sam.fix06_lo', lo::text, true);
END
$decide$;

-- Audit (owner session). The payload is bounded (at most 10 reasons of 160 characters and 10 large objects, plus
-- counts); if the helper still rejects it (8 KiB limit, redaction checks), a minimal payload is recorded instead, so
-- a safe rollback is never blocked by its own diagnostics.
DO $audit$
DECLARE p_min jsonb; p_full jsonb; etype text; why text;
BEGIN
  etype := CASE current_setting('sam.fix06_outcome') WHEN 'confirmed' THEN 'large_object_write.public_confirmed'
                ELSE 'large_object_write.public_restored' END;
  why := CASE current_setting('sam.fix06_outcome') WHEN 'confirmed'
              THEN 'FIX-06 confirmation: no large object and no stored caller after the apply'
              ELSE 'FIX-06 confirmation failed: PUBLIC EXECUTE restored (safe rollback)' END;
  p_min := jsonb_build_object(
    'database', current_database(),
    'executed_by', session_user,
    'txid', pg_catalog.txid_current()::text,
    'outcome', current_setting('sam.fix06_outcome'),
    CASE current_setting('sam.fix06_outcome') WHEN 'confirmed' THEN 'confirms_event' ELSE 'restores_event' END,
      current_setting('sam.fix06_event'),
    'restored', CASE current_setting('sam.fix06_outcome') WHEN 'confirmed' THEN NULL
                  ELSE (SELECT event_payload -> 'revoked' FROM oms.audit_event WHERE id = current_setting('sam.fix06_event')::uuid) END,
    'reason_count', jsonb_array_length(current_setting('sam.fix06_reasons')::jsonb),
    'large_object_count', current_setting('sam.fix06_lo_n')::bigint,
    'waited_ms', current_setting('sam.fix06_waited_ms')::bigint);
  p_full := p_min || jsonb_build_object(
    'reasons', (SELECT coalesce(jsonb_agg(left(r, 160) ORDER BY ord), '[]'::jsonb)
                  FROM jsonb_array_elements_text(current_setting('sam.fix06_reasons')::jsonb) WITH ORDINALITY t(r, ord) WHERE ord <= 10),
    'large_objects', (SELECT coalesce(jsonb_agg(x ORDER BY ord), '[]'::jsonb)
                        FROM jsonb_array_elements(current_setting('sam.fix06_lo')::jsonb) WITH ORDINALITY t(x, ord) WHERE ord <= 10));
  BEGIN
    EXECUTE 'SET LOCAL ROLE sam_oms_owner';
    PERFORM oms_private.append_audit(pg_catalog.clock_timestamp(), current_setting('sam.fix06_actor')::uuid, etype, 'database_acl',
      NULL, why, 'fix06_confirm.sql', NULL, current_setting('sam.fix06_evidence_ref'), p_full);
    EXECUTE 'RESET ROLE';
  EXCEPTION WHEN SQLSTATE 'SAM03' THEN   -- audit-helper rejections only; lock timeouts and other errors abort
    EXECUTE 'SET LOCAL ROLE sam_oms_owner';
    PERFORM oms_private.append_audit(pg_catalog.clock_timestamp(), current_setting('sam.fix06_actor')::uuid, etype, 'database_acl',
      NULL, why, 'fix06_confirm.sql', NULL, current_setting('sam.fix06_evidence_ref'),
      p_min || jsonb_build_object('diagnostics', 'truncated: full payload rejected by the audit helper'));
    EXECUTE 'RESET ROLE';
  END;
END
$audit$;

DO $restore$
DECLARE c text;
BEGIN
  IF current_setting('sam.fix06_outcome') = 'restored' THEN
    FOR c IN SELECT x ->> 'function' FROM oms.audit_event, jsonb_array_elements(event_payload -> 'pre') x
              WHERE id = current_setting('sam.fix06_event')::uuid AND (x ->> 'public_execute')::boolean
                AND current_setting('sam.fix06_write')::jsonb ? (x ->> 'function')   -- never lo_import/lo_export
                AND x -> 'acl' = current_setting('sam.fix06_default_acl')::jsonb LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', to_regprocedure(c)::oid::regprocedure);
    END LOOP;
  END IF;
END
$restore$;

DO $post$
DECLARE e jsonb; o oid; cur jsonb;
BEGIN
  IF current_setting('sam.fix06_outcome') = 'restored' THEN
    FOR e IN SELECT jsonb_array_elements(event_payload -> 'pre') FROM oms.audit_event
              WHERE id = current_setting('sam.fix06_event')::uuid LOOP
      o := to_regprocedure(e ->> 'function');
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
               'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
               ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
        INTO cur FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
      IF cur IS DISTINCT FROM e -> 'acl' THEN
        RAISE EXCEPTION 'FIX06: ACL of % not restored to its recorded pre-state', e ->> 'function' USING ERRCODE = 'SAM02';
      END IF;
    END LOOP;
  ELSIF EXISTS (SELECT 1 FROM pg_roles r, jsonb_array_elements_text(current_setting('sam.fix06_candidates')::jsonb) f
                 WHERE NOT r.rolsuper AND has_function_privilege(r.oid, to_regprocedure(f), 'EXECUTE')) THEN
    RAISE EXCEPTION 'FIX06: a non-superuser role can execute a large-object write function' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE object_type = 'database_acl'
                   AND event_type IN ('large_object_write.public_confirmed', 'large_object_write.public_restored')
                   AND event_payload ->> 'txid' = pg_catalog.txid_current()::text
                   AND evidence_ref = current_setting('sam.fix06_evidence_ref')
                   AND actor_id = current_setting('sam.fix06_actor')::uuid) THEN
    RAISE EXCEPTION 'FIX06: confirmation audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;

SELECT 'FIX06 CONFIRM: ' || current_setting('sam.fix06_outcome')
       || CASE WHEN current_setting('sam.fix06_outcome') = 'restored'
               THEN ' (' || (SELECT string_agg(r, '; ') FROM jsonb_array_elements_text(current_setting('sam.fix06_reasons')::jsonb) r) || ')'
               ELSE '' END;
