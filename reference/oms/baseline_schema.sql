--
-- PostgreSQL database dump
--

\restrict 65YiZEHJblnAMrnGJnfLfzHf3Dd8vkl9mFItReKiyaBQ3pnbwW8OeI1bDvw73EJ

-- Dumped from database version 16.16 (Debian 16.16-1.pgdg12+1)
-- Dumped by pg_dump version 16.16 (Debian 16.16-1.pgdg12+1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: oms; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA oms;


--
-- Name: oms_private; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA oms_private;


--
-- Name: attach_evidence(text, uuid, text, text, text, text, text, text, text, uuid); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.attach_evidence(p_idempotency_key text, p_attempt_id uuid, p_evidence_type text, p_content_hash text, p_external_system text DEFAULT NULL::text, p_external_id text DEFAULT NULL::text, p_url text DEFAULT NULL::text, p_title text DEFAULT ''::text, p_classification text DEFAULT 'internal'::text, p_supersedes_id uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp();a oms.db_login_binding;e oms.execution_attempt;
 s oms.assignment;w oms.work_item;ra oms.review_assignment;h text;r record;x uuid:=gen_random_uuid();
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 h:=oms_private.payload_hash('attach_evidence',jsonb_build_object(
 'attempt_id',p_attempt_id,'evidence_type',p_evidence_type,'content_hash',p_content_hash,
 'external_system',p_external_system,'external_id',p_external_id,'url',p_url,'title',p_title,
 'classification',p_classification,'supersedes_id',p_supersedes_id));
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'attach_evidence',p_idempotency_key,h);
 IF r.o_replay THEN RETURN (r.o_saved_result->>'evidence_id')::uuid;END IF;
 SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id=p_attempt_id AND
 ((a.can_execute AND ea.agent_profile_id=a.agent_profile_id AND EXISTS(
 SELECT 1 FROM oms.assignment s0 WHERE s0.id=ea.assignment_id AND s0.agent_profile_id=a.agent_profile_id
 AND (s0.agent_deployment_id IS NULL OR s0.agent_deployment_id=a.agent_deployment_id)))
 OR (a.can_review AND EXISTS(SELECT 1 FROM oms.review_assignment r0
 WHERE r0.execution_attempt_id=ea.id AND r0.work_item_id=ea.work_item_id
 AND r0.reviewer_principal_id=a.principal_id AND r0.status IN ('pending','in_progress')
 AND r0.assigned_at<=n AND (r0.due_at IS NULL OR r0.due_at>n))));
 IF NOT FOUND THEN RAISE EXCEPTION 'attempt not available' USING ERRCODE='SAM02';END IF;
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=e.work_item_id FOR UPDATE;
 IF w.status IN ('done','cancelled','archived') THEN
   RAISE EXCEPTION 'work item is closed' USING ERRCODE='SAM02';
 END IF;
 IF a.can_execute AND e.agent_profile_id=a.agent_profile_id THEN
   s:=oms_private.assert_assignment_owner(a,e.assignment_id,true);
   IF s.work_item_id<>w.id OR s.assignment_status<>'active' OR s.assigned_at>n OR (s.due_at IS NOT NULL AND s.due_at<=n) THEN
     RAISE EXCEPTION 'attempt not available' USING ERRCODE='SAM02';
   END IF;
 ELSE
   SELECT r0.* INTO ra FROM oms.review_assignment r0
   WHERE r0.execution_attempt_id=e.id AND r0.work_item_id=e.work_item_id
   AND r0.reviewer_principal_id=a.principal_id AND r0.status IN ('pending','in_progress')
   AND r0.assigned_at<=n AND (r0.due_at IS NULL OR r0.due_at>n);
   ra:=oms_private.assert_assigned_reviewer(n,a,ra.id,true);
 END IF;
 SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id=p_attempt_id FOR UPDATE;
 IF e.work_item_id<>w.id THEN RAISE EXCEPTION 'attempt changed' USING ERRCODE='SAM02';END IF;
 IF p_evidence_type IS NULL OR p_evidence_type NOT IN ('notion','github','slack','file','url','log_ref','other')
 OR p_content_hash IS NULL OR p_content_hash!~'^[0-9a-f]{64}$'
 OR p_classification IS NULL OR p_classification NOT IN ('public','internal','confidential','restricted') THEN
   RAISE EXCEPTION 'invalid evidence fields' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.check_text('title',p_title,0,2000);
 IF p_external_system IS NOT NULL THEN PERFORM oms_private.check_text('external_system',p_external_system,1,100);END IF;
 IF p_external_id IS NOT NULL THEN PERFORM oms_private.check_text('external_id',p_external_id,1,500);END IF;
 IF p_url IS NOT NULL THEN
   PERFORM oms_private.check_text('url',p_url,1,2048);
   IF p_url~*'^[a-z][a-z0-9+.-]*://[^/?#]*@' OR p_url~*'[?&](password|token|secret|api[_-]?key|authorization)=' THEN
     RAISE EXCEPTION 'evidence URL must be redacted' USING ERRCODE='SAM03';
   END IF;
 END IF;
 PERFORM oms_private.assert_redacted_json('evidence text',
 jsonb_build_object('title',p_title,'url',p_url,'external_id',p_external_id,'external_system',p_external_system),16384,'object');
 IF p_supersedes_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM oms.evidence_ref er WHERE er.id=p_supersedes_id AND er.execution_attempt_id=e.id
 AND er.produced_by=a.principal_id AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)) THEN
   RAISE EXCEPTION 'evidence predecessor not available' USING ERRCODE='SAM02';
 END IF;
 INSERT INTO oms.evidence_ref(id,work_item_id,execution_attempt_id,evidence_type,external_system,external_id,
 url,title,content_hash,classification,verified_by,verified_at,created_at,produced_by,recorded_db_role,supersedes_id)
 VALUES(x,w.id,e.id,p_evidence_type,p_external_system,p_external_id,p_url,p_title,p_content_hash,
 p_classification,NULL,NULL,n,a.principal_id,SESSION_USER,p_supersedes_id);
 PERFORM oms_private.append_audit(n,a.principal_id,'evidence_attached','evidence_ref',x,
 p_payload=>jsonb_build_object('attempt_id',e.id,'content_hash',p_content_hash,'supersedes_id',p_supersedes_id));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'attach_evidence',p_idempotency_key,h,jsonb_build_object('evidence_id',x));
 RETURN x;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'attach_evidence', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'attach_evidence', SQLSTATE;
  RAISE;
END $_$;


--
-- Name: enforce_nonoverlapping_model_prices(); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.enforce_nonoverlapping_model_prices() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Serialize writes for each model before checking the effective periods.
    PERFORM 1 FROM oms.model_catalog WHERE id = NEW.model_catalog_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'model % does not exist', NEW.model_catalog_id
            USING ERRCODE = '23503';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM oms.price_snapshot AS existing
        WHERE existing.model_catalog_id = NEW.model_catalog_id
          AND existing.id IS DISTINCT FROM NEW.id
          AND tstzrange(existing.valid_from, existing.valid_until, '[)')
              && tstzrange(NEW.valid_from, NEW.valid_until, '[)')
    ) THEN
        RAISE EXCEPTION 'price snapshot period overlaps another period for model %', NEW.model_catalog_id
            USING ERRCODE = '23P01';
    END IF;
    RETURN NEW;
END
$$;


--
-- Name: get_task_status(uuid); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.get_task_status(p_work_item_id uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
 n timestamptz:=statement_timestamp();a oms.db_login_binding;w oms.work_item;v_result jsonb;
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=p_work_item_id AND (
 (a.can_execute AND EXISTS(SELECT 1 FROM oms.assignment s WHERE s.work_item_id=wi.id
 AND s.agent_profile_id=a.agent_profile_id AND (s.agent_deployment_id IS NULL OR s.agent_deployment_id=a.agent_deployment_id)))
 OR (a.can_review AND EXISTS(SELECT 1 FROM oms.review_assignment ra
 JOIN oms.execution_attempt e ON e.id=ra.execution_attempt_id AND e.work_item_id=ra.work_item_id
 JOIN oms.agent_profile ap ON ap.id=e.agent_profile_id
 WHERE ra.work_item_id=wi.id AND ra.reviewer_principal_id=a.principal_id
 AND ra.status IN ('pending','in_progress') AND ra.assigned_at<=n AND (ra.due_at IS NULL OR ra.due_at>n)
 AND e.agent_profile_id<>a.agent_profile_id AND ap.principal_id IS DISTINCT FROM a.principal_id)));
 IF NOT FOUND THEN RAISE EXCEPTION 'task not available' USING ERRCODE='SAM02';END IF;
 WITH allowed_attempts AS (
  SELECT e.* FROM oms.execution_attempt e WHERE e.work_item_id=w.id AND (
   (a.can_execute AND e.agent_profile_id=a.agent_profile_id AND EXISTS(
    SELECT 1 FROM oms.assignment s WHERE s.id=e.assignment_id AND s.agent_profile_id=a.agent_profile_id
    AND (s.agent_deployment_id IS NULL OR s.agent_deployment_id=a.agent_deployment_id)))
   OR (a.can_review AND e.agent_profile_id<>a.agent_profile_id AND EXISTS(
    SELECT 1 FROM oms.review_assignment ra JOIN oms.agent_profile ap ON ap.id=e.agent_profile_id
    WHERE ra.execution_attempt_id=e.id AND ra.work_item_id=e.work_item_id AND ra.reviewer_principal_id=a.principal_id
    AND ra.status IN ('pending','in_progress') AND ra.assigned_at<=n AND (ra.due_at IS NULL OR ra.due_at>n)
    AND ap.principal_id IS DISTINCT FROM a.principal_id)))
  ORDER BY e.attempt_number DESC LIMIT 100
 ), criteria AS (
  SELECT c.id,c.ordinal,c.criterion_text,c.required,c.criteria_version,c.verification_method
  FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id
  AND c.criteria_version=(SELECT max(c2.criteria_version) FROM oms.acceptance_criterion c2 WHERE c2.work_item_id=w.id)
  ORDER BY c.ordinal LIMIT 100
 ), evidence AS (
  SELECT er.id,er.execution_attempt_id,er.content_hash,er.evidence_type,er.url,er.title,er.classification,er.produced_by
  FROM oms.evidence_ref er JOIN allowed_attempts e ON e.id=er.execution_attempt_id
  WHERE NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)
  ORDER BY er.created_at DESC,er.id DESC LIMIT 100
 ), transfers AS (
  SELECT h.id,h.execution_attempt_id,h.handoff_kind,h.status,h.summary
  FROM oms.handoff h JOIN allowed_attempts e ON e.id=h.execution_attempt_id
  ORDER BY h.sent_at DESC,h.id DESC LIMIT 100
 )
 SELECT jsonb_build_object(
 'work_item_id',w.id,'code',w.code,'title',w.title,'status',w.status,
 'agent_profile_id',a.agent_profile_id,'principal_id',a.principal_id,
 'criteria',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.ordinal) FROM criteria c),'[]'::jsonb),
 'attempts',coalesce((SELECT jsonb_agg(jsonb_build_object(
 'id',e.id,'attempt_number',e.attempt_number,'status',e.status,'started_at',e.started_at,
 'ended_at',e.ended_at,'latency_ms',e.latency_ms,'summary',e.summary,'error_class',e.error_class)
 ORDER BY e.attempt_number DESC) FROM allowed_attempts e),'[]'::jsonb),
 'evidence',coalesce((SELECT jsonb_agg(to_jsonb(er)) FROM evidence er),'[]'::jsonb),
 'handoffs',coalesce((SELECT jsonb_agg(to_jsonb(h)) FROM transfers h),'[]'::jsonb)) INTO v_result;
 RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'get_task_status', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'get_task_status', SQLSTATE;
  RAISE;
END $$;


--
-- Name: record_human_decision(text, uuid, text, text, text, text, text); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.record_human_decision(p_idempotency_key text, p_approval_request_id uuid, p_decision text, p_subject_version text, p_subject_hash text, p_rationale text DEFAULT ''::text, p_evidence_ref text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp();a oms.db_login_binding;req oms.approval_request;w oms.work_item;
 e oms.execution_attempt;review oms.review_assignment;producer uuid;version integer;target_attempt uuid;
 h text;r record;x uuid:=gen_random_uuid();new_status text;
BEGIN
 a:=oms_private.resolve_actor(n,'human');
 h:=oms_private.payload_hash('record_human_decision',jsonb_build_object(
 'approval_request_id',p_approval_request_id,'decision',p_decision,'subject_version',p_subject_version,
 'subject_hash',p_subject_hash,'rationale',p_rationale,'evidence_ref',p_evidence_ref));
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'record_human_decision',p_idempotency_key,h);
 IF r.o_replay THEN RETURN (r.o_saved_result->>'decision_id')::uuid;END IF;
 IF p_decision IS NULL OR p_decision NOT IN ('approved','rejected','needs_changes')
 OR p_subject_version IS NULL OR p_subject_hash IS NULL OR p_subject_hash!~'^[0-9a-f]{64}$' THEN
   RAISE EXCEPTION 'invalid human decision fields' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.check_text('subject_version',p_subject_version,1,128);
 PERFORM oms_private.check_text('rationale',p_rationale,0,4000);
 IF p_evidence_ref IS NOT NULL THEN PERFORM oms_private.check_text('evidence_ref',p_evidence_ref,1,2000);END IF;
 PERFORM oms_private.assert_redacted_json('human decision text',
 jsonb_build_object('rationale',p_rationale,'evidence_ref',p_evidence_ref),32768,'object');
 SELECT ar.* INTO req FROM oms.approval_request ar WHERE ar.id=p_approval_request_id
 AND ar.subject_type='deliverable' AND EXISTS(
 SELECT 1 FROM oms.workspace_membership m
 JOIN oms.api_allowed_approval_role p ON p.role_id=m.role_id AND p.revoked_at IS NULL
 JOIN oms.role_definition rd ON rd.id=m.role_id AND rd.status='active'
 WHERE m.workspace_id=ar.workspace_id AND m.principal_id=a.principal_id
 AND m.valid_from<=n AND (m.valid_until IS NULL OR m.valid_until>n));
 IF NOT FOUND THEN RAISE EXCEPTION 'approval not available' USING ERRCODE='SAM02';END IF;
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=req.subject_id AND wi.workspace_id=req.workspace_id
 AND wi.project_id IS NOT DISTINCT FROM req.project_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'approval not available' USING ERRCODE='SAM02';END IF;
 SELECT ar.* INTO req FROM oms.approval_request ar WHERE ar.id=p_approval_request_id FOR UPDATE;
 IF req.subject_type<>'deliverable' OR req.subject_id<>w.id OR req.workspace_id<>w.workspace_id
 OR req.project_id IS DISTINCT FROM w.project_id OR req.status<>'pending'
 OR (req.due_at IS NOT NULL AND req.due_at<=n) OR w.status<>'awaiting_final_approval'
 OR req.subject_version IS DISTINCT FROM p_subject_version OR req.subject_hash IS DISTINCT FROM p_subject_hash THEN
   RAISE EXCEPTION 'approval is stale or unavailable' USING ERRCODE='SAM02';
 END IF;
 PERFORM oms_private.assert_human_approver(n,a,w.id);
 BEGIN target_attempt:=p_subject_version::uuid;
 EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'invalid subject version' USING ERRCODE='SAM03';END;
 SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id=target_attempt AND ea.work_item_id=w.id FOR UPDATE;
 SELECT ap.principal_id INTO producer FROM oms.agent_profile ap WHERE ap.id=e.agent_profile_id;
 IF e.id IS NULL OR e.status<>'succeeded' OR producer IS NULL OR producer=a.principal_id
 OR e.id IS DISTINCT FROM (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id=w.id ORDER BY z.attempt_number DESC LIMIT 1) THEN
   RAISE EXCEPTION 'approved subject is no longer current' USING ERRCODE='SAM02';
 END IF;
 SELECT max(c.criteria_version) INTO version FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id;
 SELECT ra.* INTO review FROM oms.review_assignment ra
 JOIN oms.evidence_ref er ON er.id=ra.reviewed_evidence_id
 JOIN oms.agent_profile reviewer_profile ON reviewer_profile.principal_id=ra.reviewer_principal_id
 WHERE ra.execution_attempt_id=e.id AND ra.work_item_id=w.id AND ra.status='completed'
 AND ra.recommendation='accept' AND ra.reviewed_subject_hash=p_subject_hash AND ra.criteria_version=version
 AND ra.reviewer_principal_id<>producer AND ra.reviewer_principal_id<>a.principal_id
 AND reviewer_profile.id<>e.agent_profile_id AND er.execution_attempt_id=e.id AND er.produced_by=producer
 AND er.content_hash=p_subject_hash AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref newer WHERE newer.supersedes_id=er.id)
 ORDER BY ra.completed_at DESC,ra.id DESC LIMIT 1;
 IF review.id IS NULL THEN RAISE EXCEPTION 'independent review or artifact is stale' USING ERRCODE='SAM02';END IF;
 IF p_decision='approved' AND (
 NOT EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=version AND c.required)
 OR EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=version AND c.required
 AND NOT EXISTS(SELECT 1 FROM oms.criterion_result cr WHERE cr.execution_attempt_id=e.id AND cr.acceptance_criterion_id=c.id
 AND cr.reviewer_id=review.reviewer_principal_id AND cr.result IN ('met','not_applicable')
 AND (cr.result<>'not_applicable' OR btrim(cr.rationale)<>'')))
 OR EXISTS(SELECT 1 FROM oms.quality_finding q WHERE q.work_item_id=w.id AND q.status='open' AND q.severity IN ('critical','high'))) THEN
   RAISE EXCEPTION 'required criteria or quality gate is not satisfied' USING ERRCODE='SAM02';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.approval_decision ad WHERE ad.approval_request_id=req.id AND ad.decision IN ('approved','rejected','needs_changes')) THEN
   RAISE EXCEPTION 'approval already has a final decision' USING ERRCODE='SAM02';
 END IF;
 INSERT INTO oms.approval_decision(id,approval_request_id,decision,approver_id,rationale,decided_at,evidence_ref)
 VALUES(x,req.id,p_decision,a.principal_id,p_rationale,n,p_evidence_ref);
 UPDATE oms.approval_request SET status=CASE WHEN p_decision='approved' THEN 'approved' ELSE 'rejected' END WHERE id=req.id;
 new_status:=CASE WHEN p_decision='approved' THEN 'done' ELSE 'in_progress' END;
 UPDATE oms.work_item SET status=new_status,
 completed_at=CASE WHEN p_decision='approved' THEN n ELSE NULL END WHERE id=w.id;
 PERFORM oms_private.append_work_item_event(n,w.id,'human_decision_recorded',a.principal_id,w.status,new_status,
 left(p_rationale,1500),'ADR-006',p_evidence_ref,jsonb_build_object('approval_request_id',req.id,'decision_id',x,
 'decision',p_decision,'subject_version',p_subject_version,'subject_hash',p_subject_hash));
 PERFORM oms_private.append_audit(n,a.principal_id,'human_decision_recorded','approval_request',req.id,
 p_evidence_ref=>p_evidence_ref,p_payload=>jsonb_build_object('decision_id',x,'decision',p_decision,
 'subject_version',p_subject_version,'subject_hash',p_subject_hash,'reviewed_evidence_id',review.reviewed_evidence_id));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'record_human_decision',p_idempotency_key,h,jsonb_build_object('decision_id',x));
 RETURN x;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_human_decision', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_human_decision', SQLSTATE;
  RAISE;
END $_$;


--
-- Name: record_model_usage(text, uuid, text, text, uuid, uuid, text, text, uuid, uuid, text, bigint, bigint, bigint, numeric, character, bigint, integer, jsonb, uuid); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.record_model_usage(p_idempotency_key text, p_attempt_id uuid, p_cost_basis text, p_cost_source text, p_requested_model_catalog_id uuid DEFAULT NULL::uuid, p_observed_model_catalog_id uuid DEFAULT NULL::uuid, p_reported_model_id text DEFAULT NULL::text, p_reported_provider text DEFAULT NULL::text, p_provider_id uuid DEFAULT NULL::uuid, p_model_route_id uuid DEFAULT NULL::uuid, p_provider_request_id text DEFAULT NULL::text, p_input_tokens bigint DEFAULT NULL::bigint, p_output_tokens bigint DEFAULT NULL::bigint, p_cached_tokens bigint DEFAULT NULL::bigint, p_reported_cost numeric DEFAULT NULL::numeric, p_currency character DEFAULT 'USD'::bpchar, p_latency_ms bigint DEFAULT NULL::bigint, p_retry_count integer DEFAULT 0, p_metadata jsonb DEFAULT '{}'::jsonb, p_supersedes_id uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp();a oms.db_login_binding;e oms.execution_attempt;s oms.assignment;
 w oms.work_item;m oms.model_catalog;v_provider uuid;v_price uuid;v_price_count integer;h text;r record;
 x uuid:=gen_random_uuid();v_metadata jsonb;
BEGIN
 a:=oms_private.resolve_actor(n,'agent','executor');
 h:=oms_private.payload_hash('record_model_usage',jsonb_build_object(
 'attempt_id',p_attempt_id,'cost_basis',p_cost_basis,'cost_source',p_cost_source,
 'requested_model_catalog_id',p_requested_model_catalog_id,'observed_model_catalog_id',p_observed_model_catalog_id,
 'reported_model_id',p_reported_model_id,'reported_provider',p_reported_provider,'provider_id',p_provider_id,
 'model_route_id',p_model_route_id,'provider_request_id',p_provider_request_id,'input_tokens',p_input_tokens,
 'output_tokens',p_output_tokens,'cached_tokens',p_cached_tokens,'reported_cost',p_reported_cost,
 'currency',p_currency,'latency_ms',p_latency_ms,'retry_count',p_retry_count,'metadata',p_metadata,'supersedes_id',p_supersedes_id));
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'record_model_usage',p_idempotency_key,h);
 IF r.o_replay THEN RETURN (r.o_saved_result->>'usage_id')::uuid;END IF;
 e:=oms_private.assert_own_attempt(a,p_attempt_id,true);
 s:=oms_private.assert_assignment_owner(a,e.assignment_id,false);
 IF s.assignment_status<>'active' OR s.assigned_at>n OR (s.due_at IS NOT NULL AND s.due_at<=n) THEN
   RAISE EXCEPTION 'attempt not available' USING ERRCODE='SAM02';
 END IF;
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=e.work_item_id;
 IF p_cost_basis IS NULL OR p_cost_basis NOT IN ('unknown','estimated','measured')
 OR (p_cost_basis='unknown' AND p_reported_cost IS NOT NULL)
 OR (p_cost_basis IN ('estimated','measured') AND (p_reported_cost IS NULL OR p_reported_cost<0 OR p_cost_source IS NULL)) THEN
   RAISE EXCEPTION 'invalid cost basis' USING ERRCODE='SAM03';
 END IF;
 IF p_cost_source IS NOT NULL THEN PERFORM oms_private.check_text('cost_source',p_cost_source,1,200);END IF;
 IF p_input_tokens<0 OR p_output_tokens<0 OR p_cached_tokens<0
 OR (p_input_tokens IS NOT NULL AND p_cached_tokens IS NOT NULL AND p_cached_tokens>p_input_tokens)
 OR p_latency_ms<0 OR p_retry_count IS NULL OR p_retry_count NOT BETWEEN 0 AND 100
 OR p_currency IS NULL OR p_currency::text!~'^[A-Z]{3}$'
 OR p_reported_cost::text IN ('NaN','Infinity','-Infinity') THEN
   RAISE EXCEPTION 'invalid usage observation' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.assert_redacted_json('metadata',p_metadata,8192,'object');
 IF p_metadata ?| ARRAY['reported_model_id','reported_provider','model_resolution','requested_model_catalog_id',
 'provider_request_id','session_user','recorded_by'] THEN
   RAISE EXCEPTION 'reserved metadata keys' USING ERRCODE='SAM03';
 END IF;
 IF p_reported_model_id IS NOT NULL THEN PERFORM oms_private.check_text('reported_model_id',p_reported_model_id,1,200);END IF;
 IF p_reported_provider IS NOT NULL THEN PERFORM oms_private.check_text('reported_provider',p_reported_provider,1,200);END IF;
 IF p_provider_request_id IS NOT NULL THEN PERFORM oms_private.check_text('provider_request_id',p_provider_request_id,1,200);END IF;
 PERFORM oms_private.assert_redacted_json('usage text',jsonb_build_object('model',p_reported_model_id,
 'provider',p_reported_provider,'request_id',p_provider_request_id,'cost_source',p_cost_source),8192,'object');
 v_provider:=p_provider_id;
 IF p_observed_model_catalog_id IS NOT NULL THEN
   SELECT mc.* INTO m FROM oms.model_catalog mc WHERE mc.id=p_observed_model_catalog_id;
   IF NOT FOUND OR (p_provider_id IS NOT NULL AND p_provider_id<>m.provider_id) THEN
     RAISE EXCEPTION 'observed model and provider do not match' USING ERRCODE='SAM03';
   END IF;
   v_provider:=m.provider_id;
   SELECT count(*) INTO v_price_count FROM oms.price_snapshot ps
   WHERE ps.model_catalog_id=m.id AND ps.currency=p_currency AND ps.valid_from<=n AND (ps.valid_until IS NULL OR ps.valid_until>n);
   IF v_price_count>1 THEN RAISE EXCEPTION 'ambiguous price snapshot' USING ERRCODE='SAM03';END IF;
   SELECT ps.id INTO v_price FROM oms.price_snapshot ps
   WHERE ps.model_catalog_id=m.id AND ps.currency=p_currency AND ps.valid_from<=n AND (ps.valid_until IS NULL OR ps.valid_until>n);
 END IF;
 IF p_requested_model_catalog_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM oms.model_catalog mc WHERE mc.id=p_requested_model_catalog_id) THEN
   RAISE EXCEPTION 'requested model is not registered' USING ERRCODE='SAM03';
 END IF;
 IF p_model_route_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM oms.model_route mr WHERE mr.id=p_model_route_id) THEN
   RAISE EXCEPTION 'route is not registered' USING ERRCODE='SAM03';
 END IF;
 IF p_supersedes_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM oms.usage_summary u WHERE u.id=p_supersedes_id AND u.execution_attempt_id=e.id
 AND NOT EXISTS(SELECT 1 FROM oms.usage_summary z WHERE z.supersedes_id=u.id)) THEN
   RAISE EXCEPTION 'usage predecessor not available' USING ERRCODE='SAM02';
 END IF;
 v_metadata:=p_metadata||jsonb_build_object('reported_model_id',p_reported_model_id,'reported_provider',p_reported_provider,
 'model_resolution',CASE WHEN m.id IS NULL THEN 'unresolved' ELSE 'catalog' END,
 'requested_model_catalog_id',p_requested_model_catalog_id,'provider_request_id',p_provider_request_id,
 'session_user',SESSION_USER::text,'recorded_by',a.principal_id);
 INSERT INTO oms.usage_summary(id,execution_attempt_id,provider_id,model_catalog_id,model_route_id,price_snapshot_id,
 input_tokens,output_tokens,cached_tokens,reported_cost,currency,latency_ms,retry_count,observed_at,metadata,
 task_class_id,cost_basis,cost_source,supersedes_id)
 VALUES(x,e.id,v_provider,p_observed_model_catalog_id,p_model_route_id,v_price,p_input_tokens,p_output_tokens,p_cached_tokens,
 p_reported_cost,p_currency,p_latency_ms,p_retry_count,n,v_metadata,w.task_class_id,p_cost_basis,p_cost_source,p_supersedes_id);
 PERFORM oms_private.append_audit(n,a.principal_id,'usage_recorded','usage_summary',x,
 p_payload=>jsonb_build_object('attempt_id',e.id,'cost_basis',p_cost_basis,'supersedes_id',p_supersedes_id));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'record_model_usage',p_idempotency_key,h,jsonb_build_object('usage_id',x));
 RETURN x;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_model_usage', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_model_usage', SQLSTATE;
  RAISE;
END $_$;


--
-- Name: record_review_result(text, uuid, uuid, text, jsonb, text, jsonb, text); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.record_review_result(p_idempotency_key text, p_review_assignment_id uuid, p_attempt_id uuid, p_reviewed_subject_hash text, p_criterion_results jsonb, p_recommendation text, p_findings jsonb DEFAULT '[]'::jsonb, p_summary text DEFAULT ''::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp();a oms.db_login_binding;e oms.execution_attempt;w oms.work_item;
 ra oms.review_assignment;producer uuid;ev uuid;version integer;h text;r record;result jsonb;
 item jsonb;cid uuid;state text;reason text;eref text;description text;severity text;ftype text;
 seen uuid[]:='{}';criterion_count integer:=0;ready boolean;request_id uuid;
BEGIN
 a:=oms_private.resolve_actor(n,'agent','reviewer');
 h:=oms_private.payload_hash('record_review_result',jsonb_build_object(
 'review_assignment_id',p_review_assignment_id,'attempt_id',p_attempt_id,'reviewed_subject_hash',p_reviewed_subject_hash,
 'criterion_results',p_criterion_results,'recommendation',p_recommendation,'findings',p_findings,'summary',p_summary));
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'record_review_result',p_idempotency_key,h);
 IF r.o_replay THEN RETURN r.o_saved_result;END IF;
 ra:=oms_private.assert_assigned_reviewer(n,a,p_review_assignment_id,false);
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=ra.work_item_id FOR UPDATE;
 ra:=oms_private.assert_assigned_reviewer(n,a,p_review_assignment_id,true);
 SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id=p_attempt_id FOR UPDATE;
 SELECT ap.principal_id INTO producer FROM oms.agent_profile ap WHERE ap.id=e.agent_profile_id;
 IF e.id IS NULL OR ra.execution_attempt_id<>e.id OR ra.work_item_id<>e.work_item_id OR w.id<>e.work_item_id
 OR ra.assigned_at>n OR w.status<>'in_review' OR e.status NOT IN ('succeeded','partial')
 OR e.agent_profile_id=a.agent_profile_id OR producer IS NULL OR producer=a.principal_id THEN
   RAISE EXCEPTION 'review target not available' USING ERRCODE='SAM02';
 END IF;
 IF p_reviewed_subject_hash IS NULL OR p_reviewed_subject_hash!~'^[0-9a-f]{64}$'
 OR p_recommendation IS NULL OR p_recommendation NOT IN ('accept','changes','reject') THEN
   RAISE EXCEPTION 'invalid review fields' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.check_text('summary',p_summary,0,4000);
 PERFORM oms_private.assert_redacted_json('criterion_results',p_criterion_results,32768,'array');
 PERFORM oms_private.assert_redacted_json('findings',p_findings,32768,'array');
 PERFORM oms_private.assert_redacted_json('review text',jsonb_build_object('summary',p_summary),16384,'object');
 IF jsonb_array_length(p_criterion_results)>100 OR jsonb_array_length(p_findings)>100 THEN
   RAISE EXCEPTION 'review exceeds bounded batch size' USING ERRCODE='SAM03';
 END IF;
 SELECT er.id INTO ev FROM oms.evidence_ref er WHERE er.execution_attempt_id=e.id AND er.produced_by=producer
 AND er.content_hash=p_reviewed_subject_hash AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)
 ORDER BY er.created_at DESC,er.id DESC LIMIT 1;
 IF ev IS NULL THEN RAISE EXCEPTION 'reviewed artifact is not current producer evidence' USING ERRCODE='SAM02';END IF;
 SELECT max(c.criteria_version) INTO version FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id;
 IF version IS NULL THEN RAISE EXCEPTION 'acceptance criteria are missing' USING ERRCODE='SAM02';END IF;
 IF EXISTS(SELECT 1 FROM oms.criterion_result cr WHERE cr.execution_attempt_id=e.id) THEN
   RAISE EXCEPTION 'attempt already has a review' USING ERRCODE='SAM02';
 END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_criterion_results) LOOP
   IF jsonb_typeof(item)<>'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(item) k WHERE k NOT IN ('criterion_id','result','rationale','evidence_ref')) THEN
     RAISE EXCEPTION 'invalid criterion result shape' USING ERRCODE='SAM03';
   END IF;
   BEGIN cid:=(item->>'criterion_id')::uuid;
   EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'invalid criterion identifier' USING ERRCODE='SAM03';END;
   state:=item->>'result';reason:=coalesce(item->>'rationale','');eref:=coalesce(item->>'evidence_ref',ev::text);
   IF cid IS NULL OR cid=ANY(seen) OR state IS NULL OR state NOT IN ('met','partial','unmet','not_checked','not_applicable')
   OR NOT EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.id=cid AND c.work_item_id=w.id AND c.criteria_version=version) THEN
     RAISE EXCEPTION 'criterion is duplicate, invalid, or stale' USING ERRCODE='SAM03';
   END IF;
   PERFORM oms_private.check_text('rationale',reason,0,2000);
   IF state='not_applicable' AND btrim(reason)='' THEN RAISE EXCEPTION 'not_applicable needs rationale' USING ERRCODE='SAM03';END IF;
   BEGIN
     IF NOT EXISTS(SELECT 1 FROM oms.evidence_ref er WHERE er.id=eref::uuid AND er.execution_attempt_id=e.id
     AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)) THEN
       RAISE EXCEPTION 'criterion evidence is not current' USING ERRCODE='SAM03';
     END IF;
   EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'criterion evidence must be UUID' USING ERRCODE='SAM03';END;
   INSERT INTO oms.criterion_result(execution_attempt_id,acceptance_criterion_id,result,reviewer_id,rationale,evidence_ref,checked_at)
   VALUES(e.id,cid,state,a.principal_id,reason,eref,n);
   seen:=array_append(seen,cid);criterion_count:=criterion_count+1;
 END LOOP;
 FOR item IN SELECT value FROM jsonb_array_elements(p_findings) LOOP
   IF jsonb_typeof(item)<>'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(item) k WHERE k NOT IN ('severity','finding_type','description','evidence_ref')) THEN
     RAISE EXCEPTION 'invalid finding shape' USING ERRCODE='SAM03';
   END IF;
   severity:=item->>'severity';ftype:=item->>'finding_type';description:=item->>'description';eref:=coalesce(item->>'evidence_ref',ev::text);
   IF severity IS NULL OR severity NOT IN ('critical','high','medium','low','info') THEN RAISE EXCEPTION 'invalid severity' USING ERRCODE='SAM03';END IF;
   PERFORM oms_private.check_text('finding_type',ftype,1,100);
   PERFORM oms_private.check_text('description',description,1,4000);
   BEGIN
     IF NOT EXISTS(SELECT 1 FROM oms.evidence_ref er WHERE er.id=eref::uuid AND er.execution_attempt_id=e.id
     AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)) THEN
       RAISE EXCEPTION 'finding evidence is not current' USING ERRCODE='SAM03';
     END IF;
   EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'finding evidence must be UUID' USING ERRCODE='SAM03';END;
   INSERT INTO oms.quality_finding(work_item_id,execution_attempt_id,severity,finding_type,description,status,reviewer_id,evidence_ref,created_at)
   VALUES(w.id,e.id,severity,ftype,description,'open',a.principal_id,eref,n);
 END LOOP;
 ready:=p_recommendation='accept' AND e.status='succeeded'
 AND EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=version AND c.required)
 AND NOT EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=version AND c.required
 AND NOT EXISTS(SELECT 1 FROM oms.criterion_result cr WHERE cr.execution_attempt_id=e.id AND cr.acceptance_criterion_id=c.id
 AND cr.reviewer_id=a.principal_id AND cr.result IN ('met','not_applicable')))
 AND NOT EXISTS(SELECT 1 FROM oms.quality_finding q WHERE q.work_item_id=w.id AND q.status='open' AND q.severity IN ('critical','high'));
 UPDATE oms.review_assignment SET status='completed',completed_at=n,recommendation=p_recommendation,
 reviewed_subject_hash=p_reviewed_subject_hash,reviewed_evidence_id=ev,criteria_version=version WHERE id=ra.id;
 IF ready THEN
   request_id:=gen_random_uuid();
   INSERT INTO oms.approval_request(id,workspace_id,project_id,subject_type,subject_id,subject_version,subject_hash,
   requested_action,requested_by,requested_at,status,policy_ref)
   VALUES(request_id,w.workspace_id,w.project_id,'deliverable',w.id,e.id::text,p_reviewed_subject_hash,
   'Approve the independently reviewed deliverable',a.principal_id,n,'pending','ADR-006:human-deliverable-gate');
   UPDATE oms.work_item SET status='awaiting_final_approval' WHERE id=w.id;
 END IF;
 result:=jsonb_build_object('review_assignment_id',ra.id,'attempt_id',e.id,'recommendation',p_recommendation,
 'ready_for_human',ready,'approval_request_id',request_id,'reviewed_evidence_id',ev,'subject_hash',p_reviewed_subject_hash,
 'criteria_version',version,'summary',p_summary);
 PERFORM oms_private.append_work_item_event(n,w.id,'review_recorded',a.principal_id,w.status,
 CASE WHEN ready THEN 'awaiting_final_approval' ELSE w.status END,left(p_summary,1500),'ADR-006',ev::text,
 jsonb_build_object('review_assignment_id',ra.id,'criterion_count',criterion_count,'ready_for_human',ready,'approval_request_id',request_id));
 PERFORM oms_private.append_audit(n,a.principal_id,'review_recorded','review_assignment',ra.id,
 p_payload=>jsonb_build_object('attempt_id',e.id,'subject_hash',p_reviewed_subject_hash,'ready_for_human',ready));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'record_review_result',p_idempotency_key,h,result);
 RETURN result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_review_result', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_review_result', SQLSTATE;
  RAISE;
END $_$;


--
-- Name: record_tool_call(text, uuid, text, text, timestamp with time zone, bigint, uuid, text, text, jsonb, text, text); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.record_tool_call(p_idempotency_key text, p_attempt_id uuid, p_tool_code text, p_result_status text, p_started_at timestamp with time zone, p_duration_ms bigint, p_tool_definition_id uuid DEFAULT NULL::uuid, p_tool_version text DEFAULT NULL::text, p_policy_ref text DEFAULT NULL::text, p_args_redacted jsonb DEFAULT '{}'::jsonb, p_target text DEFAULT NULL::text, p_result_summary text DEFAULT ''::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
 n timestamptz:=clock_timestamp();a oms.db_login_binding;e oms.execution_attempt;s oms.assignment;
 h text;r record;x uuid:=gen_random_uuid();
BEGIN
 a:=oms_private.resolve_actor(n,'agent','executor');
 h:=oms_private.payload_hash('record_tool_call',jsonb_build_object(
 'attempt_id',p_attempt_id,'tool_code',p_tool_code,'result_status',p_result_status,
 'started_at',extract(epoch FROM p_started_at),'duration_ms',p_duration_ms,'tool_definition_id',p_tool_definition_id,
 'tool_version',p_tool_version,'policy_ref',p_policy_ref,'args_redacted',p_args_redacted,
 'target',p_target,'result_summary',p_result_summary));
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'record_tool_call',p_idempotency_key,h);
 IF r.o_replay THEN RETURN (r.o_saved_result->>'tool_call_id')::uuid;END IF;
 e:=oms_private.assert_own_attempt(a,p_attempt_id,true);
 s:=oms_private.assert_assignment_owner(a,e.assignment_id,false);
 IF e.status NOT IN ('running','blocked') OR s.assignment_status<>'active'
 OR s.assigned_at>n OR (s.due_at IS NOT NULL AND s.due_at<=n) THEN
   RAISE EXCEPTION 'attempt not available' USING ERRCODE='SAM02';
 END IF;
 PERFORM oms_private.check_text('tool_code',p_tool_code,1,200);
 PERFORM oms_private.check_text('result_summary',p_result_summary,0,4000);
 IF p_result_status IS NULL OR p_result_status NOT IN ('ok','error','denied','timeout','unknown')
 OR p_started_at IS NULL OR p_duration_ms IS NULL OR p_duration_ms NOT BETWEEN 0 AND 86400000
 OR e.started_at IS NULL OR p_started_at<e.started_at-interval '1 minute' OR p_started_at>n+interval '5 seconds' THEN
   RAISE EXCEPTION 'invalid tool observation' USING ERRCODE='SAM03';
 END IF;
 IF p_tool_definition_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM oms.tool_definition t WHERE t.id=p_tool_definition_id AND t.code=p_tool_code) THEN
   RAISE EXCEPTION 'tool definition does not match' USING ERRCODE='SAM03';
 END IF;
 IF p_tool_version IS NOT NULL THEN PERFORM oms_private.check_text('tool_version',p_tool_version,1,100);END IF;
 IF p_policy_ref IS NOT NULL THEN PERFORM oms_private.check_text('policy_ref',p_policy_ref,1,500);END IF;
 PERFORM oms_private.assert_redacted_json('args_redacted',p_args_redacted,8192,'object');
 IF p_target IS NOT NULL THEN
   PERFORM oms_private.check_text('target',p_target,1,2048);
   IF p_target~*'^[a-z][a-z0-9+.-]*://[^/?#]*@' OR p_target~*'[?&](password|token|secret|api[_-]?key|authorization)=' THEN
     RAISE EXCEPTION 'target must be redacted' USING ERRCODE='SAM03';
   END IF;
 END IF;
 PERFORM oms_private.assert_redacted_json('tool text',jsonb_build_object('target',p_target,'summary',p_result_summary),16384,'object');
 INSERT INTO oms.tool_call(id,execution_attempt_id,recorded_by_principal_id,recorded_db_role,
 tool_definition_id,tool_code,tool_version,policy_ref,args_redacted,target,result_status,result_summary,started_at,duration_ms,created_at)
 VALUES(x,e.id,a.principal_id,SESSION_USER,p_tool_definition_id,p_tool_code,p_tool_version,p_policy_ref,
 p_args_redacted,p_target,p_result_status,p_result_summary,p_started_at,p_duration_ms,n);
 PERFORM oms_private.append_audit(n,a.principal_id,'tool_call_recorded','tool_call',x,
 p_policy_ref=>p_policy_ref,p_payload=>jsonb_build_object('attempt_id',e.id,'tool_code',p_tool_code,'result_status',p_result_status));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'record_tool_call',p_idempotency_key,h,jsonb_build_object('tool_call_id',x));
 RETURN x;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_tool_call', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_tool_call', SQLSTATE;
  RAISE;
END $$;


--
-- Name: register_attempt(text, uuid, uuid, text, text, text, text, timestamp with time zone, uuid); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.register_attempt(p_idempotency_key text, p_assignment_id uuid, p_attempt_id uuid DEFAULT NULL::uuid, p_status text DEFAULT 'running'::text, p_summary text DEFAULT ''::text, p_error_class text DEFAULT NULL::text, p_error_summary text DEFAULT NULL::text, p_deadline_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_retry_of_attempt_id uuid DEFAULT NULL::uuid) RETURNS TABLE(attempt_id uuid, attempt_number integer, status text, replayed boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_now timestamptz;
  v_actor oms.db_login_binding;
  v_payload jsonb;
  v_hash text;
  v_replay boolean;
  v_saved_result jsonb;
  v_assignment oms.assignment;
  v_work_item oms.work_item;
  v_new_attempt oms.execution_attempt;
  v_existing_attempt oms.execution_attempt;
  v_max_attempt_number integer;
  v_prev_work_item_status text;
  v_new_work_item_status text;
  v_prev_attempt_status text;
BEGIN
  v_now := pg_catalog.clock_timestamp();
  v_actor := oms_private.resolve_actor(v_now, 'agent', 'executor');
  
  v_payload := pg_catalog.jsonb_build_object(
    'assignment_id', p_assignment_id,
    'attempt_id', p_attempt_id,
    'status', p_status,
    'summary', p_summary,
    'error_class', p_error_class,
    'error_summary', p_error_summary,
    'deadline_at', extract(epoch FROM p_deadline_at),
    'retry_of_attempt_id', p_retry_of_attempt_id
  );
  
  v_hash := oms_private.payload_hash('register_attempt', v_payload);
  
  SELECT o_replay, o_saved_result
  INTO v_replay, v_saved_result
  FROM oms_private.idempotency_begin(v_actor.principal_id, 'register_attempt', p_idempotency_key, v_hash);
  
  IF v_replay THEN
    RETURN QUERY SELECT
      (v_saved_result->>'attempt_id')::uuid,
      (v_saved_result->>'attempt_number')::integer,
      v_saved_result->>'status',
      true;
    RETURN;
  END IF;
  
  v_assignment := oms_private.assert_assignment_owner(v_actor, p_assignment_id, false);
  
  SELECT wi.* INTO v_work_item
  FROM oms.work_item wi
  WHERE wi.id = v_assignment.work_item_id
  FOR UPDATE;
  
  IF v_work_item.id IS NULL THEN
    RAISE EXCEPTION 'work item not found' USING ERRCODE = 'SAM02';
  END IF;
  
  v_assignment := oms_private.assert_assignment_owner(v_actor, p_assignment_id, true);
  
  IF v_assignment.work_item_id <> v_work_item.id THEN
    RAISE EXCEPTION 'assignment changed' USING ERRCODE = 'SAM02';
  END IF;
  IF (p_attempt_id IS NULL AND v_work_item.status NOT IN ('assigned', 'in_progress'))
     OR (p_attempt_id IS NOT NULL AND v_work_item.status NOT IN ('assigned','in_progress','blocked','in_review')) THEN
    RAISE EXCEPTION 'work item status not ready for attempts' USING ERRCODE = 'SAM03';
  END IF;
  
  IF v_assignment.assignment_status <> 'active' THEN
    RAISE EXCEPTION 'assignment is not active' USING ERRCODE = 'SAM03';
  END IF;
  
  IF v_assignment.due_at IS NOT NULL AND v_assignment.due_at <= v_now THEN
    RAISE EXCEPTION 'assignment is expired' USING ERRCODE = 'SAM03';
  END IF;
  
  IF v_assignment.assigned_at > v_now THEN
    RAISE EXCEPTION 'assignment not yet valid' USING ERRCODE = 'SAM03';
  END IF;
  
  IF p_attempt_id IS NULL THEN
    IF p_status IS NULL THEN
      RAISE EXCEPTION 'status must not be null for new attempts' USING ERRCODE = 'SAM03';
    END IF;
    
    IF p_summary IS NULL THEN
      RAISE EXCEPTION 'summary must not be null for new attempts' USING ERRCODE = 'SAM03';
    END IF;
    
    PERFORM oms_private.check_text('status', p_status, 1, 100);
    PERFORM oms_private.check_text('summary', p_summary, 0, 4000);
    
    IF p_error_class IS NOT NULL THEN
      PERFORM oms_private.check_text('error_class', p_error_class, 1, 100);
    END IF;
    
    IF p_error_summary IS NOT NULL THEN
      PERFORM oms_private.check_text('error_summary', p_error_summary, 1, 2000);
    END IF;
    
    IF p_status <> 'running' THEN
      RAISE EXCEPTION 'new attempts must start with running status' USING ERRCODE = 'SAM03';
    END IF;
    
    IF p_deadline_at IS NOT NULL AND p_deadline_at <= v_now THEN
      RAISE EXCEPTION 'deadline must be in the future' USING ERRCODE = 'SAM03';
    END IF;
    
    IF p_retry_of_attempt_id IS NOT NULL THEN
      SELECT ea.* INTO v_existing_attempt
      FROM oms.execution_attempt ea
      WHERE ea.id = p_retry_of_attempt_id
        AND ea.work_item_id = v_work_item.id
        AND ea.agent_profile_id = v_actor.agent_profile_id;
      
      IF v_existing_attempt.id IS NULL THEN
        RAISE EXCEPTION 'retry reference not found' USING ERRCODE = 'SAM02';
      END IF;
      
      IF v_existing_attempt.status NOT IN ('failed', 'partial') THEN
        RAISE EXCEPTION 'can only retry from failed or partial attempts' USING ERRCODE = 'SAM03';
      END IF;
    END IF;
    
    SELECT pg_catalog.max(ea.attempt_number) INTO v_max_attempt_number
    FROM oms.execution_attempt ea
    WHERE ea.work_item_id = v_work_item.id;
    
    v_max_attempt_number := COALESCE(v_max_attempt_number, 0) + 1;
    
    INSERT INTO oms.execution_attempt (
      work_item_id,
      assignment_id,
      attempt_number,
      status,
      started_at,
      summary,
      error_class,
      error_summary,
      deadline_at,
      retry_of_attempt_id,
      agent_profile_id
    ) VALUES (
      v_work_item.id,
      p_assignment_id,
      v_max_attempt_number,
      'running',
      v_now,
      p_summary,
      p_error_class,
      p_error_summary,
      p_deadline_at,
      p_retry_of_attempt_id,
      v_actor.agent_profile_id
    ) RETURNING * INTO v_new_attempt;
    
    v_prev_work_item_status := v_work_item.status;
    v_new_work_item_status := 'in_progress';
    
    UPDATE oms.work_item
    SET status = 'in_progress'
    WHERE id = v_work_item.id;
    
    PERFORM oms_private.append_work_item_event(
      v_now,
      v_work_item.id,
      'attempt_started',
      v_actor.principal_id,
      p_previous_status => v_prev_work_item_status,
      p_new_status => v_new_work_item_status,
      p_reason => 'attempt ' || v_max_attempt_number::text || ' started'
    );
    
    PERFORM oms_private.append_audit(
      v_now,
      v_actor.principal_id,
      'attempt_created',
      'execution_attempt',
      v_new_attempt.id,
      p_reason => 'new attempt registered',
      p_payload => pg_catalog.jsonb_build_object(
        'attempt_number', v_new_attempt.attempt_number,
        'assignment_id', p_assignment_id
      )
    );
    
    v_saved_result := pg_catalog.jsonb_build_object(
      'attempt_id', v_new_attempt.id,
      'attempt_number', v_new_attempt.attempt_number,
      'status', v_new_attempt.status
    );
    
    PERFORM oms_private.idempotency_commit(
      v_now,
      v_actor.principal_id,
      'register_attempt',
      p_idempotency_key,
      v_hash,
      v_saved_result
    );
    
    RETURN QUERY SELECT v_new_attempt.id, v_new_attempt.attempt_number, v_new_attempt.status, false;
    
  ELSE
    SELECT ea.* INTO v_existing_attempt
    FROM oms.execution_attempt ea
    WHERE ea.id = p_attempt_id
      AND ea.assignment_id = p_assignment_id
      AND ea.agent_profile_id = v_actor.agent_profile_id
    FOR UPDATE;
    
    IF v_existing_attempt.id IS NULL THEN
      RAISE EXCEPTION 'attempt not found or assignment mismatch' USING ERRCODE = 'SAM02';
    END IF;
    
    IF p_status IS NULL THEN
      RAISE EXCEPTION 'status must not be null' USING ERRCODE = 'SAM03';
    END IF;
    
    IF p_summary IS NULL THEN
      RAISE EXCEPTION 'summary must not be null' USING ERRCODE = 'SAM03';
    END IF;
    
    IF p_deadline_at IS NOT NULL OR p_retry_of_attempt_id IS NOT NULL THEN
      RAISE EXCEPTION 'cannot update deadline_at or retry_of_attempt_id' USING ERRCODE = 'SAM03';
    END IF;
    
    PERFORM oms_private.check_text('status', p_status, 1, 100);
    PERFORM oms_private.check_text('summary', p_summary, 0, 4000);
    
    IF p_error_class IS NOT NULL THEN
      PERFORM oms_private.check_text('error_class', p_error_class, 1, 100);
    END IF;
    
    IF p_error_summary IS NOT NULL THEN
      PERFORM oms_private.check_text('error_summary', p_error_summary, 1, 2000);
    END IF;
    
    IF p_status NOT IN ('queued', 'running', 'blocked', 'partial', 'succeeded', 'failed', 'cancelled', 'abandoned') THEN
      RAISE EXCEPTION 'invalid status value' USING ERRCODE = 'SAM03';
    END IF;
    
    IF v_existing_attempt.status = p_status THEN
      RAISE EXCEPTION 'attempt is already in target status' USING ERRCODE = 'SAM03';
    END IF;
    
    IF v_existing_attempt.status IN ('partial', 'succeeded', 'failed', 'cancelled', 'abandoned') THEN
      RAISE EXCEPTION 'terminal status cannot be changed' USING ERRCODE = 'SAM03';
    END IF;
    
    IF v_existing_attempt.status = 'queued' AND p_status <> 'running' THEN
      RAISE EXCEPTION 'invalid status transition from queued' USING ERRCODE = 'SAM03';
    END IF;
    
    IF v_existing_attempt.status = 'running' AND p_status NOT IN ('blocked', 'partial', 'succeeded', 'failed', 'cancelled', 'abandoned') THEN
      RAISE EXCEPTION 'invalid status transition from running' USING ERRCODE = 'SAM03';
    END IF;
    
    IF v_existing_attempt.status = 'blocked' AND p_status NOT IN ('running', 'failed', 'cancelled', 'abandoned') THEN
      RAISE EXCEPTION 'invalid status transition from blocked' USING ERRCODE = 'SAM03';
    END IF;
    
    v_prev_attempt_status := v_existing_attempt.status;
    v_prev_work_item_status := v_work_item.status;
    
    UPDATE oms.execution_attempt
    SET status = p_status,
        started_at = CASE WHEN v_existing_attempt.status='queued' THEN v_now ELSE started_at END,
        summary = p_summary,
        error_class = p_error_class,
        error_summary = p_error_summary,
        ended_at = CASE
          WHEN p_status IN ('partial', 'succeeded', 'failed', 'cancelled', 'abandoned') THEN v_now
          ELSE NULL
        END
    WHERE id = p_attempt_id;
    
    IF p_status = 'running' THEN
      v_new_work_item_status := 'in_progress';
    ELSIF p_status = 'blocked' THEN
      v_new_work_item_status := 'blocked';
    ELSIF p_status IN ('partial', 'succeeded') THEN
      v_new_work_item_status := 'in_review';
    ELSIF p_status IN ('failed', 'cancelled', 'abandoned') THEN
      v_new_work_item_status := 'blocked';
    ELSE
      v_new_work_item_status := NULL;
    END IF;
    
    IF v_new_work_item_status IS NOT NULL THEN
      UPDATE oms.work_item
      SET status = v_new_work_item_status
      WHERE id = v_work_item.id;
      
      PERFORM oms_private.append_work_item_event(
        v_now,
        v_work_item.id,
        'attempt_completed',
        v_actor.principal_id,
        p_previous_status => v_prev_work_item_status,
        p_new_status => v_new_work_item_status,
        p_reason => 'attempt status changed to ' || p_status
      );
    END IF;
    
    PERFORM oms_private.append_audit(
      v_now,
      v_actor.principal_id,
      'attempt_updated',
      'execution_attempt',
      p_attempt_id,
      p_reason => 'attempt status updated to ' || p_status,
      p_payload => pg_catalog.jsonb_build_object(
        'previous_attempt_status', v_prev_attempt_status,
        'new_attempt_status', p_status
      )
    );
    
    v_saved_result := pg_catalog.jsonb_build_object(
      'attempt_id', p_attempt_id,
      'attempt_number', v_existing_attempt.attempt_number,
      'status', p_status
    );
    
    PERFORM oms_private.idempotency_commit(
      v_now,
      v_actor.principal_id,
      'register_attempt',
      p_idempotency_key,
      v_hash,
      v_saved_result
    );
    
    RETURN QUERY SELECT p_attempt_id, v_existing_attempt.attempt_number, p_status, false;
  END IF;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'register_attempt', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'register_attempt', SQLSTATE;
  RAISE;
END $$;


--
-- Name: reject_immutable_mutation(); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.reject_immutable_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    RAISE EXCEPTION 'Rows in %.% are append-only; insert a correcting event instead', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END
$$;


--
-- Name: request_handoff(text, uuid, text, text, jsonb, jsonb, text, uuid); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.request_handoff(p_idempotency_key text, p_attempt_id uuid, p_handoff_kind text, p_summary text, p_blockers jsonb DEFAULT '[]'::jsonb, p_decision_refs jsonb DEFAULT '[]'::jsonb, p_evidence_ref text DEFAULT NULL::text, p_suggested_to_principal_id uuid DEFAULT NULL::uuid) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
 n timestamptz:=clock_timestamp();a oms.db_login_binding;e oms.execution_attempt;
 s oms.assignment;w oms.work_item;h text;r record;x uuid:=gen_random_uuid();ev uuid;new_status text;
BEGIN
 a:=oms_private.resolve_actor(n,'agent','executor');
 h:=oms_private.payload_hash('request_handoff',jsonb_build_object(
 'attempt_id',p_attempt_id,'handoff_kind',p_handoff_kind,'summary',p_summary,'blockers',p_blockers,
 'decision_refs',p_decision_refs,'evidence_ref',p_evidence_ref,'suggested_to_principal_id',p_suggested_to_principal_id));
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'request_handoff',p_idempotency_key,h);
 IF r.o_replay THEN RETURN (r.o_saved_result->>'handoff_id')::uuid;END IF;
 e:=oms_private.assert_own_attempt(a,p_attempt_id,false);
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=e.work_item_id FOR UPDATE;
 s:=oms_private.assert_assignment_owner(a,e.assignment_id,true);
 e:=oms_private.assert_own_attempt(a,p_attempt_id,true);
 IF e.work_item_id<>w.id OR s.work_item_id<>w.id OR e.assignment_id<>s.id OR s.assignment_status<>'active'
 OR s.assigned_at>n OR (s.due_at IS NOT NULL AND s.due_at<=n) THEN
   RAISE EXCEPTION 'attempt not available' USING ERRCODE='SAM02';
 END IF;
 PERFORM oms_private.check_text('summary',p_summary,1,4000);
 PERFORM oms_private.assert_redacted_json('blockers',p_blockers,8192,'array');
 PERFORM oms_private.assert_redacted_json('decision_refs',p_decision_refs,8192,'array');
 IF p_handoff_kind IS NULL OR p_handoff_kind NOT IN ('result','blocked') THEN
   RAISE EXCEPTION 'invalid handoff kind' USING ERRCODE='SAM03';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.handoff z WHERE z.execution_attempt_id=e.id AND z.handoff_kind=p_handoff_kind AND z.status='pending') THEN
   RAISE EXCEPTION 'handoff already pending' USING ERRCODE='SAM02';
 END IF;
 IF p_evidence_ref IS NOT NULL THEN
   BEGIN ev:=p_evidence_ref::uuid;EXCEPTION WHEN invalid_text_representation THEN
     RAISE EXCEPTION 'evidence reference must be UUID' USING ERRCODE='SAM03';
   END;
   IF NOT EXISTS(SELECT 1 FROM oms.evidence_ref er WHERE er.id=ev AND er.execution_attempt_id=e.id
   AND er.produced_by=a.principal_id AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)) THEN
     RAISE EXCEPTION 'evidence not available' USING ERRCODE='SAM02';
   END IF;
 END IF;
 new_status:=w.status;
 IF p_handoff_kind='result' THEN
   IF e.status<>'succeeded' OR w.status<>'in_review' OR jsonb_array_length(p_blockers)<>0 THEN
     RAISE EXCEPTION 'result handoff requires reviewed-ready result' USING ERRCODE='SAM02';
   END IF;
   IF ev IS NULL THEN
     SELECT er.id INTO ev FROM oms.evidence_ref er WHERE er.execution_attempt_id=e.id AND er.produced_by=a.principal_id
     AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=er.id)
     ORDER BY er.created_at DESC,er.id DESC LIMIT 1;
   END IF;
   IF ev IS NULL THEN RAISE EXCEPTION 'result needs current producer evidence' USING ERRCODE='SAM02';END IF;
 ELSE
   IF e.status NOT IN ('running','blocked','partial') OR w.status NOT IN ('in_progress','blocked','in_review')
   OR (w.status='in_review' AND e.status<>'partial') OR jsonb_array_length(p_blockers)=0 THEN
     RAISE EXCEPTION 'blocked handoff needs genuine blocker' USING ERRCODE='SAM02';
   END IF;
   new_status:='blocked';
   UPDATE oms.work_item SET status=new_status WHERE id=w.id;
   UPDATE oms.assignment SET assignment_status='paused' WHERE id=s.id;
 END IF;
 IF p_suggested_to_principal_id IS NOT NULL AND
 (p_suggested_to_principal_id=a.principal_id OR NOT EXISTS(
 SELECT 1 FROM oms.principal p JOIN oms.db_login_binding b ON b.principal_id=p.id
 JOIN oms.agent_profile ap ON ap.id=b.agent_profile_id AND ap.principal_id=p.id
 JOIN oms.agent_deployment d ON d.id=b.agent_deployment_id AND d.agent_profile_id=ap.id
 WHERE p.id=p_suggested_to_principal_id AND p.principal_type='agent' AND p.status='active'
 AND b.capacity='agent' AND (b.can_execute OR b.can_review) AND b.valid_from<=n
 AND b.admitted_at IS NOT NULL AND b.admitted_at<=n AND (b.revoked_at IS NULL OR b.revoked_at>n)
 AND (b.expires_at IS NULL OR b.expires_at>n) AND ap.status='active' AND d.status='active')) THEN
   RAISE EXCEPTION 'suggested agent not available' USING ERRCODE='SAM02';
 END IF;
 INSERT INTO oms.handoff(id,work_item_id,execution_attempt_id,from_principal_id,to_principal_id,status,summary,
 blockers,decision_refs,evidence_ref,sent_at,handoff_kind)
 VALUES(x,w.id,e.id,a.principal_id,p_suggested_to_principal_id,'pending',p_summary,p_blockers,p_decision_refs,ev::text,n,p_handoff_kind);
 PERFORM oms_private.append_work_item_event(n,w.id,'handoff_'||p_handoff_kind||'_requested',a.principal_id,
 w.status,new_status,'Handoff requested; details are in handoff row','ADR-006',ev::text,jsonb_build_object('handoff_id',x));
 PERFORM oms_private.append_audit(n,a.principal_id,'handoff_requested','handoff',x,
 p_payload=>jsonb_build_object('attempt_id',e.id,'handoff_kind',p_handoff_kind));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'request_handoff',p_idempotency_key,h,jsonb_build_object('handoff_id',x));
 RETURN x;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'request_handoff', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'request_handoff', SQLSTATE;
  RAISE;
END $$;


--
-- Name: touch_updated_at(); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.touch_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END
$$;


--
-- Name: validate_binding_scope_target(); Type: FUNCTION; Schema: oms; Owner: -
--

CREATE FUNCTION oms.validate_binding_scope_target() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    target_exists boolean := false;
BEGIN
    IF TG_TABLE_NAME = 'integration_binding' AND NEW.scope_type = 'principal' THEN
        RAISE EXCEPTION 'principal is not a supported integration_binding scope'
            USING ERRCODE = '23514';
    END IF;

    CASE NEW.scope_type
        WHEN 'environment' THEN
            SELECT EXISTS (SELECT 1 FROM oms.environment WHERE id = NEW.scope_id) INTO target_exists;
        WHEN 'runtime' THEN
            SELECT EXISTS (SELECT 1 FROM oms.runtime_instance WHERE id = NEW.scope_id) INTO target_exists;
        WHEN 'agent_group' THEN
            SELECT EXISTS (SELECT 1 FROM oms.agent_group WHERE id = NEW.scope_id) INTO target_exists;
        WHEN 'agent' THEN
            SELECT EXISTS (SELECT 1 FROM oms.agent_profile WHERE id = NEW.scope_id) INTO target_exists;
        WHEN 'principal' THEN
            SELECT EXISTS (SELECT 1 FROM oms.principal WHERE id = NEW.scope_id) INTO target_exists;
        WHEN 'workspace' THEN
            SELECT EXISTS (SELECT 1 FROM oms.workspace WHERE id = NEW.scope_id) INTO target_exists;
        ELSE
            RAISE EXCEPTION 'unsupported binding scope type: %', NEW.scope_type
                USING ERRCODE = '23514';
    END CASE;

    IF NOT target_exists THEN
        RAISE EXCEPTION 'scope target % does not exist for scope type %', NEW.scope_id, NEW.scope_type
            USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END
$$;


--
-- Name: append_audit(timestamp with time zone, uuid, text, text, uuid, text, text, uuid, text, jsonb); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.append_audit(p_now timestamp with time zone, p_actor_id uuid, p_event_type text, p_object_type text, p_object_id uuid, p_reason text DEFAULT ''::text, p_policy_ref text DEFAULT NULL::text, p_correlation_id uuid DEFAULT NULL::uuid, p_evidence_ref text DEFAULT NULL::text, p_payload jsonb DEFAULT '{}'::jsonb) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_now IS NULL OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'time and actor are required' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.check_text('event_type', p_event_type, 1, 100);
  PERFORM oms_private.check_text('object_type', p_object_type, 1, 100);
  PERFORM oms_private.check_text('reason', p_reason, 0, 2000);
  IF p_policy_ref IS NOT NULL THEN PERFORM oms_private.check_text('policy_ref', p_policy_ref, 1, 500); END IF;
  IF p_evidence_ref IS NOT NULL THEN PERFORM oms_private.check_text('evidence_ref', p_evidence_ref, 1, 2000); END IF;
  PERFORM oms_private.assert_redacted_json('audit payload', p_payload, 8192, 'object');
  IF p_payload ?| ARRAY['session_user', 'client_addr'] THEN
    RAISE EXCEPTION 'audit payload uses reserved keys' USING ERRCODE = 'SAM03';
  END IF;
  INSERT INTO oms.audit_event (id, event_type, actor_id, object_type, object_id, reason, policy_ref, correlation_id, evidence_ref, event_payload, occurred_at)
  VALUES (v_id, p_event_type, p_actor_id, p_object_type, p_object_id, p_reason, p_policy_ref, p_correlation_id, p_evidence_ref,
          p_payload || pg_catalog.jsonb_build_object('session_user', SESSION_USER::pg_catalog.text, 'client_addr', pg_catalog.inet_client_addr()::pg_catalog.text),
          p_now);
  RETURN v_id;
END
$$;


--
-- Name: append_work_item_event(timestamp with time zone, uuid, text, uuid, text, text, text, text, text, jsonb); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.append_work_item_event(p_now timestamp with time zone, p_work_item_id uuid, p_event_type text, p_actor_id uuid, p_previous_status text DEFAULT NULL::text, p_new_status text DEFAULT NULL::text, p_reason text DEFAULT ''::text, p_policy_ref text DEFAULT NULL::text, p_evidence_ref text DEFAULT NULL::text, p_event_data jsonb DEFAULT '{}'::jsonb) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_now IS NULL OR p_work_item_id IS NULL OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'time, work item and actor are required' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM oms_private.check_text('event_type', p_event_type, 1, 100);
  PERFORM oms_private.check_text('reason', p_reason, 0, 2000);
  IF p_previous_status IS NOT NULL THEN PERFORM oms_private.check_text('previous_status', p_previous_status, 1, 100); END IF;
  IF p_new_status IS NOT NULL THEN PERFORM oms_private.check_text('new_status', p_new_status, 1, 100); END IF;
  IF p_policy_ref IS NOT NULL THEN PERFORM oms_private.check_text('policy_ref', p_policy_ref, 1, 500); END IF;
  IF p_evidence_ref IS NOT NULL THEN PERFORM oms_private.check_text('evidence_ref', p_evidence_ref, 1, 2000); END IF;
  PERFORM oms_private.assert_redacted_json('event data', p_event_data, 8192, 'object');
  IF p_event_data ?| ARRAY['session_user', 'client_addr'] THEN
    RAISE EXCEPTION 'event data uses reserved keys' USING ERRCODE = 'SAM03';
  END IF;
  INSERT INTO oms.work_item_event (id, work_item_id, event_type, previous_status, new_status, actor_id, reason, policy_ref, evidence_ref, event_data, occurred_at)
  VALUES (v_id, p_work_item_id, p_event_type, p_previous_status, p_new_status, p_actor_id, p_reason, p_policy_ref, p_evidence_ref,
          p_event_data || pg_catalog.jsonb_build_object('session_user', SESSION_USER::pg_catalog.text, 'client_addr', pg_catalog.inet_client_addr()::pg_catalog.text),
          p_now);
  RETURN v_id;
END
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: db_login_binding; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.db_login_binding (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    db_role name NOT NULL,
    principal_id uuid NOT NULL,
    principal_type text NOT NULL,
    capacity text NOT NULL,
    can_execute boolean DEFAULT false NOT NULL,
    can_review boolean DEFAULT false NOT NULL,
    agent_profile_id uuid,
    agent_deployment_id uuid,
    valid_from timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    admitted_at timestamp with time zone,
    admission_ref text,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revocation_reason text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT db_login_binding_admission_check CHECK ((((admitted_at IS NULL) AND (admission_ref IS NULL)) OR ((admitted_at IS NOT NULL) AND (admission_ref IS NOT NULL) AND (btrim(admission_ref) <> ''::text) AND (char_length(admission_ref) <= 500)))),
    CONSTRAINT db_login_binding_capacity_check CHECK ((capacity = ANY (ARRAY['agent'::text, 'human'::text]))),
    CONSTRAINT db_login_binding_capacity_type_check CHECK ((capacity = principal_type)),
    CONSTRAINT db_login_binding_expiry_check CHECK (((expires_at IS NULL) OR (expires_at > valid_from))),
    CONSTRAINT db_login_binding_human_no_flags_check CHECK (((capacity <> 'human'::text) OR ((can_execute = false) AND (can_review = false)))),
    CONSTRAINT db_login_binding_principal_type_check CHECK ((principal_type = ANY (ARRAY['agent'::text, 'human'::text]))),
    CONSTRAINT db_login_binding_revocation_check CHECK ((((revoked_at IS NULL) AND (revocation_reason IS NULL)) OR ((revoked_at IS NOT NULL) AND (revocation_reason IS NOT NULL) AND (btrim(revocation_reason) <> ''::text) AND (char_length(revocation_reason) <= 500) AND (revoked_at >= valid_from)))),
    CONSTRAINT db_login_binding_role_check CHECK (((btrim((db_role)::text) <> ''::text) AND ((db_role)::text = btrim((db_role)::text)) AND ((db_role)::text <> ALL (ARRAY['public'::text, 'postgres'::text, 'sam_admin'::text, 'sam_oms_owner'::text, 'sam_oms_api'::text, 'sam_app'::text, 'sam_reader'::text])))),
    CONSTRAINT db_login_binding_shape_check CHECK ((((capacity = 'agent'::text) AND (agent_profile_id IS NOT NULL) AND (agent_deployment_id IS NOT NULL)) OR ((capacity = 'human'::text) AND (agent_profile_id IS NULL) AND (agent_deployment_id IS NULL))))
);


--
-- Name: review_assignment; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.review_assignment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    execution_attempt_id uuid NOT NULL,
    reviewer_principal_id uuid NOT NULL,
    assigned_by uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    due_at timestamp with time zone,
    assigned_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    recommendation text,
    reviewed_subject_hash text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    reviewed_evidence_id uuid,
    criteria_version integer,
    CONSTRAINT review_assignment_completion_check CHECK ((((status = 'completed'::text) AND (completed_at IS NOT NULL) AND (recommendation IS NOT NULL) AND (reviewed_subject_hash IS NOT NULL)) OR ((status <> 'completed'::text) AND (completed_at IS NULL) AND (recommendation IS NULL) AND (reviewed_subject_hash IS NULL)))),
    CONSTRAINT review_assignment_criteria_version_check CHECK (((criteria_version IS NULL) OR (criteria_version > 0))),
    CONSTRAINT review_assignment_hash_check CHECK (((reviewed_subject_hash IS NULL) OR (reviewed_subject_hash ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT review_assignment_recommendation_check CHECK (((recommendation IS NULL) OR (recommendation = ANY (ARRAY['accept'::text, 'changes'::text, 'reject'::text])))),
    CONSTRAINT review_assignment_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'in_progress'::text, 'completed'::text, 'cancelled'::text])))
);


--
-- Name: assert_assigned_reviewer(timestamp with time zone, oms.db_login_binding, uuid, boolean); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.assert_assigned_reviewer(p_now timestamp with time zone, p_actor oms.db_login_binding, p_review_assignment_id uuid, p_lock boolean DEFAULT false) RETURNS oms.review_assignment
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v oms.review_assignment;
BEGIN
  IF p_now IS NULL OR p_actor.id IS NULL OR p_actor.capacity IS DISTINCT FROM 'agent' OR NOT p_actor.can_review OR p_review_assignment_id IS NULL THEN
    RAISE EXCEPTION 'review assignment not available' USING ERRCODE = 'SAM02';
  END IF;
  IF p_lock THEN
    SELECT ra.* INTO v FROM oms.review_assignment ra
     WHERE ra.id = p_review_assignment_id AND ra.reviewer_principal_id = p_actor.principal_id
       FOR UPDATE;
  ELSE
    SELECT ra.* INTO v FROM oms.review_assignment ra
     WHERE ra.id = p_review_assignment_id AND ra.reviewer_principal_id = p_actor.principal_id;
  END IF;
  IF NOT FOUND OR v.status NOT IN ('pending', 'in_progress') OR (v.due_at IS NOT NULL AND v.due_at <= p_now) THEN
    RAISE EXCEPTION 'review assignment not available' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (
       SELECT 1 FROM oms.execution_attempt ea
         JOIN oms.agent_profile ap ON ap.id = ea.agent_profile_id
        WHERE ea.work_item_id = v.work_item_id AND ap.principal_id = v.reviewer_principal_id) THEN
    RAISE EXCEPTION 'reviewer cannot review own work' USING ERRCODE = 'SAM02';
  END IF;
  RETURN v;
END
$$;


--
-- Name: assignment; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.assignment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    agent_profile_id uuid NOT NULL,
    agent_deployment_id uuid,
    assigned_by uuid,
    assignment_status text DEFAULT 'active'::text NOT NULL,
    authority_ref text NOT NULL,
    assigned_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    due_at timestamp with time zone,
    released_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT assignment_assignment_status_check CHECK ((assignment_status = ANY (ARRAY['active'::text, 'paused'::text, 'released'::text, 'completed'::text, 'failed'::text])))
);


--
-- Name: assert_assignment_owner(oms.db_login_binding, uuid, boolean); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.assert_assignment_owner(p_actor oms.db_login_binding, p_assignment_id uuid, p_lock boolean DEFAULT false) RETURNS oms.assignment
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v oms.assignment;
BEGIN
  IF p_actor.id IS NULL OR p_actor.capacity IS DISTINCT FROM 'agent' OR p_actor.agent_profile_id IS NULL OR p_assignment_id IS NULL OR NOT p_actor.can_execute THEN
    RAISE EXCEPTION 'assignment not available' USING ERRCODE = 'SAM02';
  END IF;
  IF p_lock THEN
    SELECT a.* INTO v FROM oms.assignment a
     WHERE a.id = p_assignment_id
       AND a.agent_profile_id = p_actor.agent_profile_id
       AND (a.agent_deployment_id IS NULL OR a.agent_deployment_id = p_actor.agent_deployment_id)
       FOR UPDATE;
  ELSE
    SELECT a.* INTO v FROM oms.assignment a
     WHERE a.id = p_assignment_id
       AND a.agent_profile_id = p_actor.agent_profile_id
       AND (a.agent_deployment_id IS NULL OR a.agent_deployment_id = p_actor.agent_deployment_id);
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'assignment not available' USING ERRCODE = 'SAM02';
  END IF;
  RETURN v;
END
$$;


--
-- Name: assert_human_approver(timestamp with time zone, oms.db_login_binding, uuid); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.assert_human_approver(p_now timestamp with time zone, p_actor oms.db_login_binding, p_work_item_id uuid) RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_ws uuid;
BEGIN
  IF p_now IS NULL OR p_actor.id IS NULL OR p_actor.capacity IS DISTINCT FROM 'human' OR p_work_item_id IS NULL THEN
    RAISE EXCEPTION 'approval not permitted' USING ERRCODE = 'SAM02';
  END IF;
  SELECT wi.workspace_id INTO v_ws FROM oms.work_item wi WHERE wi.id = p_work_item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval not permitted' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (
       SELECT 1
         FROM oms.workspace_membership wm
         JOIN oms.api_allowed_approval_role r ON r.role_id = wm.role_id AND r.revoked_at IS NULL
         JOIN oms.role_definition rd ON rd.id = wm.role_id AND rd.status = 'active'
        WHERE wm.workspace_id = v_ws
          AND wm.principal_id = p_actor.principal_id
          AND wm.valid_from <= p_now
          AND (wm.valid_until IS NULL OR wm.valid_until > p_now)) THEN
    RAISE EXCEPTION 'approval not permitted' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (
       SELECT 1 FROM oms.execution_attempt ea
         JOIN oms.agent_profile ap ON ap.id = ea.agent_profile_id
        WHERE ea.work_item_id = p_work_item_id AND ap.principal_id = p_actor.principal_id)
     OR EXISTS (
       SELECT 1 FROM oms.review_assignment ra
        WHERE ra.work_item_id = p_work_item_id AND ra.reviewer_principal_id = p_actor.principal_id) THEN
    RAISE EXCEPTION 'approver cannot be executor or reviewer' USING ERRCODE = 'SAM02';
  END IF;
END
$$;


--
-- Name: execution_attempt; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.execution_attempt (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    assignment_id uuid,
    attempt_number integer NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    langgraph_thread_id text,
    langgraph_run_id text,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    summary text DEFAULT ''::text NOT NULL,
    error_class text,
    error_summary text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    agent_profile_id uuid NOT NULL,
    latency_ms bigint GENERATED ALWAYS AS (
CASE
    WHEN ((started_at IS NOT NULL) AND (ended_at IS NOT NULL)) THEN (floor((EXTRACT(epoch FROM (ended_at - started_at)) * (1000)::numeric)))::bigint
    ELSE NULL::bigint
END) STORED,
    deadline_at timestamp with time zone,
    retry_of_attempt_id uuid,
    CONSTRAINT execution_attempt_attempt_number_check CHECK ((attempt_number > 0)),
    CONSTRAINT execution_attempt_check CHECK (((ended_at IS NULL) OR (started_at IS NULL) OR (ended_at >= started_at))),
    CONSTRAINT execution_attempt_retry_not_self_check CHECK (((retry_of_attempt_id IS NULL) OR (retry_of_attempt_id <> id))),
    CONSTRAINT execution_attempt_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'blocked'::text, 'partial'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'abandoned'::text])))
);


--
-- Name: COLUMN execution_attempt.agent_profile_id; Type: COMMENT; Schema: oms; Owner: -
--

COMMENT ON COLUMN oms.execution_attempt.agent_profile_id IS 'Agent profile that performed this attempt; tied to the assignment when one is present.';


--
-- Name: COLUMN execution_attempt.latency_ms; Type: COMMENT; Schema: oms; Owner: -
--

COMMENT ON COLUMN oms.execution_attempt.latency_ms IS 'Elapsed wall-clock time in milliseconds, calculated from started_at and ended_at.';


--
-- Name: assert_own_attempt(oms.db_login_binding, uuid, boolean); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.assert_own_attempt(p_actor oms.db_login_binding, p_attempt_id uuid, p_lock boolean DEFAULT false) RETURNS oms.execution_attempt
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v oms.execution_attempt;
BEGIN
  IF p_actor.id IS NULL OR p_actor.capacity IS DISTINCT FROM 'agent' OR p_actor.agent_profile_id IS NULL OR p_attempt_id IS NULL OR NOT p_actor.can_execute THEN
    RAISE EXCEPTION 'attempt not available' USING ERRCODE = 'SAM02';
  END IF;
  IF p_lock THEN
    SELECT ea.* INTO v FROM oms.execution_attempt ea
     WHERE ea.id = p_attempt_id AND ea.agent_profile_id = p_actor.agent_profile_id
       FOR UPDATE;
  ELSE
    SELECT ea.* INTO v FROM oms.execution_attempt ea
     WHERE ea.id = p_attempt_id AND ea.agent_profile_id = p_actor.agent_profile_id;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'attempt not available' USING ERRCODE = 'SAM02';
  END IF;
  IF v.assignment_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM oms.assignment a
        WHERE a.id = v.assignment_id
          AND a.agent_profile_id = p_actor.agent_profile_id
          AND (a.agent_deployment_id IS NULL OR a.agent_deployment_id = p_actor.agent_deployment_id)) THEN
    RAISE EXCEPTION 'attempt not available' USING ERRCODE = 'SAM02';
  END IF;
  RETURN v;
END
$$;


--
-- Name: assert_redacted_json(text, jsonb, integer, text); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.assert_redacted_json(p_label text, p_value jsonb, p_max_bytes integer DEFAULT 16384, p_expected_type text DEFAULT 'object'::text) RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_key_re text := '(passw(or)?d|passphrase|secret|api[_-]?key|authorization|bearer|credential|private[_-]?key|cookie|(^|[^a-z])token($|[^a-z]))';
  v_val_re text := '(bearer[[:space:]]+[a-z0-9._~+/=-]{16,}|sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|xox[abprs]-[a-z0-9-]{10,}|-----begin[[:space:]a-z]*private key-----|akia[0-9a-z]{16}|eyj[a-z0-9_-]{8,}[.][a-z0-9_-]{8,}[.][a-z0-9_-]{8,})';
  v_deep boolean;
  v_key boolean;
  v_val boolean;
BEGIN
  IF p_value IS NULL OR p_expected_type NOT IN ('object', 'array') OR pg_catalog.jsonb_typeof(p_value) <> p_expected_type THEN
    RAISE EXCEPTION '% must be a JSON %', p_label, p_expected_type USING ERRCODE = 'SAM03';
  END IF;
  IF pg_catalog.octet_length(p_value::pg_catalog.text) > p_max_bytes THEN
    RAISE EXCEPTION '% exceeds % bytes', p_label, p_max_bytes USING ERRCODE = 'SAM03';
  END IF;
  WITH RECURSIVE walk(val, depth, k) AS (
    SELECT p_value, 1, NULL::pg_catalog.text
    UNION ALL
    SELECT c.child, w.depth + 1, c.key_name
    FROM walk w
    CROSS JOIN LATERAL (
      SELECT e.key AS key_name, e.value AS child
      FROM pg_catalog.jsonb_each(CASE WHEN pg_catalog.jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::pg_catalog.jsonb END) AS e
      UNION ALL
      SELECT NULL::pg_catalog.text, a.value
      FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::pg_catalog.jsonb END) AS a
    ) AS c
    WHERE w.depth <= 8
  )
  SELECT COALESCE(pg_catalog.bool_or(w.depth > 8), false),
         COALESCE(pg_catalog.bool_or(w.k ~* v_key_re), false),
         COALESCE(pg_catalog.bool_or(pg_catalog.jsonb_typeof(w.val) = 'string' AND (w.val #>> '{}') ~* v_val_re), false)
    INTO v_deep, v_key, v_val
    FROM walk w;
  IF v_deep THEN
    RAISE EXCEPTION '% is nested too deeply', p_label USING ERRCODE = 'SAM03';
  END IF;
  IF v_key OR v_val THEN
    RAISE EXCEPTION '% appears to contain secret material; send redacted data only', p_label USING ERRCODE = 'SAM03';
  END IF;
END
$_$;


--
-- Name: check_text(text, text, integer, integer); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.check_text(p_label text, p_value text, p_min_chars integer, p_max_chars integer) RETURNS void
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_value IS NULL THEN
    RAISE EXCEPTION '% is required', p_label USING ERRCODE = 'SAM03';
  END IF;
  IF pg_catalog.char_length(pg_catalog.btrim(p_value)) < p_min_chars
     OR pg_catalog.char_length(p_value) > p_max_chars
     OR pg_catalog.octet_length(p_value) > p_max_chars * 4 THEN
    RAISE EXCEPTION '% length out of range', p_label USING ERRCODE = 'SAM03';
  END IF;
END
$$;


--
-- Name: idempotency_begin(uuid, text, text, text); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.idempotency_begin(p_principal_id uuid, p_operation text, p_key text, p_payload_hash text, OUT o_replay boolean, OUT o_saved_result jsonb) RETURNS record
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_hash text;
  v_result jsonb;
BEGIN
  IF p_principal_id IS NULL OR p_operation IS NULL OR p_key IS NULL OR p_payload_hash IS NULL THEN
    RAISE EXCEPTION 'idempotency arguments are required' USING ERRCODE = 'SAM03';
  END IF;
  IF p_operation NOT IN ('register_attempt', 'record_tool_call', 'record_model_usage', 'attach_evidence', 'record_review_result', 'request_handoff', 'record_human_decision') THEN
    RAISE EXCEPTION 'unknown operation' USING ERRCODE = 'SAM03';
  END IF;
  IF pg_catalog.char_length(p_key) < 16 OR pg_catalog.char_length(p_key) > 128 OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9._:~-]*$' THEN
    RAISE EXCEPTION 'idempotency key must be 16 to 128 characters of A-Z a-z 0-9 . _ : ~ -' USING ERRCODE = 'SAM03';
  END IF;
  IF p_payload_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid payload hash' USING ERRCODE = 'SAM03';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(1396788529, pg_catalog.hashtext(p_principal_id::pg_catalog.text || pg_catalog.chr(31) || p_operation || pg_catalog.chr(31) || p_key));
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
$_$;


--
-- Name: idempotency_commit(timestamp with time zone, uuid, text, text, text, jsonb); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.idempotency_commit(p_now timestamp with time zone, p_principal_id uuid, p_operation text, p_key text, p_payload_hash text, p_result jsonb) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_now IS NULL OR p_principal_id IS NULL THEN
    RAISE EXCEPTION 'time and principal are required' USING ERRCODE = 'SAM03';
  END IF;
  IF p_result IS NULL OR pg_catalog.jsonb_typeof(p_result) <> 'object' OR pg_catalog.octet_length(p_result::pg_catalog.text) > 262144 THEN
    RAISE EXCEPTION 'result must be a JSON object up to 262144 bytes' USING ERRCODE = 'SAM03';
  END IF;
  INSERT INTO oms.api_request (id, principal_id, operation, idempotency_key, payload_hash, result, created_at)
  VALUES (v_id, p_principal_id, p_operation, p_key, p_payload_hash, p_result, p_now);
  RETURN v_id;
END
$$;


--
-- Name: payload_hash(text, jsonb); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.payload_hash(p_operation text, p_payload jsonb) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_operation IS NULL OR p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'operation and object payload are required' USING ERRCODE = 'SAM03';
  END IF;
  RETURN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_operation || pg_catalog.chr(31) || p_payload::pg_catalog.text, 'UTF8')), 'hex');
END
$$;


--
-- Name: reject_mutation(); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  RAISE EXCEPTION '%.% rejects %', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP USING ERRCODE = 'SAM02';
  RETURN NULL;
END
$$;


--
-- Name: resolve_actor(timestamp with time zone, text, text); Type: FUNCTION; Schema: oms_private; Owner: -
--

CREATE FUNCTION oms_private.resolve_actor(p_now timestamp with time zone, p_kind text, p_capacity text DEFAULT NULL::text) RETURNS oms.db_login_binding
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v oms.db_login_binding;
BEGIN
  IF p_now IS NULL OR p_kind IS NULL OR p_kind NOT IN ('agent', 'human') THEN
    RAISE EXCEPTION 'invalid actor request' USING ERRCODE = 'SAM03';
  END IF;
  IF p_kind = 'human' AND p_capacity IS NOT NULL THEN
    RAISE EXCEPTION 'humans cannot have capacity requirements' USING ERRCODE = 'SAM03';
  END IF;
  IF p_capacity IS NOT NULL AND p_capacity NOT IN ('executor', 'reviewer') THEN
    RAISE EXCEPTION 'invalid actor capacity' USING ERRCODE = 'SAM03';
  END IF;
  BEGIN
  SELECT b.* INTO STRICT v
    FROM oms.db_login_binding b
    JOIN oms.principal p ON p.id = b.principal_id AND p.principal_type = b.principal_type
   WHERE b.db_role = SESSION_USER
     AND b.capacity = p_kind
     AND p.status = 'active'
     AND b.valid_from <= p_now
     AND b.admitted_at IS NOT NULL
     AND b.admitted_at <= p_now
     AND (b.expires_at IS NULL OR b.expires_at > p_now)
     AND (b.revoked_at IS NULL OR b.revoked_at > p_now)
     AND (b.capacity <> 'agent' OR EXISTS (
           SELECT 1
             FROM oms.agent_profile ap
             JOIN oms.agent_deployment d ON d.agent_profile_id = ap.id
            WHERE ap.id = b.agent_profile_id
              AND ap.principal_id = b.principal_id
              AND ap.status = 'active'
              AND d.id = b.agent_deployment_id
              AND d.status = 'active'));
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RAISE EXCEPTION 'actor is not authorized' USING ERRCODE='SAM02';
  END;
  IF p_capacity = 'executor' AND NOT v.can_execute THEN
    RAISE EXCEPTION 'actor is not authorized' USING ERRCODE = 'SAM02';
  END IF;
  IF p_capacity = 'reviewer' AND NOT v.can_review THEN
    RAISE EXCEPTION 'actor is not authorized' USING ERRCODE = 'SAM02';
  END IF;
  RETURN v;
END
$$;


--
-- Name: acceptance_criterion; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.acceptance_criterion (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    criteria_version integer NOT NULL,
    ordinal integer NOT NULL,
    criterion_text text NOT NULL,
    required boolean DEFAULT true NOT NULL,
    verification_method text DEFAULT 'review'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT acceptance_criterion_criteria_version_check CHECK ((criteria_version > 0)),
    CONSTRAINT acceptance_criterion_criterion_text_check CHECK ((btrim(criterion_text) <> ''::text)),
    CONSTRAINT acceptance_criterion_ordinal_check CHECK ((ordinal > 0)),
    CONSTRAINT acceptance_criterion_verification_method_check CHECK ((verification_method = ANY (ARRAY['review'::text, 'automated'::text, 'demonstration'::text, 'measurement'::text, 'other'::text])))
);


--
-- Name: agent_capability; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.agent_capability (
    agent_profile_id uuid NOT NULL,
    capability_id uuid NOT NULL,
    proficiency text DEFAULT 'unverified'::text NOT NULL,
    evidence_ref text,
    verified_at timestamp with time zone,
    CONSTRAINT agent_capability_proficiency_check CHECK ((proficiency = ANY (ARRAY['unverified'::text, 'basic'::text, 'intermediate'::text, 'advanced'::text, 'expert'::text])))
);


--
-- Name: agent_deployment; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.agent_deployment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_profile_id uuid NOT NULL,
    runtime_instance_id uuid NOT NULL,
    deployment_code text NOT NULL,
    status text DEFAULT 'planned'::text NOT NULL,
    deployed_version text,
    config_ref text,
    observed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_deployment_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'active'::text, 'paused'::text, 'failed'::text, 'retired'::text])))
);


--
-- Name: agent_group; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.agent_group (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_group_code_check CHECK ((code = lower(code))),
    CONSTRAINT agent_group_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT agent_group_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'retired'::text])))
);


--
-- Name: agent_group_member; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.agent_group_member (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_group_id uuid NOT NULL,
    agent_profile_id uuid NOT NULL,
    valid_from timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    valid_until timestamp with time zone,
    membership_status text DEFAULT 'active'::text NOT NULL,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_group_member_check CHECK (((valid_until IS NULL) OR (valid_until > valid_from))),
    CONSTRAINT agent_group_member_membership_status_check CHECK ((membership_status = ANY (ARRAY['active'::text, 'inactive'::text, 'revoked'::text])))
);


--
-- Name: agent_profile; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.agent_profile (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    principal_id uuid,
    code text NOT NULL,
    name text NOT NULL,
    mandate text DEFAULT ''::text NOT NULL,
    specialty text DEFAULT ''::text NOT NULL,
    execution_limits jsonb DEFAULT '{}'::jsonb NOT NULL,
    escalation_rules jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_profile_code_check CHECK ((code = lower(code))),
    CONSTRAINT agent_profile_escalation_rules_check CHECK ((jsonb_typeof(escalation_rules) = 'object'::text)),
    CONSTRAINT agent_profile_execution_limits_check CHECK ((jsonb_typeof(execution_limits) = 'object'::text)),
    CONSTRAINT agent_profile_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT agent_profile_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'approved'::text, 'active'::text, 'paused'::text, 'retired'::text])))
);


--
-- Name: api_allowed_approval_role; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.api_allowed_approval_role (
    role_id uuid NOT NULL,
    registered_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    registered_by name DEFAULT SESSION_USER NOT NULL,
    evidence_ref text NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT api_allowed_approval_role_evidence_check CHECK (((btrim(evidence_ref) <> ''::text) AND (char_length(evidence_ref) <= 500))),
    CONSTRAINT api_allowed_approval_role_revoked_check CHECK (((revoked_at IS NULL) OR (revoked_at >= registered_at)))
);


--
-- Name: api_request; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.api_request (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    principal_id uuid NOT NULL,
    operation text NOT NULL,
    idempotency_key text NOT NULL,
    payload_hash text NOT NULL,
    result jsonb NOT NULL,
    db_role name DEFAULT SESSION_USER NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT api_request_hash_check CHECK ((payload_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT api_request_key_check CHECK (((char_length(idempotency_key) >= 16) AND (char_length(idempotency_key) <= 128))),
    CONSTRAINT api_request_operation_check CHECK ((operation = ANY (ARRAY['register_attempt'::text, 'record_tool_call'::text, 'record_model_usage'::text, 'attach_evidence'::text, 'record_review_result'::text, 'request_handoff'::text, 'record_human_decision'::text]))),
    CONSTRAINT api_request_result_check CHECK (((jsonb_typeof(result) = 'object'::text) AND (octet_length((result)::text) <= 262144)))
);


--
-- Name: approval_decision; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.approval_decision (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    approval_request_id uuid NOT NULL,
    decision text NOT NULL,
    approver_id uuid NOT NULL,
    rationale text DEFAULT ''::text NOT NULL,
    decided_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    evidence_ref text,
    CONSTRAINT approval_decision_decision_check CHECK ((decision = ANY (ARRAY['approved'::text, 'rejected'::text, 'needs_changes'::text, 'withdrawn'::text])))
);


--
-- Name: approval_request; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.approval_request (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid,
    subject_type text NOT NULL,
    subject_id uuid NOT NULL,
    subject_version text,
    subject_hash text,
    requested_action text NOT NULL,
    requested_by uuid,
    requested_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    due_at timestamp with time zone,
    status text DEFAULT 'pending'::text NOT NULL,
    policy_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT approval_request_requested_action_check CHECK ((btrim(requested_action) <> ''::text)),
    CONSTRAINT approval_request_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'cancelled'::text, 'expired'::text]))),
    CONSTRAINT approval_request_subject_type_check CHECK ((subject_type = ANY (ARRAY['business_case'::text, 'project_plan'::text, 'baseline'::text, 'scope_change'::text, 'budget_change'::text, 'external_action'::text, 'security_change'::text, 'deliverable'::text, 'other'::text])))
);


--
-- Name: audit_event; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.audit_event (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_type text NOT NULL,
    actor_id uuid,
    object_type text NOT NULL,
    object_id uuid,
    reason text DEFAULT ''::text NOT NULL,
    policy_ref text,
    correlation_id uuid,
    evidence_ref text,
    event_payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT audit_event_event_payload_check CHECK ((jsonb_typeof(event_payload) = 'object'::text))
);


--
-- Name: blocker; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.blocker (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    execution_attempt_id uuid,
    title text NOT NULL,
    details text DEFAULT ''::text NOT NULL,
    blocker_type text DEFAULT 'other'::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    owner_id uuid,
    opened_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    resolved_at timestamp with time zone,
    resolution text,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT blocker_blocker_type_check CHECK ((blocker_type = ANY (ARRAY['approval'::text, 'dependency'::text, 'quota'::text, 'technical'::text, 'access'::text, 'information'::text, 'other'::text]))),
    CONSTRAINT blocker_status_check CHECK ((status = ANY (ARRAY['open'::text, 'working'::text, 'resolved'::text, 'accepted'::text, 'closed'::text]))),
    CONSTRAINT blocker_title_check CHECK ((btrim(title) <> ''::text))
);


--
-- Name: business_case; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.business_case (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    version integer NOT NULL,
    document_ref text,
    summary text DEFAULT ''::text NOT NULL,
    value_hypothesis text DEFAULT ''::text NOT NULL,
    recommendation text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    submitted_by uuid,
    submitted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT business_case_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'in_review'::text, 'approved'::text, 'rejected'::text, 'superseded'::text]))),
    CONSTRAINT business_case_version_check CHECK ((version > 0))
);


--
-- Name: business_unit; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.business_unit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT business_unit_code_check CHECK (((code = lower(code)) AND ((length(code) >= 2) AND (length(code) <= 80)))),
    CONSTRAINT business_unit_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT business_unit_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'archived'::text])))
);


--
-- Name: capability; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.capability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT capability_code_check CHECK ((code = lower(code))),
    CONSTRAINT capability_name_check CHECK ((btrim(name) <> ''::text))
);


--
-- Name: change_request; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.change_request (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    work_item_id uuid,
    title text NOT NULL,
    reason text NOT NULL,
    impact_scope text DEFAULT ''::text NOT NULL,
    impact_schedule text DEFAULT ''::text NOT NULL,
    impact_budget numeric(18,2),
    impact_currency character(3),
    impact_quality text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'proposed'::text NOT NULL,
    requested_by uuid,
    approval_request_id uuid,
    source_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT change_request_check CHECK (((impact_budget IS NULL) = (impact_currency IS NULL))),
    CONSTRAINT change_request_impact_budget_check CHECK (((impact_budget IS NULL) OR (impact_budget >= (0)::numeric))),
    CONSTRAINT change_request_reason_check CHECK ((btrim(reason) <> ''::text)),
    CONSTRAINT change_request_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'impact_analysis'::text, 'awaiting_approval'::text, 'approved'::text, 'rejected'::text, 'implemented'::text, 'withdrawn'::text]))),
    CONSTRAINT change_request_title_check CHECK ((btrim(title) <> ''::text))
);


--
-- Name: communication_item; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.communication_item (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid,
    work_item_id uuid,
    source_system text NOT NULL,
    external_id text,
    external_url text,
    subject text DEFAULT ''::text NOT NULL,
    body_summary text DEFAULT ''::text NOT NULL,
    sender_id uuid,
    communication_type text DEFAULT 'message'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT communication_item_communication_type_check CHECK ((communication_type = ANY (ARRAY['message'::text, 'announcement'::text, 'decision_notice'::text, 'blocker_notice'::text, 'approval_request'::text, 'handoff'::text]))),
    CONSTRAINT communication_item_source_system_check CHECK ((source_system = ANY (ARRAY['sam'::text, 'notion'::text, 'slack'::text, 'github'::text, 'email'::text, 'other'::text])))
);


--
-- Name: communication_recipient; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.communication_recipient (
    communication_item_id uuid NOT NULL,
    recipient_id uuid NOT NULL,
    delivery_status text DEFAULT 'pending'::text NOT NULL,
    acknowledged_at timestamp with time zone,
    acknowledgement text,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT communication_recipient_delivery_status_check CHECK ((delivery_status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))
);


--
-- Name: configuration_revision; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.configuration_revision (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    object_type text NOT NULL,
    object_id uuid NOT NULL,
    revision text NOT NULL,
    changed_by uuid,
    reason text DEFAULT ''::text NOT NULL,
    before_ref text,
    after_ref text,
    content_hash text,
    approval_decision_id uuid,
    verification_status text DEFAULT 'pending'::text NOT NULL,
    evidence_ref text,
    changed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT configuration_revision_verification_status_check CHECK ((verification_status = ANY (ARRAY['pending'::text, 'verified'::text, 'failed'::text, 'not_applicable'::text])))
);


--
-- Name: criterion_result; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.criterion_result (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    execution_attempt_id uuid NOT NULL,
    acceptance_criterion_id uuid NOT NULL,
    result text NOT NULL,
    reviewer_id uuid,
    rationale text DEFAULT ''::text NOT NULL,
    evidence_ref text,
    checked_at timestamp with time zone,
    CONSTRAINT criterion_result_result_check CHECK ((result = ANY (ARRAY['met'::text, 'partial'::text, 'unmet'::text, 'not_checked'::text, 'not_applicable'::text])))
);


--
-- Name: usage_summary; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.usage_summary (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    execution_attempt_id uuid NOT NULL,
    provider_id uuid,
    model_catalog_id uuid,
    model_route_id uuid,
    price_snapshot_id uuid,
    input_tokens bigint,
    output_tokens bigint,
    cached_tokens bigint,
    reported_cost numeric(18,8),
    currency character(3) DEFAULT 'USD'::bpchar NOT NULL,
    latency_ms bigint,
    retry_count integer DEFAULT 0 NOT NULL,
    observed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    task_class_id uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid NOT NULL,
    cost_basis text,
    cost_source text,
    supersedes_id uuid,
    CONSTRAINT usage_summary_cached_tokens_check CHECK (((cached_tokens IS NULL) OR (cached_tokens >= 0))),
    CONSTRAINT usage_summary_cost_basis_check CHECK (((cost_basis IS NULL) OR (cost_basis = ANY (ARRAY['measured'::text, 'estimated'::text, 'unknown'::text])))),
    CONSTRAINT usage_summary_cost_consistency_check CHECK ((((cost_basis IS NULL) AND (cost_source IS NULL)) OR ((cost_basis = 'unknown'::text) AND (reported_cost IS NULL)) OR ((cost_basis = 'estimated'::text) AND (reported_cost IS NOT NULL)) OR ((cost_basis = 'measured'::text) AND (reported_cost IS NOT NULL) AND (cost_source IS NOT NULL)))),
    CONSTRAINT usage_summary_cost_source_check CHECK (((cost_source IS NULL) OR ((btrim(cost_source) <> ''::text) AND (char_length(cost_source) <= 200)))),
    CONSTRAINT usage_summary_input_tokens_check CHECK (((input_tokens IS NULL) OR (input_tokens >= 0))),
    CONSTRAINT usage_summary_latency_ms_check CHECK (((latency_ms IS NULL) OR (latency_ms >= 0))),
    CONSTRAINT usage_summary_metadata_check CHECK ((jsonb_typeof(metadata) = 'object'::text)),
    CONSTRAINT usage_summary_output_tokens_check CHECK (((output_tokens IS NULL) OR (output_tokens >= 0))),
    CONSTRAINT usage_summary_reported_cost_check CHECK (((reported_cost IS NULL) OR (reported_cost >= (0)::numeric))),
    CONSTRAINT usage_summary_retry_count_check CHECK ((retry_count >= 0)),
    CONSTRAINT usage_summary_supersedes_not_self_check CHECK (((supersedes_id IS NULL) OR (supersedes_id <> id)))
);


--
-- Name: current_usage; Type: VIEW; Schema: oms; Owner: -
--

CREATE VIEW oms.current_usage WITH (security_invoker='true') AS
 SELECT id,
    execution_attempt_id,
    provider_id,
    model_catalog_id,
    model_route_id,
    price_snapshot_id,
    input_tokens,
    output_tokens,
    cached_tokens,
    reported_cost,
    currency,
    latency_ms,
    retry_count,
    observed_at,
    metadata,
    task_class_id,
    cost_basis,
    cost_source,
    supersedes_id
   FROM oms.usage_summary u
  WHERE (NOT (EXISTS ( SELECT 1
           FROM oms.usage_summary newer
          WHERE (newer.supersedes_id = u.id))));


--
-- Name: decision; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.decision (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid,
    subject text NOT NULL,
    decision_text text NOT NULL,
    rationale text DEFAULT ''::text NOT NULL,
    decision_status text DEFAULT 'proposed'::text NOT NULL,
    decided_by uuid,
    decided_at timestamp with time zone,
    source_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT decision_decision_status_check CHECK ((decision_status = ANY (ARRAY['proposed'::text, 'approved'::text, 'rejected'::text, 'superseded'::text, 'withdrawn'::text]))),
    CONSTRAINT decision_decision_text_check CHECK ((btrim(decision_text) <> ''::text)),
    CONSTRAINT decision_subject_check CHECK ((btrim(subject) <> ''::text))
);


--
-- Name: document_ref; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.document_ref (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid,
    external_system text NOT NULL,
    external_id text NOT NULL,
    canonical_url text NOT NULL,
    document_type text NOT NULL,
    title text NOT NULL,
    owner_id uuid,
    status text DEFAULT 'draft'::text NOT NULL,
    classification text DEFAULT 'internal'::text NOT NULL,
    rag_eligibility text DEFAULT 'pending'::text NOT NULL,
    rag_exclusion_reason text,
    last_seen_edited_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT document_ref_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))),
    CONSTRAINT document_ref_external_system_check CHECK ((external_system = ANY (ARRAY['notion'::text, 'github'::text, 'sharepoint'::text, 'drive'::text, 'other'::text]))),
    CONSTRAINT document_ref_rag_eligibility_check CHECK ((rag_eligibility = ANY (ARRAY['pending'::text, 'included'::text, 'excluded'::text]))),
    CONSTRAINT document_ref_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'in_review'::text, 'approved'::text, 'current'::text, 'superseded'::text, 'archived'::text]))),
    CONSTRAINT document_ref_title_check CHECK ((btrim(title) <> ''::text))
);


--
-- Name: document_version; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.document_version (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    document_ref_id uuid NOT NULL,
    version_label text NOT NULL,
    content_hash text,
    source_edited_at timestamp with time zone,
    captured_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    approved boolean DEFAULT false NOT NULL,
    supersedes_id uuid
);


--
-- Name: environment; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.environment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    environment_type text NOT NULL,
    location text,
    architecture jsonb DEFAULT '{}'::jsonb NOT NULL,
    resource_limits jsonb DEFAULT '{}'::jsonb NOT NULL,
    network_zone text,
    status text DEFAULT 'planned'::text NOT NULL,
    observed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT environment_architecture_check CHECK ((jsonb_typeof(architecture) = 'object'::text)),
    CONSTRAINT environment_code_check CHECK ((code = lower(code))),
    CONSTRAINT environment_environment_type_check CHECK ((environment_type = ANY (ARRAY['local'::text, 'vps'::text, 'cloud'::text, 'development'::text, 'staging'::text, 'production'::text]))),
    CONSTRAINT environment_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT environment_resource_limits_check CHECK ((jsonb_typeof(resource_limits) = 'object'::text)),
    CONSTRAINT environment_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'active'::text, 'degraded'::text, 'offline'::text, 'retired'::text])))
);


--
-- Name: evidence_ref; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.evidence_ref (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid,
    execution_attempt_id uuid,
    evidence_type text NOT NULL,
    external_system text,
    external_id text,
    url text,
    title text DEFAULT ''::text NOT NULL,
    content_hash text,
    classification text DEFAULT 'internal'::text NOT NULL,
    verified_by uuid,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    produced_by uuid,
    recorded_db_role name,
    supersedes_id uuid,
    CONSTRAINT evidence_ref_check CHECK (((work_item_id IS NOT NULL) OR (execution_attempt_id IS NOT NULL))),
    CONSTRAINT evidence_ref_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))),
    CONSTRAINT evidence_ref_evidence_type_check CHECK ((evidence_type = ANY (ARRAY['notion'::text, 'github'::text, 'slack'::text, 'file'::text, 'url'::text, 'log_ref'::text, 'other'::text]))),
    CONSTRAINT evidence_ref_supersedes_not_self_check CHECK (((supersedes_id IS NULL) OR (supersedes_id <> id)))
);


--
-- Name: handoff; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.handoff (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    execution_attempt_id uuid,
    from_principal_id uuid,
    to_principal_id uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    summary text NOT NULL,
    blockers jsonb DEFAULT '[]'::jsonb NOT NULL,
    decision_refs jsonb DEFAULT '[]'::jsonb NOT NULL,
    evidence_ref text,
    sent_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    acknowledged_at timestamp with time zone,
    handoff_kind text,
    CONSTRAINT handoff_blockers_check CHECK ((jsonb_typeof(blockers) = 'array'::text)),
    CONSTRAINT handoff_decision_refs_check CHECK ((jsonb_typeof(decision_refs) = 'array'::text)),
    CONSTRAINT handoff_handoff_kind_check CHECK (((handoff_kind IS NULL) OR (handoff_kind = ANY (ARRAY['result'::text, 'blocked'::text])))),
    CONSTRAINT handoff_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'acknowledged'::text, 'rejected'::text, 'superseded'::text]))),
    CONSTRAINT handoff_summary_check CHECK ((btrim(summary) <> ''::text))
);


--
-- Name: health_observation; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.health_observation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    environment_id uuid,
    runtime_instance_id uuid,
    provider_id uuid,
    model_catalog_id uuid,
    observation_type text NOT NULL,
    result text NOT NULL,
    latency_ms bigint,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    evidence_ref text,
    observed_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT health_observation_check CHECK (((environment_id IS NOT NULL) OR (runtime_instance_id IS NOT NULL) OR (provider_id IS NOT NULL))),
    CONSTRAINT health_observation_details_check CHECK ((jsonb_typeof(details) = 'object'::text)),
    CONSTRAINT health_observation_latency_ms_check CHECK (((latency_ms IS NULL) OR (latency_ms >= 0))),
    CONSTRAINT health_observation_observation_type_check CHECK ((observation_type = ANY (ARRAY['service_health'::text, 'model_probe'::text, 'capacity'::text, 'latency'::text, 'quota'::text]))),
    CONSTRAINT health_observation_result_check CHECK ((result = ANY (ARRAY['healthy'::text, 'degraded'::text, 'unavailable'::text, 'unknown'::text, 'skipped'::text])))
);


--
-- Name: integration_binding; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.integration_binding (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    mcp_server_id uuid,
    platform_id uuid,
    scope_type text NOT NULL,
    scope_id uuid NOT NULL,
    allowed_operations text[] DEFAULT '{}'::text[] NOT NULL,
    allowed_resources jsonb DEFAULT '{}'::jsonb NOT NULL,
    secret_reference text,
    status text DEFAULT 'proposed'::text NOT NULL,
    verified_at timestamp with time zone,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    secret_ref_id uuid,
    CONSTRAINT integration_binding_allowed_resources_check CHECK ((jsonb_typeof(allowed_resources) = 'object'::text)),
    CONSTRAINT integration_binding_check CHECK (((mcp_server_id IS NOT NULL) OR (platform_id IS NOT NULL))),
    CONSTRAINT integration_binding_scope_type_check CHECK ((scope_type = ANY (ARRAY['environment'::text, 'runtime'::text, 'agent_group'::text, 'agent'::text, 'workspace'::text]))),
    CONSTRAINT integration_binding_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'configured'::text, 'authorized'::text, 'verified'::text, 'disabled'::text, 'revoked'::text])))
);


--
-- Name: COLUMN integration_binding.scope_id; Type: COMMENT; Schema: oms; Owner: -
--

COMMENT ON COLUMN oms.integration_binding.scope_id IS 'Polymorphic target UUID; scope_type selects the target table. A trigger verifies the referenced row exists.';


--
-- Name: COLUMN integration_binding.secret_reference; Type: COMMENT; Schema: oms; Owner: -
--

COMMENT ON COLUMN oms.integration_binding.secret_reference IS 'Legacy non-secret Bitwarden reference text. New bindings should use secret_ref_id; never store secret values here.';


--
-- Name: mcp_server; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.mcp_server (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    endpoint_url text,
    transport text NOT NULL,
    owner_platform_id uuid,
    status text DEFAULT 'proposed'::text NOT NULL,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT mcp_server_code_check CHECK ((code = lower(code))),
    CONSTRAINT mcp_server_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT mcp_server_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'configured'::text, 'authorized'::text, 'verified'::text, 'disabled'::text, 'retired'::text]))),
    CONSTRAINT mcp_server_transport_check CHECK ((transport = ANY (ARRAY['stdio'::text, 'streamable_http'::text, 'sse'::text, 'other'::text])))
);


--
-- Name: model_catalog; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.model_catalog (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_id uuid NOT NULL,
    provider_model_id text NOT NULL,
    display_name text NOT NULL,
    capabilities text[] DEFAULT '{}'::text[] NOT NULL,
    context_window integer,
    availability text DEFAULT 'unknown'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    observed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT model_catalog_availability_check CHECK ((availability = ANY (ARRAY['unknown'::text, 'free'::text, 'paid'::text, 'trial'::text, 'retired'::text]))),
    CONSTRAINT model_catalog_context_window_check CHECK (((context_window IS NULL) OR (context_window > 0))),
    CONSTRAINT model_catalog_status_check CHECK ((status = ANY (ARRAY['active'::text, 'degraded'::text, 'disabled'::text, 'retired'::text])))
);


--
-- Name: model_cost_rollup; Type: VIEW; Schema: oms; Owner: -
--

CREATE VIEW oms.model_cost_rollup WITH (security_invoker='true') AS
 SELECT provider_id,
    model_catalog_id,
    task_class_id,
    currency,
    COALESCE(cost_basis, 'legacy_unclassified'::text) AS cost_basis,
    count(*) AS calls,
    count(reported_cost) AS known_cost_calls,
    sum(reported_cost) AS reported_cost,
    count(input_tokens) AS known_input_calls,
    sum(input_tokens) AS reported_input_tokens,
    count(output_tokens) AS known_output_calls,
    sum(output_tokens) AS reported_output_tokens
   FROM oms.current_usage
  GROUP BY provider_id, model_catalog_id, task_class_id, currency, COALESCE(cost_basis, 'legacy_unclassified'::text);


--
-- Name: model_route; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.model_route (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    platform_id uuid,
    code text NOT NULL,
    name text NOT NULL,
    forced_model_id uuid,
    free_only boolean DEFAULT false NOT NULL,
    fallback_policy text DEFAULT 'none'::text NOT NULL,
    status text DEFAULT 'proposed'::text NOT NULL,
    config_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT model_route_fallback_policy_check CHECK ((fallback_policy = ANY (ARRAY['none'::text, 'free_only'::text, 'approved_paid'::text]))),
    CONSTRAINT model_route_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT model_route_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'active'::text, 'disabled'::text, 'retired'::text])))
);


--
-- Name: model_route_member; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.model_route_member (
    model_route_id uuid NOT NULL,
    model_catalog_id uuid NOT NULL,
    rank integer DEFAULT 1 NOT NULL,
    member_role text DEFAULT 'candidate'::text NOT NULL,
    CONSTRAINT model_route_member_member_role_check CHECK ((member_role = ANY (ARRAY['primary'::text, 'candidate'::text, 'fallback'::text]))),
    CONSTRAINT model_route_member_rank_check CHECK ((rank > 0))
);


--
-- Name: organization; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.organization (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT organization_code_check CHECK (((code = lower(code)) AND ((length(code) >= 2) AND (length(code) <= 80)))),
    CONSTRAINT organization_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT organization_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'archived'::text])))
);


--
-- Name: outcome_assessment; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.outcome_assessment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    execution_attempt_id uuid NOT NULL,
    accepted boolean,
    quality_score numeric(4,2),
    rework_required boolean DEFAULT false NOT NULL,
    value_score numeric(4,2),
    assessor_id uuid,
    assessment_notes text DEFAULT ''::text NOT NULL,
    assessed_at timestamp with time zone,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT outcome_assessment_quality_score_check CHECK (((quality_score IS NULL) OR ((quality_score >= (0)::numeric) AND (quality_score <= (5)::numeric)))),
    CONSTRAINT outcome_assessment_value_score_check CHECK (((value_score IS NULL) OR ((value_score >= (0)::numeric) AND (value_score <= (5)::numeric))))
);


--
-- Name: platform; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.platform (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    vendor text,
    platform_type text NOT NULL,
    documentation_url text,
    status text DEFAULT 'planned'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT platform_code_check CHECK ((code = lower(code))),
    CONSTRAINT platform_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT platform_platform_type_check CHECK ((platform_type = ANY (ARRAY['agent_runtime'::text, 'model_router'::text, 'workflow'::text, 'database'::text, 'integration'::text, 'monitoring'::text, 'other'::text]))),
    CONSTRAINT platform_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'active'::text, 'degraded'::text, 'offline'::text, 'retired'::text])))
);


--
-- Name: portfolio; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.portfolio (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT portfolio_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT portfolio_status_check CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'closed'::text, 'archived'::text])))
);


--
-- Name: price_snapshot; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.price_snapshot (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    model_catalog_id uuid NOT NULL,
    valid_from timestamp with time zone NOT NULL,
    valid_until timestamp with time zone,
    input_cost_per_million numeric(18,8),
    output_cost_per_million numeric(18,8),
    currency character(3) DEFAULT 'USD'::bpchar NOT NULL,
    source_ref text,
    recorded_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT price_snapshot_check CHECK (((valid_until IS NULL) OR (valid_until > valid_from))),
    CONSTRAINT price_snapshot_input_cost_per_million_check CHECK (((input_cost_per_million IS NULL) OR (input_cost_per_million >= (0)::numeric))),
    CONSTRAINT price_snapshot_output_cost_per_million_check CHECK (((output_cost_per_million IS NULL) OR (output_cost_per_million >= (0)::numeric)))
);


--
-- Name: principal; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.principal (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    principal_type text NOT NULL,
    display_name text NOT NULL,
    external_system text,
    external_id text,
    status text DEFAULT 'active'::text NOT NULL,
    attributes jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT principal_attributes_check CHECK ((jsonb_typeof(attributes) = 'object'::text)),
    CONSTRAINT principal_check CHECK (((external_system IS NULL) = (external_id IS NULL))),
    CONSTRAINT principal_display_name_check CHECK ((btrim(display_name) <> ''::text)),
    CONSTRAINT principal_principal_type_check CHECK ((principal_type = ANY (ARRAY['human'::text, 'agent'::text, 'device'::text, 'service'::text]))),
    CONSTRAINT principal_status_check CHECK ((status = ANY (ARRAY['active'::text, 'suspended'::text, 'revoked'::text, 'archived'::text])))
);


--
-- Name: project; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.project (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    portfolio_id uuid,
    code text NOT NULL,
    name text NOT NULL,
    objective text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'proposed'::text NOT NULL,
    priority text DEFAULT 'normal'::text NOT NULL,
    owner_principal_id uuid,
    sponsor_principal_id uuid,
    notion_page_id text,
    notion_url text,
    github_repository_url text,
    started_at timestamp with time zone,
    target_date date,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT project_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT project_priority_check CHECK ((priority = ANY (ARRAY['critical'::text, 'high'::text, 'normal'::text, 'low'::text]))),
    CONSTRAINT project_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'discovery'::text, 'awaiting_approval'::text, 'approved'::text, 'active'::text, 'blocked'::text, 'on_hold'::text, 'completed'::text, 'cancelled'::text, 'archived'::text])))
);


--
-- Name: project_baseline; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.project_baseline (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    version integer NOT NULL,
    scope_summary text DEFAULT ''::text NOT NULL,
    acceptance_summary text DEFAULT ''::text NOT NULL,
    budget_amount numeric(18,2),
    budget_currency character(3),
    target_date date,
    source_ref text,
    approved_by uuid,
    approved_at timestamp with time zone,
    status text DEFAULT 'proposed'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT project_baseline_budget_amount_check CHECK (((budget_amount IS NULL) OR (budget_amount >= (0)::numeric))),
    CONSTRAINT project_baseline_check CHECK (((budget_amount IS NULL) = (budget_currency IS NULL))),
    CONSTRAINT project_baseline_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'approved'::text, 'superseded'::text, 'rejected'::text]))),
    CONSTRAINT project_baseline_version_check CHECK ((version > 0))
);


--
-- Name: provider; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.provider (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    provider_kind text DEFAULT 'model_api'::text NOT NULL,
    free_only boolean DEFAULT false NOT NULL,
    status text DEFAULT 'planned'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT provider_code_check CHECK ((code = lower(code))),
    CONSTRAINT provider_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT provider_provider_kind_check CHECK ((provider_kind = ANY (ARRAY['model_api'::text, 'hosted_model'::text, 'local_model'::text, 'other'::text]))),
    CONSTRAINT provider_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'active'::text, 'degraded'::text, 'disabled'::text, 'retired'::text])))
);


--
-- Name: quality_finding; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.quality_finding (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    execution_attempt_id uuid,
    severity text NOT NULL,
    finding_type text NOT NULL,
    description text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    reviewer_id uuid,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT quality_finding_description_check CHECK ((btrim(description) <> ''::text)),
    CONSTRAINT quality_finding_severity_check CHECK ((severity = ANY (ARRAY['critical'::text, 'high'::text, 'medium'::text, 'low'::text, 'info'::text]))),
    CONSTRAINT quality_finding_status_check CHECK ((status = ANY (ARRAY['open'::text, 'accepted_risk'::text, 'fixed'::text, 'deferred'::text, 'closed'::text])))
);


--
-- Name: risk; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.risk (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    work_item_id uuid,
    title text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    probability smallint,
    impact smallint,
    response_plan text DEFAULT ''::text NOT NULL,
    owner_id uuid,
    status text DEFAULT 'identified'::text NOT NULL,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT risk_check CHECK (((project_id IS NOT NULL) OR (work_item_id IS NOT NULL))),
    CONSTRAINT risk_impact_check CHECK (((impact >= 1) AND (impact <= 5))),
    CONSTRAINT risk_probability_check CHECK (((probability >= 1) AND (probability <= 5))),
    CONSTRAINT risk_status_check CHECK ((status = ANY (ARRAY['identified'::text, 'mitigating'::text, 'occurred'::text, 'accepted'::text, 'closed'::text]))),
    CONSTRAINT risk_title_check CHECK ((btrim(title) <> ''::text))
);


--
-- Name: role_definition; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.role_definition (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT role_definition_code_check CHECK ((code = lower(code))),
    CONSTRAINT role_definition_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT role_definition_status_check CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text])))
);


--
-- Name: runtime_instance; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.runtime_instance (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    environment_id uuid NOT NULL,
    platform_id uuid NOT NULL,
    code text NOT NULL,
    display_name text NOT NULL,
    version text,
    endpoint_url text,
    config_ref text,
    declared_status text DEFAULT 'planned'::text NOT NULL,
    observed_status text DEFAULT 'unknown'::text NOT NULL,
    observed_at timestamp with time zone,
    resource_limits jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT runtime_instance_declared_status_check CHECK ((declared_status = ANY (ARRAY['planned'::text, 'enabled'::text, 'disabled'::text, 'retired'::text]))),
    CONSTRAINT runtime_instance_display_name_check CHECK ((btrim(display_name) <> ''::text)),
    CONSTRAINT runtime_instance_observed_status_check CHECK ((observed_status = ANY (ARRAY['unknown'::text, 'healthy'::text, 'degraded'::text, 'unavailable'::text]))),
    CONSTRAINT runtime_instance_resource_limits_check CHECK ((jsonb_typeof(resource_limits) = 'object'::text))
);


--
-- Name: schema_migrations; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.schema_migrations (
    version text NOT NULL,
    description text NOT NULL,
    sha256 text NOT NULL,
    applied_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    applied_by name DEFAULT SESSION_USER NOT NULL,
    CONSTRAINT schema_migrations_sha256_check CHECK ((sha256 ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: secret_ref; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.secret_ref (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    secret_manager text DEFAULT 'bitwarden_secrets_manager'::text NOT NULL,
    vault_or_project text,
    item_reference text NOT NULL,
    purpose text NOT NULL,
    secret_type text DEFAULT 'api_key'::text NOT NULL,
    owner_principal_id uuid,
    status text DEFAULT 'active'::text NOT NULL,
    last_rotated_at timestamp with time zone,
    next_rotation_at timestamp with time zone,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT secret_ref_code_check CHECK ((code = lower(code))),
    CONSTRAINT secret_ref_item_reference_check CHECK ((btrim(item_reference) <> ''::text)),
    CONSTRAINT secret_ref_purpose_check CHECK ((btrim(purpose) <> ''::text)),
    CONSTRAINT secret_ref_status_check CHECK ((status = ANY (ARRAY['planned'::text, 'active'::text, 'rotation_due'::text, 'revoked'::text, 'retired'::text])))
);


--
-- Name: security_policy; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.security_policy (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT security_policy_code_check CHECK ((code = lower(code))),
    CONSTRAINT security_policy_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT security_policy_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'approved'::text, 'active'::text, 'superseded'::text, 'retired'::text])))
);


--
-- Name: security_policy_binding; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.security_policy_binding (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    policy_version_id uuid NOT NULL,
    scope_type text NOT NULL,
    scope_id uuid NOT NULL,
    binding_status text DEFAULT 'active'::text NOT NULL,
    valid_from timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    valid_until timestamp with time zone,
    evidence_ref text,
    CONSTRAINT security_policy_binding_binding_status_check CHECK ((binding_status = ANY (ARRAY['active'::text, 'revoked'::text]))),
    CONSTRAINT security_policy_binding_check CHECK (((valid_until IS NULL) OR (valid_until > valid_from))),
    CONSTRAINT security_policy_binding_scope_type_check CHECK ((scope_type = ANY (ARRAY['environment'::text, 'runtime'::text, 'agent_group'::text, 'agent'::text, 'principal'::text, 'workspace'::text])))
);


--
-- Name: COLUMN security_policy_binding.scope_id; Type: COMMENT; Schema: oms; Owner: -
--

COMMENT ON COLUMN oms.security_policy_binding.scope_id IS 'Polymorphic target UUID; scope_type selects the target table. A trigger verifies the referenced row exists.';


--
-- Name: security_policy_rule; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.security_policy_rule (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    policy_version_id uuid NOT NULL,
    effect text NOT NULL,
    action text NOT NULL,
    resource_pattern text NOT NULL,
    conditions jsonb DEFAULT '{}'::jsonb NOT NULL,
    priority integer DEFAULT 100 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT security_policy_rule_action_check CHECK ((btrim(action) <> ''::text)),
    CONSTRAINT security_policy_rule_conditions_check CHECK ((jsonb_typeof(conditions) = 'object'::text)),
    CONSTRAINT security_policy_rule_effect_check CHECK ((effect = ANY (ARRAY['allow'::text, 'deny'::text]))),
    CONSTRAINT security_policy_rule_priority_check CHECK ((priority >= 0)),
    CONSTRAINT security_policy_rule_resource_pattern_check CHECK ((btrim(resource_pattern) <> ''::text))
);


--
-- Name: security_policy_version; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.security_policy_version (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    security_policy_id uuid NOT NULL,
    version integer NOT NULL,
    content_ref text,
    content_hash text,
    approved_by uuid,
    approved_at timestamp with time zone,
    effective_from timestamp with time zone,
    effective_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT security_policy_version_check CHECK (((effective_until IS NULL) OR (effective_from IS NULL) OR (effective_until > effective_from))),
    CONSTRAINT security_policy_version_version_check CHECK ((version > 0))
);


--
-- Name: service_incident; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.service_incident (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    environment_id uuid,
    runtime_instance_id uuid,
    provider_id uuid,
    title text NOT NULL,
    severity text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    summary text DEFAULT ''::text NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    resolved_at timestamp with time zone,
    resolution text,
    evidence_ref text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT service_incident_severity_check CHECK ((severity = ANY (ARRAY['critical'::text, 'high'::text, 'medium'::text, 'low'::text, 'info'::text]))),
    CONSTRAINT service_incident_status_check CHECK ((status = ANY (ARRAY['open'::text, 'investigating'::text, 'mitigating'::text, 'resolved'::text, 'closed'::text]))),
    CONSTRAINT service_incident_title_check CHECK ((btrim(title) <> ''::text))
);


--
-- Name: skill; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.skill (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    purpose text DEFAULT ''::text NOT NULL,
    repository_url text,
    status text DEFAULT 'proposed'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT skill_code_check CHECK ((code = lower(code))),
    CONSTRAINT skill_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT skill_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'approved'::text, 'active'::text, 'deprecated'::text])))
);


--
-- Name: skill_assignment; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.skill_assignment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    skill_version_id uuid NOT NULL,
    agent_profile_id uuid,
    runtime_instance_id uuid,
    assignment_status text DEFAULT 'planned'::text NOT NULL,
    assigned_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    verified_at timestamp with time zone,
    evidence_ref text,
    CONSTRAINT skill_assignment_assignment_status_check CHECK ((assignment_status = ANY (ARRAY['planned'::text, 'installed'::text, 'verified'::text, 'failed'::text, 'removed'::text]))),
    CONSTRAINT skill_assignment_check CHECK (((agent_profile_id IS NOT NULL) OR (runtime_instance_id IS NOT NULL)))
);


--
-- Name: skill_version; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.skill_version (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    skill_id uuid NOT NULL,
    version text NOT NULL,
    source_ref text NOT NULL,
    checksum_sha256 text,
    compatible_platforms text[] DEFAULT '{}'::text[] NOT NULL,
    verified_status text DEFAULT 'unverified'::text NOT NULL,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT skill_version_verified_status_check CHECK ((verified_status = ANY (ARRAY['unverified'::text, 'verified'::text, 'failed'::text])))
);


--
-- Name: task_class; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.task_class (
    id uuid NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT task_class_code_check CHECK ((code = lower(code))),
    CONSTRAINT task_class_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT task_class_status_check CHECK ((status = ANY (ARRAY['active'::text, 'retired'::text])))
);


--
-- Name: tool_call; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.tool_call (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    execution_attempt_id uuid NOT NULL,
    recorded_by_principal_id uuid NOT NULL,
    recorded_db_role name DEFAULT SESSION_USER NOT NULL,
    tool_definition_id uuid,
    tool_code text NOT NULL,
    tool_version text,
    policy_ref text,
    args_redacted jsonb DEFAULT '{}'::jsonb NOT NULL,
    target text,
    result_status text NOT NULL,
    result_summary text DEFAULT ''::text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    duration_ms bigint NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT tool_call_args_check CHECK (((jsonb_typeof(args_redacted) = 'object'::text) AND (octet_length((args_redacted)::text) <= 8192))),
    CONSTRAINT tool_call_duration_check CHECK ((duration_ms >= 0)),
    CONSTRAINT tool_call_policy_ref_check CHECK (((policy_ref IS NULL) OR (char_length(policy_ref) <= 500))),
    CONSTRAINT tool_call_result_status_check CHECK ((result_status = ANY (ARRAY['ok'::text, 'error'::text, 'denied'::text, 'timeout'::text, 'unknown'::text]))),
    CONSTRAINT tool_call_result_summary_check CHECK ((char_length(result_summary) <= 4000)),
    CONSTRAINT tool_call_target_check CHECK (((target IS NULL) OR (char_length(target) <= 2048))),
    CONSTRAINT tool_call_tool_code_check CHECK (((btrim(tool_code) <> ''::text) AND (char_length(tool_code) <= 200))),
    CONSTRAINT tool_call_tool_version_check CHECK (((tool_version IS NULL) OR (char_length(tool_version) <= 100)))
);


--
-- Name: tool_definition; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.tool_definition (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    mcp_server_id uuid,
    code text NOT NULL,
    name text NOT NULL,
    operation_class text DEFAULT 'other'::text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT tool_definition_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT tool_definition_operation_class_check CHECK ((operation_class = ANY (ARRAY['read'::text, 'write'::text, 'create'::text, 'delete'::text, 'admin'::text, 'other'::text])))
);


--
-- Name: work_item; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.work_item (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    project_id uuid,
    code text,
    title text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    work_type text DEFAULT 'task'::text NOT NULL,
    status text DEFAULT 'intake'::text NOT NULL,
    priority text DEFAULT 'normal'::text NOT NULL,
    complexity text DEFAULT 'unknown'::text NOT NULL,
    requester_id uuid,
    owner_id uuid,
    baseline_version text,
    target_at timestamp with time zone,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    task_class_id uuid DEFAULT '00000000-0000-0000-0000-000000000001'::uuid NOT NULL,
    CONSTRAINT work_item_check CHECK (((project_id IS NOT NULL) OR (code IS NOT NULL) OR (work_type <> 'task'::text))),
    CONSTRAINT work_item_complexity_check CHECK ((complexity = ANY (ARRAY['unknown'::text, 'small'::text, 'medium'::text, 'large'::text, 'very_large'::text]))),
    CONSTRAINT work_item_priority_check CHECK ((priority = ANY (ARRAY['critical'::text, 'high'::text, 'normal'::text, 'low'::text]))),
    CONSTRAINT work_item_status_check CHECK ((status = ANY (ARRAY['intake'::text, 'triage'::text, 'planned'::text, 'awaiting_approval'::text, 'ready'::text, 'assigned'::text, 'in_progress'::text, 'blocked'::text, 'in_review'::text, 'partially_accepted'::text, 'awaiting_final_approval'::text, 'done'::text, 'cancelled'::text, 'archived'::text]))),
    CONSTRAINT work_item_title_check CHECK ((btrim(title) <> ''::text)),
    CONSTRAINT work_item_work_type_check CHECK ((work_type = ANY (ARRAY['epic'::text, 'feature'::text, 'story'::text, 'task'::text, 'incident'::text, 'research'::text, 'decision'::text, 'change'::text])))
);


--
-- Name: CONSTRAINT work_item_status_check ON work_item; Type: COMMENT; Schema: oms; Owner: -
--

COMMENT ON CONSTRAINT work_item_status_check ON oms.work_item IS 'Includes awaiting_final_approval for the mandatory human acceptance gate.';


--
-- Name: work_item_event; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.work_item_event (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    event_type text NOT NULL,
    previous_status text,
    new_status text,
    actor_id uuid,
    reason text DEFAULT ''::text NOT NULL,
    policy_ref text,
    evidence_ref text,
    event_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT work_item_event_event_data_check CHECK ((jsonb_typeof(event_data) = 'object'::text))
);


--
-- Name: work_item_relation; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.work_item_relation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_work_item_id uuid NOT NULL,
    target_work_item_id uuid NOT NULL,
    relation_type text NOT NULL,
    rationale text DEFAULT ''::text NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT work_item_relation_check CHECK ((source_work_item_id <> target_work_item_id)),
    CONSTRAINT work_item_relation_relation_type_check CHECK ((relation_type = ANY (ARRAY['parent_of'::text, 'depends_on'::text, 'alternative_of'::text, 'repairs'::text, 'duplicates'::text, 'related_to'::text])))
);


--
-- Name: workspace; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.workspace (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    business_unit_id uuid,
    code text NOT NULL,
    name text NOT NULL,
    workspace_type text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workspace_code_check CHECK (((code = lower(code)) AND ((length(code) >= 2) AND (length(code) <= 80)))),
    CONSTRAINT workspace_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT workspace_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'archived'::text]))),
    CONSTRAINT workspace_workspace_type_check CHECK ((workspace_type = ANY (ARRAY['agent'::text, 'project'::text, 'shared'::text, 'administrative'::text])))
);


--
-- Name: workspace_membership; Type: TABLE; Schema: oms; Owner: -
--

CREATE TABLE oms.workspace_membership (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    principal_id uuid NOT NULL,
    role_id uuid NOT NULL,
    valid_from timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    valid_until timestamp with time zone,
    granted_by uuid,
    evidence_ref text,
    CONSTRAINT workspace_membership_check CHECK (((valid_until IS NULL) OR (valid_until > valid_from)))
);


--
-- Name: acceptance_criterion acceptance_criterion_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.acceptance_criterion
    ADD CONSTRAINT acceptance_criterion_pkey PRIMARY KEY (id);


--
-- Name: acceptance_criterion acceptance_criterion_work_item_id_criteria_version_ordinal_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.acceptance_criterion
    ADD CONSTRAINT acceptance_criterion_work_item_id_criteria_version_ordinal_key UNIQUE (work_item_id, criteria_version, ordinal);


--
-- Name: agent_capability agent_capability_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_capability
    ADD CONSTRAINT agent_capability_pkey PRIMARY KEY (agent_profile_id, capability_id);


--
-- Name: agent_deployment agent_deployment_id_agent_profile_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_deployment
    ADD CONSTRAINT agent_deployment_id_agent_profile_id_key UNIQUE (id, agent_profile_id);


--
-- Name: agent_deployment agent_deployment_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_deployment
    ADD CONSTRAINT agent_deployment_pkey PRIMARY KEY (id);


--
-- Name: agent_deployment agent_deployment_runtime_instance_id_deployment_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_deployment
    ADD CONSTRAINT agent_deployment_runtime_instance_id_deployment_code_key UNIQUE (runtime_instance_id, deployment_code);


--
-- Name: agent_group agent_group_id_workspace_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group
    ADD CONSTRAINT agent_group_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: agent_group_member agent_group_member_agent_group_id_agent_profile_id_valid_fr_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group_member
    ADD CONSTRAINT agent_group_member_agent_group_id_agent_profile_id_valid_fr_key UNIQUE (agent_group_id, agent_profile_id, valid_from);


--
-- Name: agent_group_member agent_group_member_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group_member
    ADD CONSTRAINT agent_group_member_pkey PRIMARY KEY (id);


--
-- Name: agent_group agent_group_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group
    ADD CONSTRAINT agent_group_pkey PRIMARY KEY (id);


--
-- Name: agent_group agent_group_workspace_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group
    ADD CONSTRAINT agent_group_workspace_id_code_key UNIQUE (workspace_id, code);


--
-- Name: agent_profile agent_profile_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_profile
    ADD CONSTRAINT agent_profile_code_key UNIQUE (code);


--
-- Name: agent_profile agent_profile_id_principal_id_uq; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_profile
    ADD CONSTRAINT agent_profile_id_principal_id_uq UNIQUE (id, principal_id);


--
-- Name: agent_profile agent_profile_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_profile
    ADD CONSTRAINT agent_profile_pkey PRIMARY KEY (id);


--
-- Name: agent_profile agent_profile_principal_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_profile
    ADD CONSTRAINT agent_profile_principal_id_key UNIQUE (principal_id);


--
-- Name: api_allowed_approval_role api_allowed_approval_role_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.api_allowed_approval_role
    ADD CONSTRAINT api_allowed_approval_role_pkey PRIMARY KEY (role_id);


--
-- Name: api_request api_request_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.api_request
    ADD CONSTRAINT api_request_pkey PRIMARY KEY (id);


--
-- Name: api_request api_request_principal_operation_key_uq; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.api_request
    ADD CONSTRAINT api_request_principal_operation_key_uq UNIQUE (principal_id, operation, idempotency_key);


--
-- Name: approval_decision approval_decision_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_decision
    ADD CONSTRAINT approval_decision_pkey PRIMARY KEY (id);


--
-- Name: approval_request approval_request_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_request
    ADD CONSTRAINT approval_request_pkey PRIMARY KEY (id);


--
-- Name: assignment assignment_id_agent_profile_uq; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_id_agent_profile_uq UNIQUE (id, agent_profile_id);


--
-- Name: assignment assignment_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_pkey PRIMARY KEY (id);


--
-- Name: audit_event audit_event_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.audit_event
    ADD CONSTRAINT audit_event_pkey PRIMARY KEY (id);


--
-- Name: blocker blocker_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.blocker
    ADD CONSTRAINT blocker_pkey PRIMARY KEY (id);


--
-- Name: business_case business_case_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_case
    ADD CONSTRAINT business_case_pkey PRIMARY KEY (id);


--
-- Name: business_case business_case_project_id_version_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_case
    ADD CONSTRAINT business_case_project_id_version_key UNIQUE (project_id, version);


--
-- Name: business_unit business_unit_id_organization_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_unit
    ADD CONSTRAINT business_unit_id_organization_id_key UNIQUE (id, organization_id);


--
-- Name: business_unit business_unit_organization_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_unit
    ADD CONSTRAINT business_unit_organization_id_code_key UNIQUE (organization_id, code);


--
-- Name: business_unit business_unit_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_unit
    ADD CONSTRAINT business_unit_pkey PRIMARY KEY (id);


--
-- Name: capability capability_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.capability
    ADD CONSTRAINT capability_code_key UNIQUE (code);


--
-- Name: capability capability_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.capability
    ADD CONSTRAINT capability_pkey PRIMARY KEY (id);


--
-- Name: change_request change_request_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.change_request
    ADD CONSTRAINT change_request_pkey PRIMARY KEY (id);


--
-- Name: communication_item communication_item_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_item
    ADD CONSTRAINT communication_item_pkey PRIMARY KEY (id);


--
-- Name: communication_recipient communication_recipient_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_recipient
    ADD CONSTRAINT communication_recipient_pkey PRIMARY KEY (communication_item_id, recipient_id);


--
-- Name: configuration_revision configuration_revision_object_type_object_id_revision_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.configuration_revision
    ADD CONSTRAINT configuration_revision_object_type_object_id_revision_key UNIQUE (object_type, object_id, revision);


--
-- Name: configuration_revision configuration_revision_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.configuration_revision
    ADD CONSTRAINT configuration_revision_pkey PRIMARY KEY (id);


--
-- Name: criterion_result criterion_result_execution_attempt_id_acceptance_criterion__key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.criterion_result
    ADD CONSTRAINT criterion_result_execution_attempt_id_acceptance_criterion__key UNIQUE (execution_attempt_id, acceptance_criterion_id);


--
-- Name: criterion_result criterion_result_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.criterion_result
    ADD CONSTRAINT criterion_result_pkey PRIMARY KEY (id);


--
-- Name: db_login_binding db_login_binding_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.db_login_binding
    ADD CONSTRAINT db_login_binding_pkey PRIMARY KEY (id);


--
-- Name: decision decision_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.decision
    ADD CONSTRAINT decision_pkey PRIMARY KEY (id);


--
-- Name: document_ref document_ref_external_system_external_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_ref
    ADD CONSTRAINT document_ref_external_system_external_id_key UNIQUE (external_system, external_id);


--
-- Name: document_ref document_ref_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_ref
    ADD CONSTRAINT document_ref_pkey PRIMARY KEY (id);


--
-- Name: document_version document_version_document_ref_id_version_label_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_version
    ADD CONSTRAINT document_version_document_ref_id_version_label_key UNIQUE (document_ref_id, version_label);


--
-- Name: document_version document_version_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_version
    ADD CONSTRAINT document_version_pkey PRIMARY KEY (id);


--
-- Name: environment environment_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.environment
    ADD CONSTRAINT environment_code_key UNIQUE (code);


--
-- Name: environment environment_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.environment
    ADD CONSTRAINT environment_pkey PRIMARY KEY (id);


--
-- Name: evidence_ref evidence_ref_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.evidence_ref
    ADD CONSTRAINT evidence_ref_pkey PRIMARY KEY (id);


--
-- Name: execution_attempt execution_attempt_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_pkey PRIMARY KEY (id);


--
-- Name: execution_attempt execution_attempt_work_item_id_attempt_number_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_work_item_id_attempt_number_key UNIQUE (work_item_id, attempt_number);


--
-- Name: handoff handoff_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.handoff
    ADD CONSTRAINT handoff_pkey PRIMARY KEY (id);


--
-- Name: health_observation health_observation_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.health_observation
    ADD CONSTRAINT health_observation_pkey PRIMARY KEY (id);


--
-- Name: integration_binding integration_binding_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.integration_binding
    ADD CONSTRAINT integration_binding_pkey PRIMARY KEY (id);


--
-- Name: mcp_server mcp_server_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.mcp_server
    ADD CONSTRAINT mcp_server_code_key UNIQUE (code);


--
-- Name: mcp_server mcp_server_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.mcp_server
    ADD CONSTRAINT mcp_server_pkey PRIMARY KEY (id);


--
-- Name: model_catalog model_catalog_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_catalog
    ADD CONSTRAINT model_catalog_pkey PRIMARY KEY (id);


--
-- Name: model_catalog model_catalog_provider_id_provider_model_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_catalog
    ADD CONSTRAINT model_catalog_provider_id_provider_model_id_key UNIQUE (provider_id, provider_model_id);


--
-- Name: model_route_member model_route_member_model_route_id_rank_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route_member
    ADD CONSTRAINT model_route_member_model_route_id_rank_key UNIQUE (model_route_id, rank);


--
-- Name: model_route_member model_route_member_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route_member
    ADD CONSTRAINT model_route_member_pkey PRIMARY KEY (model_route_id, model_catalog_id);


--
-- Name: model_route model_route_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route
    ADD CONSTRAINT model_route_pkey PRIMARY KEY (id);


--
-- Name: model_route model_route_platform_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route
    ADD CONSTRAINT model_route_platform_id_code_key UNIQUE (platform_id, code);


--
-- Name: organization organization_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.organization
    ADD CONSTRAINT organization_code_key UNIQUE (code);


--
-- Name: organization organization_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.organization
    ADD CONSTRAINT organization_pkey PRIMARY KEY (id);


--
-- Name: outcome_assessment outcome_assessment_execution_attempt_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.outcome_assessment
    ADD CONSTRAINT outcome_assessment_execution_attempt_id_key UNIQUE (execution_attempt_id);


--
-- Name: outcome_assessment outcome_assessment_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.outcome_assessment
    ADD CONSTRAINT outcome_assessment_pkey PRIMARY KEY (id);


--
-- Name: platform platform_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.platform
    ADD CONSTRAINT platform_code_key UNIQUE (code);


--
-- Name: platform platform_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.platform
    ADD CONSTRAINT platform_pkey PRIMARY KEY (id);


--
-- Name: portfolio portfolio_id_workspace_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.portfolio
    ADD CONSTRAINT portfolio_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: portfolio portfolio_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.portfolio
    ADD CONSTRAINT portfolio_pkey PRIMARY KEY (id);


--
-- Name: portfolio portfolio_workspace_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.portfolio
    ADD CONSTRAINT portfolio_workspace_id_code_key UNIQUE (workspace_id, code);


--
-- Name: price_snapshot price_snapshot_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.price_snapshot
    ADD CONSTRAINT price_snapshot_pkey PRIMARY KEY (id);


--
-- Name: principal principal_external_system_external_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.principal
    ADD CONSTRAINT principal_external_system_external_id_key UNIQUE (external_system, external_id);


--
-- Name: principal principal_id_principal_type_uq; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.principal
    ADD CONSTRAINT principal_id_principal_type_uq UNIQUE (id, principal_type);


--
-- Name: principal principal_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.principal
    ADD CONSTRAINT principal_pkey PRIMARY KEY (id);


--
-- Name: project_baseline project_baseline_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project_baseline
    ADD CONSTRAINT project_baseline_pkey PRIMARY KEY (id);


--
-- Name: project_baseline project_baseline_project_id_version_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project_baseline
    ADD CONSTRAINT project_baseline_project_id_version_key UNIQUE (project_id, version);


--
-- Name: project project_id_workspace_id_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_id_workspace_id_key UNIQUE (id, workspace_id);


--
-- Name: project project_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_pkey PRIMARY KEY (id);


--
-- Name: project project_workspace_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_workspace_id_code_key UNIQUE (workspace_id, code);


--
-- Name: provider provider_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.provider
    ADD CONSTRAINT provider_code_key UNIQUE (code);


--
-- Name: provider provider_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.provider
    ADD CONSTRAINT provider_pkey PRIMARY KEY (id);


--
-- Name: quality_finding quality_finding_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.quality_finding
    ADD CONSTRAINT quality_finding_pkey PRIMARY KEY (id);


--
-- Name: review_assignment review_assignment_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.review_assignment
    ADD CONSTRAINT review_assignment_pkey PRIMARY KEY (id);


--
-- Name: risk risk_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.risk
    ADD CONSTRAINT risk_pkey PRIMARY KEY (id);


--
-- Name: role_definition role_definition_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.role_definition
    ADD CONSTRAINT role_definition_code_key UNIQUE (code);


--
-- Name: role_definition role_definition_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.role_definition
    ADD CONSTRAINT role_definition_pkey PRIMARY KEY (id);


--
-- Name: runtime_instance runtime_instance_environment_id_platform_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.runtime_instance
    ADD CONSTRAINT runtime_instance_environment_id_platform_id_code_key UNIQUE (environment_id, platform_id, code);


--
-- Name: runtime_instance runtime_instance_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.runtime_instance
    ADD CONSTRAINT runtime_instance_pkey PRIMARY KEY (id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: secret_ref secret_ref_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.secret_ref
    ADD CONSTRAINT secret_ref_code_key UNIQUE (code);


--
-- Name: secret_ref secret_ref_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.secret_ref
    ADD CONSTRAINT secret_ref_pkey PRIMARY KEY (id);


--
-- Name: secret_ref secret_ref_secret_manager_vault_or_project_item_reference_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.secret_ref
    ADD CONSTRAINT secret_ref_secret_manager_vault_or_project_item_reference_key UNIQUE (secret_manager, vault_or_project, item_reference);


--
-- Name: security_policy_binding security_policy_binding_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_binding
    ADD CONSTRAINT security_policy_binding_pkey PRIMARY KEY (id);


--
-- Name: security_policy security_policy_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy
    ADD CONSTRAINT security_policy_code_key UNIQUE (code);


--
-- Name: security_policy security_policy_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy
    ADD CONSTRAINT security_policy_pkey PRIMARY KEY (id);


--
-- Name: security_policy_rule security_policy_rule_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_rule
    ADD CONSTRAINT security_policy_rule_pkey PRIMARY KEY (id);


--
-- Name: security_policy_version security_policy_version_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_version
    ADD CONSTRAINT security_policy_version_pkey PRIMARY KEY (id);


--
-- Name: security_policy_version security_policy_version_security_policy_id_version_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_version
    ADD CONSTRAINT security_policy_version_security_policy_id_version_key UNIQUE (security_policy_id, version);


--
-- Name: service_incident service_incident_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.service_incident
    ADD CONSTRAINT service_incident_pkey PRIMARY KEY (id);


--
-- Name: skill_assignment skill_assignment_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_assignment
    ADD CONSTRAINT skill_assignment_pkey PRIMARY KEY (id);


--
-- Name: skill skill_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill
    ADD CONSTRAINT skill_code_key UNIQUE (code);


--
-- Name: skill skill_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill
    ADD CONSTRAINT skill_pkey PRIMARY KEY (id);


--
-- Name: skill_version skill_version_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_version
    ADD CONSTRAINT skill_version_pkey PRIMARY KEY (id);


--
-- Name: skill_version skill_version_skill_id_version_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_version
    ADD CONSTRAINT skill_version_skill_id_version_key UNIQUE (skill_id, version);


--
-- Name: task_class task_class_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.task_class
    ADD CONSTRAINT task_class_code_key UNIQUE (code);


--
-- Name: task_class task_class_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.task_class
    ADD CONSTRAINT task_class_pkey PRIMARY KEY (id);


--
-- Name: tool_call tool_call_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_call
    ADD CONSTRAINT tool_call_pkey PRIMARY KEY (id);


--
-- Name: tool_definition tool_definition_mcp_server_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_definition
    ADD CONSTRAINT tool_definition_mcp_server_id_code_key UNIQUE (mcp_server_id, code);


--
-- Name: tool_definition tool_definition_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_definition
    ADD CONSTRAINT tool_definition_pkey PRIMARY KEY (id);


--
-- Name: usage_summary usage_summary_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_pkey PRIMARY KEY (id);


--
-- Name: work_item_event work_item_event_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_event
    ADD CONSTRAINT work_item_event_pkey PRIMARY KEY (id);


--
-- Name: work_item work_item_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_pkey PRIMARY KEY (id);


--
-- Name: work_item_relation work_item_relation_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_relation
    ADD CONSTRAINT work_item_relation_pkey PRIMARY KEY (id);


--
-- Name: work_item_relation work_item_relation_source_work_item_id_target_work_item_id__key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_relation
    ADD CONSTRAINT work_item_relation_source_work_item_id_target_work_item_id__key UNIQUE (source_work_item_id, target_work_item_id, relation_type);


--
-- Name: workspace_membership workspace_membership_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace_membership
    ADD CONSTRAINT workspace_membership_pkey PRIMARY KEY (id);


--
-- Name: workspace_membership workspace_membership_workspace_id_principal_id_role_id_vali_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace_membership
    ADD CONSTRAINT workspace_membership_workspace_id_principal_id_role_id_vali_key UNIQUE (workspace_id, principal_id, role_id, valid_from);


--
-- Name: workspace workspace_organization_id_code_key; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace
    ADD CONSTRAINT workspace_organization_id_code_key UNIQUE (organization_id, code);


--
-- Name: workspace workspace_pkey; Type: CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace
    ADD CONSTRAINT workspace_pkey PRIMARY KEY (id);


--
-- Name: agent_deployment_status_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX agent_deployment_status_idx ON oms.agent_deployment USING btree (status, runtime_instance_id);


--
-- Name: agent_group_member_agent_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX agent_group_member_agent_idx ON oms.agent_group_member USING btree (agent_profile_id, membership_status);


--
-- Name: api_request_created_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX api_request_created_idx ON oms.api_request USING btree (created_at);


--
-- Name: approval_one_final_decision_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX approval_one_final_decision_uq ON oms.approval_decision USING btree (approval_request_id) WHERE (decision = ANY (ARRAY['approved'::text, 'rejected'::text]));


--
-- Name: approval_one_pending_deliverable_version_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX approval_one_pending_deliverable_version_uq ON oms.approval_request USING btree (subject_id, subject_version) WHERE ((subject_type = 'deliverable'::text) AND (status = 'pending'::text) AND (subject_version IS NOT NULL));


--
-- Name: assignment_work_item_history_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX assignment_work_item_history_idx ON oms.assignment USING btree (work_item_id, assigned_at DESC);


--
-- Name: attempt_status_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX attempt_status_idx ON oms.execution_attempt USING btree (status, created_at);


--
-- Name: audit_object_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX audit_object_idx ON oms.audit_event USING btree (object_type, object_id, occurred_at DESC);


--
-- Name: blocker_open_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX blocker_open_idx ON oms.blocker USING btree (status, opened_at DESC) WHERE (status = ANY (ARRAY['open'::text, 'working'::text]));


--
-- Name: communication_pending_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX communication_pending_idx ON oms.communication_recipient USING btree (recipient_id, delivery_status, acknowledged_at);


--
-- Name: db_login_binding_active_role_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX db_login_binding_active_role_uq ON oms.db_login_binding USING btree (db_role) WHERE (revoked_at IS NULL);


--
-- Name: db_login_binding_principal_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX db_login_binding_principal_idx ON oms.db_login_binding USING btree (principal_id);


--
-- Name: document_current_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX document_current_idx ON oms.document_ref USING btree (workspace_id, status, document_type);


--
-- Name: evidence_ref_supersedes_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX evidence_ref_supersedes_uq ON oms.evidence_ref USING btree (supersedes_id) WHERE (supersedes_id IS NOT NULL);


--
-- Name: execution_attempt_one_open_per_assignment_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX execution_attempt_one_open_per_assignment_uq ON oms.execution_attempt USING btree (assignment_id) WHERE ((assignment_id IS NOT NULL) AND (status = ANY (ARRAY['queued'::text, 'running'::text, 'blocked'::text])));


--
-- Name: execution_attempt_retry_of_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX execution_attempt_retry_of_idx ON oms.execution_attempt USING btree (retry_of_attempt_id) WHERE (retry_of_attempt_id IS NOT NULL);


--
-- Name: handoff_one_pending_per_attempt_kind_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX handoff_one_pending_per_attempt_kind_uq ON oms.handoff USING btree (execution_attempt_id, handoff_kind) WHERE ((status = 'pending'::text) AND (execution_attempt_id IS NOT NULL) AND (handoff_kind IS NOT NULL));


--
-- Name: health_service_time_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX health_service_time_idx ON oms.health_observation USING btree (runtime_instance_id, observed_at DESC);


--
-- Name: one_active_assignment_per_work_item_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX one_active_assignment_per_work_item_uq ON oms.assignment USING btree (work_item_id) WHERE (assignment_status = 'active'::text);


--
-- Name: policy_binding_scope_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX policy_binding_scope_idx ON oms.security_policy_binding USING btree (scope_type, scope_id, binding_status);


--
-- Name: price_snapshot_model_valid_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX price_snapshot_model_valid_idx ON oms.price_snapshot USING btree (model_catalog_id, valid_from, valid_until);


--
-- Name: principal_status_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX principal_status_idx ON oms.principal USING btree (status, principal_type);


--
-- Name: project_status_priority_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX project_status_priority_idx ON oms.project USING btree (status, priority);


--
-- Name: review_assignment_open_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX review_assignment_open_uq ON oms.review_assignment USING btree (execution_attempt_id, reviewer_principal_id) WHERE (status = ANY (ARRAY['pending'::text, 'in_progress'::text]));


--
-- Name: review_assignment_reviewer_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX review_assignment_reviewer_idx ON oms.review_assignment USING btree (reviewer_principal_id, status);


--
-- Name: review_assignment_work_item_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX review_assignment_work_item_idx ON oms.review_assignment USING btree (work_item_id);


--
-- Name: runtime_observed_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX runtime_observed_idx ON oms.runtime_instance USING btree (observed_status, observed_at DESC);


--
-- Name: tool_call_attempt_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX tool_call_attempt_idx ON oms.tool_call USING btree (execution_attempt_id, started_at);


--
-- Name: usage_attempt_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX usage_attempt_idx ON oms.usage_summary USING btree (execution_attempt_id);


--
-- Name: usage_summary_supersedes_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX usage_summary_supersedes_uq ON oms.usage_summary USING btree (supersedes_id) WHERE (supersedes_id IS NOT NULL);


--
-- Name: usage_task_class_model_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX usage_task_class_model_idx ON oms.usage_summary USING btree (task_class_id, model_catalog_id, observed_at DESC);


--
-- Name: work_item_project_code_uq; Type: INDEX; Schema: oms; Owner: -
--

CREATE UNIQUE INDEX work_item_project_code_uq ON oms.work_item USING btree (project_id, code) WHERE ((project_id IS NOT NULL) AND (code IS NOT NULL));


--
-- Name: work_item_project_status_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX work_item_project_status_idx ON oms.work_item USING btree (project_id, status);


--
-- Name: work_item_queue_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX work_item_queue_idx ON oms.work_item USING btree (status, priority, created_at) WHERE (status = ANY (ARRAY['ready'::text, 'assigned'::text, 'in_progress'::text, 'blocked'::text, 'in_review'::text]));


--
-- Name: work_item_relation_target_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX work_item_relation_target_idx ON oms.work_item_relation USING btree (target_work_item_id, relation_type);


--
-- Name: work_item_task_class_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX work_item_task_class_idx ON oms.work_item USING btree (task_class_id, status);


--
-- Name: workspace_org_idx; Type: INDEX; Schema: oms; Owner: -
--

CREATE INDEX workspace_org_idx ON oms.workspace USING btree (organization_id);


--
-- Name: agent_deployment agent_deployment_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER agent_deployment_touch_updated_at BEFORE UPDATE ON oms.agent_deployment FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: agent_group_member agent_group_member_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER agent_group_member_touch_updated_at BEFORE UPDATE ON oms.agent_group_member FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: agent_group agent_group_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER agent_group_touch_updated_at BEFORE UPDATE ON oms.agent_group FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: agent_profile agent_profile_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER agent_profile_touch_updated_at BEFORE UPDATE ON oms.agent_profile FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: api_allowed_approval_role api_allowed_approval_role_no_delete; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER api_allowed_approval_role_no_delete BEFORE DELETE ON oms.api_allowed_approval_role FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: api_allowed_approval_role api_allowed_approval_role_no_truncate; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER api_allowed_approval_role_no_truncate BEFORE TRUNCATE ON oms.api_allowed_approval_role FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: api_request api_request_immutable_row; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER api_request_immutable_row BEFORE DELETE OR UPDATE ON oms.api_request FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: api_request api_request_immutable_truncate; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER api_request_immutable_truncate BEFORE TRUNCATE ON oms.api_request FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: approval_decision approval_decision_immutable; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER approval_decision_immutable BEFORE DELETE OR UPDATE ON oms.approval_decision FOR EACH ROW EXECUTE FUNCTION oms.reject_immutable_mutation();


--
-- Name: approval_request approval_request_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER approval_request_touch_updated_at BEFORE UPDATE ON oms.approval_request FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: assignment assignment_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER assignment_touch_updated_at BEFORE UPDATE ON oms.assignment FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: audit_event audit_event_immutable; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER audit_event_immutable BEFORE DELETE OR UPDATE ON oms.audit_event FOR EACH ROW EXECUTE FUNCTION oms.reject_immutable_mutation();


--
-- Name: blocker blocker_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER blocker_touch_updated_at BEFORE UPDATE ON oms.blocker FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: business_unit business_unit_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER business_unit_touch_updated_at BEFORE UPDATE ON oms.business_unit FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: capability capability_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER capability_touch_updated_at BEFORE UPDATE ON oms.capability FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: change_request change_request_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER change_request_touch_updated_at BEFORE UPDATE ON oms.change_request FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: configuration_revision configuration_revision_immutable; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER configuration_revision_immutable BEFORE DELETE OR UPDATE ON oms.configuration_revision FOR EACH ROW EXECUTE FUNCTION oms.reject_immutable_mutation();


--
-- Name: db_login_binding db_login_binding_no_delete; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER db_login_binding_no_delete BEFORE DELETE ON oms.db_login_binding FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: db_login_binding db_login_binding_no_truncate; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER db_login_binding_no_truncate BEFORE TRUNCATE ON oms.db_login_binding FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: db_login_binding db_login_binding_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER db_login_binding_touch_updated_at BEFORE UPDATE ON oms.db_login_binding FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: decision decision_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER decision_touch_updated_at BEFORE UPDATE ON oms.decision FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: document_ref document_ref_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER document_ref_touch_updated_at BEFORE UPDATE ON oms.document_ref FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: environment environment_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER environment_touch_updated_at BEFORE UPDATE ON oms.environment FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: execution_attempt execution_attempt_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER execution_attempt_touch_updated_at BEFORE UPDATE ON oms.execution_attempt FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: integration_binding integration_binding_scope_target; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER integration_binding_scope_target BEFORE INSERT OR UPDATE ON oms.integration_binding FOR EACH ROW EXECUTE FUNCTION oms.validate_binding_scope_target();


--
-- Name: integration_binding integration_binding_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER integration_binding_touch_updated_at BEFORE UPDATE ON oms.integration_binding FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: mcp_server mcp_server_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER mcp_server_touch_updated_at BEFORE UPDATE ON oms.mcp_server FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: model_catalog model_catalog_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER model_catalog_touch_updated_at BEFORE UPDATE ON oms.model_catalog FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: model_route model_route_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER model_route_touch_updated_at BEFORE UPDATE ON oms.model_route FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: organization organization_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER organization_touch_updated_at BEFORE UPDATE ON oms.organization FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: platform platform_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER platform_touch_updated_at BEFORE UPDATE ON oms.platform FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: portfolio portfolio_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER portfolio_touch_updated_at BEFORE UPDATE ON oms.portfolio FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: price_snapshot price_snapshot_no_overlap; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER price_snapshot_no_overlap BEFORE INSERT OR UPDATE ON oms.price_snapshot FOR EACH ROW EXECUTE FUNCTION oms.enforce_nonoverlapping_model_prices();


--
-- Name: principal principal_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER principal_touch_updated_at BEFORE UPDATE ON oms.principal FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: project project_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER project_touch_updated_at BEFORE UPDATE ON oms.project FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: provider provider_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER provider_touch_updated_at BEFORE UPDATE ON oms.provider FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: quality_finding quality_finding_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER quality_finding_touch_updated_at BEFORE UPDATE ON oms.quality_finding FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: review_assignment review_assignment_no_delete; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER review_assignment_no_delete BEFORE DELETE ON oms.review_assignment FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: review_assignment review_assignment_no_truncate; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER review_assignment_no_truncate BEFORE TRUNCATE ON oms.review_assignment FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: review_assignment review_assignment_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER review_assignment_touch_updated_at BEFORE UPDATE ON oms.review_assignment FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: risk risk_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER risk_touch_updated_at BEFORE UPDATE ON oms.risk FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: role_definition role_definition_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER role_definition_touch_updated_at BEFORE UPDATE ON oms.role_definition FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: runtime_instance runtime_instance_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER runtime_instance_touch_updated_at BEFORE UPDATE ON oms.runtime_instance FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: secret_ref secret_ref_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER secret_ref_touch_updated_at BEFORE UPDATE ON oms.secret_ref FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: security_policy_binding security_policy_binding_scope_target; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER security_policy_binding_scope_target BEFORE INSERT OR UPDATE ON oms.security_policy_binding FOR EACH ROW EXECUTE FUNCTION oms.validate_binding_scope_target();


--
-- Name: security_policy security_policy_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER security_policy_touch_updated_at BEFORE UPDATE ON oms.security_policy FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: service_incident service_incident_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER service_incident_touch_updated_at BEFORE UPDATE ON oms.service_incident FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: skill skill_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER skill_touch_updated_at BEFORE UPDATE ON oms.skill FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: task_class task_class_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER task_class_touch_updated_at BEFORE UPDATE ON oms.task_class FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: tool_call tool_call_immutable_row; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER tool_call_immutable_row BEFORE DELETE OR UPDATE ON oms.tool_call FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: tool_call tool_call_immutable_truncate; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER tool_call_immutable_truncate BEFORE TRUNCATE ON oms.tool_call FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();


--
-- Name: tool_definition tool_definition_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER tool_definition_touch_updated_at BEFORE UPDATE ON oms.tool_definition FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: work_item_event work_item_event_immutable; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER work_item_event_immutable BEFORE DELETE OR UPDATE ON oms.work_item_event FOR EACH ROW EXECUTE FUNCTION oms.reject_immutable_mutation();


--
-- Name: work_item work_item_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER work_item_touch_updated_at BEFORE UPDATE ON oms.work_item FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: workspace workspace_touch_updated_at; Type: TRIGGER; Schema: oms; Owner: -
--

CREATE TRIGGER workspace_touch_updated_at BEFORE UPDATE ON oms.workspace FOR EACH ROW EXECUTE FUNCTION oms.touch_updated_at();


--
-- Name: acceptance_criterion acceptance_criterion_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.acceptance_criterion
    ADD CONSTRAINT acceptance_criterion_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: agent_capability agent_capability_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_capability
    ADD CONSTRAINT agent_capability_agent_profile_id_fkey FOREIGN KEY (agent_profile_id) REFERENCES oms.agent_profile(id) ON DELETE RESTRICT;


--
-- Name: agent_capability agent_capability_capability_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_capability
    ADD CONSTRAINT agent_capability_capability_id_fkey FOREIGN KEY (capability_id) REFERENCES oms.capability(id) ON DELETE RESTRICT;


--
-- Name: agent_deployment agent_deployment_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_deployment
    ADD CONSTRAINT agent_deployment_agent_profile_id_fkey FOREIGN KEY (agent_profile_id) REFERENCES oms.agent_profile(id) ON DELETE RESTRICT;


--
-- Name: agent_deployment agent_deployment_runtime_instance_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_deployment
    ADD CONSTRAINT agent_deployment_runtime_instance_id_fkey FOREIGN KEY (runtime_instance_id) REFERENCES oms.runtime_instance(id) ON DELETE RESTRICT;


--
-- Name: agent_group_member agent_group_member_agent_group_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group_member
    ADD CONSTRAINT agent_group_member_agent_group_id_fkey FOREIGN KEY (agent_group_id) REFERENCES oms.agent_group(id) ON DELETE RESTRICT;


--
-- Name: agent_group_member agent_group_member_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group_member
    ADD CONSTRAINT agent_group_member_agent_profile_id_fkey FOREIGN KEY (agent_profile_id) REFERENCES oms.agent_profile(id) ON DELETE RESTRICT;


--
-- Name: agent_group agent_group_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_group
    ADD CONSTRAINT agent_group_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: agent_profile agent_profile_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.agent_profile
    ADD CONSTRAINT agent_profile_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: api_allowed_approval_role api_allowed_approval_role_role_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.api_allowed_approval_role
    ADD CONSTRAINT api_allowed_approval_role_role_fk FOREIGN KEY (role_id) REFERENCES oms.role_definition(id) ON DELETE RESTRICT;


--
-- Name: api_request api_request_principal_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.api_request
    ADD CONSTRAINT api_request_principal_fk FOREIGN KEY (principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: approval_decision approval_decision_approval_request_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_decision
    ADD CONSTRAINT approval_decision_approval_request_id_fkey FOREIGN KEY (approval_request_id) REFERENCES oms.approval_request(id) ON DELETE RESTRICT;


--
-- Name: approval_decision approval_decision_approver_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_decision
    ADD CONSTRAINT approval_decision_approver_id_fkey FOREIGN KEY (approver_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: approval_request approval_request_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_request
    ADD CONSTRAINT approval_request_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: approval_request approval_request_requested_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_request
    ADD CONSTRAINT approval_request_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: approval_request approval_request_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.approval_request
    ADD CONSTRAINT approval_request_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: assignment assignment_agent_deployment_id_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_agent_deployment_id_agent_profile_id_fkey FOREIGN KEY (agent_deployment_id, agent_profile_id) REFERENCES oms.agent_deployment(id, agent_profile_id) ON DELETE RESTRICT;


--
-- Name: assignment assignment_agent_deployment_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_agent_deployment_id_fkey FOREIGN KEY (agent_deployment_id) REFERENCES oms.agent_deployment(id) ON DELETE RESTRICT;


--
-- Name: assignment assignment_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_agent_profile_id_fkey FOREIGN KEY (agent_profile_id) REFERENCES oms.agent_profile(id) ON DELETE RESTRICT;


--
-- Name: assignment assignment_assigned_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: assignment assignment_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.assignment
    ADD CONSTRAINT assignment_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: audit_event audit_event_actor_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.audit_event
    ADD CONSTRAINT audit_event_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: blocker blocker_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.blocker
    ADD CONSTRAINT blocker_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: blocker blocker_owner_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.blocker
    ADD CONSTRAINT blocker_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: blocker blocker_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.blocker
    ADD CONSTRAINT blocker_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: business_case business_case_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_case
    ADD CONSTRAINT business_case_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: business_case business_case_submitted_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_case
    ADD CONSTRAINT business_case_submitted_by_fkey FOREIGN KEY (submitted_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: business_unit business_unit_organization_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.business_unit
    ADD CONSTRAINT business_unit_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES oms.organization(id) ON DELETE RESTRICT;


--
-- Name: change_request change_request_approval_request_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.change_request
    ADD CONSTRAINT change_request_approval_request_id_fkey FOREIGN KEY (approval_request_id) REFERENCES oms.approval_request(id) ON DELETE RESTRICT;


--
-- Name: change_request change_request_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.change_request
    ADD CONSTRAINT change_request_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: change_request change_request_requested_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.change_request
    ADD CONSTRAINT change_request_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: change_request change_request_work_item_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.change_request
    ADD CONSTRAINT change_request_work_item_fk FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: communication_item communication_item_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_item
    ADD CONSTRAINT communication_item_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: communication_item communication_item_sender_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_item
    ADD CONSTRAINT communication_item_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: communication_item communication_item_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_item
    ADD CONSTRAINT communication_item_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: communication_item communication_item_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_item
    ADD CONSTRAINT communication_item_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: communication_recipient communication_recipient_communication_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_recipient
    ADD CONSTRAINT communication_recipient_communication_item_id_fkey FOREIGN KEY (communication_item_id) REFERENCES oms.communication_item(id) ON DELETE RESTRICT;


--
-- Name: communication_recipient communication_recipient_recipient_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.communication_recipient
    ADD CONSTRAINT communication_recipient_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: configuration_revision configuration_revision_approval_decision_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.configuration_revision
    ADD CONSTRAINT configuration_revision_approval_decision_id_fkey FOREIGN KEY (approval_decision_id) REFERENCES oms.approval_decision(id) ON DELETE RESTRICT;


--
-- Name: configuration_revision configuration_revision_changed_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.configuration_revision
    ADD CONSTRAINT configuration_revision_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: criterion_result criterion_result_acceptance_criterion_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.criterion_result
    ADD CONSTRAINT criterion_result_acceptance_criterion_id_fkey FOREIGN KEY (acceptance_criterion_id) REFERENCES oms.acceptance_criterion(id) ON DELETE RESTRICT;


--
-- Name: criterion_result criterion_result_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.criterion_result
    ADD CONSTRAINT criterion_result_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: criterion_result criterion_result_reviewer_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.criterion_result
    ADD CONSTRAINT criterion_result_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: db_login_binding db_login_binding_deployment_profile_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.db_login_binding
    ADD CONSTRAINT db_login_binding_deployment_profile_fk FOREIGN KEY (agent_deployment_id, agent_profile_id) REFERENCES oms.agent_deployment(id, agent_profile_id) ON DELETE RESTRICT;


--
-- Name: db_login_binding db_login_binding_principal_typed_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.db_login_binding
    ADD CONSTRAINT db_login_binding_principal_typed_fk FOREIGN KEY (principal_id, principal_type) REFERENCES oms.principal(id, principal_type) ON DELETE RESTRICT;


--
-- Name: db_login_binding db_login_binding_profile_principal_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.db_login_binding
    ADD CONSTRAINT db_login_binding_profile_principal_fk FOREIGN KEY (agent_profile_id, principal_id) REFERENCES oms.agent_profile(id, principal_id) ON DELETE RESTRICT;


--
-- Name: decision decision_decided_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.decision
    ADD CONSTRAINT decision_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: decision decision_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.decision
    ADD CONSTRAINT decision_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: decision decision_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.decision
    ADD CONSTRAINT decision_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: document_ref document_ref_owner_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_ref
    ADD CONSTRAINT document_ref_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: document_ref document_ref_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_ref
    ADD CONSTRAINT document_ref_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: document_ref document_ref_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_ref
    ADD CONSTRAINT document_ref_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: document_version document_version_document_ref_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_version
    ADD CONSTRAINT document_version_document_ref_id_fkey FOREIGN KEY (document_ref_id) REFERENCES oms.document_ref(id) ON DELETE RESTRICT;


--
-- Name: document_version document_version_supersedes_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.document_version
    ADD CONSTRAINT document_version_supersedes_id_fkey FOREIGN KEY (supersedes_id) REFERENCES oms.document_version(id) ON DELETE RESTRICT;


--
-- Name: evidence_ref evidence_ref_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.evidence_ref
    ADD CONSTRAINT evidence_ref_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: evidence_ref evidence_ref_produced_by_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.evidence_ref
    ADD CONSTRAINT evidence_ref_produced_by_fk FOREIGN KEY (produced_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: evidence_ref evidence_ref_supersedes_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.evidence_ref
    ADD CONSTRAINT evidence_ref_supersedes_fk FOREIGN KEY (supersedes_id) REFERENCES oms.evidence_ref(id) ON DELETE RESTRICT;


--
-- Name: evidence_ref evidence_ref_verified_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.evidence_ref
    ADD CONSTRAINT evidence_ref_verified_by_fkey FOREIGN KEY (verified_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: evidence_ref evidence_ref_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.evidence_ref
    ADD CONSTRAINT evidence_ref_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: execution_attempt execution_attempt_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_agent_profile_id_fkey FOREIGN KEY (agent_profile_id) REFERENCES oms.agent_profile(id) ON DELETE RESTRICT;


--
-- Name: execution_attempt execution_attempt_assignment_agent_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_assignment_agent_fk FOREIGN KEY (assignment_id, agent_profile_id) REFERENCES oms.assignment(id, agent_profile_id) ON DELETE RESTRICT;


--
-- Name: execution_attempt execution_attempt_assignment_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_assignment_id_fkey FOREIGN KEY (assignment_id) REFERENCES oms.assignment(id) ON DELETE RESTRICT;


--
-- Name: execution_attempt execution_attempt_retry_of_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_retry_of_fk FOREIGN KEY (retry_of_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: execution_attempt execution_attempt_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.execution_attempt
    ADD CONSTRAINT execution_attempt_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: handoff handoff_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.handoff
    ADD CONSTRAINT handoff_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: handoff handoff_from_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.handoff
    ADD CONSTRAINT handoff_from_principal_id_fkey FOREIGN KEY (from_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: handoff handoff_to_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.handoff
    ADD CONSTRAINT handoff_to_principal_id_fkey FOREIGN KEY (to_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: handoff handoff_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.handoff
    ADD CONSTRAINT handoff_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: health_observation health_observation_environment_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.health_observation
    ADD CONSTRAINT health_observation_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES oms.environment(id) ON DELETE RESTRICT;


--
-- Name: health_observation health_observation_model_catalog_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.health_observation
    ADD CONSTRAINT health_observation_model_catalog_id_fkey FOREIGN KEY (model_catalog_id) REFERENCES oms.model_catalog(id) ON DELETE RESTRICT;


--
-- Name: health_observation health_observation_provider_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.health_observation
    ADD CONSTRAINT health_observation_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES oms.provider(id) ON DELETE RESTRICT;


--
-- Name: health_observation health_observation_runtime_instance_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.health_observation
    ADD CONSTRAINT health_observation_runtime_instance_id_fkey FOREIGN KEY (runtime_instance_id) REFERENCES oms.runtime_instance(id) ON DELETE RESTRICT;


--
-- Name: integration_binding integration_binding_mcp_server_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.integration_binding
    ADD CONSTRAINT integration_binding_mcp_server_id_fkey FOREIGN KEY (mcp_server_id) REFERENCES oms.mcp_server(id) ON DELETE RESTRICT;


--
-- Name: integration_binding integration_binding_platform_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.integration_binding
    ADD CONSTRAINT integration_binding_platform_id_fkey FOREIGN KEY (platform_id) REFERENCES oms.platform(id) ON DELETE RESTRICT;


--
-- Name: integration_binding integration_binding_secret_ref_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.integration_binding
    ADD CONSTRAINT integration_binding_secret_ref_id_fkey FOREIGN KEY (secret_ref_id) REFERENCES oms.secret_ref(id) ON DELETE RESTRICT;


--
-- Name: mcp_server mcp_server_owner_platform_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.mcp_server
    ADD CONSTRAINT mcp_server_owner_platform_id_fkey FOREIGN KEY (owner_platform_id) REFERENCES oms.platform(id) ON DELETE RESTRICT;


--
-- Name: model_catalog model_catalog_provider_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_catalog
    ADD CONSTRAINT model_catalog_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES oms.provider(id) ON DELETE RESTRICT;


--
-- Name: model_route model_route_forced_model_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route
    ADD CONSTRAINT model_route_forced_model_id_fkey FOREIGN KEY (forced_model_id) REFERENCES oms.model_catalog(id) ON DELETE RESTRICT;


--
-- Name: model_route_member model_route_member_model_catalog_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route_member
    ADD CONSTRAINT model_route_member_model_catalog_id_fkey FOREIGN KEY (model_catalog_id) REFERENCES oms.model_catalog(id) ON DELETE RESTRICT;


--
-- Name: model_route_member model_route_member_model_route_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route_member
    ADD CONSTRAINT model_route_member_model_route_id_fkey FOREIGN KEY (model_route_id) REFERENCES oms.model_route(id) ON DELETE RESTRICT;


--
-- Name: model_route model_route_platform_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.model_route
    ADD CONSTRAINT model_route_platform_id_fkey FOREIGN KEY (platform_id) REFERENCES oms.platform(id) ON DELETE RESTRICT;


--
-- Name: outcome_assessment outcome_assessment_assessor_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.outcome_assessment
    ADD CONSTRAINT outcome_assessment_assessor_id_fkey FOREIGN KEY (assessor_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: outcome_assessment outcome_assessment_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.outcome_assessment
    ADD CONSTRAINT outcome_assessment_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: portfolio portfolio_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.portfolio
    ADD CONSTRAINT portfolio_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: price_snapshot price_snapshot_model_catalog_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.price_snapshot
    ADD CONSTRAINT price_snapshot_model_catalog_id_fkey FOREIGN KEY (model_catalog_id) REFERENCES oms.model_catalog(id) ON DELETE RESTRICT;


--
-- Name: project_baseline project_baseline_approved_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project_baseline
    ADD CONSTRAINT project_baseline_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: project_baseline project_baseline_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project_baseline
    ADD CONSTRAINT project_baseline_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: project project_owner_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_owner_principal_id_fkey FOREIGN KEY (owner_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: project project_portfolio_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_portfolio_id_fkey FOREIGN KEY (portfolio_id) REFERENCES oms.portfolio(id) ON DELETE RESTRICT;


--
-- Name: project project_portfolio_id_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_portfolio_id_workspace_id_fkey FOREIGN KEY (portfolio_id, workspace_id) REFERENCES oms.portfolio(id, workspace_id) ON DELETE RESTRICT;


--
-- Name: project project_sponsor_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_sponsor_principal_id_fkey FOREIGN KEY (sponsor_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: project project_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.project
    ADD CONSTRAINT project_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: quality_finding quality_finding_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.quality_finding
    ADD CONSTRAINT quality_finding_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: quality_finding quality_finding_reviewer_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.quality_finding
    ADD CONSTRAINT quality_finding_reviewer_id_fkey FOREIGN KEY (reviewer_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: quality_finding quality_finding_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.quality_finding
    ADD CONSTRAINT quality_finding_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: review_assignment review_assignment_assigned_by_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.review_assignment
    ADD CONSTRAINT review_assignment_assigned_by_fk FOREIGN KEY (assigned_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: review_assignment review_assignment_attempt_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.review_assignment
    ADD CONSTRAINT review_assignment_attempt_fk FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: review_assignment review_assignment_reviewed_evidence_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.review_assignment
    ADD CONSTRAINT review_assignment_reviewed_evidence_id_fkey FOREIGN KEY (reviewed_evidence_id) REFERENCES oms.evidence_ref(id) ON DELETE RESTRICT;


--
-- Name: review_assignment review_assignment_reviewer_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.review_assignment
    ADD CONSTRAINT review_assignment_reviewer_fk FOREIGN KEY (reviewer_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: review_assignment review_assignment_work_item_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.review_assignment
    ADD CONSTRAINT review_assignment_work_item_fk FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: risk risk_owner_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.risk
    ADD CONSTRAINT risk_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: risk risk_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.risk
    ADD CONSTRAINT risk_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: risk risk_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.risk
    ADD CONSTRAINT risk_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: runtime_instance runtime_instance_environment_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.runtime_instance
    ADD CONSTRAINT runtime_instance_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES oms.environment(id) ON DELETE RESTRICT;


--
-- Name: runtime_instance runtime_instance_platform_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.runtime_instance
    ADD CONSTRAINT runtime_instance_platform_id_fkey FOREIGN KEY (platform_id) REFERENCES oms.platform(id) ON DELETE RESTRICT;


--
-- Name: secret_ref secret_ref_owner_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.secret_ref
    ADD CONSTRAINT secret_ref_owner_principal_id_fkey FOREIGN KEY (owner_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: security_policy_binding security_policy_binding_policy_version_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_binding
    ADD CONSTRAINT security_policy_binding_policy_version_id_fkey FOREIGN KEY (policy_version_id) REFERENCES oms.security_policy_version(id) ON DELETE RESTRICT;


--
-- Name: security_policy_rule security_policy_rule_policy_version_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_rule
    ADD CONSTRAINT security_policy_rule_policy_version_id_fkey FOREIGN KEY (policy_version_id) REFERENCES oms.security_policy_version(id) ON DELETE RESTRICT;


--
-- Name: security_policy_version security_policy_version_approved_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_version
    ADD CONSTRAINT security_policy_version_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: security_policy_version security_policy_version_security_policy_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.security_policy_version
    ADD CONSTRAINT security_policy_version_security_policy_id_fkey FOREIGN KEY (security_policy_id) REFERENCES oms.security_policy(id) ON DELETE RESTRICT;


--
-- Name: service_incident service_incident_environment_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.service_incident
    ADD CONSTRAINT service_incident_environment_id_fkey FOREIGN KEY (environment_id) REFERENCES oms.environment(id) ON DELETE RESTRICT;


--
-- Name: service_incident service_incident_provider_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.service_incident
    ADD CONSTRAINT service_incident_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES oms.provider(id) ON DELETE RESTRICT;


--
-- Name: service_incident service_incident_runtime_instance_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.service_incident
    ADD CONSTRAINT service_incident_runtime_instance_id_fkey FOREIGN KEY (runtime_instance_id) REFERENCES oms.runtime_instance(id) ON DELETE RESTRICT;


--
-- Name: skill_assignment skill_assignment_agent_profile_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_assignment
    ADD CONSTRAINT skill_assignment_agent_profile_id_fkey FOREIGN KEY (agent_profile_id) REFERENCES oms.agent_profile(id) ON DELETE RESTRICT;


--
-- Name: skill_assignment skill_assignment_runtime_instance_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_assignment
    ADD CONSTRAINT skill_assignment_runtime_instance_id_fkey FOREIGN KEY (runtime_instance_id) REFERENCES oms.runtime_instance(id) ON DELETE RESTRICT;


--
-- Name: skill_assignment skill_assignment_skill_version_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_assignment
    ADD CONSTRAINT skill_assignment_skill_version_id_fkey FOREIGN KEY (skill_version_id) REFERENCES oms.skill_version(id) ON DELETE RESTRICT;


--
-- Name: skill_version skill_version_skill_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.skill_version
    ADD CONSTRAINT skill_version_skill_id_fkey FOREIGN KEY (skill_id) REFERENCES oms.skill(id) ON DELETE RESTRICT;


--
-- Name: tool_call tool_call_attempt_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_call
    ADD CONSTRAINT tool_call_attempt_fk FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: tool_call tool_call_definition_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_call
    ADD CONSTRAINT tool_call_definition_fk FOREIGN KEY (tool_definition_id) REFERENCES oms.tool_definition(id) ON DELETE RESTRICT;


--
-- Name: tool_call tool_call_recorded_by_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_call
    ADD CONSTRAINT tool_call_recorded_by_fk FOREIGN KEY (recorded_by_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: tool_definition tool_definition_mcp_server_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.tool_definition
    ADD CONSTRAINT tool_definition_mcp_server_id_fkey FOREIGN KEY (mcp_server_id) REFERENCES oms.mcp_server(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_execution_attempt_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_execution_attempt_id_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_model_catalog_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_model_catalog_id_fkey FOREIGN KEY (model_catalog_id) REFERENCES oms.model_catalog(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_model_route_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_model_route_id_fkey FOREIGN KEY (model_route_id) REFERENCES oms.model_route(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_price_snapshot_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_price_snapshot_id_fkey FOREIGN KEY (price_snapshot_id) REFERENCES oms.price_snapshot(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_provider_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES oms.provider(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_supersedes_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_supersedes_fk FOREIGN KEY (supersedes_id) REFERENCES oms.usage_summary(id) ON DELETE RESTRICT;


--
-- Name: usage_summary usage_summary_task_class_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.usage_summary
    ADD CONSTRAINT usage_summary_task_class_fk FOREIGN KEY (task_class_id) REFERENCES oms.task_class(id) ON DELETE RESTRICT;


--
-- Name: work_item_event work_item_event_actor_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_event
    ADD CONSTRAINT work_item_event_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: work_item_event work_item_event_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_event
    ADD CONSTRAINT work_item_event_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: work_item work_item_owner_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: work_item work_item_project_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_project_id_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT;


--
-- Name: work_item work_item_project_id_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_project_id_workspace_id_fkey FOREIGN KEY (project_id, workspace_id) REFERENCES oms.project(id, workspace_id) ON DELETE RESTRICT;


--
-- Name: work_item_relation work_item_relation_created_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_relation
    ADD CONSTRAINT work_item_relation_created_by_fkey FOREIGN KEY (created_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: work_item_relation work_item_relation_source_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_relation
    ADD CONSTRAINT work_item_relation_source_work_item_id_fkey FOREIGN KEY (source_work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: work_item_relation work_item_relation_target_work_item_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item_relation
    ADD CONSTRAINT work_item_relation_target_work_item_id_fkey FOREIGN KEY (target_work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT;


--
-- Name: work_item work_item_requester_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_requester_id_fkey FOREIGN KEY (requester_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: work_item work_item_task_class_fk; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_task_class_fk FOREIGN KEY (task_class_id) REFERENCES oms.task_class(id) ON DELETE RESTRICT;


--
-- Name: work_item work_item_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.work_item
    ADD CONSTRAINT work_item_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: workspace workspace_business_unit_id_organization_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace
    ADD CONSTRAINT workspace_business_unit_id_organization_id_fkey FOREIGN KEY (business_unit_id, organization_id) REFERENCES oms.business_unit(id, organization_id) ON DELETE RESTRICT;


--
-- Name: workspace_membership workspace_membership_granted_by_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace_membership
    ADD CONSTRAINT workspace_membership_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: workspace_membership workspace_membership_principal_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace_membership
    ADD CONSTRAINT workspace_membership_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT;


--
-- Name: workspace_membership workspace_membership_role_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace_membership
    ADD CONSTRAINT workspace_membership_role_id_fkey FOREIGN KEY (role_id) REFERENCES oms.role_definition(id) ON DELETE RESTRICT;


--
-- Name: workspace_membership workspace_membership_workspace_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace_membership
    ADD CONSTRAINT workspace_membership_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES oms.workspace(id) ON DELETE RESTRICT;


--
-- Name: workspace workspace_organization_id_fkey; Type: FK CONSTRAINT; Schema: oms; Owner: -
--

ALTER TABLE ONLY oms.workspace
    ADD CONSTRAINT workspace_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES oms.organization(id) ON DELETE RESTRICT;


--
-- PostgreSQL database dump complete
--

\unrestrict 65YiZEHJblnAMrnGJnfLfzHf3Dd8vkl9mFItReKiyaBQ3pnbwW8OeI1bDvw73EJ

