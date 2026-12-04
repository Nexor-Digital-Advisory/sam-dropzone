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
 'effective', CASE WHEN to_regrole('sam_login_portal_reader') IS NULL THEN NULL ELSE (
   -- Effective reach of the LOGIN by any path (its group, PUBLIC, predefined roles), via has_*_privilege; system
   -- catalogs (pg_catalog, information_schema) are readable by every role and excluded from relation/function scope.
   WITH l AS (SELECT 'sam_login_portal_reader'::text AS r),
   us AS (SELECT n.oid, n.nspname FROM pg_namespace n, l WHERE has_schema_privilege(l.r, n.oid, 'USAGE')
            AND n.nspname NOT LIKE 'pg\_toast%' AND n.nspname NOT LIKE 'pg\_temp%')
   SELECT jsonb_build_object(
     'schemas_usage', (SELECT coalesce(jsonb_agg(nspname ORDER BY nspname), '[]'::jsonb) FROM us),
     'schemas_create', (SELECT coalesce(jsonb_agg(n.nspname ORDER BY n.nspname), '[]'::jsonb) FROM pg_namespace n, l
                          WHERE has_schema_privilege(l.r, n.oid, 'CREATE')),
     'relations', (SELECT coalesce(jsonb_agg(us.nspname||'.'||c.relname ORDER BY us.nspname, c.relname), '[]'::jsonb)
                     FROM pg_class c JOIN us ON us.oid = c.relnamespace, l
                    WHERE c.relkind IN ('r','p','v','m','f','S') AND us.nspname NOT IN ('pg_catalog', 'information_schema')
                      AND (has_table_privilege(l.r, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                           OR (c.relkind <> 'S' AND has_any_column_privilege(l.r, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')))),
     'functions', (SELECT coalesce(jsonb_agg(us.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')'
                     ORDER BY us.nspname, p.proname), '[]'::jsonb)
                     FROM pg_proc p JOIN us ON us.oid = p.pronamespace, l
                    WHERE us.nspname NOT IN ('pg_catalog', 'information_schema')
                      AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
                      AND has_function_privilege(l.r, p.oid, 'EXECUTE')),
     'large_objects', (SELECT count(*) FROM pg_largeobject_metadata m, aclexplode(m.lomacl) a
                        WHERE m.lomacl IS NOT NULL AND (a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles
                              WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader')))),
     'lo_compat_privileges', current_setting('lo_compat_privileges'),
     'servers', (SELECT count(*) FROM pg_foreign_server s, l WHERE has_server_privilege(l.r, s.oid, 'USAGE')),
     'fdws', (SELECT count(*) FROM pg_foreign_data_wrapper w, l WHERE has_foreign_data_wrapper_privilege(l.r, w.oid, 'USAGE')),
     'tablespaces_create', (SELECT count(*) FROM pg_tablespace t, l WHERE has_tablespace_privilege(l.r, t.oid, 'CREATE')),
     'parameter_acl', (SELECT count(*) FROM pg_parameter_acl p, aclexplode(p.paracl) a
                        WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))),
     'user_mappings', (SELECT count(*) FROM pg_user_mappings m WHERE m.usename IN ('public', 'sam_portal_reader', 'sam_login_portal_reader')),
     'predefined_roles', (SELECT coalesce(jsonb_agg(r.rolname ORDER BY r.rolname), '[]'::jsonb) FROM pg_roles r, l
                           WHERE r.rolname LIKE 'pg\_%' AND pg_has_role(l.r, r.oid, 'USAGE')))) END,
 'reader_object_grants', (WITH pr AS (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))
   SELECT jsonb_build_object(
     'relations', (SELECT coalesce(jsonb_agg(jsonb_build_object('object', n.nspname||'.'||c.relname, 'grantee', pg_get_userbyid(a.grantee),
                     'privilege', a.privilege_type) ORDER BY n.nspname, c.relname, a.privilege_type), '[]'::jsonb)
                   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
                   WHERE c.relacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pr)),
     'columns', (SELECT coalesce(jsonb_agg(jsonb_build_object('object', n.nspname||'.'||c.relname||'.'||t.attname,
                     'grantee', pg_get_userbyid(a.grantee), 'privilege', a.privilege_type) ORDER BY 1), '[]'::jsonb)
                 FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace,
                      aclexplode(t.attacl) a
                 WHERE t.attacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pr)),
     'default_acls', (SELECT coalesce(jsonb_agg(jsonb_build_object('owner', pg_get_userbyid(d.defaclrole),
                     'schema', coalesce(n.nspname, '*'), 'objtype', d.defaclobjtype, 'grantee', pg_get_userbyid(a.grantee),
                     'privilege', a.privilege_type) ORDER BY 1), '[]'::jsonb)
                 FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
                 WHERE a.grantee IN (SELECT oid FROM pr) OR d.defaclrole IN (SELECT oid FROM pr)),
     'other_functions', (SELECT coalesce(jsonb_agg(jsonb_build_object('object', n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
                     'grantee', pg_get_userbyid(a.grantee), 'privilege', a.privilege_type) ORDER BY 1), '[]'::jsonb)
                 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, aclexplode(p.proacl) a
                 WHERE p.proacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pr)
                   AND NOT (n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%')),
     'schemas', (SELECT coalesce(jsonb_agg(jsonb_build_object('schema', n.nspname, 'grantee', pg_get_userbyid(a.grantee),
                     'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
                     ORDER BY n.nspname, a.privilege_type), '[]'::jsonb)
                 FROM pg_namespace n, aclexplode(n.nspacl) a
                 WHERE n.nspacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pr)),
     'owned_objects', (SELECT count(*) FROM pg_shdepend d WHERE d.deptype = 'o' AND d.refclassid = 'pg_authid'::regclass
                     AND d.refobjid IN (SELECT oid FROM pr)))),
 'api_owner_create', jsonb_build_object(
     'oms', has_schema_privilege('sam_oms_api', 'oms', 'CREATE'),
     'oms_private', has_schema_privilege('sam_oms_api', 'oms_private', 'CREATE'))
);
COMMIT;
