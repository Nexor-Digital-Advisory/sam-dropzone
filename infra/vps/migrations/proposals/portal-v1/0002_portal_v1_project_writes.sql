-- PROPOSAL ONLY. Not applied, not reviewed, not a migration to run.
-- Portal v1 project writes for PV1-DATA-04.
--
-- What this proposal does NOT do:
--   * no GRANT or REVOKE statement appears anywhere;
--   * no role is created and no table permission is given to the web runtime;
--   * no schema, column or constraint is added to oms.project.
--
-- Prerequisite decisions this proposal cannot make:
--   * which approved role codes may create or edit projects (passed as
--     :'portal_role_codes'), because the live role catalog was not inspected;
--   * which identity the service layer uses, because the SVC identity design is
--     still unreviewed. Every function resolves the human with
--     oms_private.resolve_actor(n, 'human') and never accepts an actor argument.
--
-- SECTION 1 modifies a baseline helper, so it needs its own review:
--   oms_private.idempotency_begin accepts a fixed operation list, and
--   oms.api_request has a matching CHECK constraint. Both must admit
--   'create_project' and 'update_project' before the functions below can run.
--   Applying section 1 alone changes no data.
--
-- Rollback: drop oms.update_project, then oms.create_project, then restore the
-- previous idempotency_begin and api_request CHECK from the baseline dump.
-- Audit rows already written remain, which is intended.

-- ---------------------------------------------------------------------------
-- SECTION 1 - admit the two new operations (proposed; requires separate review)
-- ---------------------------------------------------------------------------

ALTER TABLE oms.api_request DROP CONSTRAINT api_request_operation_check;
ALTER TABLE oms.api_request ADD CONSTRAINT api_request_operation_check CHECK (
    operation = ANY (ARRAY['register_attempt', 'record_tool_call', 'record_model_usage',
                           'attach_evidence', 'record_review_result', 'request_handoff',
                           'record_human_decision', 'create_project', 'update_project'])
);

CREATE OR REPLACE FUNCTION oms_private.idempotency_begin(
    p_principal_id uuid, p_operation text, p_key text, p_payload_hash text,
    OUT o_replay boolean, OUT o_saved_result jsonb) RETURNS record
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  v_hash text;
  v_result jsonb;
BEGIN
  IF p_principal_id IS NULL OR p_operation IS NULL OR p_key IS NULL OR p_payload_hash IS NULL THEN
    RAISE EXCEPTION 'idempotency arguments are required' USING ERRCODE = 'SAM03';
  END IF;
  IF p_operation NOT IN ('register_attempt', 'record_tool_call', 'record_model_usage',
                         'attach_evidence', 'record_review_result', 'request_handoff',
                         'record_human_decision', 'create_project', 'update_project') THEN
    RAISE EXCEPTION 'unknown operation' USING ERRCODE = 'SAM03';
  END IF;
  IF pg_catalog.char_length(p_key) < 16 OR pg_catalog.char_length(p_key) > 128
     OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9._:~-]*$' THEN
    RAISE EXCEPTION 'idempotency key must be 16 to 128 characters of A-Z a-z 0-9 . _ : ~ -' USING ERRCODE = 'SAM03';
  END IF;
  IF p_payload_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid payload hash' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    1396788529,
    pg_catalog.hashtext(p_principal_id::pg_catalog.text || pg_catalog.chr(31) || p_operation
                        || pg_catalog.chr(31) || p_key));
  SELECT ar.payload_hash, ar.result INTO v_hash, v_result
    FROM oms.api_request ar
   WHERE ar.principal_id = p_principal_id
     AND ar.operation = p_operation
     AND ar.idempotency_key = p_key;
  IF FOUND THEN
    IF v_hash <> p_payload_hash THEN
      RAISE EXCEPTION 'idempotency key was already used with a different payload' USING ERRCODE = 'SAM01';
    END IF;
    o_replay := true;
    o_saved_result := v_result;
  ELSE
    o_replay := false;
    o_saved_result := NULL;
  END IF;
  RETURN;
END
$fn$;

-- ---------------------------------------------------------------------------
-- SECTION 2 - oms.create_project
-- ---------------------------------------------------------------------------
-- A project is always created in 'proposed'. Status is not a parameter: an
-- ordinary create cannot make a project approved, active or completed.

CREATE FUNCTION oms.create_project(
    p_idempotency_key text,
    p_workspace_id uuid,
    p_role_codes text[],
    p_code text,
    p_name text,
    p_objective text,
    p_priority text,
    p_owner_principal_id uuid DEFAULT NULL::uuid,
    p_sponsor_principal_id uuid DEFAULT NULL::uuid,
    p_target_date date DEFAULT NULL::date
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  h text;
  r record;
  x uuid := gen_random_uuid();
BEGIN
  a := oms_private.resolve_actor(n, 'human');
  h := oms_private.payload_hash('create_project', jsonb_build_object(
    'workspace_id', p_workspace_id, 'code', p_code, 'name', p_name,
    'objective', p_objective, 'priority', p_priority,
    'owner_principal_id', p_owner_principal_id,
    'sponsor_principal_id', p_sponsor_principal_id, 'target_date', p_target_date));
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'create_project',
                                                    p_idempotency_key, h);
  IF r.o_replay THEN
    RETURN r.o_saved_result;
  END IF;

  IF p_workspace_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM oms.workspace_membership AS m
        JOIN oms.role_definition AS rd ON rd.id = m.role_id
       WHERE m.workspace_id = p_workspace_id
         AND m.principal_id = a.principal_id
         AND rd.status = 'active'
         AND rd.code = ANY (p_role_codes)
         AND m.valid_from <= n
         AND (m.valid_until IS NULL OR m.valid_until > n)) THEN
    RAISE EXCEPTION 'workspace not available' USING ERRCODE = 'SAM02';
  END IF;

  PERFORM oms_private.check_text('code', p_code, 1, 120);
  PERFORM oms_private.check_text('name', p_name, 1, 160);
  PERFORM oms_private.check_text('objective', coalesce(p_objective, ''), 0, 2000);
  IF p_priority IS NULL OR p_priority NOT IN ('critical', 'high', 'normal', 'low') THEN
    RAISE EXCEPTION 'invalid priority' USING ERRCODE = 'SAM03';
  END IF;

  -- No unique constraint exists on (workspace_id, code) in the baseline, so the
  -- duplicate check must be serialized explicitly for this workspace and code.
  PERFORM pg_advisory_xact_lock(1396788530,
                                hashtext(p_workspace_id::text || chr(31) || p_code));
  IF EXISTS (SELECT 1 FROM oms.project pp
              WHERE pp.workspace_id = p_workspace_id AND pp.code = p_code) THEN
    RAISE EXCEPTION 'project code already exists in this workspace' USING ERRCODE = 'SAM01';
  END IF;

  INSERT INTO oms.project (id, workspace_id, code, name, objective, status, priority,
                           owner_principal_id, sponsor_principal_id, target_date,
                           created_at, updated_at)
  VALUES (x, p_workspace_id, p_code, p_name, coalesce(p_objective, ''), 'proposed', p_priority,
          p_owner_principal_id, p_sponsor_principal_id, p_target_date, n, n);

  PERFORM oms_private.append_audit(n, a.principal_id, 'project_created', 'project', x,
    p_payload => jsonb_build_object('operation', 'create_project',
                                    'fields', jsonb_build_array('code', 'name', 'priority')));
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'create_project',
    p_idempotency_key, h, jsonb_build_object('project_id', x, 'workspace_id', p_workspace_id));
  RETURN jsonb_build_object('project_id', x, 'workspace_id', p_workspace_id, 'status', 'proposed');
EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'create_project', SQLSTATE;
    RAISE;
END
$fn$;

-- ---------------------------------------------------------------------------
-- SECTION 3 - oms.update_project
-- ---------------------------------------------------------------------------
-- NULL means "leave unchanged" for every optional parameter, so this command
-- cannot clear an owner or sponsor to NULL. Authority states are refused.

CREATE FUNCTION oms.update_project(
    p_idempotency_key text,
    p_project_id uuid,
    p_expected_updated_at timestamptz,
    p_role_codes text[],
    p_name text DEFAULT NULL::text,
    p_objective text DEFAULT NULL::text,
    p_status text DEFAULT NULL::text,
    p_priority text DEFAULT NULL::text,
    p_owner_principal_id uuid DEFAULT NULL::uuid,
    p_sponsor_principal_id uuid DEFAULT NULL::uuid,
    p_target_date date DEFAULT NULL::date
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  prj oms.project;
  h text;
  r record;
  v_fields text[] := ARRAY[]::text[];
BEGIN
  a := oms_private.resolve_actor(n, 'human');
  h := oms_private.payload_hash('update_project', jsonb_build_object(
    'project_id', p_project_id, 'expected_updated_at', p_expected_updated_at,
    'name', p_name, 'objective', p_objective, 'status', p_status, 'priority', p_priority,
    'owner_principal_id', p_owner_principal_id,
    'sponsor_principal_id', p_sponsor_principal_id, 'target_date', p_target_date));
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'update_project',
                                                    p_idempotency_key, h);
  IF r.o_replay THEN
    RETURN r.o_saved_result;
  END IF;

  SELECT p.* INTO prj FROM oms.project p WHERE p.id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'project not available' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (
      SELECT 1
        FROM oms.workspace_membership AS m
        JOIN oms.role_definition AS rd ON rd.id = m.role_id
       WHERE m.workspace_id = prj.workspace_id
         AND m.principal_id = a.principal_id
         AND rd.status = 'active'
         AND rd.code = ANY (p_role_codes)
         AND m.valid_from <= n
         AND (m.valid_until IS NULL OR m.valid_until > n)) THEN
    RAISE EXCEPTION 'project not available' USING ERRCODE = 'SAM02';
  END IF;
  IF prj.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'project changed since it was read' USING ERRCODE = 'SAM02';
  END IF;
  IF p_status IS NOT NULL AND p_status IN ('approved', 'active', 'completed', 'cancelled', 'archived') THEN
    RAISE EXCEPTION 'status requires the human decision boundary' USING ERRCODE = 'SAM03';
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('proposed', 'discovery', 'awaiting_approval', 'blocked', 'on_hold') THEN
    RAISE EXCEPTION 'invalid project status' USING ERRCODE = 'SAM03';
  END IF;
  IF p_priority IS NOT NULL AND p_priority NOT IN ('critical', 'high', 'normal', 'low') THEN
    RAISE EXCEPTION 'invalid priority' USING ERRCODE = 'SAM03';
  END IF;
  IF p_name IS NULL AND p_objective IS NULL AND p_status IS NULL AND p_priority IS NULL
     AND p_owner_principal_id IS NULL AND p_sponsor_principal_id IS NULL AND p_target_date IS NULL THEN
    RAISE EXCEPTION 'no change requested' USING ERRCODE = 'SAM03';
  END IF;

  IF p_name IS NOT NULL THEN
    PERFORM oms_private.check_text('name', p_name, 1, 160);
    v_fields := v_fields || 'name';
  END IF;
  IF p_objective IS NOT NULL THEN
    PERFORM oms_private.check_text('objective', p_objective, 0, 2000);
    v_fields := v_fields || 'objective';
  END IF;
  IF p_status IS NOT NULL THEN v_fields := v_fields || 'status'; END IF;
  IF p_priority IS NOT NULL THEN v_fields := v_fields || 'priority'; END IF;
  IF p_owner_principal_id IS NOT NULL THEN v_fields := v_fields || 'owner_principal_id'; END IF;
  IF p_sponsor_principal_id IS NOT NULL THEN v_fields := v_fields || 'sponsor_principal_id'; END IF;
  IF p_target_date IS NOT NULL THEN v_fields := v_fields || 'target_date'; END IF;

  UPDATE oms.project AS p
     SET name = coalesce(p_name, p.name),
         objective = coalesce(p_objective, p.objective),
         status = coalesce(p_status, p.status),
         priority = coalesce(p_priority, p.priority),
         owner_principal_id = coalesce(p_owner_principal_id, p.owner_principal_id),
         sponsor_principal_id = coalesce(p_sponsor_principal_id, p.sponsor_principal_id),
         target_date = coalesce(p_target_date, p.target_date),
         updated_at = n
   WHERE p.id = prj.id;

  PERFORM oms_private.append_audit(n, a.principal_id, 'project_updated', 'project', prj.id,
    p_payload => jsonb_build_object('operation', 'update_project', 'fields', to_jsonb(v_fields)));
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'update_project',
    p_idempotency_key, h, jsonb_build_object('project_id', prj.id, 'workspace_id', prj.workspace_id));
  RETURN jsonb_build_object(
    'project_id', prj.id, 'workspace_id', prj.workspace_id, 'changed_fields', to_jsonb(v_fields),
    'updated_at', n);
EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'update_project', SQLSTATE;
    RAISE;
END
$fn$;
