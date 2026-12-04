-- FIX-06 read-only status (run as sam_verify or any reader of pg_catalog and oms.audit_event):
--   psql -X -qAt -v ON_ERROR_STOP=1 -U sam_verify -d sam_operational -f fix06_verify.sql
-- Prints one JSON object: the real ACL of every candidate, which non-superuser roles can execute a large-object
-- write function, large objects present, lo_compat_privileges per database/role setting, the FIX-06 events and a
-- status with its failed conditions:
--   applied     : database sam_operational, all 10 candidates resolved, none executable by PUBLIC or by any
--                 non-superuser role, no large object, and the latest FIX-06 apply (by txid) has not been restored
--                 and has been confirmed by fix06_confirm.sql;
--   pending_confirmation: the same ACL state, but the latest apply has not been confirmed yet (run fix06_confirm.sql);
--   not_applied : the 8 write functions are PUBLIC-executable and no unrestored FIX-06 apply is recorded;
--   inconsistent: anything else (see 'failed').
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO pg_catalog, pg_temp;
WITH cand AS (
  SELECT c, ord, to_regprocedure(c) AS f
    FROM jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb)
         WITH ORDINALITY t(c, ord)),
reach AS (
  SELECT r.rolname, cand.c FROM pg_roles r, cand
   WHERE NOT r.rolsuper AND cand.f IS NOT NULL AND has_function_privilege(r.oid, cand.f, 'EXECUTE')),
ev AS (
  SELECT id, event_type, occurred_at, evidence_ref, event_payload FROM oms.audit_event
   WHERE object_type = 'database_acl' AND event_payload ->> 'database' = current_database()
     AND event_type IN ('large_object_write.public_revoked', 'large_object_write.public_restored', 'large_object_write.public_confirmed')
     AND event_payload ->> 'txid' ~ '^[0-9]+$'),
last_apply AS (SELECT id FROM ev WHERE event_type = 'large_object_write.public_revoked'
                ORDER BY (event_payload ->> 'txid')::bigint DESC LIMIT 1),
facts AS (
  SELECT current_database() = 'sam_operational' AS db_ok,
         (SELECT count(*) FROM cand WHERE f IS NULL) = 0 AS inventory_complete,
         (SELECT count(*) FROM cand WHERE f IS NOT NULL AND has_function_privilege('public', f, 'EXECUTE')) AS public_n,
         (SELECT count(*) FROM cand WHERE ord <= 8 AND f IS NOT NULL AND has_function_privilege('public', f, 'EXECUTE')) AS public_write_n,
         (SELECT count(*) FROM reach) AS reach_n,
         (SELECT count(*) FROM pg_largeobject_metadata) AS lo_n,
         EXISTS (SELECT 1 FROM last_apply) AND NOT EXISTS (
           SELECT 1 FROM ev WHERE event_type = 'large_object_write.public_restored'
              AND event_payload ->> 'restores_event' = (SELECT id::text FROM last_apply)) AS unrestored_apply,
         EXISTS (SELECT 1 FROM ev WHERE event_type = 'large_object_write.public_confirmed'
                    AND event_payload ->> 'confirms_event' = (SELECT id::text FROM last_apply)) AS confirmed)
SELECT jsonb_build_object(
  'database', current_database(),
  'server_version', current_setting('server_version'),
  'status', CASE WHEN db_ok AND inventory_complete AND public_n = 0 AND reach_n = 0 AND lo_n = 0 AND unrestored_apply AND confirmed THEN 'applied'
                 WHEN db_ok AND inventory_complete AND public_n = 0 AND reach_n = 0 AND unrestored_apply AND NOT confirmed THEN 'pending_confirmation'
                 WHEN db_ok AND inventory_complete AND public_write_n = 8 AND NOT unrestored_apply THEN 'not_applied'
                 ELSE 'inconsistent' END,
  'failed', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (VALUES
               (CASE WHEN NOT db_ok THEN 'database is not sam_operational' END),
               (CASE WHEN NOT inventory_complete THEN 'candidate inventory incomplete' END),
               (CASE WHEN public_n > 0 THEN 'candidates executable by PUBLIC: ' || public_n END),
               (CASE WHEN reach_n > 0 THEN 'role/function pairs executable by non-superusers: ' || reach_n END),
               (CASE WHEN lo_n > 0 THEN 'large objects present: ' || lo_n END),
               (CASE WHEN NOT unrestored_apply THEN 'no unrestored FIX-06 apply recorded' END),
               (CASE WHEN unrestored_apply AND NOT confirmed THEN 'latest apply not confirmed (run fix06_confirm.sql)' END)) v(x) WHERE x IS NOT NULL),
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
  'lo_extension', EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'lo'),
  'lo_compat_privileges_overrides', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                        'database', coalesce((SELECT datname FROM pg_database WHERE oid = s.setdatabase), '*'),
                                        'role', coalesce(pg_get_userbyid(nullif(s.setrole, 0)), '*'), 'config', s.setconfig)), '[]'::jsonb)
                                       FROM pg_db_role_setting s WHERE array_to_string(s.setconfig, ',') ~* 'lo_compat_privileges'),
  'lo_compat_privileges_server', (SELECT jsonb_build_object('boot_val', boot_val, 'reset_val', reset_val, 'source', source)
                                    FROM pg_settings WHERE name = 'lo_compat_privileges'),
  'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'event_type', event_type, 'txid', event_payload ->> 'txid',
                                'occurred_at', occurred_at, 'evidence_ref', evidence_ref, 'revoked', event_payload -> 'revoked',
                                'restores_event', event_payload -> 'restores_event', 'confirms_event', event_payload -> 'confirms_event',
                                'outcome', event_payload -> 'outcome', 'reasons', event_payload -> 'reasons')
                                ORDER BY (event_payload ->> 'txid')::bigint), '[]'::jsonb) FROM ev))
  FROM facts;
ROLLBACK;
