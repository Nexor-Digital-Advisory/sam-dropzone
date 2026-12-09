-- PROPOSAL ONLY. Not applied, not reviewed, not a migration to run.
-- Portal v1 task, criteria and assignment writes for PV1-DATA-05.
-- Stacks on 0002_portal_v1_project_writes.sql; section 1 extends its allowlist.
--
-- What this proposal does NOT do:
--   * no GRANT or REVOKE statement appears anywhere;
--   * no role is created and no table permission is given to the web runtime;
--   * no schema, column or constraint is added to oms.work_item, oms.assignment
--     or oms.acceptance_criterion;
--   * it never launches an executor, creates a review assignment, moves a task
--     to done, or records a human approval.
--
-- Decisions this proposal cannot make:
--   * which approved role codes may create, edit, publish criteria or assign
--     (passed as :'portal_role_codes'), because the live role catalog was not
--     inspected;
--   * which SVC identity calls these functions (the SVC identity design is still
--     unreviewed). Every function resolves the human with
--     oms_private.resolve_actor(n, 'human') and accepts no actor argument.
--
-- SECTION 1 modifies a baseline helper, so it needs its own review. It repeats
-- the 0002 operation list and appends the four operations below.
--
-- Rollback: drop oms.create_assignment, oms.publish_acceptance_criteria,
-- oms.update_work_item, oms.create_work_item, then restore the previous
-- idempotency_begin and api_request CHECK. Audit rows already written remain.

-- ---------------------------------------------------------------------------
-- SECTION 1 - admit the four new operations (requires separate review)
-- ---------------------------------------------------------------------------

ALTER TABLE oms.api_request DROP CONSTRAINT api_request_operation_check;
ALTER TABLE oms.api_request ADD CONSTRAINT api_request_operation_check CHECK (
    operation = ANY (ARRAY['register_attempt', 'record_tool_call', 'record_model_usage',
                           'attach_evidence', 'record_review_result', 'request_handoff',
                           'record_human_decision', 'create_project', 'update_project',
                           'create_task', 'update_task', 'publish_criteria', 'assign_task'])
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
                         'record_human_decision', 'create_project', 'update_project',
                         'create_task', 'update_task', 'publish_criteria', 'assign_task') THEN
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
-- SECTION 2 - oms.create_work_item
-- ---------------------------------------------------------------------------
-- A task is always created in 'intake'. Status is not a parameter, so an
-- ordinary create cannot start a task as ready, assigned or done.

CREATE FUNCTION oms.create_work_item(
    p_idempotency_key text,
    p_workspace_id uuid,
    p_role_codes text[],
    p_project_id uuid,
    p_code text,
    p_title text,
    p_work_type text,
    p_priority text,
    p_owner_id uuid DEFAULT NULL::uuid,
    p_target_at timestamptz DEFAULT NULL::timestamptz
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
  h := oms_private.payload_hash('create_task', jsonb_build_object(
    'workspace_id', p_workspace_id, 'project_id', p_project_id, 'code', p_code,
    'title', p_title, 'work_type', p_work_type, 'priority', p_priority,
    'owner_id', p_owner_id, 'target_at', p_target_at));
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'create_task',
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

  PERFORM oms_private.check_text('title', p_title, 1, 240);
  IF p_work_type IS NULL OR p_work_type NOT IN
     ('epic', 'feature', 'story', 'task', 'incident', 'research', 'decision', 'change') THEN
    RAISE EXCEPTION 'invalid work type' USING ERRCODE = 'SAM03';
  END IF;
  IF p_priority IS NULL OR p_priority NOT IN ('critical', 'high', 'normal', 'low') THEN
    RAISE EXCEPTION 'invalid priority' USING ERRCODE = 'SAM03';
  END IF;

  IF p_project_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM oms.project p
                    WHERE p.id = p_project_id
                      AND p.workspace_id = p_workspace_id
                      AND p.status NOT IN ('archived', 'cancelled')) THEN
      RAISE EXCEPTION 'project not available' USING ERRCODE = 'SAM02';
    END IF;
  ELSIF p_code IS NULL OR p_work_type = 'task' THEN
    -- Mirrors oms.work_item_check: a task without a project needs a code.
    RAISE EXCEPTION 'a task without a project needs a code and a non-task work type'
      USING ERRCODE = 'SAM03';
  END IF;

  -- No unique constraint exists on (workspace_id, code) in the baseline, so the
  -- duplicate check must be serialized explicitly, with its own namespace.
  IF p_code IS NOT NULL THEN
    PERFORM oms_private.check_text('code', p_code, 1, 120);
    PERFORM pg_advisory_xact_lock(1396788531,
                                  hashtext(p_workspace_id::text || chr(31) || p_code));
    IF EXISTS (SELECT 1 FROM oms.work_item wi
                WHERE wi.workspace_id = p_workspace_id AND wi.code = p_code) THEN
      RAISE EXCEPTION 'task code already exists in this workspace' USING ERRCODE = 'SAM01';
    END IF;
  END IF;

  INSERT INTO oms.work_item (id, workspace_id, project_id, code, title, work_type, status,
                             priority, owner_id, target_at, created_at, updated_at)
  VALUES (x, p_workspace_id, p_project_id, p_code, p_title, p_work_type, 'intake',
          p_priority, p_owner_id, p_target_at, n, n);

  PERFORM oms_private.append_audit(n, a.principal_id, 'task_created', 'work_item', x,
    p_payload => jsonb_build_object('operation', 'create_task',
                                    'fields', jsonb_build_array('title', 'work_type', 'priority')));
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'create_task',
    p_idempotency_key, h, jsonb_build_object('task_id', x, 'workspace_id', p_workspace_id,
                                            'status', 'intake'));
  RETURN jsonb_build_object('task_id', x, 'workspace_id', p_workspace_id, 'status', 'intake');
EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'create_work_item', SQLSTATE;
    RAISE;
END
$fn$;

-- ---------------------------------------------------------------------------
-- SECTION 3 - oms.update_work_item
-- ---------------------------------------------------------------------------
-- NULL means "leave unchanged" for every optional parameter. Authority states
-- and review/closure transitions are refused here.

CREATE FUNCTION oms.update_work_item(
    p_idempotency_key text,
    p_work_item_id uuid,
    p_expected_updated_at timestamptz,
    p_role_codes text[],
    p_code text DEFAULT NULL::text,
    p_title text DEFAULT NULL::text,
    p_status text DEFAULT NULL::text,
    p_priority text DEFAULT NULL::text,
    p_owner_id uuid DEFAULT NULL::uuid,
    p_target_at timestamptz DEFAULT NULL::timestamptz
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  w oms.work_item;
  h text;
  r record;
  v_fields text[] := ARRAY[]::text[];
BEGIN
  a := oms_private.resolve_actor(n, 'human');
  h := oms_private.payload_hash('update_task', jsonb_build_object(
    'task_id', p_work_item_id, 'expected_updated_at', p_expected_updated_at,
    'code', p_code, 'title', p_title, 'status', p_status, 'priority', p_priority,
    'owner_id', p_owner_id, 'target_at', p_target_at));
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'update_task',
                                                    p_idempotency_key, h);
  IF r.o_replay THEN
    RETURN r.o_saved_result;
  END IF;

  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = p_work_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'task not available' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (
      SELECT 1
        FROM oms.workspace_membership AS m
        JOIN oms.role_definition AS rd ON rd.id = m.role_id
       WHERE m.workspace_id = w.workspace_id
         AND m.principal_id = a.principal_id
         AND rd.status = 'active'
         AND rd.code = ANY (p_role_codes)
         AND m.valid_from <= n
         AND (m.valid_until IS NULL OR m.valid_until > n)) THEN
    RAISE EXCEPTION 'task not available' USING ERRCODE = 'SAM02';
  END IF;
  IF w.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'task changed since it was read' USING ERRCODE = 'SAM02';
  END IF;
  IF p_status IS NOT NULL AND p_status IN
     ('assigned', 'in_progress', 'in_review', 'partially_accepted',
      'awaiting_final_approval', 'done', 'cancelled', 'archived') THEN
    RAISE EXCEPTION 'status requires the assignment, execution, review or human decision boundary'
      USING ERRCODE = 'SAM03';
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN
     ('intake', 'triage', 'planned', 'awaiting_approval', 'ready', 'blocked') THEN
    RAISE EXCEPTION 'invalid task status' USING ERRCODE = 'SAM03';
  END IF;
  IF p_status = 'ready' AND NOT EXISTS (
      SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id = w.id) THEN
    RAISE EXCEPTION 'acceptance criteria are required before ready' USING ERRCODE = 'SAM03';
  END IF;
  IF p_priority IS NOT NULL AND p_priority NOT IN ('critical', 'high', 'normal', 'low') THEN
    RAISE EXCEPTION 'invalid priority' USING ERRCODE = 'SAM03';
  END IF;
  IF p_code IS NULL AND p_title IS NULL AND p_status IS NULL AND p_priority IS NULL
     AND p_owner_id IS NULL AND p_target_at IS NULL THEN
    RAISE EXCEPTION 'no change requested' USING ERRCODE = 'SAM03';
  END IF;

  IF p_code IS NOT NULL THEN
    PERFORM oms_private.check_text('code', p_code, 1, 120);
    IF p_code IS DISTINCT FROM w.code THEN
      PERFORM pg_advisory_xact_lock(1396788531,
                                    hashtext(w.workspace_id::text || chr(31) || p_code));
      IF EXISTS (SELECT 1 FROM oms.work_item wi
                  WHERE wi.workspace_id = w.workspace_id AND wi.code = p_code AND wi.id <> w.id) THEN
        RAISE EXCEPTION 'task code already exists in this workspace' USING ERRCODE = 'SAM01';
      END IF;
    END IF;
    v_fields := v_fields || 'code';
  END IF;
  IF p_title IS NOT NULL THEN
    PERFORM oms_private.check_text('title', p_title, 1, 240);
    v_fields := v_fields || 'title';
  END IF;
  IF p_status IS NOT NULL THEN v_fields := v_fields || 'status'; END IF;
  IF p_priority IS NOT NULL THEN v_fields := v_fields || 'priority'; END IF;
  IF p_owner_id IS NOT NULL THEN v_fields := v_fields || 'owner_id'; END IF;
  IF p_target_at IS NOT NULL THEN v_fields := v_fields || 'target_at'; END IF;

  UPDATE oms.work_item AS wi
     SET code = coalesce(p_code, wi.code),
         title = coalesce(p_title, wi.title),
         status = coalesce(p_status, wi.status),
         priority = coalesce(p_priority, wi.priority),
         owner_id = coalesce(p_owner_id, wi.owner_id),
         target_at = coalesce(p_target_at, wi.target_at),
         updated_at = n
   WHERE wi.id = w.id;

  PERFORM oms_private.append_audit(n, a.principal_id, 'task_updated', 'work_item', w.id,
    p_payload => jsonb_build_object('operation', 'update_task', 'fields', to_jsonb(v_fields)));
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'update_task',
    p_idempotency_key, h, jsonb_build_object('task_id', w.id, 'workspace_id', w.workspace_id));
  RETURN jsonb_build_object('task_id', w.id, 'workspace_id', w.workspace_id,
                            'changed_fields', to_jsonb(v_fields), 'updated_at', n);
EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'update_work_item', SQLSTATE;
    RAISE;
END
$fn$;

-- ---------------------------------------------------------------------------
-- SECTION 4 - oms.publish_acceptance_criteria
-- ---------------------------------------------------------------------------
-- Versions are append-only and assigned here, never by the client. Criteria are
-- frozen once a task is assigned or in review, so a completed review cannot be
-- pointed at a different criteria version.

CREATE FUNCTION oms.publish_acceptance_criteria(
    p_idempotency_key text,
    p_work_item_id uuid,
    p_expected_updated_at timestamptz,
    p_role_codes text[],
    p_criteria jsonb
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  w oms.work_item;
  h text;
  r record;
  v_item jsonb;
  v_version integer;
  i integer;
  v_count integer;
BEGIN
  a := oms_private.resolve_actor(n, 'human');
  h := oms_private.payload_hash('publish_criteria', jsonb_build_object(
    'task_id', p_work_item_id, 'expected_updated_at', p_expected_updated_at,
    'criteria', p_criteria));
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'publish_criteria',
                                                    p_idempotency_key, h);
  IF r.o_replay THEN
    RETURN r.o_saved_result;
  END IF;

  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = p_work_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'task not available' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (
      SELECT 1
        FROM oms.workspace_membership AS m
        JOIN oms.role_definition AS rd ON rd.id = m.role_id
       WHERE m.workspace_id = w.workspace_id
         AND m.principal_id = a.principal_id
         AND rd.status = 'active'
         AND rd.code = ANY (p_role_codes)
         AND m.valid_from <= n
         AND (m.valid_until IS NULL OR m.valid_until > n)) THEN
    RAISE EXCEPTION 'task not available' USING ERRCODE = 'SAM02';
  END IF;
  IF w.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'task changed since it was read' USING ERRCODE = 'SAM02';
  END IF;
  IF w.status NOT IN ('intake', 'triage', 'planned', 'awaiting_approval', 'ready', 'blocked') THEN
    RAISE EXCEPTION 'acceptance criteria are frozen in this task status' USING ERRCODE = 'SAM03';
  END IF;
  IF p_criteria IS NULL OR jsonb_typeof(p_criteria) <> 'array'
     OR jsonb_array_length(p_criteria) < 1 OR jsonb_array_length(p_criteria) > 50 THEN
    RAISE EXCEPTION 'criteria must be an array of 1 to 50 entries' USING ERRCODE = 'SAM03';
  END IF;

  v_count := jsonb_array_length(p_criteria);
  FOR i IN 0..v_count - 1 LOOP
    v_item := p_criteria -> i;
    IF jsonb_typeof(v_item) <> 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_item) AS k)
          <> ARRAY['criterion_text', 'ordinal', 'required', 'verification_method'] THEN
      RAISE EXCEPTION 'invalid criterion shape' USING ERRCODE = 'SAM03';
    END IF;
    IF jsonb_typeof(v_item -> 'ordinal') <> 'number'
       OR (v_item ->> 'ordinal')::integer <> i + 1 THEN
      RAISE EXCEPTION 'criterion ordinals must be 1..n in order' USING ERRCODE = 'SAM03';
    END IF;
    IF jsonb_typeof(v_item -> 'required') <> 'boolean' THEN
      RAISE EXCEPTION 'criterion required must be boolean' USING ERRCODE = 'SAM03';
    END IF;
    IF v_item ->> 'verification_method' NOT IN
       ('review', 'automated', 'demonstration', 'measurement', 'other') THEN
      RAISE EXCEPTION 'invalid verification method' USING ERRCODE = 'SAM03';
    END IF;
    IF v_item ->> 'criterion_text' IS NULL OR btrim(v_item ->> 'criterion_text') = ''
       OR char_length(v_item ->> 'criterion_text') > 2000 THEN
      RAISE EXCEPTION 'invalid criterion text' USING ERRCODE = 'SAM03';
    END IF;
  END LOOP;

  SELECT coalesce(max(c.criteria_version), 0) + 1 INTO v_version
    FROM oms.acceptance_criterion c WHERE c.work_item_id = w.id;

  FOR i IN 0..v_count - 1 LOOP
    v_item := p_criteria -> i;
    INSERT INTO oms.acceptance_criterion
      (work_item_id, criteria_version, ordinal, criterion_text, required, verification_method)
    VALUES (w.id, v_version, i + 1, v_item ->> 'criterion_text',
            (v_item ->> 'required')::boolean, v_item ->> 'verification_method');
  END LOOP;

  UPDATE oms.work_item AS wi SET updated_at = n WHERE wi.id = w.id;

  PERFORM oms_private.append_audit(n, a.principal_id, 'criteria_published', 'work_item', w.id,
    p_payload => jsonb_build_object('operation', 'publish_criteria',
                                    'fields', jsonb_build_array('criteria', 'criteria_version'),
                                    'criteria_version', v_version));
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'publish_criteria',
    p_idempotency_key, h, jsonb_build_object('task_id', w.id, 'workspace_id', w.workspace_id,
                                            'criteria_version', v_version));
  RETURN jsonb_build_object('task_id', w.id, 'workspace_id', w.workspace_id,
                            'criteria_version', v_version, 'criteria_count', v_count);
EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'publish_acceptance_criteria', SQLSTATE;
    RAISE;
END
$fn$;

-- ---------------------------------------------------------------------------
-- SECTION 5 - oms.create_assignment
-- ---------------------------------------------------------------------------
-- Assignment requires publication of criteria, an active profile and principal,
-- exactly one active deployment and a live execution admission. It never starts
-- execution and creates no review assignment.

CREATE FUNCTION oms.create_assignment(
    p_idempotency_key text,
    p_work_item_id uuid,
    p_agent_profile_id uuid,
    p_due_at timestamptz,
    p_expected_updated_at timestamptz,
    p_role_codes text[]
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  w oms.work_item;
  ap oms.agent_profile;
  dep oms.agent_deployment;
  h text;
  r record;
  v_id uuid := gen_random_uuid();
  v_deployments integer;
BEGIN
  a := oms_private.resolve_actor(n, 'human');
  h := oms_private.payload_hash('assign_task', jsonb_build_object(
    'task_id', p_work_item_id, 'agent_profile_id', p_agent_profile_id,
    'due_at', p_due_at, 'expected_updated_at', p_expected_updated_at));
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'assign_task',
                                                    p_idempotency_key, h);
  IF r.o_replay THEN
    RETURN r.o_saved_result;
  END IF;

  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = p_work_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'task not available' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (
      SELECT 1
        FROM oms.workspace_membership AS m
        JOIN oms.role_definition AS rd ON rd.id = m.role_id
       WHERE m.workspace_id = w.workspace_id
         AND m.principal_id = a.principal_id
         AND rd.status = 'active'
         AND rd.code = ANY (p_role_codes)
         AND m.valid_from <= n
         AND (m.valid_until IS NULL OR m.valid_until > n)) THEN
    RAISE EXCEPTION 'task not available' USING ERRCODE = 'SAM02';
  END IF;
  IF w.updated_at <> p_expected_updated_at THEN
    RAISE EXCEPTION 'task changed since it was read' USING ERRCODE = 'SAM02';
  END IF;
  IF w.status NOT IN ('intake', 'triage', 'planned', 'ready') THEN
    RAISE EXCEPTION 'task cannot be assigned in its current status' USING ERRCODE = 'SAM01';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id = w.id) THEN
    RAISE EXCEPTION 'acceptance criteria are required before assignment' USING ERRCODE = 'SAM03';
  END IF;
  IF EXISTS (SELECT 1 FROM oms.assignment s
              WHERE s.work_item_id = w.id
                AND s.assignment_status = 'active'
                AND s.released_at IS NULL) THEN
    RAISE EXCEPTION 'task already has an active assignment' USING ERRCODE = 'SAM01';
  END IF;

  SELECT apf.* INTO ap
    FROM oms.agent_profile apf
    JOIN oms.principal p ON p.id = apf.principal_id
   WHERE apf.id = p_agent_profile_id
     AND apf.status = 'active'
     AND p.status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'agent profile not available' USING ERRCODE = 'SAM02';
  END IF;

  SELECT count(*) INTO v_deployments
    FROM oms.agent_deployment d
   WHERE d.agent_profile_id = ap.id AND d.status = 'active';
  IF v_deployments <> 1 THEN
    -- The contract's assignment request names a profile, not a deployment, so a
    -- profile with zero or several active deployments cannot be assigned safely.
    RAISE EXCEPTION 'agent deployment is ambiguous or unavailable' USING ERRCODE = 'SAM02';
  END IF;
  SELECT d.* INTO dep
    FROM oms.agent_deployment d
   WHERE d.agent_profile_id = ap.id AND d.status = 'active';

  IF NOT EXISTS (
      SELECT 1 FROM oms.db_login_binding b
       WHERE b.agent_profile_id = ap.id
         AND b.agent_deployment_id = dep.id
         AND b.can_execute
         AND b.admitted_at IS NOT NULL
         AND b.admitted_at <= n
         AND b.valid_from <= n
         AND (b.expires_at IS NULL OR b.expires_at > n)
         AND (b.revoked_at IS NULL OR b.revoked_at > n)) THEN
    RAISE EXCEPTION 'no live execution admission covers this profile' USING ERRCODE = 'SAM02';
  END IF;

  IF p_due_at IS NOT NULL AND p_due_at <= n THEN
    RAISE EXCEPTION 'due date must be in the future' USING ERRCODE = 'SAM03';
  END IF;

  INSERT INTO oms.assignment
    (id, work_item_id, agent_profile_id, agent_deployment_id, assigned_by,
     assignment_status, authority_ref, assigned_at, due_at, created_at, updated_at)
  VALUES (v_id, w.id, ap.id, dep.id, a.principal_id, 'active',
          'portal.v1:human:' || a.principal_id::text, n, p_due_at, n, n);

  UPDATE oms.work_item AS wi SET status = 'assigned', updated_at = n WHERE wi.id = w.id;

  PERFORM oms_private.append_audit(n, a.principal_id, 'task_assigned', 'work_item', w.id,
    p_payload => jsonb_build_object('operation', 'assign_task',
                                    'fields', jsonb_build_array('agent_profile_id',
                                                                'agent_deployment_id', 'due_at'),
                                    'assignment_id', v_id));
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'assign_task',
    p_idempotency_key, h, jsonb_build_object('assignment_id', v_id, 'task_id', w.id,
                                            'agent_profile_id', ap.id,
                                            'workspace_id', w.workspace_id));
  RETURN jsonb_build_object('assignment_id', v_id, 'task_id', w.id,
                            'agent_profile_id', ap.id, 'workspace_id', w.workspace_id,
                            'status', 'active');
EXCEPTION
  WHEN OTHERS THEN
    RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'create_assignment', SQLSTATE;
    RAISE;
END
$fn$;
