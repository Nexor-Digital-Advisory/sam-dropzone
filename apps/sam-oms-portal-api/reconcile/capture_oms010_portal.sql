-- OMS-010 delta capture for sam-oms-api-reconcile (read-only, one JSON line).
-- Same field shapes as capture_oms008_catalog.sql for functions/roles/memberships.
-- PROPOSAL: not installed; pinned by sha256 in the proposed entrypoint patch.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL statement_timeout = '10s';
SELECT jsonb_build_object(
 'session_user', session_user,
 'versions', (SELECT coalesce(jsonb_agg(version ORDER BY version), '[]'::jsonb) FROM oms.schema_migrations),
 'portal_functions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
     'signature', n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
     'schema', n.nspname, 'owner', pg_get_userbyid(p.proowner), 'definer', p.prosecdef,
     'volatility', p.provolatile, 'config', p.proconfig,
     'strict', p.proisstrict, 'leakproof', p.proleakproof, 'retset', p.proretset, 'kind', p.prokind,
     'parallel', p.proparallel, 'language', l.lanname, 'cost', p.procost, 'rows', p.prorows,
     'support', p.prosupport::regproc::text,
     'result', pg_get_function_result(p.oid), 'arguments', pg_get_function_arguments(p.oid),
     'body_sha256', encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex'),
     'acl', (SELECT jsonb_agg(jsonb_build_object('grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
               'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
               ORDER BY a.grantee, a.privilege_type)
             FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a))
     ORDER BY n.nspname, p.proname), '[]'::jsonb)
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
   WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%'),
 'portal_roles', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', rolname, 'login', rolcanlogin, 'super', rolsuper,
     'createdb', rolcreatedb, 'createrole', rolcreaterole, 'inherit', rolinherit, 'replication', rolreplication,
     'bypassrls', rolbypassrls, 'connlimit', rolconnlimit,
     'valid_until', CASE WHEN rolvaliduntil IS NULL THEN NULL ELSE rolvaliduntil::text END,
     'config', (SELECT coalesce(jsonb_agg(c.item ORDER BY c.item), '[]'::jsonb) FROM unnest(rolconfig) AS c(item)))
     ORDER BY rolname), '[]'::jsonb)
   FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')),
 'portal_role_settings', (SELECT coalesce(jsonb_agg(jsonb_build_object('role', r.rolname,
     'database', CASE WHEN s.setdatabase = 0 THEN NULL ELSE coalesce(d.datname, s.setdatabase::text) END,
     'settings', (SELECT coalesce(jsonb_agg(c.item ORDER BY c.item), '[]'::jsonb) FROM unnest(s.setconfig) AS c(item)))
     ORDER BY r.rolname, s.setdatabase), '[]'::jsonb)
   FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase
   WHERE r.rolname IN ('sam_portal_reader', 'sam_login_portal_reader')),
 'portal_memberships', (SELECT coalesce(jsonb_agg(jsonb_build_object('role', r.rolname, 'member', u.rolname,
     'inherit', m.inherit_option, 'set', m.set_option, 'admin', m.admin_option) ORDER BY r.rolname, u.rolname), '[]'::jsonb)
   FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
   WHERE r.rolname IN ('sam_portal_reader', 'sam_login_portal_reader') OR u.rolname IN ('sam_portal_reader', 'sam_login_portal_reader')),
 'reader_schema_usage', jsonb_build_object(
     'oms', CASE WHEN to_regrole('sam_portal_reader') IS NULL THEN NULL ELSE has_schema_privilege('sam_portal_reader', 'oms', 'USAGE') END,
     'oms_private', CASE WHEN to_regrole('sam_portal_reader') IS NULL THEN NULL ELSE has_schema_privilege('sam_portal_reader', 'oms_private', 'USAGE') END),
 'reader_database', jsonb_build_object(
     'login_connect', CASE WHEN to_regrole('sam_login_portal_reader') IS NULL THEN NULL
                           ELSE has_database_privilege('sam_login_portal_reader', current_database(), 'CONNECT') END,
     'create', CASE WHEN to_regrole('sam_portal_reader') IS NULL OR to_regrole('sam_login_portal_reader') IS NULL THEN NULL
                    ELSE has_database_privilege('sam_portal_reader', current_database(), 'CREATE')
                      OR has_database_privilege('sam_login_portal_reader', current_database(), 'CREATE') END,
     'temp', CASE WHEN to_regrole('sam_login_portal_reader') IS NULL THEN NULL
                  ELSE has_database_privilege('sam_login_portal_reader', current_database(), 'TEMP') END,
     'acl', (SELECT coalesce(jsonb_agg(jsonb_build_object('grantee', pg_get_userbyid(a.grantee), 'grantor', pg_get_userbyid(a.grantor),
               'privilege', a.privilege_type, 'grantable', a.is_grantable) ORDER BY a.grantee, a.privilege_type), '[]'::jsonb)
             FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
             WHERE d.datname = current_database()
               AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))),
     'public_acl', (SELECT coalesce(jsonb_agg(jsonb_build_object('grantor', pg_get_userbyid(a.grantor),
               'privilege', a.privilege_type, 'grantable', a.is_grantable) ORDER BY a.privilege_type), '[]'::jsonb)
             FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
             WHERE d.datname = current_database() AND a.grantee = 0),
     'other_databases_acl', (SELECT coalesce(jsonb_agg(jsonb_build_object('database', d.datname,
               'grantee', pg_get_userbyid(a.grantee), 'privilege', a.privilege_type) ORDER BY d.datname, a.grantee, a.privilege_type), '[]'::jsonb)
             FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
             WHERE d.datname <> current_database()
               AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')))),
 'reader_table_grants', (SELECT count(*) FROM information_schema.role_table_grants
     WHERE grantee IN ('sam_portal_reader', 'sam_login_portal_reader')),
 'api_owner_create', jsonb_build_object(
     'oms', has_schema_privilege('sam_oms_api', 'oms', 'CREATE'),
     'oms_private', has_schema_privilege('sam_oms_api', 'oms_private', 'CREATE'))
);
COMMIT;
