-- =============================================================================
-- DRAFT FRAGMENT — NOT READY TO RUN. NOT DEPLOYABLE ALONE. DO NOT APPLY.
--
-- OPS-V1-05-S2: controller-facing functions of the future SAM controller
-- migration (OMS 009). Contract: contracts/operations/v1/controller-oms-api.md
-- §2.3–§2.7, §3.1. Depends on apps/sam-controller/sql/009_controller_schema.sql
-- and on existing OMS objects verified in the live schema-only dump
-- /home/sam-ops/reviews/oms-schema-controller.sql (SHA256 d7f939d7…).
--
-- Contains: six controller functions (oms.controller_*) and the oms_private
-- helpers they strictly need. Does NOT contain: runner (job_*) or operator
-- (operator_*) functions, widened operation lists in
-- oms_private.idempotency_begin / api_request_operation_check /
-- api_allowed_control_role_operation_check, any GRANT, BEGIN/COMMIT or ledger
-- row. Every function below has PUBLIC EXECUTE revoked; no role is granted
-- anything here. Unresolved compile/runtime dependencies: SCHEMA_NOTES.md.
--
-- Scope: admitted F4 technical pilot; one fixed slot 'vps-intensive'; no merge.
-- Error codes follow OMS-008: SAM02 not available, SAM03 invalid input,
-- SAM07 access denied (identical for missing and out-of-scope), SAM08 actor
-- binding changed. Idempotency keys: OMS-008 format (no '/'), contract tag
-- 'v1' is part of every payload hash.
-- =============================================================================

SET search_path TO pg_catalog, pg_temp;

-- -----------------------------------------------------------------------------
-- Helpers (oms_private)
-- -----------------------------------------------------------------------------

-- Lock order step 1: the single slot. Namespace 1396788540 is new (OMS-008 uses
-- 1396788529..1396788531); see SCHEMA_NOTES.md.
CREATE FUNCTION oms_private.controller_lock_slot() RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(1396788540, pg_catalog.hashtext('vps-intensive'));
END
$fn$;

-- Re-resolve the controller after a lock wait and re-check control authority
-- (same pattern as create_pipeline_task / assign_reviewer).
CREATE FUNCTION oms_private.controller_recheck_actor(p_now timestamp with time zone, p_prev oms.db_login_binding,
    p_workspace_id uuid, p_operation text, p_project_id uuid) RETURNS oms.db_login_binding
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  a2 oms.db_login_binding;
BEGIN
  a2 := oms_private.resolve_actor(p_now, 'agent');
  IF a2.id IS DISTINCT FROM p_prev.id OR a2.principal_id IS DISTINCT FROM p_prev.principal_id
     OR a2.agent_profile_id IS DISTINCT FROM p_prev.agent_profile_id
     OR a2.agent_deployment_id IS DISTINCT FROM p_prev.agent_deployment_id THEN
    RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
  END IF;
  PERFORM oms_private.assert_control_actor(p_now, a2, p_workspace_id, p_operation, p_project_id);
  RETURN a2;
END
$fn$;

-- Route admission for exactly (route, deployment); fails closed (API §2.1, §3.1).
CREATE FUNCTION oms_private.controller_assert_route(p_model_route_id uuid, p_deployment_id uuid)
    RETURNS oms.route_admission
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  v oms.route_admission;
  r oms.model_route;
BEGIN
  IF p_model_route_id IS NULL OR p_deployment_id IS NULL THEN
    RAISE EXCEPTION 'route not admitted' USING ERRCODE = 'SAM02';
  END IF;
  SELECT ra.* INTO v FROM oms.route_admission ra
   WHERE ra.model_route_id = p_model_route_id AND ra.agent_deployment_id = p_deployment_id
     AND ra.revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'route not admitted' USING ERRCODE = 'SAM02';
  END IF;
  SELECT mr.* INTO r FROM oms.model_route mr WHERE mr.id = p_model_route_id;
  IF NOT FOUND OR r.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'route not active' USING ERRCODE = 'SAM02';
  END IF;
  IF v.quota_basis = 'free' THEN
    IF r.free_only IS NOT TRUE THEN
      RAISE EXCEPTION 'route not free only' USING ERRCODE = 'SAM02';
    END IF;
    IF r.fallback_policy NOT IN ('none', 'free_only') THEN
      RAISE EXCEPTION 'paid fallback forbidden' USING ERRCODE = 'SAM02';
    END IF;
  ELSIF v.quota_basis = 'native_subscription' THEN
    IF r.free_only IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'route basis inconsistent' USING ERRCODE = 'SAM02';
    END IF;
    IF r.fallback_policy IS DISTINCT FROM 'none' THEN
      RAISE EXCEPTION 'fallback not allowed' USING ERRCODE = 'SAM02';
    END IF;
  ELSE
    RAISE EXCEPTION 'quota basis unknown' USING ERRCODE = 'SAM02';
  END IF;
  RETURN v;
END
$fn$;

-- Capability threshold [D in API]: verified and not 'unverified'.
CREATE FUNCTION oms_private.controller_profile_has_capability(p_profile_id uuid, p_capability_id uuid)
    RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
  SELECT p_profile_id IS NOT NULL AND p_capability_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM oms.agent_capability ac
     WHERE ac.agent_profile_id = p_profile_id AND ac.capability_id = p_capability_id
       AND ac.proficiency <> 'unverified' AND ac.verified_at IS NOT NULL);
$fn$;

-- Blocking set of a work item (API §2.5): unresolved effects plus unknown tool
-- calls without a resolved linked effect.
CREATE FUNCTION oms_private.controller_work_item_blocking(p_work_item_id uuid) RETURNS integer
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
  SELECT (SELECT count(*) FROM oms.controller_effect ce
           WHERE ce.work_item_id = p_work_item_id AND ce.state IN ('intended', 'unknown'))::integer
       + (SELECT count(*) FROM oms.tool_call tc
            JOIN oms.execution_attempt ea ON ea.id = tc.execution_attempt_id
           WHERE ea.work_item_id = p_work_item_id AND tc.result_status = 'unknown'
             AND NOT EXISTS (SELECT 1 FROM oms.controller_effect ce
                              WHERE ce.tool_call_id = tc.id
                                AND ce.state IN ('confirmed_applied', 'confirmed_not_applied')))::integer;
$fn$;

-- Blocking set of one lease: its effects and unknown tool calls of its attempt.
CREATE FUNCTION oms_private.controller_lease_blocking(p_lease_id uuid, p_attempt_id uuid) RETURNS integer
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
  SELECT (SELECT count(*) FROM oms.controller_effect ce
           WHERE ce.lease_id = p_lease_id AND ce.state IN ('intended', 'unknown'))::integer
       + (SELECT count(*) FROM oms.tool_call tc
           WHERE p_attempt_id IS NOT NULL AND tc.execution_attempt_id = p_attempt_id
             AND tc.result_status = 'unknown'
             AND NOT EXISTS (SELECT 1 FROM oms.controller_effect ce
                              WHERE ce.tool_call_id = tc.id
                                AND ce.state IN ('confirmed_applied', 'confirmed_not_applied')))::integer;
$fn$;

-- ceased = exited checkpoint for this lease+fence OR operator cessation confirmation.
CREATE FUNCTION oms_private.controller_lease_ceased(p_lease_id uuid, p_fence bigint) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
  SELECT EXISTS (SELECT 1 FROM oms.controller_lease l
                  WHERE l.id = p_lease_id AND l.fence = p_fence AND l.cessation_confirmed_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM oms.controller_checkpoint c
                  WHERE c.lease_id = p_lease_id AND c.fence = p_fence AND c.phase = 'exited');
$fn$;

-- The lease's current attempt (S8B, tightened S8C). Never by time.
-- Review lease: its pinned reviewed attempt, (1, pinned) — semantics unchanged.
-- Execute lease (fresh, bound or resume): the set
--   {pinned/bound attempt, if any}
--   ∪ {every attempt on the lease's assignment with attempt_number >
--      prior_attempt_number (the reserve watermark), any profile}.
-- A resume pins the blocked attempt (number = watermark) and expects no newer one;
-- a fresh lease expects at most the one attempt its runner registered.
-- o_count = size of the set; o_attempt_id = its single member when o_count = 1
-- and that member belongs to the lease's runner profile. Any attempt by another
-- profile, or a second current attempt (even when one is already bound), yields
-- o_count >= 2 and o_attempt_id NULL. Callers fail closed on o_count > 1 and
-- must hold the fixed slot lock and the lease row lock.
CREATE FUNCTION oms_private.controller_lease_attempt(p_lease oms.controller_lease,
    OUT o_count integer, OUT o_attempt_id uuid)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
  WITH cand AS (
    SELECT ea.id, ea.agent_profile_id FROM oms.execution_attempt ea
     WHERE p_lease.operation_kind = 'execute'
       AND ea.assignment_id = p_lease.assignment_id
       AND ea.attempt_number > p_lease.prior_attempt_number
    UNION
    SELECT ea.id, ea.agent_profile_id FROM oms.execution_attempt ea
     WHERE ea.id = p_lease.execution_attempt_id
  )
  SELECT CASE WHEN p_lease.operation_kind = 'review' THEN 1
              WHEN coalesce(bool_or(c.agent_profile_id IS DISTINCT FROM p_lease.agent_profile_id), false)
                THEN greatest(count(*), 2)::integer
              ELSE count(*)::integer END,
         CASE WHEN p_lease.operation_kind = 'review' THEN p_lease.execution_attempt_id
              WHEN count(*) = 1
                   AND NOT coalesce(bool_or(c.agent_profile_id IS DISTINCT FROM p_lease.agent_profile_id), false)
                THEN min(c.id::text)::uuid END
    FROM cand c;
$fn$;

-- Runner identity for a deployment: active deployment, active profile and agent
-- principal, admitted binding for the capacity, member of an active agent group
-- of the workspace (same checks as create_pipeline_task / assign_reviewer).
CREATE FUNCTION oms_private.controller_runner_identity(p_now timestamp with time zone, p_deployment_id uuid,
    p_workspace_id uuid, p_capacity text, OUT o_profile_id uuid, OUT o_principal_id uuid)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  d oms.agent_deployment;
  ap oms.agent_profile;
BEGIN
  SELECT dp.* INTO d FROM oms.agent_deployment dp WHERE dp.id = p_deployment_id AND dp.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'runner not available' USING ERRCODE = 'SAM02'; END IF;
  SELECT ap0.* INTO ap FROM oms.agent_profile ap0
    JOIN oms.principal pr ON pr.id = ap0.principal_id AND pr.status = 'active' AND pr.principal_type = 'agent'
   WHERE ap0.id = d.agent_profile_id AND ap0.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'runner profile not available' USING ERRCODE = 'SAM02'; END IF;
  PERFORM oms_private.assert_admitted_agent(p_now, ap.principal_id, ap.id, d.id, p_capacity);
  IF NOT EXISTS (SELECT 1 FROM oms.agent_group_member gm JOIN oms.agent_group g ON g.id = gm.agent_group_id
                  WHERE gm.agent_profile_id = ap.id AND gm.membership_status = 'active' AND gm.valid_from <= p_now
                    AND (gm.valid_until IS NULL OR gm.valid_until > p_now)
                    AND g.workspace_id = p_workspace_id AND g.status = 'active') THEN
    RAISE EXCEPTION 'runner not available' USING ERRCODE = 'SAM02';
  END IF;
  o_profile_id := ap.id;
  o_principal_id := ap.principal_id;
END
$fn$;

-- Latest non-superseded evidence hash of an attempt produced by a principal.
CREATE FUNCTION oms_private.controller_subject_hash(p_attempt_id uuid, p_producer uuid) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
  SELECT er.content_hash FROM oms.evidence_ref er
   WHERE er.execution_attempt_id = p_attempt_id AND er.produced_by = p_producer
     AND er.content_hash ~ '^[0-9a-f]{64}$'
     AND NOT EXISTS (SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id = er.id)
   ORDER BY er.created_at DESC, er.id DESC LIMIT 1;
$fn$;

-- -----------------------------------------------------------------------------
-- 1. controller_get_dispatch_facts (read)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.controller_get_dispatch_facts(p_project_id uuid, p_task_class_id uuid, p_operation_kind text,
    p_work_item_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := statement_timestamp();
  a oms.db_login_binding;
  v_ws uuid;
  w oms.work_item;
  v_class uuid;
  v_cap uuid;
  v_cap_code text;
  v_deployments jsonb; v_routes jsonb; v_admissions jsonb;
  v_operation jsonb := NULL; v_attempt jsonb := NULL; v_resume jsonb := NULL;
  v_open oms.controller_lease;
  v_slot jsonb;
  e oms.execution_attempt;
  v_exec_dep uuid; v_exec_principal uuid;
  v_criteria_version integer := NULL;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  SELECT pj.workspace_id INTO v_ws FROM oms.project pj WHERE pj.id = p_project_id;
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_get_dispatch_facts', p_project_id);
  IF p_operation_kind IS NULL OR p_operation_kind NOT IN ('execute', 'review') THEN
    RAISE EXCEPTION 'invalid operation kind' USING ERRCODE = 'SAM03';
  END IF;
  v_class := p_task_class_id;
  IF p_work_item_id IS NOT NULL THEN
    SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = p_work_item_id AND wi.project_id = p_project_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
    IF p_task_class_id IS DISTINCT FROM w.task_class_id THEN
      RAISE EXCEPTION 'task class does not match work item' USING ERRCODE = 'SAM03';
    END IF;
    v_class := w.task_class_id;
  END IF;

  SELECT CASE WHEN p_operation_kind = 'execute' THEN tc.execute_capability_id ELSE tc.review_capability_id END
    INTO v_cap FROM oms.task_class tc WHERE tc.id = v_class AND tc.status = 'active';
  SELECT c.code INTO v_cap_code FROM oms.capability c WHERE c.id = v_cap;

  WITH dep AS (
    SELECT d.id AS deployment_id, ap.id AS profile_id, ap.principal_id, d.status
      FROM oms.agent_deployment d
      JOIN oms.agent_profile ap ON ap.id = d.agent_profile_id
     WHERE EXISTS (SELECT 1 FROM oms.agent_group_member gm JOIN oms.agent_group g ON g.id = gm.agent_group_id
                    WHERE gm.agent_profile_id = ap.id AND gm.membership_status = 'active' AND gm.valid_from <= n
                      AND (gm.valid_until IS NULL OR gm.valid_until > n)
                      AND g.workspace_id = v_ws AND g.status = 'active')
  ), bind AS (
    SELECT dep.deployment_id, count(b.id) AS cnt, bool_and(b.can_execute) AS can_execute, bool_and(b.can_review) AS can_review
      FROM dep
      LEFT JOIN oms.db_login_binding b
        ON b.agent_deployment_id = dep.deployment_id AND b.agent_profile_id = dep.profile_id
       AND b.principal_id = dep.principal_id AND b.capacity = 'agent'
       AND b.valid_from <= n AND b.admitted_at IS NOT NULL AND b.admitted_at <= n
       AND (b.expires_at IS NULL OR b.expires_at > n) AND (b.revoked_at IS NULL OR b.revoked_at > n)
       AND EXISTS (SELECT 1 FROM oms.principal pr WHERE pr.id = b.principal_id AND pr.status = 'active')
       AND EXISTS (SELECT 1 FROM oms.agent_profile apx WHERE apx.id = b.agent_profile_id AND apx.status = 'active')
     GROUP BY dep.deployment_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'deployment_id', dep.deployment_id, 'agent_profile_id', dep.profile_id, 'principal_id', dep.principal_id,
           'status', dep.status,
           'admitted', CASE WHEN bind.cnt = 1 THEN true ELSE NULL END,
           'can_execute', CASE WHEN bind.cnt = 1 THEN bind.can_execute ELSE NULL END,
           'can_review', CASE WHEN bind.cnt = 1 THEN bind.can_review ELSE NULL END,
           'capabilities', coalesce((SELECT jsonb_agg(c.code ORDER BY c.code)
                                       FROM oms.agent_capability ac JOIN oms.capability c ON c.id = ac.capability_id
                                      WHERE ac.agent_profile_id = dep.profile_id
                                        AND ac.proficiency <> 'unverified' AND ac.verified_at IS NOT NULL), '[]'::jsonb))
           ORDER BY dep.deployment_id), '[]'::jsonb)
    INTO v_deployments
    FROM dep JOIN bind ON bind.deployment_id = dep.deployment_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object('model_route_id', ra.model_route_id,
           'agent_deployment_id', ra.agent_deployment_id, 'quota_basis', ra.quota_basis, 'admitted', true)
           ORDER BY ra.model_route_id, ra.agent_deployment_id), '[]'::jsonb)
    INTO v_admissions
    FROM oms.route_admission ra
   WHERE ra.revoked_at IS NULL
     AND ra.agent_deployment_id IN (SELECT (x->>'deployment_id')::uuid FROM jsonb_array_elements(v_deployments) x);

  SELECT coalesce(jsonb_agg(jsonb_build_object('model_route_id', mr.id, 'status', mr.status,
           'free_only', mr.free_only, 'fallback_policy', mr.fallback_policy) ORDER BY mr.id), '[]'::jsonb)
    INTO v_routes
    FROM oms.model_route mr
   WHERE mr.id IN (SELECT (x->>'model_route_id')::uuid FROM jsonb_array_elements(v_admissions) x);

  IF p_work_item_id IS NOT NULL THEN
    SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.work_item_id = w.id
     ORDER BY ea.attempt_number DESC LIMIT 1;
    IF e.id IS NOT NULL THEN
      SELECT s.agent_deployment_id INTO v_exec_dep FROM oms.assignment s WHERE s.id = e.assignment_id;
      SELECT ap.principal_id INTO v_exec_principal FROM oms.agent_profile ap WHERE ap.id = e.agent_profile_id;
      v_attempt := jsonb_build_object('attempt_id', e.id, 'attempt_number', e.attempt_number, 'status', e.status,
        'assignment_id', e.assignment_id, 'executor_deployment_id', v_exec_dep,
        'executor_profile_id', e.agent_profile_id, 'executor_principal_id', v_exec_principal,
        'subject_hash', oms_private.controller_subject_hash(e.id, v_exec_principal));
    END IF;
    IF p_operation_kind = 'execute' THEN
      SELECT jsonb_build_object('operation_id', s.id, 'kind', 'execute', 'work_item_id', s.work_item_id,
               'agent_deployment_id', s.agent_deployment_id, 'agent_profile_id', s.agent_profile_id)
        INTO v_operation
        FROM oms.assignment s WHERE s.work_item_id = w.id AND s.assignment_status = 'active';
      SELECT jsonb_build_object('lease_id', pl.id, 'attempt_id', pl.execution_attempt_id, 'checkpoint_id', cp.id,
               'native_session_ref', cp.native_session_ref, 'last_safe_step', cp.last_safe_step)
        INTO v_resume
        FROM oms.controller_lease pl
        JOIN oms.assignment s ON s.id = pl.assignment_id AND s.work_item_id = w.id AND s.assignment_status = 'active'
        JOIN LATERAL (SELECT c.* FROM oms.controller_checkpoint c
                       WHERE c.lease_id = pl.id AND c.phase = 'paused' AND c.native_session_ref IS NOT NULL
                       ORDER BY c.generation DESC LIMIT 1) cp ON true
       WHERE pl.release_outcome = 'paused'
       ORDER BY pl.released_at DESC LIMIT 1;
    ELSE
      -- R7: criteria version for the reviewer handoff (assign_reviewer
      -- p_criteria_version). Same semantics as OMS record_review_result and
      -- record_human_decision: the work item's latest
      -- acceptance_criterion.criteria_version (unique per work item, version,
      -- ordinal). NULL when the work item has no criteria: the caller denies.
      SELECT max(c.criteria_version) INTO v_criteria_version
        FROM oms.acceptance_criterion c WHERE c.work_item_id = w.id;
      SELECT jsonb_build_object('operation_id', ra.id, 'kind', 'review', 'work_item_id', ra.work_item_id,
               'attempt_id', ra.execution_attempt_id, 'agent_deployment_id', rad.agent_deployment_id,
               'reviewer_principal_id', ra.reviewer_principal_id)
        INTO v_operation
        FROM oms.review_assignment ra
        JOIN oms.review_assignment_deployment rad ON rad.review_assignment_id = ra.id
       WHERE ra.work_item_id = w.id AND ra.status IN ('pending', 'in_progress')
       ORDER BY ra.assigned_at DESC LIMIT 1;
    END IF;
  END IF;

  -- Slot: boolean across projects; details only for this project.
  SELECT l.* INTO v_open FROM oms.controller_lease l WHERE l.slot_code = 'vps-intensive' AND l.released_at IS NULL;
  v_slot := jsonb_build_object('busy', v_open.id IS NOT NULL);
  IF v_open.id IS NOT NULL AND v_open.project_id = p_project_id THEN
    v_slot := v_slot || jsonb_build_object('lease_id', v_open.id, 'fence', v_open.fence, 'state', v_open.state,
      'expired', v_open.lease_expires_at <= n);
  END IF;

  RETURN jsonb_build_object(
    'contract', 'v1',
    'controller', jsonb_build_object('deployment_id', a.agent_deployment_id,
                                     'agent_profile_id', a.agent_profile_id, 'principal_id', a.principal_id),
    'operation_kind', p_operation_kind,
    'task_class_id', v_class,
    'required_capability', v_cap_code,
    'deployments', v_deployments,
    'routes', v_routes,
    'route_admissions', v_admissions,
    'work_item_id', p_work_item_id,
    'operation', v_operation,
    'attempt', v_attempt,
    'resume', v_resume,
    'blocking_count', CASE WHEN p_work_item_id IS NULL THEN NULL
                           ELSE oms_private.controller_work_item_blocking(p_work_item_id) END,
    'criteria_version', v_criteria_version,   -- R7: review with a work item only, else NULL
    'slot', v_slot);
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_get_dispatch_facts', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_get_dispatch_facts', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 2. controller_reserve_slot (mutation)
-- -----------------------------------------------------------------------------
-- R2C: p_candidate_id pins the exact target returned by controller_next_work:
-- execute (fresh or resume) = the work item's active assignment id; review = the
-- pending review_assignment id. A stale or different id is SAM02; no other row
-- is ever substituted.
CREATE FUNCTION oms.controller_reserve_slot(p_idempotency_key text, p_work_item_id uuid, p_operation_kind text,
    p_deployment_id uuid, p_model_route_id uuid, p_lease_seconds integer, p_candidate_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  h text; r record;
  v_ws uuid; v_project uuid;
  w oms.work_item;
  v_capacity text;
  v_runner record;
  v_cap uuid;
  v_adm oms.route_admission;
  v_prior integer;
  s oms.assignment;
  e oms.execution_attempt;
  ra oms.review_assignment;
  v_rad_dep uuid;
  v_exec_dep uuid; v_exec_profile uuid; v_exec_principal uuid;
  v_hash text;
  v_resume_lease uuid; v_resume_cp uuid;
  v_attempt uuid;
  l oms.controller_lease;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('controller_reserve_slot', jsonb_build_object('contract', 'v1',
        'work_item_id', p_work_item_id, 'operation_kind', p_operation_kind, 'deployment_id', p_deployment_id,
        'model_route_id', p_model_route_id, 'lease_seconds', p_lease_seconds, 'candidate_id', p_candidate_id));
  SELECT wi.workspace_id, wi.project_id INTO v_ws, v_project FROM oms.work_item wi WHERE wi.id = p_work_item_id;
  -- Authority precedes replay; missing and out-of-scope give the same SAM07.
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_reserve_slot', v_project);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'controller_reserve_slot', p_idempotency_key, h);
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, v_ws, 'controller_reserve_slot', v_project);
  IF r.o_replay THEN RETURN r.o_saved_result || jsonb_build_object('replayed', true); END IF;

  IF p_operation_kind IS NULL OR p_operation_kind NOT IN ('execute', 'review') THEN
    RAISE EXCEPTION 'invalid operation kind' USING ERRCODE = 'SAM03';
  END IF;
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'invalid lease seconds' USING ERRCODE = 'SAM03';
  END IF;
  IF p_deployment_id IS NULL OR p_model_route_id IS NULL THEN
    RAISE EXCEPTION 'deployment and route are required' USING ERRCODE = 'SAM03';
  END IF;
  IF p_candidate_id IS NULL THEN
    RAISE EXCEPTION 'candidate id is required' USING ERRCODE = 'SAM03';
  END IF;
  v_capacity := CASE WHEN p_operation_kind = 'execute' THEN 'executor' ELSE 'reviewer' END;

  -- Lock order: slot, (no lease row yet), work item, assignment / review rows.
  PERFORM oms_private.controller_lock_slot();
  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = p_work_item_id FOR UPDATE;
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, w.workspace_id, 'controller_reserve_slot', w.project_id);

  IF oms_private.controller_work_item_blocking(w.id) > 0 THEN
    RAISE EXCEPTION 'effects unresolved' USING ERRCODE = 'SAM02';
  END IF;

  -- Runner identity: admitted, in a workspace agent group, never the controller.
  SELECT * INTO v_runner FROM oms_private.controller_runner_identity(n, p_deployment_id, w.workspace_id, v_capacity);
  IF a.agent_deployment_id IS NULL OR a.agent_profile_id IS NULL OR a.principal_id IS NULL THEN
    RAISE EXCEPTION 'controller identity missing' USING ERRCODE = 'SAM02';
  END IF;
  IF p_deployment_id = a.agent_deployment_id OR v_runner.o_profile_id = a.agent_profile_id
     OR v_runner.o_principal_id = a.principal_id THEN
    RAISE EXCEPTION 'target is controller' USING ERRCODE = 'SAM02';
  END IF;

  -- Required capability from the task class (server-derived).
  SELECT CASE WHEN p_operation_kind = 'execute' THEN tc.execute_capability_id ELSE tc.review_capability_id END
    INTO v_cap FROM oms.task_class tc WHERE tc.id = w.task_class_id AND tc.status = 'active';
  IF v_cap IS NULL THEN RAISE EXCEPTION 'capability unknown' USING ERRCODE = 'SAM02'; END IF;
  IF NOT oms_private.controller_profile_has_capability(v_runner.o_profile_id, v_cap) THEN
    RAISE EXCEPTION 'capability missing' USING ERRCODE = 'SAM02';
  END IF;

  v_adm := oms_private.controller_assert_route(p_model_route_id, p_deployment_id);

  SELECT coalesce(max(ea.attempt_number), 0) INTO v_prior FROM oms.execution_attempt ea WHERE ea.work_item_id = w.id;

  IF p_operation_kind = 'execute' THEN
    SELECT s0.* INTO s FROM oms.assignment s0
     WHERE s0.work_item_id = w.id AND s0.assignment_status = 'active' FOR UPDATE;
    -- R2C: the active assignment must be exactly the pinned candidate (fresh and
    -- resume alike); a stale or different id is refused, never substituted.
    IF NOT FOUND OR s.id IS DISTINCT FROM p_candidate_id
       OR s.agent_deployment_id IS DISTINCT FROM p_deployment_id
       OR s.agent_profile_id IS DISTINCT FROM v_runner.o_profile_id
       OR s.assigned_at > n OR (s.due_at IS NOT NULL AND s.due_at <= n) THEN
      RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
    END IF;
    IF w.status = 'assigned' THEN
      -- R2A: fresh execute, same rules as controller_next_work, re-checked under
      -- the slot lock: no attempt on the work item at all, and no earlier lease on
      -- this assignment except ones released 'not_started' (so no automatic
      -- reserve after aborted_before_attempt, failed, cancelled, completed or an
      -- open lease). A caller-supplied old work item id cannot bypass this.
      IF EXISTS (SELECT 1 FROM oms.execution_attempt ea WHERE ea.work_item_id = w.id)
         OR EXISTS (SELECT 1 FROM oms.controller_lease pl
                     WHERE pl.assignment_id = s.id
                       AND (pl.released_at IS NULL OR pl.release_outcome <> 'not_started')) THEN
        RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
      END IF;
      v_attempt := NULL;
    ELSIF w.status = 'blocked' THEN
      -- Explicit resume route (separate from discovery): only from the latest
      -- lease of this assignment released 'paused' with a paused checkpoint.
      SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.work_item_id = w.id
       ORDER BY ea.attempt_number DESC LIMIT 1 FOR UPDATE;
      IF e.id IS NULL OR e.assignment_id IS DISTINCT FROM s.id OR e.status <> 'blocked' THEN
        RAISE EXCEPTION 'resume reference missing' USING ERRCODE = 'SAM02';
      END IF;
      SELECT pl.id, cp.id INTO v_resume_lease, v_resume_cp
        FROM oms.controller_lease pl
        JOIN LATERAL (SELECT c.id FROM oms.controller_checkpoint c
                       WHERE c.lease_id = pl.id AND c.phase = 'paused' AND c.native_session_ref IS NOT NULL
                       ORDER BY c.generation DESC LIMIT 1) cp ON true
       WHERE pl.assignment_id = s.id AND pl.release_outcome = 'paused' AND pl.execution_attempt_id = e.id
       ORDER BY pl.released_at DESC LIMIT 1;
      IF v_resume_lease IS NULL OR v_resume_cp IS NULL THEN
        RAISE EXCEPTION 'resume reference missing' USING ERRCODE = 'SAM02';
      END IF;
      v_attempt := e.id;
    ELSE
      RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
    END IF;
  ELSE
    IF w.status IS DISTINCT FROM 'in_review' THEN
      RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
    END IF;
    -- R2C: exactly the pinned review assignment of this work item, locked; never
    -- another pending review of the same work item/deployment.
    SELECT ra0.* INTO ra FROM oms.review_assignment ra0
     WHERE ra0.id = p_candidate_id AND ra0.work_item_id = w.id FOR UPDATE;
    IF ra.id IS NULL OR ra.reviewer_principal_id IS DISTINCT FROM v_runner.o_principal_id
       OR ra.assigned_at > n OR (ra.due_at IS NOT NULL AND ra.due_at <= n) THEN
      RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
    END IF;
    SELECT rad.agent_deployment_id INTO v_rad_dep FROM oms.review_assignment_deployment rad
     WHERE rad.review_assignment_id = ra.id;
    -- R2A: fresh review only (pending, matching discovery), and no earlier lease on
    -- this review assignment except ones released 'not_started'.
    IF ra.status <> 'pending' OR v_rad_dep IS DISTINCT FROM p_deployment_id
       OR EXISTS (SELECT 1 FROM oms.controller_lease pl
                   WHERE pl.review_assignment_id = ra.id
                     AND (pl.released_at IS NULL OR pl.release_outcome <> 'not_started')) THEN
      RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
    END IF;
    SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id = ra.execution_attempt_id AND ea.work_item_id = w.id FOR UPDATE;
    IF e.id IS NULL OR e.status NOT IN ('succeeded', 'partial')
       OR e.id IS DISTINCT FROM (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id = w.id
                                  ORDER BY z.attempt_number DESC LIMIT 1) THEN
      RAISE EXCEPTION 'review target not available' USING ERRCODE = 'SAM02';
    END IF;
    SELECT s0.agent_deployment_id INTO v_exec_dep FROM oms.assignment s0 WHERE s0.id = e.assignment_id;
    v_exec_profile := e.agent_profile_id;
    SELECT ap.principal_id INTO v_exec_principal FROM oms.agent_profile ap WHERE ap.id = v_exec_profile;
    IF v_exec_dep IS NULL OR v_exec_profile IS NULL OR v_exec_principal IS NULL THEN
      RAISE EXCEPTION 'attempt metadata missing' USING ERRCODE = 'SAM02';
    END IF;
    IF v_exec_dep = p_deployment_id OR v_exec_profile = v_runner.o_profile_id
       OR v_exec_principal = v_runner.o_principal_id THEN
      RAISE EXCEPTION 'reviewer is not independent' USING ERRCODE = 'SAM02';
    END IF;
    v_hash := oms_private.controller_subject_hash(e.id, v_exec_principal);
    IF v_hash IS NULL THEN RAISE EXCEPTION 'subject hash missing' USING ERRCODE = 'SAM02'; END IF;
    v_attempt := e.id;
  END IF;

  -- Single slot: busy is a normal answer and does not consume the key.
  IF EXISTS (SELECT 1 FROM oms.controller_lease x WHERE x.slot_code = 'vps-intensive' AND x.released_at IS NULL) THEN
    RETURN jsonb_build_object('outcome', 'busy');
  END IF;

  INSERT INTO oms.controller_lease(project_id, work_item_id, operation_kind, assignment_id, review_assignment_id,
      agent_deployment_id, agent_profile_id, principal_id, model_route_id, route_admission_id, quota_basis,
      execution_attempt_id, prior_attempt_number, subject_hash,
      executor_deployment_id, executor_profile_id, executor_principal_id,
      resume_of_lease_id, resume_checkpoint_id, state, lease_seconds, lease_expires_at, reserved_by, reserved_at)
  VALUES (w.project_id, w.id, p_operation_kind,
      CASE WHEN p_operation_kind = 'execute' THEN s.id END,
      CASE WHEN p_operation_kind = 'review' THEN ra.id END,
      p_deployment_id, v_runner.o_profile_id, v_runner.o_principal_id, p_model_route_id, v_adm.id, v_adm.quota_basis,
      v_attempt, v_prior, v_hash,
      v_exec_dep, CASE WHEN p_operation_kind = 'review' THEN v_exec_profile END, v_exec_principal,
      v_resume_lease, v_resume_cp, 'reserved', p_lease_seconds,
      n + make_interval(secs => p_lease_seconds), a.principal_id, n)
  RETURNING * INTO l;

  PERFORM oms_private.append_audit(n, a.principal_id, 'controller_slot_reserved', 'controller_lease', l.id,
    p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('fence', l.fence, 'work_item_id', l.work_item_id,
      'operation_kind', l.operation_kind, 'agent_deployment_id', l.agent_deployment_id,
      'model_route_id', l.model_route_id, 'quota_basis', l.quota_basis));

  v_result := jsonb_build_object('contract', 'v1', 'outcome', 'reserved', 'lease_id', l.id, 'fence', l.fence,
    'lease_expires_at', l.lease_expires_at, 'work_item_id', l.work_item_id, 'operation_kind', l.operation_kind,
    'assignment_id', l.assignment_id, 'review_assignment_id', l.review_assignment_id,
    'agent_deployment_id', l.agent_deployment_id, 'attempt_id', l.execution_attempt_id,
    'subject_hash', l.subject_hash, 'prior_attempt_number', l.prior_attempt_number,
    'resume_of_lease_id', l.resume_of_lease_id, 'resume_checkpoint_id', l.resume_checkpoint_id);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'controller_reserve_slot', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_reserve_slot', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_reserve_slot', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 3. controller_request_stop (mutation)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.controller_request_stop(p_idempotency_key text, p_lease_id uuid, p_fence bigint, p_mode text,
    p_reason text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  h text; r record;
  v_ws uuid; v_project uuid;
  l oms.controller_lease;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('controller_request_stop', jsonb_build_object('contract', 'v1',
        'lease_id', p_lease_id, 'fence', p_fence, 'mode', p_mode, 'reason', p_reason));
  SELECT l0.project_id, wi.workspace_id INTO v_project, v_ws
    FROM oms.controller_lease l0 JOIN oms.work_item wi ON wi.id = l0.work_item_id WHERE l0.id = p_lease_id;
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_request_stop', v_project);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'controller_request_stop', p_idempotency_key, h);
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, v_ws, 'controller_request_stop', v_project);
  IF r.o_replay THEN RETURN r.o_saved_result; END IF;

  IF p_mode IS NULL OR p_mode NOT IN ('pause', 'cancel') THEN
    RAISE EXCEPTION 'invalid stop mode' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.check_text('reason', p_reason, 1, 500);
  PERFORM oms_private.assert_redacted_json('stop reason', jsonb_build_object('reason', p_reason), 4096, 'object');

  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, v_ws, 'controller_request_stop', l.project_id);

  -- Raise only: NULL -> pause|cancel, pause -> cancel; never lower.
  IF l.stop_mode IS NULL OR (l.stop_mode = 'pause' AND p_mode = 'cancel') THEN
    UPDATE oms.controller_lease SET stop_mode = p_mode, stop_requested_at = n, stop_reason = p_reason
     WHERE id = l.id RETURNING * INTO l;
    PERFORM oms_private.append_audit(n, a.principal_id, 'controller_stop_requested', 'controller_lease', l.id,
      p_reason => p_reason, p_policy_ref => 'OPS-V1-05',
      p_payload => jsonb_build_object('fence', l.fence, 'stop_mode', l.stop_mode));
  END IF;

  v_result := jsonb_build_object('contract', 'v1', 'lease_id', l.id, 'fence', l.fence, 'stop_mode', l.stop_mode,
    'stop_requested_at', l.stop_requested_at, 'state', l.state);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'controller_request_stop', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_request_stop', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_request_stop', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 4. controller_release_slot (mutation; proof-based)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.controller_release_slot(p_idempotency_key text, p_lease_id uuid, p_fence bigint, p_outcome text)
    RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  h text; r record;
  v_ws uuid; v_project uuid;
  l oms.controller_lease;
  e oms.execution_attempt;
  ra oms.review_assignment;
  v_candidates integer;
  v_candidate uuid;
  v_ok boolean := false;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('controller_release_slot', jsonb_build_object('contract', 'v1',
        'lease_id', p_lease_id, 'fence', p_fence, 'outcome', p_outcome));
  SELECT l0.project_id, wi.workspace_id INTO v_project, v_ws
    FROM oms.controller_lease l0 JOIN oms.work_item wi ON wi.id = l0.work_item_id WHERE l0.id = p_lease_id;
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_release_slot', v_project);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'controller_release_slot', p_idempotency_key, h);
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, v_ws, 'controller_release_slot', v_project);
  IF r.o_replay THEN RETURN r.o_saved_result; END IF;

  IF p_outcome IS NULL OR p_outcome NOT IN ('not_started', 'aborted_before_attempt', 'completed', 'paused',
                                            'cancelled', 'failed') THEN
    RAISE EXCEPTION 'invalid release outcome' USING ERRCODE = 'SAM03';
  END IF;

  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, v_ws, 'controller_release_slot', l.project_id);

  IF p_outcome = 'not_started' THEN
    -- Serialized with job_claim_start by the slot lock and the lease row lock.
    IF l.state <> 'reserved' OR l.start_claimed_at IS NOT NULL THEN
      RAISE EXCEPTION 'lease was claimed' USING ERRCODE = 'SAM02';
    END IF;
    v_ok := true;
  ELSE
    IF l.start_claimed_at IS NULL THEN
      RAISE EXCEPTION 'lease was not claimed' USING ERRCODE = 'SAM02';
    END IF;
    IF NOT oms_private.controller_lease_ceased(l.id, l.fence) THEN
      RAISE EXCEPTION 'runner cessation not proven' USING ERRCODE = 'SAM02';
    END IF;

    IF l.operation_kind = 'execute' THEN
      -- Derive exactly one current attempt under the slot + lease locks (covers a
      -- runner that crashed after register_attempt but before its first
      -- checkpoint, and an unexpected later attempt even when one is already
      -- bound or pinned); ambiguous fails closed; a unique result is bound once
      -- so the blocking check below includes that attempt's unknown tool calls.
      SELECT o_count, o_attempt_id INTO v_candidates, v_candidate FROM oms_private.controller_lease_attempt(l);
      IF v_candidates > 1 THEN
        RAISE EXCEPTION 'attempt binding ambiguous' USING ERRCODE = 'SAM02';
      ELSIF v_candidates = 1 AND l.execution_attempt_id IS NULL THEN
        UPDATE oms.controller_lease SET execution_attempt_id = v_candidate WHERE id = l.id RETURNING * INTO l;
      END IF;
      IF oms_private.controller_lease_blocking(l.id, l.execution_attempt_id) > 0 THEN
        RAISE EXCEPTION 'effects unresolved' USING ERRCODE = 'SAM02';
      END IF;
      IF l.execution_attempt_id IS NULL THEN
        v_ok := p_outcome = 'aborted_before_attempt';
      ELSE
        SELECT ea.* INTO e FROM oms.execution_attempt ea
         WHERE ea.id = l.execution_attempt_id AND ea.assignment_id = l.assignment_id FOR UPDATE;
        IF e.id IS NULL OR e.status IN ('queued', 'running') THEN
          RAISE EXCEPTION 'attempt still open' USING ERRCODE = 'SAM02';
        END IF;
        v_ok := CASE p_outcome
          WHEN 'completed' THEN e.status IN ('succeeded', 'partial')
          WHEN 'cancelled' THEN e.status = 'cancelled'
          WHEN 'failed' THEN e.status IN ('failed', 'abandoned')
          WHEN 'paused' THEN e.status = 'blocked' AND l.stop_requested_at IS NOT NULL AND EXISTS (
                 SELECT 1 FROM oms.controller_checkpoint c
                  WHERE c.lease_id = l.id AND c.fence = l.fence AND c.phase = 'paused'
                    AND c.native_session_ref IS NOT NULL AND c.recorded_at > l.stop_requested_at)
          ELSE false END;
      END IF;
    ELSE
      IF oms_private.controller_lease_blocking(l.id, l.execution_attempt_id) > 0 THEN
        RAISE EXCEPTION 'effects unresolved' USING ERRCODE = 'SAM02';
      END IF;
      SELECT ra0.* INTO ra FROM oms.review_assignment ra0 WHERE ra0.id = l.review_assignment_id FOR UPDATE;
      IF ra.id IS NULL OR ra.status IN ('pending', 'in_progress') THEN
        RAISE EXCEPTION 'review still open' USING ERRCODE = 'SAM02';
      END IF;
      v_ok := CASE p_outcome
        WHEN 'completed' THEN ra.status = 'completed' AND ra.execution_attempt_id = l.execution_attempt_id
                              AND ra.reviewed_subject_hash = l.subject_hash
        WHEN 'failed' THEN ra.status = 'completed' AND (ra.execution_attempt_id IS DISTINCT FROM l.execution_attempt_id
                              OR ra.reviewed_subject_hash IS DISTINCT FROM l.subject_hash)
        WHEN 'cancelled' THEN ra.status = 'cancelled'
        ELSE false END;
    END IF;
  END IF;

  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'release outcome not proven' USING ERRCODE = 'SAM02';
  END IF;

  UPDATE oms.controller_lease SET state = 'released', released_at = n, release_outcome = p_outcome,
         released_by = a.principal_id
   WHERE id = l.id RETURNING * INTO l;
  PERFORM oms_private.append_audit(n, a.principal_id, 'controller_slot_released', 'controller_lease', l.id,
    p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('fence', l.fence, 'outcome', l.release_outcome,
      'attempt_id', l.execution_attempt_id));

  v_result := jsonb_build_object('contract', 'v1', 'lease_id', l.id, 'fence', l.fence, 'outcome', l.release_outcome,
    'attempt_id', l.execution_attempt_id, 'released_at', l.released_at);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'controller_release_slot', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_release_slot', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_release_slot', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 5. controller_cancel_review (mutation)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.controller_cancel_review(p_idempotency_key text, p_review_assignment_id uuid, p_reason text,
    p_lease_id uuid DEFAULT NULL::uuid, p_fence bigint DEFAULT NULL::bigint) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  h text; r record;
  v_ws uuid; v_project uuid;
  l oms.controller_lease;
  ra oms.review_assignment;
  w oms.work_item;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('controller_cancel_review', jsonb_build_object('contract', 'v1',
        'review_assignment_id', p_review_assignment_id, 'reason', p_reason,
        'lease_id', p_lease_id, 'fence', p_fence));
  SELECT wi.workspace_id, wi.project_id INTO v_ws, v_project
    FROM oms.review_assignment ra0 JOIN oms.work_item wi ON wi.id = ra0.work_item_id
   WHERE ra0.id = p_review_assignment_id;
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_cancel_review', v_project);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'controller_cancel_review', p_idempotency_key, h);
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, v_ws, 'controller_cancel_review', v_project);
  IF r.o_replay THEN RETURN r.o_saved_result; END IF;

  PERFORM oms_private.check_text('reason', p_reason, 1, 500);
  PERFORM oms_private.assert_redacted_json('cancel reason', jsonb_build_object('reason', p_reason), 4096, 'object');
  IF (p_lease_id IS NULL) <> (p_fence IS NULL) THEN
    RAISE EXCEPTION 'lease and fence go together' USING ERRCODE = 'SAM03';
  END IF;

  -- Lock order: slot, lease, work item, review assignment.
  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.review_assignment_id = p_review_assignment_id AND l0.released_at IS NULL FOR UPDATE;
  IF l.id IS NULL THEN
    IF p_lease_id IS NOT NULL THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
  ELSE
    IF p_lease_id IS DISTINCT FROM l.id OR p_fence IS DISTINCT FROM l.fence THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
    IF NOT oms_private.controller_lease_ceased(l.id, l.fence) THEN
      RAISE EXCEPTION 'runner cessation not proven' USING ERRCODE = 'SAM02';
    END IF;
    IF oms_private.controller_lease_blocking(l.id, l.execution_attempt_id) > 0 THEN
      RAISE EXCEPTION 'effects unresolved' USING ERRCODE = 'SAM02';
    END IF;
  END IF;
  SELECT ra0.* INTO ra FROM oms.review_assignment ra0 WHERE ra0.id = p_review_assignment_id;
  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = ra.work_item_id FOR UPDATE;
  SELECT ra0.* INTO ra FROM oms.review_assignment ra0 WHERE ra0.id = p_review_assignment_id FOR UPDATE;
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, w.workspace_id, 'controller_cancel_review', w.project_id);
  IF ra.status NOT IN ('pending', 'in_progress') THEN
    RAISE EXCEPTION 'review not cancellable' USING ERRCODE = 'SAM02';
  END IF;

  -- Completion columns stay NULL (review_assignment_completion_check).
  UPDATE oms.review_assignment SET status = 'cancelled' WHERE id = ra.id;
  PERFORM oms_private.append_work_item_event(n, w.id, 'review_cancelled', a.principal_id, w.status, w.status,
    p_reason, 'OPS-V1-05', NULL, jsonb_build_object('review_assignment_id', ra.id,
      'attempt_id', ra.execution_attempt_id, 'lease_id', l.id));
  PERFORM oms_private.append_audit(n, a.principal_id, 'review_cancelled', 'review_assignment', ra.id,
    p_reason => p_reason, p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('lease_id', l.id, 'fence', l.fence));

  v_result := jsonb_build_object('contract', 'v1', 'review_assignment_id', ra.id, 'status', 'cancelled',
    'lease_id', l.id, 'fence', l.fence);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'controller_cancel_review', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_cancel_review', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_cancel_review', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 6. controller_recovery_snapshot (read; no parameters)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.controller_recovery_snapshot() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz;
  a oms.db_login_binding;
  l oms.controller_lease;
  v_ws uuid;
  v_prev_released timestamptz;
  v_exited boolean; v_ceased boolean;
  v_cp jsonb; v_effects jsonb; v_tool_calls jsonb;
  v_attempt_status text; v_review_status text;
  v_att_count integer; v_att_id uuid;
  v_post integer := 0;
BEGIN
  -- S8B: lock first, then take the time, resolve the caller and authorize the
  -- actual lease project; nothing computed before the wait is reused.
  -- Shared lock on the single slot so the snapshot is consistent with writers.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(1396788540, pg_catalog.hashtext('vps-intensive'));
  SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.slot_code = 'vps-intensive' AND l0.released_at IS NULL;
  SELECT wi.workspace_id INTO v_ws FROM oms.work_item wi WHERE wi.id = l.work_item_id;
  n := clock_timestamp();
  a := oms_private.resolve_actor(n, 'agent');
  -- No lease, or a lease outside the caller's scope: identical SAM07 (v_ws NULL when no lease).
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_recovery_snapshot', l.project_id);
  -- Current attempt, derived the same way as release (no binding here: read only).
  SELECT o_count, o_attempt_id INTO v_att_count, v_att_id FROM oms_private.controller_lease_attempt(l);

  v_exited := EXISTS (SELECT 1 FROM oms.controller_checkpoint c
                       WHERE c.lease_id = l.id AND c.fence = l.fence AND c.phase = 'exited');
  v_ceased := oms_private.controller_lease_ceased(l.id, l.fence);

  SELECT jsonb_build_object('generation', c.generation, 'phase', c.phase, 'last_safe_step', c.last_safe_step,
           'native_session_ref', c.native_session_ref, 'evidence_ids', to_jsonb(c.evidence_ids),
           'attempt_id', c.execution_attempt_id, 'recorded_at', c.recorded_at)
    INTO v_cp FROM oms.controller_checkpoint c WHERE c.lease_id = l.id ORDER BY c.generation DESC LIMIT 1;

  SELECT coalesce(jsonb_agg(jsonb_build_object('effect_id', ce.id, 'effect_key', ce.effect_key,
           'effect_kind', ce.effect_kind, 'target', ce.target, 'state', ce.state, 'tool_call_id', ce.tool_call_id)
           ORDER BY ce.intended_at), '[]'::jsonb)
    INTO v_effects FROM oms.controller_effect ce
   WHERE ce.lease_id = l.id AND ce.state IN ('intended', 'unknown');

  SELECT coalesce(jsonb_agg(jsonb_build_object('tool_call_id', tc.id, 'tool_code', tc.tool_code,
           'started_at', tc.started_at,
           'linked_effect_id', (SELECT ce.id FROM oms.controller_effect ce WHERE ce.tool_call_id = tc.id),
           'linked_effect_state', (SELECT ce.state FROM oms.controller_effect ce WHERE ce.tool_call_id = tc.id))
           ORDER BY tc.started_at), '[]'::jsonb)
    INTO v_tool_calls FROM oms.tool_call tc
    JOIN oms.execution_attempt ea ON ea.id = tc.execution_attempt_id
   WHERE ea.work_item_id = l.work_item_id AND tc.result_status = 'unknown'
     AND NOT EXISTS (SELECT 1 FROM oms.controller_effect ce WHERE ce.tool_call_id = tc.id
                      AND ce.state IN ('confirmed_applied', 'confirmed_not_applied'));

  SELECT ea.status INTO v_attempt_status FROM oms.execution_attempt ea WHERE ea.id = v_att_id;
  SELECT ra.status INTO v_review_status FROM oms.review_assignment ra WHERE ra.id = l.review_assignment_id;

  -- Detection of unfenced stale writes (API §3.5): rows on this assignment / review
  -- target created after the previous lease of the same target was released and
  -- before this lease's start claim.
  SELECT max(p.released_at) INTO v_prev_released FROM oms.controller_lease p
   WHERE p.id <> l.id AND p.released_at IS NOT NULL
     AND ((l.assignment_id IS NOT NULL AND p.assignment_id = l.assignment_id)
       OR (l.review_assignment_id IS NOT NULL AND p.review_assignment_id = l.review_assignment_id));
  IF v_prev_released IS NOT NULL THEN
    SELECT (SELECT count(*) FROM oms.tool_call tc JOIN oms.execution_attempt ea ON ea.id = tc.execution_attempt_id
             WHERE ea.work_item_id = l.work_item_id AND tc.created_at > v_prev_released
               AND tc.created_at < coalesce(l.start_claimed_at, n))
         + (SELECT count(*) FROM oms.evidence_ref er JOIN oms.execution_attempt ea ON ea.id = er.execution_attempt_id
             WHERE ea.work_item_id = l.work_item_id AND er.created_at > v_prev_released
               AND er.created_at < coalesce(l.start_claimed_at, n))
      INTO v_post;
  END IF;

  RETURN jsonb_build_object(
    'contract', 'v1',
    'lease', jsonb_build_object('lease_id', l.id, 'fence', l.fence, 'state', l.state,
      'work_item_id', l.work_item_id, 'operation_kind', l.operation_kind,
      'assignment_id', l.assignment_id, 'review_assignment_id', l.review_assignment_id,
      'agent_deployment_id', l.agent_deployment_id, 'model_route_id', l.model_route_id, 'quota_basis', l.quota_basis,
      'attempt_id', l.execution_attempt_id, 'subject_hash', l.subject_hash,
      'resume_of_lease_id', l.resume_of_lease_id, 'resume_checkpoint_id', l.resume_checkpoint_id,
      'start_claimed', l.start_claimed_at IS NOT NULL, 'start_instance_id', l.start_instance_id,
      'stop_mode', l.stop_mode, 'lease_expires_at', l.lease_expires_at),
    'expired', l.lease_expires_at <= n,
    'exited', v_exited,
    'ceased', v_ceased,
    'quarantined', l.start_claimed_at IS NOT NULL AND l.lease_expires_at <= n AND NOT v_ceased,
    'latest_checkpoint', v_cp,
    'attempt_status', v_attempt_status,
    'derived_attempt_id', v_att_id,
    'attempt_binding', CASE WHEN v_att_count > 1 THEN 'ambiguous'
                            WHEN l.execution_attempt_id IS NOT NULL THEN 'bound'
                            WHEN v_att_count = 1 THEN 'derived_unbound' ELSE 'none' END,
    'review_status', v_review_status,
    'unresolved_effects', v_effects,
    'unknown_tool_calls', v_tool_calls,
    'post_release_writes', v_post);
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_recovery_snapshot', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_recovery_snapshot', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 7. controller_next_work (read; R2) — bounded, project-scoped work discovery
-- -----------------------------------------------------------------------------
-- Lets a resident controller restart without an externally supplied task id.
-- Read only; returns at most ONE candidate, oldest first (ready_at, then
-- work_item_id, then phase), or found=false. Authorization is the caller's own
-- binding + assert_control_actor for the given project (missing and out-of-scope
-- project give the same SAM07); the caller supplies no work item or route.
-- Order: ready_at, work_item_id, phase, then assignment/review-assignment id.
-- Candidates (only fresh, never retried):
--   execute: work_item.status='assigned', its active, currently valid assignment
--            with a deployment, NO execution_attempt on the work item at all,
--            and no controller lease on that assignment except leases released
--            'not_started';
--   review:  work_item.status='in_review', review_assignment.status='pending',
--            currently valid, deployment pinned, reviewing the current attempt
--            (latest number, succeeded|partial), and no controller lease on that
--            review assignment except leases released 'not_started';
--   assign_review (R4): work_item 'in_review', its latest attempt
--            succeeded|partial and bound to an execute lease released
--            'completed', no review assignment of any status for that attempt,
--            no open lease on the work item. Pins attempt_id (+ assignment_id);
--            the reviewer is chosen by policy. Discovery only: the handoff call
--            (existing OMS-008 assign_reviewer) is not made here.
--   and in all cases an empty blocking set for the work item.
-- Never offered: blocked/failed/cancelled/paused work, running or finished
-- attempts, resumes, approvals, merges. A candidate is advisory only:
-- controller_reserve_slot re-checks everything under the single-slot lock.
CREATE FUNCTION oms.controller_next_work(p_project_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz;
  a oms.db_login_binding;
  v_ws uuid;
  c record;
  v_busy boolean;
BEGIN
  -- Shared slot lock first (consistent with writers), then time, caller, scope.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(1396788540, pg_catalog.hashtext('vps-intensive'));
  n := clock_timestamp();
  a := oms_private.resolve_actor(n, 'agent');
  SELECT pj.workspace_id INTO v_ws FROM oms.project pj WHERE pj.id = p_project_id;
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_next_work', p_project_id);

  SELECT x.* INTO c FROM (
    SELECT 'execute'::text AS phase, w.id AS work_item_id, w.task_class_id,
           s.id AS assignment_id, NULL::uuid AS review_assignment_id,
           s.agent_deployment_id, NULL::uuid AS attempt_id, s.assigned_at AS ready_at
      FROM oms.work_item w
      JOIN oms.assignment s ON s.work_item_id = w.id
     WHERE w.project_id = p_project_id AND w.status = 'assigned'
       AND s.assignment_status = 'active' AND s.agent_deployment_id IS NOT NULL
       AND s.assigned_at <= n AND (s.due_at IS NULL OR s.due_at > n)
       AND NOT EXISTS (SELECT 1 FROM oms.execution_attempt ea WHERE ea.work_item_id = w.id)
       AND NOT EXISTS (SELECT 1 FROM oms.controller_lease l
                        WHERE l.assignment_id = s.id
                          AND (l.released_at IS NULL OR l.release_outcome <> 'not_started'))
    UNION ALL
    SELECT 'review'::text, w.id, w.task_class_id,
           NULL::uuid, ra.id,
           rad.agent_deployment_id, ra.execution_attempt_id, ra.assigned_at
      FROM oms.review_assignment ra
      JOIN oms.work_item w ON w.id = ra.work_item_id
      JOIN oms.review_assignment_deployment rad ON rad.review_assignment_id = ra.id
      JOIN oms.execution_attempt ea ON ea.id = ra.execution_attempt_id
     WHERE w.project_id = p_project_id AND w.status = 'in_review' AND ra.status = 'pending'
       AND ra.assigned_at <= n AND (ra.due_at IS NULL OR ra.due_at > n)
       AND ea.status IN ('succeeded', 'partial')
       AND ea.id = (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id = w.id
                     ORDER BY z.attempt_number DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM oms.controller_lease l
                        WHERE l.review_assignment_id = ra.id
                          AND (l.released_at IS NULL OR l.release_outcome <> 'not_started'))
    UNION ALL
    -- R4: assign_review — an execution this controller ran to completion that
    -- has no review yet. The attempt is pinned (latest of the work item,
    -- succeeded|partial, bound to an execute lease released 'completed').
    -- Offered only while NO review assignment of any status exists for that
    -- attempt, so it is never offered again once a reviewer was assigned (even
    -- a cancelled review stays a manual decision). agent_deployment_id is NULL:
    -- the reviewer deployment is chosen by policy, not by this function.
    SELECT 'assign_review'::text, w.id, w.task_class_id,
           ea.assignment_id, NULL::uuid,
           NULL::uuid, ea.id, l.released_at
      FROM oms.work_item w
      JOIN oms.execution_attempt ea ON ea.work_item_id = w.id
      JOIN oms.controller_lease l ON l.assignment_id = ea.assignment_id AND l.execution_attempt_id = ea.id
     WHERE w.project_id = p_project_id AND w.status = 'in_review'
       AND ea.status IN ('succeeded', 'partial')
       AND ea.id = (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id = w.id
                     ORDER BY z.attempt_number DESC LIMIT 1)
       AND l.project_id = p_project_id AND l.operation_kind = 'execute'
       AND l.released_at IS NOT NULL AND l.release_outcome = 'completed'
       AND NOT EXISTS (SELECT 1 FROM oms.review_assignment r WHERE r.work_item_id = w.id
                                                              AND r.execution_attempt_id = ea.id)
       AND NOT EXISTS (SELECT 1 FROM oms.controller_lease u WHERE u.work_item_id = w.id AND u.released_at IS NULL)
  ) x
  WHERE oms_private.controller_work_item_blocking(x.work_item_id) = 0
  -- R2A: the assignment / review-assignment id is the final tiebreaker, so two
  -- reviews of one work item assigned at the same instant still order totally.
  -- R4: assign_review rows carry the attempt id as the last key.
  ORDER BY x.ready_at ASC, x.work_item_id ASC, x.phase ASC,
           coalesce(x.assignment_id, x.review_assignment_id) ASC, x.attempt_id ASC
  LIMIT 1;

  v_busy := EXISTS (SELECT 1 FROM oms.controller_lease l WHERE l.slot_code = 'vps-intensive' AND l.released_at IS NULL);

  RETURN jsonb_build_object(
    'contract', 'v1',
    'project_id', p_project_id,
    'found', c.work_item_id IS NOT NULL,
    'phase', c.phase,
    'work_item_id', c.work_item_id,
    'task_class_id', c.task_class_id,
    'assignment_id', c.assignment_id,
    'review_assignment_id', c.review_assignment_id,
    'agent_deployment_id', c.agent_deployment_id,
    'attempt_id', c.attempt_id,
    'ready_at', c.ready_at,
    'slot_busy', v_busy);
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_next_work', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_next_work', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 8. controller_assign_reviewer (mutation; R8) — the controller's ONLY reviewer
--    handoff. Guards the existing OMS-008 oms.assign_reviewer, which refuses a
--    second open review only for the SAME reviewer principal: here, under the
--    work-item row lock, ANY existing review assignment of the pinned attempt
--    (any status, any reviewer) refuses. Parallel callers serialize on that
--    lock; the loser sees the winner's committed row and gets SAM02.
--    Idempotency: own operation name; the payload hash covers every argument
--    including the exact p_due_at (NULL allowed, as assign_reviewer allows).
--    A replay returns the saved receipt before any re-check, so a lost
--    response never creates a second review. The inner assign_reviewer key is
--    derived from the outer key, so it is stable and distinct per request.
--    The controller's direct EXECUTE on oms.assign_reviewer is removed by the
--    gates fragment; the inner call runs as the definer (owner).
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.controller_assign_reviewer(p_idempotency_key text, p_work_item_id uuid, p_attempt_id uuid,
    p_reviewer_deployment_id uuid, p_criteria_version integer, p_due_at timestamp with time zone DEFAULT NULL)
    RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  v_ws uuid; v_project uuid;
  w oms.work_item;
  h text;
  r record;
  v_inner jsonb;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('controller_assign_reviewer', jsonb_build_object('contract', 'v1',
        'work_item_id', p_work_item_id, 'attempt_id', p_attempt_id,
        'reviewer_deployment_id', p_reviewer_deployment_id, 'criteria_version', p_criteria_version,
        'due_at', to_jsonb(p_due_at)));
  SELECT wi.workspace_id, wi.project_id INTO v_ws, v_project FROM oms.work_item wi WHERE wi.id = p_work_item_id;
  -- Authority precedes replay; unknown and out-of-scope work items: same SAM07.
  PERFORM oms_private.assert_control_actor(n, a, v_ws, 'controller_assign_reviewer', v_project);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'controller_assign_reviewer', p_idempotency_key, h);
  a := oms_private.controller_recheck_actor(clock_timestamp(), a, v_ws, 'controller_assign_reviewer', v_project);
  IF r.o_replay THEN
    RETURN r.o_saved_result;
  END IF;
  IF p_attempt_id IS NULL OR p_reviewer_deployment_id IS NULL OR p_criteria_version IS NULL THEN
    RAISE EXCEPTION 'attempt, reviewer and criteria version are required' USING ERRCODE = 'SAM03';
  END IF;

  -- Same first lock as oms.assign_reviewer: the work item row.
  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = p_work_item_id FOR UPDATE;
  n := clock_timestamp();
  a := oms_private.controller_recheck_actor(n, a, w.workspace_id, 'controller_assign_reviewer', w.project_id);

  -- One review per pinned attempt, ever (any status, any reviewer).
  IF EXISTS (SELECT 1 FROM oms.review_assignment x
              WHERE x.work_item_id = w.id AND x.execution_attempt_id = p_attempt_id) THEN
    RAISE EXCEPTION 'review already assigned for attempt' USING ERRCODE = 'SAM02';
  END IF;
  -- Same candidate rule as controller_next_work 'assign_review': the attempt
  -- was run by a controller execute lease of this project released
  -- 'completed', no lease is open on the work item, nothing is blocking.
  IF NOT EXISTS (SELECT 1 FROM oms.controller_lease l
                  WHERE l.work_item_id = w.id AND l.project_id = w.project_id AND l.operation_kind = 'execute'
                    AND l.execution_attempt_id = p_attempt_id AND l.release_outcome = 'completed')
     OR EXISTS (SELECT 1 FROM oms.controller_lease u WHERE u.work_item_id = w.id AND u.released_at IS NULL)
     OR oms_private.controller_work_item_blocking(w.id) > 0 THEN
    RAISE EXCEPTION 'review target not available' USING ERRCODE = 'SAM02';
  END IF;

  -- Existing OMS-008 checks (in_review, current succeeded|partial attempt, exact
  -- latest criteria version, reviewer admitted, independent of executor and
  -- controller, workspace scope) run unchanged inside assign_reviewer.
  v_inner := oms.assign_reviewer(
    'samctl.ctlrev:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_idempotency_key, 'UTF8')), 'hex'),
    w.id, p_attempt_id, p_reviewer_deployment_id, p_criteria_version, p_due_at);
  IF v_inner->>'attempt_id' IS DISTINCT FROM p_attempt_id::text
     OR v_inner->>'work_item_id' IS DISTINCT FROM w.id::text OR v_inner->>'review_assignment_id' IS NULL THEN
    RAISE EXCEPTION 'reviewer handoff result inconsistent' USING ERRCODE = 'SAM02';
  END IF;
  v_result := jsonb_build_object('contract', 'v1', 'review_assignment_id', v_inner->'review_assignment_id',
    'work_item_id', w.id, 'attempt_id', p_attempt_id, 'reviewer_deployment_id', p_reviewer_deployment_id,
    'reviewer_principal_id', v_inner->'reviewer_principal_id', 'criteria_version', v_inner->'criteria_version',
    'due_at', to_jsonb(p_due_at), 'status', v_inner->'status');
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'controller_assign_reviewer', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_assign_reviewer', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'controller_assign_reviewer', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- No PUBLIC execution. Grants to named roles are NOT part of this fragment.
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION oms_private.controller_lock_slot() FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_recheck_actor(timestamp with time zone, oms.db_login_binding, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_assert_route(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_profile_has_capability(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_work_item_blocking(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_lease_blocking(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_lease_ceased(uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_lease_attempt(oms.controller_lease) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_runner_identity(timestamp with time zone, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.controller_subject_hash(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_get_dispatch_facts(uuid, uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_reserve_slot(text, uuid, text, uuid, uuid, integer, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_request_stop(text, uuid, bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_release_slot(text, uuid, bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_cancel_review(text, uuid, text, uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_recovery_snapshot() FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_next_work(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.controller_assign_reviewer(text, uuid, uuid, uuid, integer, timestamp with time zone) FROM PUBLIC;

-- =============================================================================
-- END OF DRAFT FRAGMENT
-- =============================================================================
