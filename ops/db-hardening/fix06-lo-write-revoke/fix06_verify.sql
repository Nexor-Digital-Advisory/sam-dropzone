-- FIX-06 read-only status. Run as sam_verify (or any reader of pg_catalog and oms.audit_event); it needs no psql
-- variables and opens/rolls back its own read-only transaction:
--   psql -X -qAt -v ON_ERROR_STOP=1 -U sam_verify -d sam_operational -f fix06_verify.sql
-- Prints one JSON object with a status and the failed conditions:
--   applied             : database sam_operational, all 10 candidates resolved, none executable by PUBLIC or by any
--                         non-superuser role, no large object, the dependency scan (same as apply/confirm) clean, the
--                         latest FIX-06 apply (by txid, provenance-checked, unambiguous) not restored, its ACLs exactly
--                         as recorded post-apply (no drift), and confirmed by fix06_confirm.sql;
--   pending_confirmation: the latest apply (valid payload, no ACL drift) is not restored and not yet confirmed, whatever
--                         the scan or large objects show: run fix06_confirm.sql, which confirms or safely restores;
--   not_applied         : the 8 write functions are PUBLIC-executable and no unrestored FIX-06 apply is recorded;
--   inconsistent        : anything else (see 'failed').
-- FIX-06 events count only when written through the audit helper by a sam_admin session from the FIX-06 scripts
-- (payload session_user is set by the helper itself; policy_ref names the script).
-- One REPEATABLE READ snapshot for the scan and the status (no stale scan against a newer catalog).
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;
SET LOCAL search_path TO pg_catalog, pg_temp;
DO $scan$
DECLARE cand_oids oid[]; reasons text[]; rp record; nref bigint;
BEGIN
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
  PERFORM set_config('sam.fix06_reasons', to_jsonb(reasons)::text, true);
END
$scan$;
WITH cand AS (
  SELECT c, ord, to_regprocedure(c) AS f
    FROM jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb) WITH ORDINALITY t(c, ord)),
reach AS (
  SELECT r.rolname, cand.c FROM pg_roles r, cand
   WHERE NOT r.rolsuper AND cand.f IS NOT NULL AND has_function_privilege(r.oid, cand.f, 'EXECUTE')),
ev AS (
  SELECT id, event_type, occurred_at, evidence_ref, policy_ref, event_payload,
         CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$' THEN (event_payload ->> 'txid')::bigint END AS tx,
         -- a lifecycle marker's own transaction must be real and committed (not in the future, not aborted)
         CASE WHEN event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
                   AND (event_payload ->> 'txid')::bigint < pg_snapshot_xmax(pg_current_snapshot())::text::bigint
              THEN coalesce(pg_catalog.txid_status((event_payload ->> 'txid')::bigint), 'committed') = 'committed'
                   -- the claimed txid is the transaction that inserted the row (bound to the row's xmin)
                   AND (event_payload ->> 'txid')::bigint % 4294967296 = xmin::text::bigint
              ELSE false END AS marker_tx_ok
    FROM oms.audit_event
   WHERE object_type = 'database_acl' AND event_payload ->> 'database' = current_database()
     AND event_payload ->> 'session_user' = 'sam_admin' AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'
     AND ((event_type = 'large_object_write.public_revoked' AND policy_ref = 'fix06_revoke_public_lo_write.sql')
       OR (event_type = 'large_object_write.public_restored'
           AND policy_ref IN ('fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql'))
       OR (event_type = 'large_object_write.public_confirmed' AND policy_ref = 'fix06_confirm.sql'))),
applies AS (SELECT * FROM ev WHERE event_type = 'large_object_write.public_revoked' AND tx IS NOT NULL),
last_apply AS (SELECT * FROM applies ORDER BY tx DESC LIMIT 1),
pre_arr AS (SELECT CASE WHEN jsonb_typeof(la.event_payload -> 'pre') = 'array' THEN la.event_payload -> 'pre' ELSE '[]'::jsonb END AS pre,
                   CASE WHEN jsonb_typeof(la.event_payload -> 'revoked') = 'array' THEN la.event_payload -> 'revoked' ELSE '[]'::jsonb END AS revoked,
                   la.event_payload AS p
              FROM last_apply la),
payload_ok AS (
  -- Same contract as confirm/rollback: fixed candidate list, revoked = PUBLIC-executable entries, only write
  -- functions, each from exactly the default ACL; malformed values yield false, never an error.
  SELECT coalesce((SELECT
      pa.p -> 'candidates' = '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb
      AND jsonb_typeof(pa.p -> 'pre') = 'array' AND jsonb_typeof(pa.p -> 'revoked') = 'array'
      AND (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY o), '[]'::jsonb) FROM jsonb_array_elements(pa.pre) WITH ORDINALITY q(x, o))
            = '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pa.pre) x
                        WHERE jsonb_typeof(x) IS DISTINCT FROM 'object' OR jsonb_typeof(x -> 'public_execute') IS DISTINCT FROM 'boolean')
      AND (SELECT coalesce(jsonb_agg(x ->> 'function' ORDER BY o), '[]'::jsonb) FROM jsonb_array_elements(pa.pre) WITH ORDINALITY q(x, o)
            WHERE x -> 'public_execute' = 'true'::jsonb) = pa.revoked
      AND jsonb_array_length(pa.revoked) > 0
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(pa.revoked) f WHERE NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? f)
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pa.pre) x WHERE x -> 'public_execute' = 'true'::jsonb
                        AND x -> 'acl' IS DISTINCT FROM '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb)
      AND pa.p ->> 'executed_by' = 'sam_admin'
    FROM pre_arr pa), false) AS ok),
drift AS (
  SELECT count(*) AS n FROM pre_arr pa, jsonb_array_elements(pa.pre) e
   WHERE (SELECT ok FROM payload_ok)
     AND (SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
                 'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
                 ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
            FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           WHERE p.oid = to_regprocedure(e ->> 'function'))
         IS DISTINCT FROM
         CASE WHEN e -> 'public_execute' = 'true'::jsonb
              THEN (SELECT coalesce(jsonb_agg(x ORDER BY o), '[]'::jsonb)
                      FROM jsonb_array_elements(e -> 'acl') WITH ORDINALITY q(x, o) WHERE x ->> 'grantee' <> 'PUBLIC')
              ELSE e -> 'acl' END),
facts AS (
  SELECT current_database() = 'sam_operational' AS db_ok,
         (SELECT count(*) FROM cand WHERE f IS NULL) = 0 AS inventory_complete,
         (SELECT count(*) FROM cand WHERE f IS NOT NULL AND has_function_privilege('public', f, 'EXECUTE')) AS public_n,
         (SELECT count(*) FROM cand WHERE ord <= 8 AND f IS NOT NULL AND has_function_privilege('public', f, 'EXECUTE')) AS public_write_n,
         (SELECT count(*) FROM reach) AS reach_n,
         (SELECT count(*) FROM pg_largeobject_metadata) AS lo_n,
         jsonb_array_length(current_setting('sam.fix06_reasons')::jsonb) AS scan_n,
         (SELECT count(*) FROM applies WHERE tx = (SELECT tx FROM last_apply)) > 1 AS ambiguous,
         (SELECT n FROM drift) AS drift_n,
         -- drift signal: lo_export (server-side file write) must never be executable by PUBLIC
         has_function_privilege('public', 'pg_catalog.lo_export(oid,text)'::regprocedure, 'EXECUTE') AS lo_export_public,
         -- more than one valid marker of a kind for the latest apply is ambiguous (confirm and rollback refuse it)
         (SELECT count(*) FROM ev WHERE event_type = 'large_object_write.public_restored' AND marker_tx_ok
             AND event_payload ->> 'restores_event' = (SELECT id::text FROM last_apply) AND tx > (SELECT tx FROM last_apply)) > 1
         OR (SELECT count(*) FROM ev WHERE event_type = 'large_object_write.public_confirmed' AND marker_tx_ok
             AND event_payload ->> 'confirms_event' = (SELECT id::text FROM last_apply) AND tx > (SELECT tx FROM last_apply)) > 1
           AS markers_ambiguous,
         (SELECT ok FROM payload_ok) AS payload_ok,
         EXISTS (SELECT 1 FROM last_apply) AND NOT EXISTS (
           SELECT 1 FROM ev WHERE event_type = 'large_object_write.public_restored'
              AND event_payload ->> 'restores_event' = (SELECT id::text FROM last_apply)
              AND tx > (SELECT tx FROM last_apply) AND marker_tx_ok) AS unrestored_apply,
         EXISTS (SELECT 1 FROM ev WHERE event_type = 'large_object_write.public_confirmed'
                    AND event_payload ->> 'confirms_event' = (SELECT id::text FROM last_apply)
                    AND tx > (SELECT tx FROM last_apply) AND marker_tx_ok) AS confirmed,
         -- The apply's transaction must be committed and verifiable (below the snapshot's xmax), as confirmation requires.
         coalesce((SELECT CASE WHEN la.tx < pg_snapshot_xmax(pg_current_snapshot())::text::bigint
                               THEN pg_catalog.txid_status(la.tx) END = 'committed' FROM last_apply la), false) AS apply_tx_ok)
SELECT jsonb_build_object(
  'database', current_database(),
  'server_version', current_setting('server_version'),
  'status', CASE WHEN markers_ambiguous OR lo_export_public THEN 'inconsistent'
                 WHEN db_ok AND inventory_complete AND public_n = 0 AND reach_n = 0 AND lo_n = 0 AND scan_n = 0 AND NOT ambiguous
                      AND payload_ok AND drift_n = 0 AND unrestored_apply AND confirmed THEN 'applied'
                 -- applied rests on the recorded confirmation (whose own txid was checked); the apply's transaction
                 -- status may be discarded by PostgreSQL over time and is only required while confirmation is pending.
                 -- An unconfirmed apply is pending whatever the scan or large objects show: fix06_confirm.sql decides
                 -- (confirm or safe restore); the conditions are listed in 'failed'.
                 WHEN db_ok AND inventory_complete AND NOT ambiguous AND payload_ok AND drift_n = 0 AND apply_tx_ok
                      AND unrestored_apply AND NOT confirmed THEN 'pending_confirmation'
                 WHEN db_ok AND inventory_complete AND public_write_n = 8 AND NOT unrestored_apply AND NOT ambiguous THEN 'not_applied'
                 ELSE 'inconsistent' END,
  'failed', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (VALUES
               (CASE WHEN NOT db_ok THEN 'database is not sam_operational' END),
               (CASE WHEN NOT inventory_complete THEN 'candidate inventory incomplete' END),
               (CASE WHEN public_n > 0 THEN 'candidates executable by PUBLIC: ' || public_n END),
               (CASE WHEN reach_n > 0 THEN 'role/function pairs executable by non-superusers: ' || reach_n END),
               (CASE WHEN lo_n > 0 THEN 'large objects present: ' || lo_n END),
               (CASE WHEN ambiguous THEN 'ambiguous latest FIX-06 apply (duplicate txid)' END),
               (CASE WHEN unrestored_apply AND NOT payload_ok THEN 'latest apply payload invalid (not the fixed, restorable contract)' END),
               (CASE WHEN unrestored_apply AND NOT confirmed AND NOT apply_tx_ok THEN 'latest apply transaction is not committed or not verifiable (confirmation cannot run; human decision needed)' END),
               (CASE WHEN drift_n > 0 THEN 'ACL drift since the latest apply on ' || drift_n || ' candidate(s)' END),
               (CASE WHEN NOT unrestored_apply THEN 'no unrestored FIX-06 apply recorded' END),
               (CASE WHEN markers_ambiguous THEN 'duplicate lifecycle markers for the latest apply (human decision needed)' END),
               (CASE WHEN lo_export_public THEN 'pg_catalog.lo_export(oid,text) is executable by PUBLIC (drift; human decision needed)' END),
               -- advise the confirmation only when it would run (exactly the pending_confirmation conditions)
               (CASE WHEN db_ok AND inventory_complete AND NOT ambiguous AND NOT markers_ambiguous AND NOT lo_export_public AND payload_ok AND drift_n = 0
                          AND apply_tx_ok AND unrestored_apply AND NOT confirmed
                     THEN 'latest apply not confirmed (run fix06_confirm.sql)'
                     WHEN unrestored_apply AND NOT confirmed
                     THEN 'latest apply not confirmed; the confirmation would refuse (see the other conditions; human decision needed)' END)) v(x)
             WHERE x IS NOT NULL) || current_setting('sam.fix06_reasons')::jsonb,
  'candidates', (SELECT jsonb_agg(jsonb_build_object(
                   'function', c, 'exists', f IS NOT NULL,
                   'proacl', (SELECT proacl::text FROM pg_proc WHERE oid = f),
                   'owner', (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid = f),
                   'public_execute', CASE WHEN f IS NULL THEN NULL ELSE has_function_privilege('public', f, 'EXECUTE') END)
                   ORDER BY ord) FROM cand),
  'non_superuser_roles_with_write_execute', (SELECT count(DISTINCT rolname) FROM reach),
  'non_superuser_role_function_pairs', reach_n,
  'explicit_non_public_grants', (SELECT coalesce(jsonb_agg(DISTINCT pg_get_userbyid(a.grantee)), '[]'::jsonb)
                                   FROM cand JOIN pg_proc p ON p.oid = cand.f, aclexplode(p.proacl) a
                                  WHERE a.grantee <> 0 AND a.grantee <> p.proowner),
  'large_objects', lo_n,
  'lo_export_public', lo_export_public,
  'dependency_scan', current_setting('sam.fix06_reasons')::jsonb,
  'lo_compat_privileges_overrides', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                        'database', coalesce((SELECT datname FROM pg_database WHERE oid = s.setdatabase), '*'),
                                        'role', coalesce(pg_get_userbyid(nullif(s.setrole, 0)), '*'), 'config', s.setconfig)), '[]'::jsonb)
                                       FROM pg_db_role_setting s WHERE array_to_string(s.setconfig, ',') ~* 'lo_compat_privileges'),
  'lo_compat_privileges_server', (SELECT jsonb_build_object('boot_val', boot_val, 'reset_val', reset_val, 'source', source)
                                    FROM pg_settings WHERE name = 'lo_compat_privileges'),
  'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'event_type', event_type, 'txid', event_payload ->> 'txid',
                                'policy_ref', policy_ref, 'occurred_at', occurred_at, 'evidence_ref', evidence_ref,
                                'revoked', event_payload -> 'revoked', 'restores_event', event_payload -> 'restores_event',
                                'confirms_event', event_payload -> 'confirms_event', 'outcome', event_payload -> 'outcome',
                                'reasons', event_payload -> 'reasons') ORDER BY tx NULLS FIRST, occurred_at), '[]'::jsonb) FROM ev))
  FROM facts;
ROLLBACK;
