-- =============================================================================
-- DRAFT FRAGMENT — PROPOSAL ONLY. NOT APPROVED. NOT DEPLOYED. DO NOT APPLY.
--
-- P6-01 increment 2: read functions for the portal API, proposed as a
-- migration AFTER OMS-009 (number 010 is provisional; it must go through the
-- PO-Architect / OMS migration protocol, a disposable-cluster test and
-- independent review before any use).
--
-- Contains: three NOLOGIN/LOGIN role statements, four SECURITY DEFINER read
-- functions and their privileges. Does NOT contain BEGIN/COMMIT, a ledger row,
-- secrets or passwords (the login password is set out of band from BSM).
--
-- Trust boundary: the database caller is the portal service login, never a
-- human. The human principal id is resolved by the service from its own
-- server-side session (never from the browser) and passed as p_human_id. Each
-- function refuses any caller that is not a member of sam_portal_reader and
-- recomputes workspace scope from oms.workspace_membership on every call, so a
-- caller cannot widen scope by passing workspace ids. Missing and out-of-scope
-- objects are indistinguishable (false / no rows).
--
-- Membership rule is identical to apps/sam-oms-portal-adapter/snapshot.sql:
-- active human principal, active role, membership valid at statement time.
-- Ordering/keyset: updated_at DESC, id ASC (portal.v1 pagination.order
-- "updated_at_desc_id_asc"); limit 1..201 (API asks limit+1 to detect more).
-- =============================================================================

SET search_path TO pg_catalog, pg_temp;

-- Roles ----------------------------------------------------------------------
-- Group without login; the service login is a member. Read-only by default.
CREATE ROLE sam_portal_reader NOLOGIN;
-- INHERIT is required so the login can use the group's EXECUTE grants.
CREATE ROLE sam_login_portal_reader LOGIN INHERIT IN ROLE sam_portal_reader;
ALTER ROLE sam_login_portal_reader SET default_transaction_read_only = on;
ALTER ROLE sam_login_portal_reader SET statement_timeout = '3s';
ALTER ROLE sam_login_portal_reader SET lock_timeout = '1s';
ALTER ROLE sam_login_portal_reader SET idle_in_transaction_session_timeout = '5s';
-- Password: ALTER ROLE ... PASSWORD with a client-side SCRAM verifier, out of
-- band, value stored only in BSM (policy portal-api). Never in this file.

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

-- Ownership and privileges ---------------------------------------------------------
ALTER FUNCTION oms_private.portal_assert_reader() OWNER TO sam_oms_owner;
ALTER FUNCTION oms.portal_authorized_workspaces(uuid) OWNER TO sam_oms_owner;
ALTER FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) OWNER TO sam_oms_owner;
ALTER FUNCTION oms.portal_project_in_scope(uuid, uuid) OWNER TO sam_oms_owner;
ALTER FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) OWNER TO sam_oms_owner;

REVOKE ALL ON FUNCTION oms_private.portal_assert_reader() FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_authorized_workspaces(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_project_in_scope(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) FROM PUBLIC;

GRANT USAGE ON SCHEMA oms TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_authorized_workspaces(uuid) TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_list_projects(uuid, timestamptz, uuid, integer) TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_project_in_scope(uuid, uuid) TO sam_portal_reader;
GRANT EXECUTE ON FUNCTION oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer) TO sam_portal_reader;
-- No table privileges, no oms_private USAGE, no write function is granted.

-- =============================================================================
-- END OF DRAFT FRAGMENT
-- =============================================================================
