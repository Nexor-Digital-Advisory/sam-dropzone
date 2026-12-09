-- PROPOSAL ONLY (MVP-CC-READ-API-01). Never apply to the active database.
-- Adds authenticated, workspace-scoped READ primitives. No writes, grants,
-- roles, table DDL or shared-function changes. Results are an INTERNAL read
-- shape {resource,workspace_id,total,rows,has_more,next_cursor}, not a
-- portal.v1 wire envelope. Errors: SAM02 = not authorized, SAM03 = bad input.
--
-- Consistency (MVP-CC-READ-API-FIX-01): both functions are STABLE, so every read
-- SQL inside them (resolver, membership check, total and page) runs against the
-- calling statement's snapshot, and all validity comparisons use ONE captured
-- time (v_now). This removes the READ COMMITTED drift between authorization,
-- total and page without locking (no FOR UPDATE). oms_private.resolve_actor is
-- reused unchanged: it is declared STABLE and performs reads only.

BEGIN;

CREATE FUNCTION oms.portal_list_projects(
  p_workspace_id uuid,
  p_limit integer DEFAULT 50,
  p_status text DEFAULT NULL,
  p_priority text DEFAULT NULL,
  p_cursor_updated_at timestamptz DEFAULT NULL,
  p_cursor_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE  -- all read SQL below uses the calling statement snapshot and v_now
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now constant timestamptz := statement_timestamp();  -- single captured time
  v_binding oms.db_login_binding;
  v_total bigint;
  v_rows jsonb;
  v_n integer;
  v_cursor jsonb := NULL;
BEGIN
  -- Input shape (SAM03)
  IF p_workspace_id IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
     OR (p_status IS NOT NULL AND p_status <> ALL (ARRAY['proposed','discovery',
         'awaiting_approval','approved','active','blocked','on_hold','completed',
         'cancelled','archived']))
     OR (p_priority IS NOT NULL AND p_priority <> ALL (ARRAY['critical','high','normal','low']))
     OR ((p_cursor_updated_at IS NULL) <> (p_cursor_id IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM03', MESSAGE = 'invalid read parameters';
  END IF;

  -- Actor from SESSION_USER binding only; any resolver failure is a denial (SAM02)
  BEGIN
    v_binding := oms_private.resolve_actor(v_now, 'human');
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM02', MESSAGE = 'not authorized';
  END;

  IF v_binding.principal_id IS NULL OR NOT EXISTS (
       SELECT 1
         FROM oms.principal pr
         JOIN oms.workspace_membership m ON m.principal_id = pr.id
         JOIN oms.role_definition rd ON rd.id = m.role_id
        WHERE pr.id = v_binding.principal_id
          AND pr.principal_type = 'human'
          AND pr.status = 'active'
          AND m.workspace_id = p_workspace_id
          AND m.valid_from <= v_now
          AND (m.valid_until IS NULL OR m.valid_until > v_now)
          AND rd.code = 'sponsor'
          AND rd.status = 'active') THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM02', MESSAGE = 'not authorized';
  END IF;

  SELECT count(*) INTO v_total
    FROM oms.project p
   WHERE p.workspace_id = p_workspace_id
     AND (p_status IS NULL OR p.status = p_status)
     AND (p_priority IS NULL OR p.priority = p_priority);

  -- Keyset: updated_at DESC, id ASC; fetch limit+1 to detect has_more
  SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.updated_at DESC, r.id ASC), '[]'::jsonb),
         count(*)
    INTO v_rows, v_n
    FROM (SELECT p.id, p.workspace_id, p.code, p.name, p.objective, p.status,
                 p.priority, p.owner_principal_id, p.sponsor_principal_id,
                 p.target_date, p.updated_at, p.created_at
            FROM oms.project p
           WHERE p.workspace_id = p_workspace_id
             AND (p_status IS NULL OR p.status = p_status)
             AND (p_priority IS NULL OR p.priority = p_priority)
             AND (p_cursor_updated_at IS NULL
                  OR p.updated_at < p_cursor_updated_at
                  OR (p.updated_at = p_cursor_updated_at AND p.id > p_cursor_id))
           ORDER BY p.updated_at DESC, p.id ASC
           LIMIT p_limit + 1) r;

  IF v_n > p_limit THEN
    v_rows := v_rows - p_limit;  -- drop the extra probe row (0-based index)
    v_cursor := jsonb_build_object('updated_at', v_rows -> (p_limit - 1) -> 'updated_at',
                                   'id',         v_rows -> (p_limit - 1) -> 'id');
  END IF;

  RETURN jsonb_build_object('resource', 'projects', 'workspace_id', p_workspace_id,
                            'total', v_total, 'rows', v_rows,
                            'has_more', v_n > p_limit, 'next_cursor', v_cursor);
END;
$fn$;

CREATE FUNCTION oms.portal_list_tasks(
  p_workspace_id uuid,
  p_project_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_status text DEFAULT NULL,
  p_priority text DEFAULT NULL,
  p_cursor_updated_at timestamptz DEFAULT NULL,
  p_cursor_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE  -- all read SQL below uses the calling statement snapshot and v_now
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now constant timestamptz := statement_timestamp();  -- single captured time
  v_binding oms.db_login_binding;
  v_total bigint;
  v_rows jsonb;
  v_n integer;
  v_cursor jsonb := NULL;
BEGIN
  IF p_workspace_id IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200
     OR (p_status IS NOT NULL AND p_status <> ALL (ARRAY['intake','triage','planned',
         'awaiting_approval','ready','assigned','in_progress','blocked','in_review',
         'partially_accepted','awaiting_final_approval','done','cancelled','archived']))
     OR (p_priority IS NOT NULL AND p_priority <> ALL (ARRAY['critical','high','normal','low']))
     OR ((p_cursor_updated_at IS NULL) <> (p_cursor_id IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM03', MESSAGE = 'invalid read parameters';
  END IF;

  BEGIN
    v_binding := oms_private.resolve_actor(v_now, 'human');
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM02', MESSAGE = 'not authorized';
  END;

  IF v_binding.principal_id IS NULL OR NOT EXISTS (
       SELECT 1
         FROM oms.principal pr
         JOIN oms.workspace_membership m ON m.principal_id = pr.id
         JOIN oms.role_definition rd ON rd.id = m.role_id
        WHERE pr.id = v_binding.principal_id
          AND pr.principal_type = 'human'
          AND pr.status = 'active'
          AND m.workspace_id = p_workspace_id
          AND m.valid_from <= v_now
          AND (m.valid_until IS NULL OR m.valid_until > v_now)
          AND rd.code = 'sponsor'
          AND rd.status = 'active') THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM02', MESSAGE = 'not authorized';
  END IF;

  -- Project filter must belong to the authorized workspace
  IF p_project_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM oms.project p
        WHERE p.id = p_project_id AND p.workspace_id = p_workspace_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'SAM02', MESSAGE = 'not authorized';
  END IF;

  SELECT count(*) INTO v_total
    FROM oms.work_item w
   WHERE w.workspace_id = p_workspace_id
     AND (p_project_id IS NULL OR w.project_id = p_project_id)
     AND (p_status IS NULL OR w.status = p_status)
     AND (p_priority IS NULL OR w.priority = p_priority);

  SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.updated_at DESC, r.id ASC), '[]'::jsonb),
         count(*)
    INTO v_rows, v_n
    FROM (SELECT w.id, w.workspace_id, w.project_id, w.code, w.title, w.description,
                 w.work_type, w.status, w.priority, w.owner_id, w.target_at,
                 w.baseline_version, w.created_at, w.updated_at
            FROM oms.work_item w
           WHERE w.workspace_id = p_workspace_id
             AND (p_project_id IS NULL OR w.project_id = p_project_id)
             AND (p_status IS NULL OR w.status = p_status)
             AND (p_priority IS NULL OR w.priority = p_priority)
             AND (p_cursor_updated_at IS NULL
                  OR w.updated_at < p_cursor_updated_at
                  OR (w.updated_at = p_cursor_updated_at AND w.id > p_cursor_id))
           ORDER BY w.updated_at DESC, w.id ASC
           LIMIT p_limit + 1) r;

  IF v_n > p_limit THEN
    v_rows := v_rows - p_limit;
    v_cursor := jsonb_build_object('updated_at', v_rows -> (p_limit - 1) -> 'updated_at',
                                   'id',         v_rows -> (p_limit - 1) -> 'id');
  END IF;

  RETURN jsonb_build_object('resource', 'tasks', 'workspace_id', p_workspace_id,
                            'total', v_total, 'rows', v_rows,
                            'has_more', v_n > p_limit, 'next_cursor', v_cursor);
END;
$fn$;

ALTER FUNCTION oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid) OWNER TO sam_oms_api;
ALTER FUNCTION oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid) OWNER TO sam_oms_api;
REVOKE ALL ON FUNCTION oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid) FROM PUBLIC;

COMMIT;
