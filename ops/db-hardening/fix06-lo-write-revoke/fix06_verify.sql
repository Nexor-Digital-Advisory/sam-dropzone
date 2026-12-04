-- FIX-06 read-only status (run as sam_verify or any reader of pg_catalog and oms.audit_event):
--   psql -X -qAt -v ON_ERROR_STOP=1 -U sam_verify -d sam_operational -f fix06_verify.sql
-- Prints one JSON object: the real ACL of every candidate, which non-superuser roles can execute a large-object
-- write function, large objects present, lo_compat_privileges per database/role setting, the latest FIX-06 events
-- and a status: applied (no write function executable by PUBLIC or any non-superuser) | not_applied | partial.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO pg_catalog, pg_temp;
WITH cand AS (
  SELECT c, ord, to_regprocedure(c) AS f
    FROM jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb)
         WITH ORDINALITY t(c, ord)),
reach AS (
  SELECT r.rolname, cand.c FROM pg_roles r, cand
   WHERE NOT r.rolsuper AND cand.f IS NOT NULL AND has_function_privilege(r.oid, cand.f, 'EXECUTE')),
pub AS (SELECT count(*) FILTER (WHERE has_function_privilege('public', f, 'EXECUTE')) AS n, count(*) AS total FROM cand WHERE f IS NOT NULL)
SELECT jsonb_build_object(
  'database', current_database(),
  'server_version', current_setting('server_version'),
  'status', CASE WHEN (SELECT count(*) FROM reach) = 0 THEN 'applied'
                 WHEN (SELECT n FROM pub) = 8 THEN 'not_applied' ELSE 'partial' END,
  'candidates', (SELECT jsonb_agg(jsonb_build_object(
                   'function', c, 'exists', f IS NOT NULL,
                   'proacl', (SELECT proacl::text FROM pg_proc WHERE oid = f),
                   'owner', (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid = f),
                   'public_execute', CASE WHEN f IS NULL THEN NULL ELSE has_function_privilege('public', f, 'EXECUTE') END)
                   ORDER BY ord) FROM cand),
  'non_superuser_roles_with_write_execute', (SELECT count(DISTINCT rolname) FROM reach),
  'non_superuser_role_function_pairs', (SELECT count(*) FROM reach),
  'explicit_non_public_grants', (SELECT coalesce(jsonb_agg(DISTINCT pg_get_userbyid(a.grantee)), '[]'::jsonb)
                                   FROM cand JOIN pg_proc p ON p.oid = cand.f, aclexplode(p.proacl) a
                                  WHERE a.grantee <> 0 AND a.grantee <> p.proowner),
  'large_objects', (SELECT count(*) FROM pg_largeobject_metadata),
  'lo_compat_privileges_overrides', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                        'database', coalesce((SELECT datname FROM pg_database WHERE oid = s.setdatabase), '*'),
                                        'role', coalesce(pg_get_userbyid(nullif(s.setrole, 0)), '*'), 'config', s.setconfig)), '[]'::jsonb)
                                       FROM pg_db_role_setting s WHERE array_to_string(s.setconfig, ',') ~* 'lo_compat_privileges'),
  'lo_compat_privileges_server', (SELECT jsonb_build_object('boot_val', boot_val, 'reset_val', reset_val, 'source', source)
                                    FROM pg_settings WHERE name = 'lo_compat_privileges'),
  'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'event_type', event_type, 'occurred_at', occurred_at,
                                'evidence_ref', evidence_ref, 'revoked', event_payload -> 'revoked',
                                'restores_event', event_payload -> 'restores_event') ORDER BY occurred_at, id), '[]'::jsonb)
               FROM oms.audit_event WHERE object_type = 'database_acl'
                AND event_type IN ('large_object_write.public_revoked', 'large_object_write.public_restored')));
ROLLBACK;
