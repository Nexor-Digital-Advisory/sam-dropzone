-- =============================================================================
-- DRAFT FRAGMENT — NOT READY TO RUN. NOT DEPLOYABLE ALONE. DO NOT APPLY.
--
-- OPS-V1-05-S3: runner-facing functions (job_*) of the future SAM controller
-- migration (OMS 009). Contract: contracts/operations/v1/controller-oms-api.md
-- §2.3–§2.7, §3.2. Depends on 009_controller_schema.sql and
-- 009_controller_control.sql (helpers controller_lock_slot,
-- controller_assert_route, controller_profile_has_capability,
-- controller_runner_identity, controller_subject_hash) and on existing OMS
-- objects verified in /home/sam-ops/reviews/oms-schema-controller.sql.
--
-- Contains: job_claim_start, job_checkpoint, job_get_stop, job_record_effect,
-- job_resolve_effect, job_get_task_package (R4, read) and two oms_private helpers. Does NOT contain operator
-- functions, guard triggers, widened operation lists, grants, BEGIN/COMMIT or a
-- ledger row. PUBLIC EXECUTE is revoked on every function; nothing is granted.
--
-- Fail-closed note: oms_private.idempotency_begin still rejects the job_*
-- operation names ('unknown operation', SAM03) until the final migration
-- widens its list and api_request_operation_check. Every mutation below
-- therefore fails before any write until then. No stub works around this.
--
-- Scope: admitted F4 technical pilot; fixed slot 'vps-intensive'; no merge.
-- Same-denial rule: a missing lease, wrong fence, released lease or wrong
-- runner identity all raise SAM07.
-- =============================================================================

SET search_path TO pg_catalog, pg_temp;

-- -----------------------------------------------------------------------------
-- Helpers (oms_private)
-- -----------------------------------------------------------------------------

-- Lease-identity authority (API §3.2): the caller's binding equals the lease's
-- pinned runner triple; execute: can_execute and the lease assignment belongs to
-- that profile and deployment; review: can_review and the persisted review
-- deployment equals the caller's deployment. Does NOT require the assignment to
-- be active or the review to be open. Any mismatch: SAM07.
CREATE FUNCTION oms_private.runner_check_identity(p_actor oms.db_login_binding, p_lease oms.controller_lease)
    RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
BEGIN
  IF p_actor.id IS NULL OR p_lease.id IS NULL OR p_actor.capacity IS DISTINCT FROM 'agent'
     OR p_actor.agent_deployment_id IS DISTINCT FROM p_lease.agent_deployment_id
     OR p_actor.agent_profile_id IS DISTINCT FROM p_lease.agent_profile_id
     OR p_actor.principal_id IS DISTINCT FROM p_lease.principal_id
     -- The runner is never the controller that reserved the lease. One profile per
     -- principal and one profile per deployment make the principal check sufficient.
     OR p_actor.principal_id = p_lease.reserved_by THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  IF p_lease.operation_kind = 'execute' THEN
    IF NOT p_actor.can_execute OR NOT EXISTS (
         SELECT 1 FROM oms.assignment s
          WHERE s.id = p_lease.assignment_id AND s.agent_profile_id = p_actor.agent_profile_id
            AND s.agent_deployment_id = p_actor.agent_deployment_id) THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
  ELSIF p_lease.operation_kind = 'review' THEN
    IF NOT p_actor.can_review OR NOT EXISTS (
         SELECT 1 FROM oms.review_assignment_deployment rad
           JOIN oms.review_assignment ra ON ra.id = rad.review_assignment_id
          WHERE rad.review_assignment_id = p_lease.review_assignment_id
            AND rad.agent_deployment_id = p_actor.agent_deployment_id
            AND ra.reviewer_principal_id = p_actor.principal_id) THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
  ELSE
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
END
$fn$;

-- Active-work authority (API §3.2), on a locked lease row: lease identity
-- (checked by the caller) plus a claimed start, unexpired, not ceased, and the
-- existing OMS ownership checks with row locks.
CREATE FUNCTION oms_private.runner_assert_active_work(p_now timestamp with time zone, p_actor oms.db_login_binding,
    p_lease oms.controller_lease) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  s oms.assignment;
BEGIN
  IF p_lease.start_claimed_at IS NULL THEN
    RAISE EXCEPTION 'start not claimed' USING ERRCODE = 'SAM02';
  END IF;
  IF p_lease.lease_expires_at <= p_now THEN
    RAISE EXCEPTION 'lease expired' USING ERRCODE = 'SAM02';
  END IF;
  IF oms_private.controller_lease_ceased(p_lease.id, p_lease.fence) THEN
    RAISE EXCEPTION 'lease ceased' USING ERRCODE = 'SAM02';
  END IF;
  IF p_lease.operation_kind = 'execute' THEN
    s := oms_private.assert_assignment_owner(p_actor, p_lease.assignment_id, true);
    IF s.assignment_status <> 'active' OR s.assigned_at > p_now OR (s.due_at IS NOT NULL AND s.due_at <= p_now)
       OR s.agent_deployment_id IS DISTINCT FROM p_lease.agent_deployment_id THEN
      RAISE EXCEPTION 'assignment not available' USING ERRCODE = 'SAM02';
    END IF;
    -- S8C: an unexpected second current attempt (above the reserve watermark, or
    -- by another profile) stops all further runner work on the lease.
    IF (SELECT x.o_count > 1 FROM oms_private.controller_lease_attempt(p_lease) x) THEN
      RAISE EXCEPTION 'attempt binding ambiguous' USING ERRCODE = 'SAM02';
    END IF;
  ELSE
    PERFORM oms_private.assert_assigned_reviewer(p_now, p_actor, p_lease.review_assignment_id, true);
  END IF;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 1. job_claim_start — one-time start claim (mutation)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.job_claim_start(p_idempotency_key text, p_lease_id uuid, p_fence bigint, p_start_token text,
    p_host_instance_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding; a2 oms.db_login_binding;
  h text; r record;
  l oms.controller_lease;
  w oms.work_item;
  e oms.execution_attempt;
  v_runner record;
  v_adm oms.route_admission;
  v_cap uuid;
  v_exec_dep uuid; v_exec_principal uuid;
  cp oms.controller_checkpoint;
  v_resume jsonb := NULL;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  -- The token itself is never stored; only its hash enters the payload and the lease.
  h := oms_private.payload_hash('job_claim_start', jsonb_build_object('contract', 'v1',
        'lease_id', p_lease_id, 'fence', p_fence,
        'start_token_sha256', CASE WHEN p_start_token IS NULL THEN NULL
                                   ELSE encode(sha256(convert_to(p_start_token, 'UTF8')), 'hex') END,
        'host_instance_id', p_host_instance_id));
  -- Authority precedes replay: identity against the lease as stored.
  SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence;
  PERFORM oms_private.runner_check_identity(a, l);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'job_claim_start', p_idempotency_key, h);
  -- Replay (lost-reply recovery): same key, token and instance only (anything
  -- else under the key is SAM01). The stored result is returned as a historical
  -- RECEIPT only; current authorization to begin work is decided now, under the
  -- fixed slot lock and the lease row lock, from the current lease state.
  -- may_begin is true only if the lease is still unreleased, unexpired, not
  -- stopped, not ceased, claimed by exactly this token and instance, and has no
  -- checkpoint yet (no work has begun). Otherwise the caller must not launch.
  IF r.o_replay THEN
    PERFORM oms_private.controller_lock_slot();
    SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence FOR UPDATE;
    n := clock_timestamp();
    a2 := oms_private.resolve_actor(n, 'agent');
    IF a2.id IS DISTINCT FROM a.id THEN
      RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
    END IF;
    a := a2;
    PERFORM oms_private.runner_check_identity(a, l);
    IF l.start_claimed_at IS NULL OR p_start_token IS NULL
       OR l.start_token_hash IS DISTINCT FROM encode(sha256(convert_to(p_start_token, 'UTF8')), 'hex')
       OR l.start_instance_id IS DISTINCT FROM p_host_instance_id THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
    RETURN jsonb_build_object('contract', 'v1', 'replay', true,
      -- Historical fields only: launch flags removed so they cannot be misread.
      'receipt', r.o_saved_result - 'may_begin' - 'claimed' - 'replay',
      'may_begin', l.released_at IS NULL AND l.lease_expires_at > n AND l.stop_mode IS NULL
                   AND l.state = 'started' AND NOT oms_private.controller_lease_ceased(l.id, l.fence)
                   AND NOT EXISTS (SELECT 1 FROM oms.controller_checkpoint c WHERE c.lease_id = l.id),
      'current', jsonb_build_object('lease_id', l.id, 'fence', l.fence, 'state', l.state,
        'released', l.released_at IS NOT NULL, 'expired', l.lease_expires_at <= n,
        'stop_mode', l.stop_mode, 'ceased', oms_private.controller_lease_ceased(l.id, l.fence),
        'checkpoints', (SELECT count(*) FROM oms.controller_checkpoint c WHERE c.lease_id = l.id),
        'lease_expires_at', l.lease_expires_at));
  END IF;

  IF p_start_token IS NULL OR p_start_token !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid start token' USING ERRCODE = 'SAM03';
  END IF;
  IF p_host_instance_id IS NULL OR char_length(p_host_instance_id) NOT BETWEEN 16 AND 200
     OR p_host_instance_id !~ '^[A-Za-z0-9._:-]+$' THEN
    RAISE EXCEPTION 'invalid host instance id' USING ERRCODE = 'SAM03';
  END IF;

  -- Lock order: slot, lease, work item, attempt / review rows.
  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = l.work_item_id FOR UPDATE;
  n := clock_timestamp();
  a2 := oms_private.resolve_actor(n, 'agent');
  IF a2.id IS DISTINCT FROM a.id THEN
    RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
  END IF;
  a := a2;
  PERFORM oms_private.runner_check_identity(a, l);

  -- One-time claim: only from 'reserved', unexpired, with no stop requested.
  IF l.state <> 'reserved' OR l.start_claimed_at IS NOT NULL THEN
    RAISE EXCEPTION 'start already claimed' USING ERRCODE = 'SAM02';
  END IF;
  IF l.lease_expires_at <= n THEN
    RAISE EXCEPTION 'lease expired' USING ERRCODE = 'SAM02';
  END IF;
  IF l.stop_mode IS NOT NULL THEN
    RAISE EXCEPTION 'stop requested before start' USING ERRCODE = 'SAM02';
  END IF;

  -- Revalidate admission, capability and route admission at start.
  SELECT * INTO v_runner FROM oms_private.controller_runner_identity(n, l.agent_deployment_id, w.workspace_id,
    CASE WHEN l.operation_kind = 'execute' THEN 'executor' ELSE 'reviewer' END);
  IF v_runner.o_profile_id IS DISTINCT FROM l.agent_profile_id OR v_runner.o_principal_id IS DISTINCT FROM l.principal_id THEN
    RAISE EXCEPTION 'runner identity changed' USING ERRCODE = 'SAM02';
  END IF;
  SELECT CASE WHEN l.operation_kind = 'execute' THEN tc.execute_capability_id ELSE tc.review_capability_id END
    INTO v_cap FROM oms.task_class tc WHERE tc.id = w.task_class_id AND tc.status = 'active';
  IF v_cap IS NULL OR NOT oms_private.controller_profile_has_capability(l.agent_profile_id, v_cap) THEN
    RAISE EXCEPTION 'capability missing' USING ERRCODE = 'SAM02';
  END IF;
  v_adm := oms_private.controller_assert_route(l.model_route_id, l.agent_deployment_id);
  IF v_adm.id IS DISTINCT FROM l.route_admission_id OR v_adm.quota_basis IS DISTINCT FROM l.quota_basis THEN
    RAISE EXCEPTION 'route admission changed' USING ERRCODE = 'SAM02';
  END IF;

  IF l.operation_kind = 'execute' THEN
    -- Assignment ownership (row-locked) and active state before the first claim.
    DECLARE s oms.assignment;
    BEGIN
      s := oms_private.assert_assignment_owner(a, l.assignment_id, true);
      IF s.assignment_status <> 'active' OR s.assigned_at > n OR (s.due_at IS NOT NULL AND s.due_at <= n)
         OR s.agent_deployment_id IS DISTINCT FROM l.agent_deployment_id OR s.work_item_id <> w.id THEN
        RAISE EXCEPTION 'assignment not available' USING ERRCODE = 'SAM02';
      END IF;
    END;
    IF l.resume_of_lease_id IS NULL THEN
      -- Fresh: no attempt yet on the assignment.
      IF w.status NOT IN ('assigned', 'in_progress')
         OR EXISTS (SELECT 1 FROM oms.execution_attempt ea WHERE ea.assignment_id = l.assignment_id) THEN
        RAISE EXCEPTION 'operation not available' USING ERRCODE = 'SAM02';
      END IF;
    ELSE
      -- Resume: the pinned attempt is still blocked and still current.
      SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id = l.execution_attempt_id FOR UPDATE;
      IF e.id IS NULL OR e.assignment_id IS DISTINCT FROM l.assignment_id OR e.status <> 'blocked'
         OR e.id IS DISTINCT FROM (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id = w.id
                                    ORDER BY z.attempt_number DESC LIMIT 1) THEN
        RAISE EXCEPTION 'resume target changed' USING ERRCODE = 'SAM02';
      END IF;
      SELECT c.* INTO cp FROM oms.controller_checkpoint c
       WHERE c.id = l.resume_checkpoint_id AND c.lease_id = l.resume_of_lease_id
         AND c.phase = 'paused' AND c.native_session_ref IS NOT NULL;
      IF cp.id IS NULL THEN
        RAISE EXCEPTION 'resume reference missing' USING ERRCODE = 'SAM02';
      END IF;
      v_resume := jsonb_build_object('attempt_id', e.id, 'native_session_ref', cp.native_session_ref,
        'last_safe_step', cp.last_safe_step, 'generation', cp.generation);
    END IF;
  ELSE
    PERFORM oms_private.assert_assigned_reviewer(n, a, l.review_assignment_id, true);
    SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id = l.execution_attempt_id FOR UPDATE;
    IF e.id IS NULL OR e.work_item_id <> w.id OR e.status NOT IN ('succeeded', 'partial') OR w.status <> 'in_review'
       OR e.id IS DISTINCT FROM (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id = w.id
                                  ORDER BY z.attempt_number DESC LIMIT 1)
       OR NOT EXISTS (SELECT 1 FROM oms.review_assignment ra
                       WHERE ra.id = l.review_assignment_id AND ra.execution_attempt_id = e.id) THEN
      RAISE EXCEPTION 'review target changed' USING ERRCODE = 'SAM02';
    END IF;
    SELECT s.agent_deployment_id INTO v_exec_dep FROM oms.assignment s WHERE s.id = e.assignment_id;
    SELECT ap.principal_id INTO v_exec_principal FROM oms.agent_profile ap WHERE ap.id = e.agent_profile_id;
    IF v_exec_dep IS DISTINCT FROM l.executor_deployment_id OR e.agent_profile_id IS DISTINCT FROM l.executor_profile_id
       OR v_exec_principal IS DISTINCT FROM l.executor_principal_id THEN
      RAISE EXCEPTION 'review target changed' USING ERRCODE = 'SAM02';
    END IF;
    IF l.executor_deployment_id = l.agent_deployment_id OR l.executor_profile_id = l.agent_profile_id
       OR l.executor_principal_id = l.principal_id THEN
      RAISE EXCEPTION 'reviewer is not independent' USING ERRCODE = 'SAM02';
    END IF;
    IF oms_private.controller_subject_hash(e.id, v_exec_principal) IS DISTINCT FROM l.subject_hash THEN
      RAISE EXCEPTION 'subject hash changed' USING ERRCODE = 'SAM02';
    END IF;
  END IF;

  UPDATE oms.controller_lease
     SET start_token_hash = encode(sha256(convert_to(p_start_token, 'UTF8')), 'hex'),
         start_instance_id = p_host_instance_id, start_claimed_at = n, state = 'started',
         lease_expires_at = n + make_interval(secs => l.lease_seconds)
   WHERE id = l.id RETURNING * INTO l;

  PERFORM oms_private.append_audit(n, a.principal_id, 'controller_start_claimed', 'controller_lease', l.id,
    p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('fence', l.fence, 'host_instance_id', l.start_instance_id));

  -- First claim: the only response that authorizes a launch (may_begin true).
  v_result := jsonb_build_object('contract', 'v1', 'replay', false, 'claimed', true, 'may_begin', true,
    'lease_id', l.id, 'fence', l.fence,
    'state', l.state, 'lease_expires_at', l.lease_expires_at, 'operation_kind', l.operation_kind,
    'work_item_id', l.work_item_id, 'assignment_id', l.assignment_id,
    'review_assignment_id', l.review_assignment_id, 'attempt_id', l.execution_attempt_id,
    'subject_hash', l.subject_hash, 'prior_attempt_number', l.prior_attempt_number, 'resume', v_resume);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'job_claim_start', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_claim_start', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_claim_start', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 2. job_checkpoint (mutation; exited is terminal)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.job_checkpoint(p_idempotency_key text, p_lease_id uuid, p_fence bigint, p_generation integer,
    p_attempt_id uuid, p_phase text, p_last_safe_step text, p_native_session_ref text, p_evidence_ids uuid[],
    p_summary text DEFAULT ''::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding; a2 oms.db_login_binding;
  h text; r record;
  l oms.controller_lease;
  e oms.execution_attempt;
  v_last integer;
  v_attempt uuid;
  v_new_state text;
  v_cp_id uuid := gen_random_uuid();
  v_evidence uuid[] := coalesce(p_evidence_ids, '{}'::uuid[]);
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('job_checkpoint', jsonb_build_object('contract', 'v1',
        'lease_id', p_lease_id, 'fence', p_fence, 'generation', p_generation, 'attempt_id', p_attempt_id,
        'phase', p_phase, 'last_safe_step', p_last_safe_step, 'native_session_ref', p_native_session_ref,
        'evidence_ids', to_jsonb(v_evidence), 'summary', p_summary));
  SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence;
  PERFORM oms_private.runner_check_identity(a, l);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'job_checkpoint', p_idempotency_key, h);
  IF r.o_replay THEN RETURN r.o_saved_result; END IF;

  IF p_phase IS NULL OR p_phase NOT IN ('started', 'progress', 'pausing', 'paused', 'cancelling', 'finished', 'exited') THEN
    RAISE EXCEPTION 'invalid phase' USING ERRCODE = 'SAM03';
  END IF;
  IF p_generation IS NULL OR p_generation < 1 THEN
    RAISE EXCEPTION 'invalid generation' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.check_text('last_safe_step', p_last_safe_step, 1, 200);
  PERFORM oms_private.check_text('summary', p_summary, 0, 1000);
  IF p_native_session_ref IS NOT NULL AND (char_length(p_native_session_ref) NOT BETWEEN 1 AND 200
     OR p_native_session_ref !~ '^[A-Za-z0-9._:-]+$') THEN
    RAISE EXCEPTION 'invalid native session ref' USING ERRCODE = 'SAM03';
  END IF;
  IF p_phase = 'paused' AND p_native_session_ref IS NULL THEN
    RAISE EXCEPTION 'paused checkpoint needs a session ref' USING ERRCODE = 'SAM03';
  END IF;
  IF cardinality(v_evidence) > 20 OR array_position(v_evidence, NULL::uuid) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid evidence ids' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.assert_redacted_json('checkpoint text', jsonb_build_object('last_safe_step', p_last_safe_step,
    'summary', p_summary, 'native_session_ref', p_native_session_ref), 8192, 'object');

  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  n := clock_timestamp();
  a2 := oms_private.resolve_actor(n, 'agent');
  IF a2.id IS DISTINCT FROM a.id THEN
    RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
  END IF;
  a := a2;
  PERFORM oms_private.runner_check_identity(a, l);

  IF l.start_claimed_at IS NULL THEN
    RAISE EXCEPTION 'start not claimed' USING ERRCODE = 'SAM02';
  END IF;
  -- Terminal: nothing after exited or after operator cessation confirmation.
  IF oms_private.controller_lease_ceased(l.id, l.fence) THEN
    RAISE EXCEPTION 'lease ceased' USING ERRCODE = 'SAM02';
  END IF;
  SELECT coalesce(max(c.generation), 0) INTO v_last FROM oms.controller_checkpoint c WHERE c.lease_id = l.id;
  IF p_generation <> v_last + 1 THEN
    RAISE EXCEPTION 'generation out of order' USING ERRCODE = 'SAM02';
  END IF;

  IF p_phase = 'exited' THEN
    -- Lease-identity authority only: allowed on an expired lease and after the
    -- review result is recorded. Attempt must be NULL or the bound attempt.
    IF p_attempt_id IS NOT NULL AND p_attempt_id IS DISTINCT FROM l.execution_attempt_id THEN
      RAISE EXCEPTION 'attempt does not match lease' USING ERRCODE = 'SAM02';
    END IF;
    v_attempt := p_attempt_id;
    v_new_state := l.state;
  ELSE
    PERFORM oms_private.runner_assert_active_work(n, a, l);
    IF l.state = 'paused' THEN
      RAISE EXCEPTION 'lease paused; only exited allowed' USING ERRCODE = 'SAM02';
    END IF;
    IF p_phase IN ('pausing', 'paused') AND l.operation_kind <> 'execute' THEN
      RAISE EXCEPTION 'pause applies to execute leases only' USING ERRCODE = 'SAM02';
    END IF;
    IF p_attempt_id IS NULL THEN
      RAISE EXCEPTION 'attempt required' USING ERRCODE = 'SAM03';
    END IF;
    IF l.execution_attempt_id IS NOT NULL THEN
      -- Review and resume leases are pinned; fresh leases are bound once.
      IF p_attempt_id IS DISTINCT FROM l.execution_attempt_id THEN
        RAISE EXCEPTION 'attempt does not match lease' USING ERRCODE = 'SAM02';
      END IF;
    ELSE
      SELECT ea.* INTO e FROM oms.execution_attempt ea
       WHERE ea.id = p_attempt_id AND ea.assignment_id = l.assignment_id
         AND ea.attempt_number > l.prior_attempt_number AND ea.agent_profile_id = l.agent_profile_id;
      IF e.id IS NULL THEN
        RAISE EXCEPTION 'attempt does not match lease' USING ERRCODE = 'SAM02';
      END IF;
      UPDATE oms.controller_lease SET execution_attempt_id = e.id WHERE id = l.id RETURNING * INTO l;
    END IF;
    v_attempt := l.execution_attempt_id;
    v_new_state := CASE WHEN p_phase = 'paused' THEN 'paused' ELSE 'running' END;
  END IF;

  -- Evidence ids must belong to the checkpoint's attempt.
  IF cardinality(v_evidence) > 0 AND (v_attempt IS NULL OR (SELECT count(*) FROM oms.evidence_ref er
        WHERE er.id = ANY (v_evidence) AND er.execution_attempt_id = v_attempt) <> cardinality(v_evidence)) THEN
    RAISE EXCEPTION 'evidence not available' USING ERRCODE = 'SAM02';
  END IF;

  INSERT INTO oms.controller_checkpoint(id, lease_id, fence, project_id, work_item_id, generation,
      execution_attempt_id, phase, last_safe_step, native_session_ref, evidence_ids, summary,
      recorded_by, recorded_db_role, recorded_at)
  VALUES (v_cp_id, l.id, l.fence, l.project_id, l.work_item_id, p_generation, v_attempt, p_phase,
      p_last_safe_step, p_native_session_ref, v_evidence, p_summary, a.principal_id, SESSION_USER, n);

  IF p_phase <> 'exited' THEN
    UPDATE oms.controller_lease SET state = v_new_state,
           lease_expires_at = n + make_interval(secs => l.lease_seconds)
     WHERE id = l.id RETURNING * INTO l;
  END IF;

  PERFORM oms_private.append_audit(n, a.principal_id, 'controller_checkpoint_recorded', 'controller_checkpoint', v_cp_id,
    p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('lease_id', l.id, 'fence', l.fence, 'generation', p_generation, 'phase', p_phase));

  v_result := jsonb_build_object('contract', 'v1', 'checkpoint_id', v_cp_id, 'generation', p_generation,
    'phase', p_phase, 'state', l.state, 'stop_mode', l.stop_mode, 'lease_expires_at', l.lease_expires_at,
    'ceased', p_phase = 'exited');
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'job_checkpoint', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_checkpoint', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_checkpoint', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 3. job_get_stop (read; works on an expired lease)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.job_get_stop(p_lease_id uuid, p_fence bigint) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding;
  l oms.controller_lease;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(1396788540, pg_catalog.hashtext('vps-intensive'));
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL;
  -- Missing, released, wrong fence or wrong identity: identical SAM07 (runner exits).
  PERFORM oms_private.runner_check_identity(a, l);
  RETURN jsonb_build_object('contract', 'v1', 'lease_id', l.id, 'fence', l.fence, 'state', l.state,
    'stop_mode', l.stop_mode, 'stop_requested_at', l.stop_requested_at,
    'lease_expires_at', l.lease_expires_at, 'expired', l.lease_expires_at <= n,
    'ceased', oms_private.controller_lease_ceased(l.id, l.fence));
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_get_stop', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_get_stop', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 4. job_record_effect (mutation; must precede any external effect)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.job_record_effect(p_idempotency_key text, p_lease_id uuid, p_fence bigint, p_effect_key text,
    p_effect_kind text, p_target text, p_attempt_id uuid, p_retry_of_effect_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding; a2 oms.db_login_binding;
  h text; r record;
  l oms.controller_lease;
  pred oms.controller_effect;
  v_id uuid := gen_random_uuid();
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('job_record_effect', jsonb_build_object('contract', 'v1',
        'lease_id', p_lease_id, 'fence', p_fence, 'effect_key', p_effect_key, 'effect_kind', p_effect_kind,
        'target', p_target, 'attempt_id', p_attempt_id, 'retry_of_effect_id', p_retry_of_effect_id));
  SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence;
  PERFORM oms_private.runner_check_identity(a, l);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'job_record_effect', p_idempotency_key, h);
  -- Replay: a RECEIPT plus the effect's CURRENT ledger state, read under the slot
  -- and lease locks. A replay never authorizes performing the external call
  -- (may_perform is always false): the caller cannot know from a lost reply
  -- whether it already acted. An 'intended' or 'unknown' effect must be
  -- reconciled (checked externally, then resolved via job_resolve_effect or the
  -- operator path); only after confirmed_not_applied may a NEW effect be
  -- recorded with retry_of_effect_id. Nothing retries automatically.
  IF r.o_replay THEN
    PERFORM oms_private.controller_lock_slot();
    SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence FOR UPDATE;
    n := clock_timestamp();
    a2 := oms_private.resolve_actor(n, 'agent');
    IF a2.id IS DISTINCT FROM a.id THEN
      RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
    END IF;
    a := a2;
    PERFORM oms_private.runner_check_identity(a, l);
    SELECT ce.* INTO pred FROM oms.controller_effect ce
     WHERE ce.id = (r.o_saved_result->>'effect_id')::uuid AND ce.lease_id = l.id FOR SHARE;
    IF pred.id IS NULL THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
    RETURN jsonb_build_object('contract', 'v1', 'replay', true,
      'receipt', r.o_saved_result - 'may_perform' - 'state' - 'replay',
      'effect_id', pred.id, 'effect_key', pred.effect_key,
      'current_state', pred.state, 'tool_call_id', pred.tool_call_id,
      'may_perform', false,
      'action_required', CASE WHEN pred.state IN ('intended', 'unknown') THEN 'reconcile' ELSE 'none' END);
  END IF;

  IF p_effect_key IS NULL OR p_effect_key !~ '^[A-Za-z0-9._:-]{8,128}$' THEN
    RAISE EXCEPTION 'invalid effect key' USING ERRCODE = 'SAM03';
  END IF;
  IF p_effect_kind IS NULL OR p_effect_kind NOT IN ('git_push', 'github_pr', 'github_comment', 'slack_post', 'other_external') THEN
    RAISE EXCEPTION 'invalid effect kind' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.check_text('target', p_target, 1, 500);
  PERFORM oms_private.assert_redacted_json('effect target', jsonb_build_object('target', p_target), 4096, 'object');

  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  n := clock_timestamp();
  a2 := oms_private.resolve_actor(n, 'agent');
  IF a2.id IS DISTINCT FROM a.id THEN
    RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
  END IF;
  a := a2;
  PERFORM oms_private.runner_check_identity(a, l);
  PERFORM oms_private.runner_assert_active_work(n, a, l);
  -- No NEW intention once any stop (pause or cancel) is pending or the lease is
  -- paused. In-flight effects are still resolvable via job_resolve_effect.
  IF l.stop_mode IS NOT NULL OR l.state = 'paused' THEN
    RAISE EXCEPTION 'stop pending or lease paused' USING ERRCODE = 'SAM02';
  END IF;
  IF l.execution_attempt_id IS NULL OR p_attempt_id IS DISTINCT FROM l.execution_attempt_id THEN
    RAISE EXCEPTION 'attempt does not match lease' USING ERRCODE = 'SAM02';
  END IF;

  IF EXISTS (SELECT 1 FROM oms.controller_effect ce WHERE ce.work_item_id = l.work_item_id AND ce.effect_key = p_effect_key) THEN
    RAISE EXCEPTION 'effect exists' USING ERRCODE = 'SAM02';
  END IF;
  IF p_retry_of_effect_id IS NOT NULL THEN
    -- Only a confirmed_not_applied effect of the same work item without a successor;
    -- an unknown effect is never a predecessor. The partial unique index on
    -- retry_of_effect_id rejects a concurrent second successor.
    SELECT ce.* INTO pred FROM oms.controller_effect ce
     WHERE ce.id = p_retry_of_effect_id AND ce.work_item_id = l.work_item_id FOR UPDATE;
    IF pred.id IS NULL OR pred.state <> 'confirmed_not_applied'
       OR EXISTS (SELECT 1 FROM oms.controller_effect x WHERE x.retry_of_effect_id = pred.id) THEN
      RAISE EXCEPTION 'retry not allowed' USING ERRCODE = 'SAM02';
    END IF;
  END IF;

  INSERT INTO oms.controller_effect(id, lease_id, fence, project_id, work_item_id, execution_attempt_id,
      effect_key, effect_kind, target, retry_of_effect_id, state, intended_at)
  VALUES (v_id, l.id, l.fence, l.project_id, l.work_item_id, l.execution_attempt_id,
      p_effect_key, p_effect_kind, p_target, p_retry_of_effect_id, 'intended', n);

  PERFORM oms_private.append_audit(n, a.principal_id, 'controller_effect_intended', 'controller_effect', v_id,
    p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('lease_id', l.id, 'fence', l.fence, 'effect_kind', p_effect_kind,
      'retry_of_effect_id', p_retry_of_effect_id));

  -- First recording: the only response that permits performing the call once.
  v_result := jsonb_build_object('contract', 'v1', 'replay', false, 'effect_id', v_id, 'effect_key', p_effect_key,
    'state', 'intended', 'may_perform', true);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'job_record_effect', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_record_effect', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_record_effect', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 5. job_resolve_effect (mutation; intended -> confirmed_* | unknown only)
-- -----------------------------------------------------------------------------
CREATE FUNCTION oms.job_resolve_effect(p_idempotency_key text, p_lease_id uuid, p_fence bigint, p_effect_key text,
    p_outcome text, p_confirmation_ref text, p_tool_call_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz := clock_timestamp();
  a oms.db_login_binding; a2 oms.db_login_binding;
  h text; r record;
  l oms.controller_lease;
  ce oms.controller_effect;
  v_result jsonb;
BEGIN
  a := oms_private.resolve_actor(n, 'agent');
  h := oms_private.payload_hash('job_resolve_effect', jsonb_build_object('contract', 'v1',
        'lease_id', p_lease_id, 'fence', p_fence, 'effect_key', p_effect_key, 'outcome', p_outcome,
        'confirmation_ref', p_confirmation_ref, 'tool_call_id', p_tool_call_id));
  SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence;
  PERFORM oms_private.runner_check_identity(a, l);
  SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id, 'job_resolve_effect', p_idempotency_key, h);
  -- S8C replay: RECEIPT plus the effect's CURRENT ledger state, re-read under the
  -- fixed slot lock and the lease row lock (id+fence, released or not), after
  -- re-resolving the actor and re-checking lease identity. A replay never
  -- authorizes performing or retrying an external effect (may_perform false);
  -- 'intended'/'unknown' still require reconciliation.
  IF r.o_replay THEN
    PERFORM oms_private.controller_lock_slot();
    SELECT l0.* INTO l FROM oms.controller_lease l0 WHERE l0.id = p_lease_id AND l0.fence = p_fence FOR UPDATE;
    n := clock_timestamp();
    a2 := oms_private.resolve_actor(n, 'agent');
    IF a2.id IS DISTINCT FROM a.id THEN
      RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
    END IF;
    a := a2;
    PERFORM oms_private.runner_check_identity(a, l);
    SELECT c.* INTO ce FROM oms.controller_effect c
     WHERE c.id = (r.o_saved_result->>'effect_id')::uuid AND c.lease_id = l.id FOR SHARE;
    IF ce.id IS NULL THEN
      RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
    END IF;
    RETURN jsonb_build_object('contract', 'v1', 'replay', true,
      'receipt', r.o_saved_result - 'state' - 'may_perform' - 'replay',
      'effect_id', ce.id, 'effect_key', ce.effect_key,
      'current_state', ce.state, 'tool_call_id', ce.tool_call_id,
      'may_perform', false,
      'action_required', CASE WHEN ce.state IN ('intended', 'unknown') THEN 'reconcile' ELSE 'none' END);
  END IF;

  IF p_outcome IS NULL OR p_outcome NOT IN ('confirmed_applied', 'confirmed_not_applied', 'unknown') THEN
    RAISE EXCEPTION 'invalid outcome' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.check_text('confirmation_ref', p_confirmation_ref, 1, 2000);
  -- The prefix is reserved for operator attestations (009_controller_operator.sql).
  IF p_confirmation_ref ILIKE 'operator-attestation:%' THEN
    RAISE EXCEPTION 'reserved confirmation prefix' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.assert_redacted_json('confirmation', jsonb_build_object('confirmation_ref', p_confirmation_ref),
    8192, 'object');

  PERFORM oms_private.controller_lock_slot();
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  n := clock_timestamp();
  a2 := oms_private.resolve_actor(n, 'agent');
  IF a2.id IS DISTINCT FROM a.id THEN
    RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE = 'SAM08';
  END IF;
  a := a2;
  PERFORM oms_private.runner_check_identity(a, l);
  PERFORM oms_private.runner_assert_active_work(n, a, l);

  SELECT c.* INTO ce FROM oms.controller_effect c
   WHERE c.lease_id = l.id AND c.effect_key = p_effect_key FOR UPDATE;
  -- Only intended -> *. unknown -> confirmed_* is operator-only; nothing retries unknown.
  IF ce.id IS NULL OR ce.state <> 'intended' THEN
    RAISE EXCEPTION 'effect not resolvable' USING ERRCODE = 'SAM02';
  END IF;
  IF p_tool_call_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM oms.tool_call tc
                    WHERE tc.id = p_tool_call_id AND tc.execution_attempt_id = l.execution_attempt_id
                      AND tc.recorded_by_principal_id = a.principal_id)
       OR EXISTS (SELECT 1 FROM oms.controller_effect x WHERE x.tool_call_id = p_tool_call_id) THEN
      RAISE EXCEPTION 'tool call not linkable' USING ERRCODE = 'SAM02';
    END IF;
  END IF;

  UPDATE oms.controller_effect
     SET state = p_outcome, resolved_at = n, resolved_by = a.principal_id, confirmation_ref = p_confirmation_ref,
         tool_call_id = coalesce(p_tool_call_id, tool_call_id)
   WHERE id = ce.id RETURNING * INTO ce;

  PERFORM oms_private.append_audit(n, a.principal_id, 'controller_effect_resolved', 'controller_effect', ce.id,
    p_policy_ref => 'OPS-V1-05',
    p_payload => jsonb_build_object('lease_id', l.id, 'fence', l.fence, 'state', ce.state,
      'tool_call_id', ce.tool_call_id));

  -- Resolution never permits performing or retrying the call; a retry is only a
  -- new job_record_effect with retry_of_effect_id after confirmed_not_applied.
  v_result := jsonb_build_object('contract', 'v1', 'replay', false, 'effect_id', ce.id, 'effect_key', ce.effect_key,
    'state', ce.state, 'tool_call_id', ce.tool_call_id, 'may_perform', false);
  PERFORM oms_private.idempotency_commit(n, a.principal_id, 'job_resolve_effect', p_idempotency_key, h, v_result);
  RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_resolve_effect', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_resolve_effect', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- 6. job_get_task_package (read; R4) — task content for the claimed lease only
-- -----------------------------------------------------------------------------
-- Runner-only. The controller never receives task content (no grant; the
-- controller's binding never matches a lease's runner triple anyway).
-- Authority: the caller's binding must equal the lease's pinned runner triple
-- (runner_check_identity) AND the lease must be active claimed work
-- (runner_assert_active_work: start claimed, unexpired, not ceased, assignment
-- owner and active / assigned reviewer). Missing, released, wrong fence or wrong
-- identity: SAM07. Not claimed, expired or ceased: SAM02.
-- Scope: only the lease's own work item, its pinned assignment or review
-- assignment, the pinned attempt (review), and non-restricted refs of the
-- lease's project. Restricted rows are never returned; their count is.
-- The whole package passes oms_private.assert_redacted_json; anything that looks
-- like secret material or exceeds 256 KiB withholds the package (SAM02).
CREATE FUNCTION oms.job_get_task_package(p_lease_id uuid, p_fence bigint) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $fn$
DECLARE
  n timestamptz;
  a oms.db_login_binding;
  l oms.controller_lease;
  w oms.work_item;
  ra oms.review_assignment;
  e oms.execution_attempt;
  v_version integer;
  v_criteria_count bigint;
  v_criteria jsonb; v_docs jsonb; v_refs jsonb; v_subject jsonb := NULL; v_resume jsonb := NULL;
  v_docs_restricted integer; v_refs_restricted integer;
  v_pkg jsonb;
BEGIN
  -- Shared slot lock first (consistent with writers), then time and caller.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(1396788540, pg_catalog.hashtext('vps-intensive'));
  n := clock_timestamp();
  a := oms_private.resolve_actor(n, 'agent');
  SELECT l0.* INTO l FROM oms.controller_lease l0
   WHERE l0.id = p_lease_id AND l0.fence = p_fence AND l0.released_at IS NULL;
  PERFORM oms_private.runner_check_identity(a, l);
  PERFORM oms_private.runner_assert_active_work(n, a, l);

  SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id = l.work_item_id AND wi.project_id = l.project_id;
  IF w.id IS NULL THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;

  IF l.operation_kind = 'review' THEN
    SELECT ra0.* INTO ra FROM oms.review_assignment ra0
     WHERE ra0.id = l.review_assignment_id AND ra0.work_item_id = w.id;
    SELECT ea.* INTO e FROM oms.execution_attempt ea
     WHERE ea.id = l.execution_attempt_id AND ea.work_item_id = w.id;
    -- The reviewed attempt must still be the one pinned by the lease and the review.
    IF ra.id IS NULL OR e.id IS NULL OR ra.execution_attempt_id IS DISTINCT FROM e.id
       OR l.subject_hash IS NULL THEN
      RAISE EXCEPTION 'review subject not available' USING ERRCODE = 'SAM02';
    END IF;
    -- Review criteria: the version recorded on the review assignment, else latest.
    v_version := coalesce(ra.criteria_version,
      (SELECT max(c.criteria_version) FROM oms.acceptance_criterion c WHERE c.work_item_id = w.id));
  ELSE
    v_version := (SELECT max(c.criteria_version) FROM oms.acceptance_criterion c WHERE c.work_item_id = w.id);
  END IF;
  -- A task without acceptance criteria is not dispatchable work: never send a
  -- package that silently lacks them.
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'acceptance criteria missing' USING ERRCODE = 'SAM02';
  END IF;

  -- R8: the selected version must be complete: never an empty version and never
  -- a silently truncated list. Check the exact count before building anything.
  SELECT count(*) INTO v_criteria_count FROM oms.acceptance_criterion c0
   WHERE c0.work_item_id = w.id AND c0.criteria_version = v_version;
  IF v_criteria_count = 0 THEN
    RAISE EXCEPTION 'acceptance criteria missing for selected version' USING ERRCODE = 'SAM02';
  END IF;
  IF v_criteria_count > 100 THEN
    RAISE EXCEPTION 'acceptance criteria exceed the supported limit' USING ERRCODE = 'SAM02';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('criterion_id', c.id, 'ordinal', c.ordinal,
           'criterion_text', c.criterion_text, 'required', c.required,
           'verification_method', c.verification_method) ORDER BY c.ordinal), '[]'::jsonb)
    INTO v_criteria
    FROM oms.acceptance_criterion c
   WHERE c.work_item_id = w.id AND c.criteria_version = v_version;
  IF jsonb_array_length(v_criteria) <> v_criteria_count THEN
    RAISE EXCEPTION 'acceptance criteria changed while reading' USING ERRCODE = 'SAM02';
  END IF;

  -- Project document references: non-restricted, not superseded or archived.
  SELECT coalesce(jsonb_agg(jsonb_build_object('document_ref_id', d.id, 'external_system', d.external_system,
           'document_type', d.document_type, 'title', d.title, 'url', d.canonical_url,
           'status', d.status, 'classification', d.classification) ORDER BY d.title, d.id), '[]'::jsonb)
    INTO v_docs
    FROM (SELECT d0.* FROM oms.document_ref d0
           WHERE d0.project_id = w.project_id AND d0.workspace_id = w.workspace_id
             AND d0.classification <> 'restricted' AND d0.status NOT IN ('superseded', 'archived')
           ORDER BY d0.title, d0.id LIMIT 100) d;
  SELECT count(*) INTO v_docs_restricted FROM oms.document_ref d0
   WHERE d0.project_id = w.project_id AND d0.workspace_id = w.workspace_id
     AND d0.classification = 'restricted' AND d0.status NOT IN ('superseded', 'archived');

  -- Evidence references: work-item level (no attempt) for both kinds; for review
  -- also the pinned attempt's current (non-superseded) evidence = the subject.
  SELECT coalesce(jsonb_agg(jsonb_build_object('evidence_id', er.id, 'attempt_id', er.execution_attempt_id,
           'evidence_type', er.evidence_type, 'external_system', er.external_system, 'url', er.url,
           'title', er.title, 'content_hash', er.content_hash, 'classification', er.classification)
           ORDER BY er.created_at, er.id), '[]'::jsonb)
    INTO v_refs
    FROM (SELECT er0.* FROM oms.evidence_ref er0
           WHERE er0.classification <> 'restricted'
             AND NOT EXISTS (SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id = er0.id)
             AND ((er0.work_item_id = w.id AND er0.execution_attempt_id IS NULL)
               OR (l.operation_kind = 'review' AND er0.execution_attempt_id = e.id))
           ORDER BY er0.created_at, er0.id LIMIT 100) er;
  SELECT count(*) INTO v_refs_restricted FROM oms.evidence_ref er0
   WHERE er0.classification = 'restricted'
     AND NOT EXISTS (SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id = er0.id)
     AND ((er0.work_item_id = w.id AND er0.execution_attempt_id IS NULL)
       OR (l.operation_kind = 'review' AND er0.execution_attempt_id = e.id));

  IF l.operation_kind = 'review' THEN
    v_subject := jsonb_build_object('review_assignment_id', ra.id, 'attempt_id', e.id,
      'attempt_number', e.attempt_number, 'attempt_status', e.status, 'attempt_summary', e.summary,
      'subject_hash', l.subject_hash, 'criteria_version', v_version);
  ELSIF l.resume_checkpoint_id IS NOT NULL THEN
    SELECT jsonb_build_object('resume_of_lease_id', l.resume_of_lease_id, 'checkpoint_id', cp.id,
             'native_session_ref', cp.native_session_ref, 'last_safe_step', cp.last_safe_step,
             'attempt_id', l.execution_attempt_id)
      INTO v_resume
      FROM oms.controller_checkpoint cp
     WHERE cp.id = l.resume_checkpoint_id AND cp.lease_id = l.resume_of_lease_id;
    IF v_resume IS NULL THEN
      RAISE EXCEPTION 'resume reference missing' USING ERRCODE = 'SAM02';
    END IF;
  END IF;

  v_pkg := jsonb_build_object(
    'contract', 'v1',
    'lease_id', l.id, 'fence', l.fence, 'operation_kind', l.operation_kind,
    'project_id', w.project_id, 'work_item_id', w.id, 'work_item_code', w.code,
    'title', w.title, 'description', w.description, 'task_class_id', w.task_class_id,
    'assignment_id', l.assignment_id,
    'criteria_version', v_version, 'criteria', v_criteria,
    'document_refs', v_docs, 'restricted_document_count', v_docs_restricted,
    'evidence_refs', v_refs, 'restricted_evidence_count', v_refs_restricted,
    'review_subject', v_subject,
    'resume', v_resume);
  -- Fail closed on anything that looks like secret material or is oversized.
  BEGIN
    PERFORM oms_private.assert_redacted_json('task package', v_pkg, 262144, 'object');
  EXCEPTION WHEN SQLSTATE 'SAM03' THEN
    RAISE EXCEPTION 'task package withheld' USING ERRCODE = 'SAM02';
  END;
  RETURN v_pkg;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_get_task_package', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'job_get_task_package', SQLSTATE;
  RAISE;
END
$fn$;

-- -----------------------------------------------------------------------------
-- No PUBLIC execution. Grants to the CC executor / Codex reviewer logins are NOT
-- part of this fragment.
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION oms_private.runner_check_identity(oms.db_login_binding, oms.controller_lease) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms_private.runner_assert_active_work(timestamp with time zone, oms.db_login_binding, oms.controller_lease) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.job_claim_start(text, uuid, bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.job_checkpoint(text, uuid, bigint, integer, uuid, text, text, text, uuid[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.job_get_stop(uuid, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.job_record_effect(text, uuid, bigint, text, text, text, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.job_resolve_effect(text, uuid, bigint, text, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION oms.job_get_task_package(uuid, bigint) FROM PUBLIC;

-- =============================================================================
-- END OF DRAFT FRAGMENT
-- =============================================================================
