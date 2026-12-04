-- =============================================================================
-- OMS MIGRATION 010 — portal read API (P6-01) — MIGRATION CANDIDATE
--
--   STATUS: NOT APPROVED. NOT DEPLOYED. Do not run against the live database.
--
-- Prerequisites, in order:
--   1. OMS 009 applied and registered in oms.schema_migrations.
--   2. oms_010a_portal_roles.sql run by an administrator (roles are created
--      there, never here: this file needs no CREATEROLE).
--
-- Run by a SUPERUSER session (live: sam_admin), per the OMS-009 runbook:
--   psql -X -v ON_ERROR_STOP=1 -v migration_sha256=<64 hex> -f oms_010_portal_read_api.sql
-- The file switches roles explicitly: SET LOCAL ROLE sam_oms_owner for DDL,
-- RESET ROLE only for the ownership transfer, SET LOCAL ROLE sam_oms_api to
-- issue the API grants (grantor sam_oms_api), back to sam_oms_owner for the
-- postflight and the ledger. A superuser is required because sam_oms_api has
-- no CREATE on oms (pinned in the OMS-008 reference), and PostgreSQL only lets
-- a superuser give a function to an owner without CREATE on its schema.
-- The file manages its own transaction (BEGIN ... COMMIT). If migration_sha256
-- is unset, psql leaves the literal :'migration_sha256' and the ledger INSERT
-- fails with a syntax error, so nothing is committed (verified in the
-- disposable run, R05).
--
-- Ownership follows the convention pinned by the reconcile verifier (OMS-008
-- reference): the four public service functions oms.portal_* are owned by the
-- API owner sam_oms_api (like the 14 public ADR-006 functions); the private
-- guard oms_private.portal_assert_reader stays with sam_oms_owner (like every
-- oms_private helper) and gets EXECUTE for sam_oms_api only. OMS-009 gives its
-- controller functions to sam_oms_owner; that divergence is documented, not
-- copied. sam_oms_api already holds SELECT on the six read tables and USAGE on
-- oms_private (verified in the preflight); no table grant is added.
--
-- Contents: preflight; the guard and four SECURITY DEFINER read functions, all
-- with search_path fixed to pg_catalog, pg_temp and every public function
-- calling the guard; REVOKE ALL FROM PUBLIC; EXECUTE-only grants to
-- sam_portal_reader; postflight; ledger row '010'.
-- Preserves OMS 001–009: no existing table, column, row, function, role or
-- grant is changed. Rollback: oms_010_rollback.sql (targeted, deletes the 010
-- ledger row), then oms_010a_portal_roles_rollback.sql.
--
-- Trust boundary: the database caller is the portal service login, never a
-- human. The human principal id comes from the service's server-side session
-- and is passed as p_human_id. Every public function refuses callers that are
-- not members of sam_portal_reader and recomputes workspace scope from
-- oms.workspace_membership on every call. Missing and out-of-scope objects are
-- indistinguishable. Ordering/keyset: updated_at DESC, id ASC (portal.v1
-- "updated_at_desc_id_asc"); limit 1..201.
-- =============================================================================

BEGIN;

-- Owner role explicitly for this transaction only; never via inheritance.
SET LOCAL ROLE sam_oms_owner;
SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '2min';
SET LOCAL check_function_bodies = on;

-- -----------------------------------------------------------------------------
-- 0. Preflight (before any DDL)
-- -----------------------------------------------------------------------------
DO $pre$
BEGIN
  IF current_user <> 'sam_oms_owner' THEN
    RAISE EXCEPTION 'SAM02: 010 must run with current_user sam_oms_owner (got %)', current_user USING ERRCODE = 'SAM02';
  END IF;
  IF NOT pg_has_role(session_user, 'sam_oms_owner', 'SET') THEN
    RAISE EXCEPTION 'SAM02: session user cannot SET ROLE sam_oms_owner' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    RAISE EXCEPTION 'SAM02: 010 must run in a superuser session (live: sam_admin) to give the public functions to sam_oms_api' USING ERRCODE = 'SAM02';
  END IF;
  -- The API owner must exist as pinned: NOLOGIN, no CREATE, SELECT on the six read
  -- tables, USAGE on oms and oms_private.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_oms_api' AND NOT rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION 'SAM02: sam_oms_api missing or not NOLOGIN/NOSUPERUSER' USING ERRCODE = 'SAM02';
  END IF;
  IF has_schema_privilege('sam_oms_api', 'oms', 'CREATE') OR has_schema_privilege('sam_oms_api', 'oms_private', 'CREATE')
     OR NOT has_schema_privilege('sam_oms_api', 'oms', 'USAGE') OR NOT has_schema_privilege('sam_oms_api', 'oms_private', 'USAGE') THEN
    RAISE EXCEPTION 'SAM02: sam_oms_api schema privileges not as pinned (USAGE on oms/oms_private, no CREATE)' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT (has_table_privilege('sam_oms_api', 'oms.workspace', 'SELECT')
          AND has_table_privilege('sam_oms_api', 'oms.workspace_membership', 'SELECT')
          AND has_table_privilege('sam_oms_api', 'oms.principal', 'SELECT')
          AND has_table_privilege('sam_oms_api', 'oms.role_definition', 'SELECT')
          AND has_table_privilege('sam_oms_api', 'oms.project', 'SELECT')
          AND has_table_privilege('sam_oms_api', 'oms.work_item', 'SELECT')) THEN
    RAISE EXCEPTION 'SAM02: sam_oms_api lacks SELECT on the six read tables' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('server_version_num')::int < 160000 THEN
    RAISE EXCEPTION 'SAM02: PostgreSQL 16 or later required' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '009') THEN
    RAISE EXCEPTION 'SAM02: 010 requires OMS 009' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.schema_migrations WHERE version = '010') THEN
    RAISE EXCEPTION 'SAM02: 010 already applied' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%') THEN
    RAISE EXCEPTION 'SAM02: 010 objects already present' USING ERRCODE = 'SAM02';
  END IF;
  -- Owners: both schemas and the six read tables belong to sam_oms_owner.
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname IN ('oms', 'oms_private')
               AND pg_get_userbyid(nspowner) <> 'sam_oms_owner')
     OR (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'oms' AND c.relkind = 'r'
            AND c.relname IN ('workspace', 'workspace_membership', 'principal', 'role_definition', 'project', 'work_item')
            AND pg_get_userbyid(c.relowner) = 'sam_oms_owner') <> 6 THEN
    RAISE EXCEPTION 'SAM02: OMS schemas or read tables not owned by sam_oms_owner' USING ERRCODE = 'SAM02';
  END IF;
  -- Roles from OMS-010a must exist with the intended shape.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_portal_reader' AND NOT rolcanlogin AND NOT rolsuper)
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sam_login_portal_reader' AND rolcanlogin AND rolinherit
                    AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls)
     OR NOT pg_has_role('sam_login_portal_reader', 'sam_portal_reader', 'USAGE') THEN
    RAISE EXCEPTION 'SAM02: run oms_010a_portal_roles.sql first (reader roles missing or not as intended)' USING ERRCODE = 'SAM02';
  END IF;
  -- The reader group must not already hold anything in oms/oms_private.
  IF has_schema_privilege('sam_portal_reader', 'oms', 'USAGE') OR has_schema_privilege('sam_portal_reader', 'oms_private', 'USAGE')
     OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                 WHERE c.relacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))
                UNION ALL
                SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
                 WHERE t.attacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))) THEN
    RAISE EXCEPTION 'SAM02: reader roles already hold OMS privileges' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 1. Functions (created by sam_oms_owner; bodies unchanged since the first
--    disposable validation; public ones change owner in section 2)
-- -----------------------------------------------------------------------------
-- Caller guard -----------------------------------------------------------------
CREATE FUNCTION oms_private.portal_assert_reader() RETURNS void
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    IF NOT pg_catalog.pg_has_role(SESSION_USER, 'sam_portal_reader', 'MEMBER') THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'portal reader required';
    END IF;
END;
$$;

-- Scope -----------------------------------------------------------------------
CREATE FUNCTION oms.portal_authorized_workspaces(p_human_id uuid)
    RETURNS TABLE (workspace_id uuid)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    PERFORM oms_private.portal_assert_reader();
    RETURN QUERY
    SELECT ws.id
    FROM oms.workspace AS ws
    WHERE EXISTS (
        SELECT 1
        FROM oms.workspace_membership AS member
        JOIN oms.principal AS human ON human.id = member.principal_id
        JOIN oms.role_definition AS rd ON rd.id = member.role_id
        WHERE member.workspace_id = ws.id
          AND human.id = p_human_id
          AND human.principal_type = 'human'
          AND human.status = 'active'
          AND rd.status = 'active'
          AND member.valid_from <= pg_catalog.statement_timestamp()
          AND (member.valid_until IS NULL OR member.valid_until > pg_catalog.statement_timestamp())
    )
    ORDER BY ws.id
    LIMIT 100;
END;
$$;

-- Projects ----------------------------------------------------------------------
CREATE FUNCTION oms.portal_list_projects(p_human_id uuid, p_after_ts timestamptz, p_after_id uuid, p_limit integer)
    RETURNS TABLE (id uuid, workspace_id uuid, code text, name text, status text, priority text,
                   target_date date, updated_at timestamptz)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    PERFORM oms_private.portal_assert_reader();
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 201 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'limit out of range';
    END IF;
    IF (p_after_ts IS NULL) <> (p_after_id IS NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'incomplete cursor';
    END IF;
    RETURN QUERY
    SELECT prj.id, prj.workspace_id, left(prj.code, 120), left(prj.name, 160), prj.status, prj.priority,
           prj.target_date, prj.updated_at
    FROM oms.project AS prj
    WHERE prj.workspace_id IN (SELECT s.workspace_id FROM oms.portal_authorized_workspaces(p_human_id) AS s)
      AND (p_after_ts IS NULL
           OR prj.updated_at < p_after_ts
           OR (prj.updated_at = p_after_ts AND prj.id > p_after_id))
    ORDER BY prj.updated_at DESC, prj.id ASC
    LIMIT p_limit;
END;
$$;

CREATE FUNCTION oms.portal_project_in_scope(p_human_id uuid, p_project_id uuid) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    PERFORM oms_private.portal_assert_reader();
    RETURN EXISTS (
        SELECT 1 FROM oms.project AS prj
        WHERE prj.id = p_project_id
          AND prj.workspace_id IN (SELECT s.workspace_id FROM oms.portal_authorized_workspaces(p_human_id) AS s));
END;
$$;

-- Tasks ---------------------------------------------------------------------------
CREATE FUNCTION oms.portal_list_tasks(p_human_id uuid, p_project_id uuid, p_after_ts timestamptz,
                                      p_after_id uuid, p_limit integer)
    RETURNS TABLE (id uuid, workspace_id uuid, project_id uuid, code text, title text, status text,
                   priority text, work_type text, target_at timestamptz, updated_at timestamptz)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
    PERFORM oms_private.portal_assert_reader();
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 201 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'limit out of range';
    END IF;
    IF (p_after_ts IS NULL) <> (p_after_id IS NULL) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'incomplete cursor';
    END IF;
    RETURN QUERY
    SELECT wi.id, wi.workspace_id, wi.project_id, left(wi.code, 120), left(wi.title, 240), wi.status,
           wi.priority, wi.work_type, wi.target_at, wi.updated_at
    FROM oms.work_item AS wi
    WHERE wi.workspace_id IN (SELECT s.workspace_id FROM oms.portal_authorized_workspaces(p_human_id) AS s)
      AND (p_project_id IS NULL OR wi.project_id = p_project_id)
      AND (wi.project_id IS NULL OR EXISTS (
            SELECT 1 FROM oms.project AS prj
            WHERE prj.id = wi.project_id AND prj.workspace_id = wi.workspace_id))
      AND (p_after_ts IS NULL
           OR wi.updated_at < p_after_ts
           OR (wi.updated_at = p_after_ts AND wi.id > p_after_id))
    ORDER BY wi.updated_at DESC, wi.id ASC
    LIMIT p_limit;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. Ownership and privileges
-- -----------------------------------------------------------------------------
-- 2a. Guard (stays with sam_oms_owner): no PUBLIC; EXECUTE for the API owner only,
--     because the public functions run as sam_oms_api and call it.
REVOKE ALL ON FUNCTION oms_private.portal_assert_reader() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oms_private.portal_assert_reader() TO sam_oms_api;
-- 2b. Schema USAGE for the reader group (schema owner grants).
GRANT USAGE ON SCHEMA oms TO sam_portal_reader;

-- 2c. Ownership transfer of the four public functions to the API owner.
--     Superuser step (checked in the preflight); back to sam_oms_owner right after.
RESET ROLE;
ALTER FUNCTION oms.portal_authorized_workspaces(uuid) OWNER TO sam_oms_api;
ALTER FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) OWNER TO sam_oms_api;
ALTER FUNCTION oms.portal_project_in_scope(uuid, uuid) OWNER TO sam_oms_api;
ALTER FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) OWNER TO sam_oms_api;

-- 2d. API grants issued by the API owner (grantor sam_oms_api, as in the reference).
SET LOCAL ROLE sam_oms_api;
REVOKE ALL ON FUNCTION oms.portal_authorized_workspaces(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_project_in_scope(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oms.portal_authorized_workspaces(uuid) TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_project_in_scope(uuid, uuid) TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) TO sam_portal_reader;
-- No table privileges, no oms_private USAGE, no write function is granted.

SET LOCAL ROLE sam_oms_owner;

-- -----------------------------------------------------------------------------
-- 3. Postflight
-- -----------------------------------------------------------------------------
DO $post$
DECLARE v_fn int; v_bad int; v_acl text[];
BEGIN
  IF current_user <> 'sam_oms_owner' THEN
    RAISE EXCEPTION 'SAM02: role not restored to sam_oms_owner' USING ERRCODE = 'SAM02';
  END IF;
  SELECT count(*) INTO v_fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%';
  IF v_fn <> 5 THEN
    RAISE EXCEPTION 'SAM02: expected 5 portal functions, found %', v_fn USING ERRCODE = 'SAM02';
  END IF;
  -- Attributes and owners: guard -> sam_oms_owner, public -> sam_oms_api.
  SELECT count(*) INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('oms', 'oms_private') AND p.proname LIKE 'portal\_%'
     AND NOT (p.prosecdef AND p.provolatile = 's'
              AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
              AND pg_get_userbyid(p.proowner) = CASE n.nspname WHEN 'oms_private' THEN 'sam_oms_owner' ELSE 'sam_oms_api' END
              AND NOT has_function_privilege('public', p.oid, 'EXECUTE'));
  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'SAM02: % portal function(s) not definer/stable/fixed search_path/expected owner or executable by PUBLIC', v_bad USING ERRCODE = 'SAM02';
  END IF;
  -- Exact ACLs (grantee=privilege/grantor), as pinned in the delta profile.
  SELECT array_agg(e ORDER BY e) INTO v_acl FROM (
    SELECT format('%s=%s/%s', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
                  a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END, a.grantor::regrole::text) AS e
      FROM aclexplode((SELECT proacl FROM pg_proc WHERE oid = 'oms_private.portal_assert_reader()'::regprocedure)) a) s;
  IF v_acl IS DISTINCT FROM ARRAY['sam_oms_api=EXECUTE/sam_oms_owner', 'sam_oms_owner=EXECUTE/sam_oms_owner'] THEN
    RAISE EXCEPTION 'SAM02: guard ACL not as intended: %', v_acl USING ERRCODE = 'SAM02';
  END IF;
  SELECT count(*) INTO v_bad FROM pg_proc p
   WHERE p.oid IN ('oms.portal_authorized_workspaces(uuid)'::regprocedure,
                   'oms.portal_list_projects(uuid,timestamptz,uuid,integer)'::regprocedure,
                   'oms.portal_project_in_scope(uuid,uuid)'::regprocedure,
                   'oms.portal_list_tasks(uuid,uuid,timestamptz,uuid,integer)'::regprocedure)
     AND (SELECT array_agg(e ORDER BY e) FROM (
            SELECT format('%s=%s/%s', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
                          a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END, a.grantor::regrole::text) AS e
              FROM aclexplode(p.proacl) a) s)
         IS DISTINCT FROM ARRAY['sam_oms_api=EXECUTE/sam_oms_api', 'sam_portal_reader=EXECUTE/sam_oms_api'];
  IF v_bad <> 0 THEN
    RAISE EXCEPTION 'SAM02: % public portal function ACL(s) not as intended', v_bad USING ERRCODE = 'SAM02';
  END IF;
  -- Reader: EXECUTE on the four public functions and USAGE on oms; nothing else.
  IF has_function_privilege('sam_portal_reader', 'oms_private.portal_assert_reader()', 'EXECUTE')
     OR has_schema_privilege('sam_portal_reader', 'oms_private', 'USAGE')
     OR NOT has_schema_privilege('sam_portal_reader', 'oms', 'USAGE')
     OR has_schema_privilege('sam_portal_reader', 'oms', 'CREATE')
     OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                 WHERE c.relacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))
                UNION ALL
                SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) a
                 WHERE t.attacl IS NOT NULL AND a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('sam_portal_reader', 'sam_login_portal_reader'))) THEN
    RAISE EXCEPTION 'SAM02: reader privileges not as intended' USING ERRCODE = 'SAM02';
  END IF;
  -- The API owner stays as pinned: still no CREATE, and it now owns exactly 4 more functions.
  IF has_schema_privilege('sam_oms_api', 'oms', 'CREATE') OR has_schema_privilege('sam_oms_api', 'oms_private', 'CREATE') THEN
    RAISE EXCEPTION 'SAM02: sam_oms_api gained CREATE' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;

-- -----------------------------------------------------------------------------
-- 4. Ledger
-- -----------------------------------------------------------------------------
INSERT INTO oms.schema_migrations (version, description, sha256)
VALUES ('010', 'Portal read API: reader guard and four SECURITY DEFINER scoped read functions (P6-01)',
        :'migration_sha256');

COMMIT;
