-- =============================================================================
-- OMS-008 migration: pipeline control, reviewer assignment, merge authorization,
-- and post-merge result recording on top of the ADR-006 API.
--
-- STATUS: candidate for isolated execution only. NOT authorized for production.
-- NOT EXECUTED: this file was produced without a shell or database session.
--
-- Session prerequisites (set by the runner or the operator BEFORE this file):
--   SET oms.api_owner      = '<owner role>';   -- NOLOGIN, not superuser, owns schema oms
--   SET oms.control_group  = '<existing group role for create/assign>';
--   SET oms.merge_group    = '<existing group role for verify/record_merge_result>';
-- No new group roles are created here (ADR-006 platform group rule).
-- No passwords, no pg_hba, no network, no role membership changes.
--
-- Contents:
--   1. preflight assertions (abort on any mismatch, nothing changed)
--   2. api_request operation CHECK extended (+5 operations)
--   3. oms_private.idempotency_begin whitelist extended (body otherwise identical)
--   4. new table oms.api_allowed_control_role  (operation-scoped control authority)
--   5. new tables oms.merge_authorization, oms.merge_result (append-only)
--   6. new private helpers oms_private.assert_control_actor / assert_admitted_agent
--   7. new public functions create_pipeline_task, assign_reviewer,
--      verify_merge_authorization, record_merge_result
--   8. ownership, REVOKE PUBLIC, exact GRANTs, post-checks
-- Existing functions/tables/columns are NOT dropped, altered, or re-granted,
-- except the two explicit changes in (2) and (3).
-- =============================================================================

BEGIN;
SET LOCAL search_path TO pg_catalog, pg_temp;

-- -----------------------------------------------------------------------------
-- 1. Preflight
-- -----------------------------------------------------------------------------
DO $preflight$
DECLARE
  v_owner text := current_setting('oms.api_owner', true);
  v_tab   text := current_setting('oms.table_owner', true);
  v_ctl   text := current_setting('oms.control_group', true);
  v_mrg   text := current_setting('oms.merge_group', true);
  v_def   text;
  v_function record;
  v_actual_md5 text;
  v_expected_default constant text := $baseline$'00000000-0000-0000-0000-000000000001'::uuid$baseline$;
BEGIN
  IF coalesce(v_owner, '') = '' OR coalesce(v_ctl, '') = '' OR coalesce(v_mrg, '') = '' THEN
    RAISE EXCEPTION 'OMS-008 preflight: oms.api_owner, oms.control_group and oms.merge_group must be set';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_owner AND NOT rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION 'OMS-008 preflight: owner role must exist, be NOLOGIN and not superuser';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_ctl) OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_mrg) THEN
    RAISE EXCEPTION 'OMS-008 preflight: group roles must already exist; OMS-008 does not create groups';
  END IF;
  -- Captured catalog (baseline_acl_resume04.json): API definers are owned by sam_oms_api;
  -- tables, schemas and oms_private helpers are owned by sam_oms_owner. Two owners, not one.
  IF coalesce(v_tab, '') = '' OR v_tab = v_owner THEN
    RAISE EXCEPTION 'OMS-008 preflight: oms.table_owner must be set and must differ from oms.api_owner';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_tab AND NOT rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION 'OMS-008 preflight: table owner must be NOLOGIN and not superuser';
  END IF;
  IF (SELECT tableowner FROM pg_tables WHERE schemaname = 'oms' AND tablename = 'api_request') IS DISTINCT FROM v_tab THEN
    RAISE EXCEPTION 'OMS-008 preflight: oms.api_request owner must equal oms.table_owner';
  END IF;
  IF (SELECT pg_get_userbyid(proowner) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'oms' AND p.proname = 'attach_evidence') IS DISTINCT FROM v_owner THEN
    RAISE EXCEPTION 'OMS-008 preflight: oms.attach_evidence is not owned by oms.api_owner (captured catalog expects sam_oms_api)';
  END IF;
  IF (SELECT pg_get_userbyid(proowner) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'oms_private' AND p.proname = 'resolve_actor') IS DISTINCT FROM v_tab THEN
    RAISE EXCEPTION 'OMS-008 preflight: oms_private helpers must be owned by oms.table_owner';
  END IF;
  -- Control group must not be an executor/reviewer group nor the human approver group.
  IF has_function_privilege(v_ctl, 'oms.attach_evidence(text,uuid,text,text,text,text,text,text,text,uuid)', 'EXECUTE')
     OR has_function_privilege(v_ctl, 'oms.record_review_result(text,uuid,uuid,text,jsonb,text,jsonb,text)', 'EXECUTE')
     OR has_function_privilege(v_ctl, 'oms.register_attempt(text,uuid,uuid,text,text,text,text,timestamp with time zone,uuid)', 'EXECUTE')
     OR v_ctl = 'sam_human_approver' OR v_mrg = 'sam_human_approver' THEN
    RAISE EXCEPTION 'OMS-008 preflight: control or merge group is an executor/reviewer/human group; decision required';
  END IF;
  IF to_regclass('oms.api_allowed_control_role') IS NOT NULL
     OR to_regclass('oms.merge_authorization') IS NOT NULL
     OR to_regclass('oms.merge_result') IS NOT NULL THEN
    RAISE EXCEPTION 'OMS-008 preflight: OMS-008 objects already exist';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'oms' AND p.proname IN ('create_pipeline_task','assign_reviewer','verify_merge_authorization','record_merge_result')) THEN
    RAISE EXCEPTION 'OMS-008 preflight: target function names already exist';
  END IF;
  SELECT md5(pg_get_constraintdef(c.oid)) INTO v_actual_md5
    FROM pg_constraint c
   WHERE c.conname = 'api_request_operation_check' AND c.conrelid = 'oms.api_request'::regclass;
  IF v_actual_md5 IS DISTINCT FROM '5d5a888f244b6c8783780d132a77b858' THEN
    RAISE EXCEPTION 'OMS-008 preflight: api_request_operation_check does not match baseline';
  END IF;
  SELECT md5(pg_get_constraintdef(c.oid)) INTO v_actual_md5
    FROM pg_constraint c
   WHERE c.conname = 'db_login_binding_role_check' AND c.conrelid = 'oms.db_login_binding'::regclass;
  IF v_actual_md5 IS DISTINCT FROM 'f85f502b1345ebaa7361b47778111705' THEN
    RAISE EXCEPTION 'OMS-008 preflight: db_login_binding_role_check does not match baseline';
  END IF;
  -- Freeze hashes using the same search_path as the migration session.
  FOR v_function IN
    SELECT * FROM (VALUES
      ('oms_private.idempotency_begin(uuid,text,text,text)', '1776c2b9f779d1cd1a33bf4a6d52656b'),
      ('oms_private.assert_assigned_reviewer(timestamptz,oms.db_login_binding,uuid,boolean)', '2a694aa3e1cb6f82a70797bbb5070e08'),
      ('oms.get_task_status(uuid)', '1153f316196a43dbc48299d1a21a0b10')
    ) AS baseline(signature, expected_md5)
  LOOP
    SELECT md5(pg_get_functiondef(to_regprocedure(v_function.signature)::oid))
      INTO v_actual_md5;
    IF v_actual_md5 IS DISTINCT FROM v_function.expected_md5 THEN
      RAISE EXCEPTION 'OMS-008 preflight: function % body changed (expected %, got %)',
        v_function.signature, v_function.expected_md5, coalesce(v_actual_md5, '<missing>');
    END IF;
  END LOOP;
  SELECT column_default INTO v_def
    FROM information_schema.columns
   WHERE table_schema = 'oms' AND table_name = 'work_item' AND column_name = 'task_class_id';
  IF v_def IS DISTINCT FROM v_expected_default THEN
    RAISE EXCEPTION 'OMS-008 preflight: work_item.task_class_id default changed';
  END IF;
  IF NOT has_function_privilege(v_owner, 'oms_private.idempotency_begin(uuid,text,text,text)', 'EXECUTE')
     OR NOT has_function_privilege(v_owner, 'oms_private.resolve_actor(timestamp with time zone,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'OMS-008 preflight: api owner lacks EXECUTE on ADR-006 helpers it must call';
  END IF;
  IF to_regprocedure('oms_private.resolve_actor(timestamptz,text,text)') IS NULL
     OR to_regprocedure('oms_private.payload_hash(text,jsonb)') IS NULL
     OR to_regprocedure('oms_private.append_audit(timestamptz,uuid,text,text,uuid,text,text,uuid,text,jsonb)') IS NULL
     OR to_regprocedure('oms_private.append_work_item_event(timestamptz,uuid,text,uuid,text,text,text,text,text,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'OMS-008 preflight: required ADR-006 helpers are missing';
  END IF;
  -- Finding 1: every helper the new operations call must exist with the exact baseline signature.
  IF to_regprocedure('oms_private.idempotency_commit(timestamptz,uuid,text,text,text,jsonb)') IS NULL
     OR to_regprocedure('oms_private.check_text(text,text,integer,integer)') IS NULL
     OR to_regprocedure('oms_private.assert_redacted_json(text,jsonb,integer,text)') IS NULL
     OR to_regprocedure('oms_private.reject_mutation()') IS NULL
     OR to_regprocedure('oms_private.assert_assigned_reviewer(timestamptz,oms.db_login_binding,uuid,boolean)') IS NULL
     OR to_regprocedure('oms.touch_updated_at()') IS NULL THEN
    RAISE EXCEPTION 'OMS-008 preflight: baseline helper signature mismatch';
  END IF;
  -- Finding 2: owner and groups must be separated; nothing is guessed.
  IF v_ctl = v_mrg OR v_ctl IN (v_owner, v_tab) OR v_mrg IN (v_owner, v_tab) THEN
    RAISE EXCEPTION 'OMS-008 preflight: api owner, table owner, control group and merge group must be distinct roles';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
              WHERE u.rolname IN (v_owner, v_tab) AND g.rolname IN (v_ctl, v_mrg)) THEN
    RAISE EXCEPTION 'OMS-008 preflight: owner roles must not be members of control or merge group';
  END IF;
  IF (SELECT count(*) FROM pg_namespace WHERE nspname IN ('oms','oms_private') AND pg_get_userbyid(nspowner) = v_tab) <> 2 THEN
    RAISE EXCEPTION 'OMS-008 preflight: table owner must own schemas oms and oms_private';
  END IF;
  -- Finding 2: fail closed on every table privilege the new definers need (captured catalog review).
  -- Missing writes (work_item, acceptance_criterion, assignment, review_assignment INSERT) are a permission
  -- decision for the operator; this migration does not grant them.
  SELECT string_agg(req.t || ':' || req.p, ', ' ORDER BY req.t, req.p) INTO v_def
    FROM (VALUES
      ('oms.work_item','SELECT'),('oms.work_item','INSERT'),
      ('oms.acceptance_criterion','SELECT'),('oms.acceptance_criterion','INSERT'),
      ('oms.assignment','SELECT'),('oms.assignment','INSERT'),
      ('oms.review_assignment','SELECT'),('oms.review_assignment','INSERT'),
      ('oms.agent_profile','SELECT'),('oms.agent_deployment','SELECT'),('oms.principal','SELECT'),
      ('oms.db_login_binding','SELECT'),('oms.workspace_membership','SELECT'),('oms.role_definition','SELECT'),
      ('oms.workspace','SELECT'),('oms.project','SELECT'),('oms.task_class','SELECT'),
      ('oms.agent_group','SELECT'),('oms.agent_group_member','SELECT'),
      ('oms.criterion_result','SELECT'),('oms.quality_finding','SELECT'),
      ('oms.approval_request','SELECT'),('oms.approval_decision','SELECT'),
      ('oms.evidence_ref','SELECT'),('oms.evidence_ref','INSERT'),('oms.execution_attempt','SELECT'),('oms.api_request','INSERT'),
      ('oms.blocker','SELECT'),('oms.blocker','INSERT')
    ) AS req(t, p)
   WHERE NOT has_table_privilege(v_owner, req.t, req.p);
  IF v_def IS NOT NULL THEN
    RAISE EXCEPTION 'OMS-008 preflight: api owner lacks table privileges [%]; apply reviewed bootstrap_008_proposed_grants.sql first', v_def;
  END IF;
  -- Row locks (SELECT ... FOR UPDATE) on work_item and execution_attempt need UPDATE on at least one column.
  IF NOT has_any_column_privilege(v_owner, 'oms.work_item', 'UPDATE')
     OR NOT has_any_column_privilege(v_owner, 'oms.execution_attempt', 'UPDATE') THEN
    RAISE EXCEPTION 'OMS-008 preflight: api owner cannot row-lock work_item/execution_attempt (UPDATE on some column required)';
  END IF;
  -- Blocker resolution requires column-scoped UPDATE on the existing oms.blocker table.
  IF NOT has_column_privilege(v_owner, 'oms.blocker', 'status', 'UPDATE')
     OR NOT has_column_privilege(v_owner, 'oms.blocker', 'resolved_at', 'UPDATE')
     OR NOT has_column_privilege(v_owner, 'oms.blocker', 'resolution', 'UPDATE') THEN
    RAISE EXCEPTION 'OMS-008 preflight: api owner lacks UPDATE(status,resolved_at,resolution) on oms.blocker';
  END IF;
END
$preflight$;

-- -----------------------------------------------------------------------------
-- 2. api_request operation CHECK (append five operations)
-- -----------------------------------------------------------------------------
ALTER TABLE oms.api_request DROP CONSTRAINT api_request_operation_check;
ALTER TABLE oms.api_request ADD CONSTRAINT api_request_operation_check CHECK (operation = ANY (ARRAY[
  'register_attempt'::text, 'record_tool_call'::text, 'record_model_usage'::text, 'attach_evidence'::text,
  'record_review_result'::text, 'request_handoff'::text, 'record_human_decision'::text,
  'create_pipeline_task'::text, 'assign_reviewer'::text, 'verify_merge_authorization'::text, 'record_merge_result'::text, 'reconcile_merge_result'::text]));

-- -----------------------------------------------------------------------------
-- 3. idempotency_begin whitelist (same body as baseline, extended list only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION oms_private.idempotency_begin(p_principal_id uuid, p_operation text, p_key text, p_payload_hash text, OUT o_replay boolean, OUT o_saved_result jsonb) RETURNS record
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
  IF p_operation NOT IN ('register_attempt', 'record_tool_call', 'record_model_usage', 'attach_evidence', 'record_review_result', 'request_handoff', 'record_human_decision',
                         'create_pipeline_task', 'assign_reviewer', 'verify_merge_authorization', 'record_merge_result', 'reconcile_merge_result') THEN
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

-- -----------------------------------------------------------------------------
-- 4. Control authority registry (operation-scoped, append-only except revocation)
-- -----------------------------------------------------------------------------
CREATE TABLE oms.api_allowed_control_role (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    role_id uuid NOT NULL,
    operation text NOT NULL,
    evidence_ref text NOT NULL,
    registered_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    registered_by name DEFAULT SESSION_USER NOT NULL,
    revoked_at timestamp with time zone,
    -- Wildcards prohibited: every authority must be scoped to a specific project
    agent_deployment_id uuid,
    project_id uuid NOT NULL,
    CONSTRAINT api_allowed_control_role_pkey PRIMARY KEY (id),
    CONSTRAINT api_allowed_control_role_deployment_fkey FOREIGN KEY (agent_deployment_id) REFERENCES oms.agent_deployment(id) ON DELETE RESTRICT,
    CONSTRAINT api_allowed_control_role_project_fkey FOREIGN KEY (project_id) REFERENCES oms.project(id) ON DELETE RESTRICT,
    CONSTRAINT api_allowed_control_role_role_fkey FOREIGN KEY (role_id) REFERENCES oms.role_definition(id) ON DELETE RESTRICT,
    CONSTRAINT api_allowed_control_role_operation_check CHECK (operation = ANY (ARRAY['create_pipeline_task'::text, 'assign_reviewer'::text, 'verify_merge_authorization'::text, 'record_merge_result'::text])),
    CONSTRAINT api_allowed_control_role_evidence_check CHECK (btrim(evidence_ref) <> '' AND char_length(evidence_ref) <= 500),
    CONSTRAINT api_allowed_control_role_revoked_check CHECK (revoked_at IS NULL OR revoked_at >= registered_at)
);

CREATE UNIQUE INDEX api_allowed_control_role_active_uq ON oms.api_allowed_control_role (role_id, operation, project_id) WHERE revoked_at IS NULL;

CREATE FUNCTION oms_private.guard_control_role_update() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR NEW.role_id IS DISTINCT FROM OLD.role_id OR NEW.operation IS DISTINCT FROM OLD.operation
     OR NEW.evidence_ref IS DISTINCT FROM OLD.evidence_ref OR NEW.registered_at IS DISTINCT FROM OLD.registered_at
     OR NEW.agent_deployment_id IS DISTINCT FROM OLD.agent_deployment_id OR NEW.project_id IS DISTINCT FROM OLD.project_id THEN
    RAISE EXCEPTION 'control role registration is append-only except one-time revocation' USING ERRCODE = 'SAM02';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER api_allowed_control_role_guard_update BEFORE UPDATE ON oms.api_allowed_control_role
  FOR EACH ROW EXECUTE FUNCTION oms_private.guard_control_role_update();
CREATE TRIGGER api_allowed_control_role_no_delete BEFORE DELETE ON oms.api_allowed_control_role
  FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();
CREATE TRIGGER api_allowed_control_role_no_truncate BEFORE TRUNCATE ON oms.api_allowed_control_role
  FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();

-- -----------------------------------------------------------------------------
-- 5. Merge authorization (issued by verify) and merge result (recorded by bot)
-- -----------------------------------------------------------------------------
CREATE TABLE oms.merge_authorization (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    execution_attempt_id uuid NOT NULL,
    review_assignment_id uuid NOT NULL,
    approval_decision_id uuid NOT NULL,
    manifest_evidence_id uuid NOT NULL,
    repo text NOT NULL,
    pr_number integer NOT NULL,
    base_branch text NOT NULL,
    head_sha text NOT NULL,
    manifest_hash text NOT NULL,
    verified_by_principal_id uuid NOT NULL,
    verified_db_role name DEFAULT SESSION_USER NOT NULL,
    verified_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    -- completed_at tracks whether this authorization is still live.
    -- NULL = authorization is active or dispatched (merge in progress).
    -- NOT NULL = terminal state reached (result recorded in merge_result).
    -- The partial UNIQUE index on (lower(repo), pr_number) WHERE completed_at IS NULL
    -- prevents two concurrent authorizations for the same PR.
    -- We use this column instead of a status column because the terminal state
    -- semantics are tracked in merge_result, not here.
    completed_at timestamp with time zone DEFAULT NULL,
    CONSTRAINT merge_authorization_pkey PRIMARY KEY (id),
    CONSTRAINT merge_authorization_work_item_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT,
    CONSTRAINT merge_authorization_attempt_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT,
    CONSTRAINT merge_authorization_review_fkey FOREIGN KEY (review_assignment_id) REFERENCES oms.review_assignment(id) ON DELETE RESTRICT,
    CONSTRAINT merge_authorization_decision_fkey FOREIGN KEY (approval_decision_id) REFERENCES oms.approval_decision(id) ON DELETE RESTRICT,
    CONSTRAINT merge_authorization_manifest_fkey FOREIGN KEY (manifest_evidence_id) REFERENCES oms.evidence_ref(id) ON DELETE RESTRICT,
    CONSTRAINT merge_authorization_actor_fkey FOREIGN KEY (verified_by_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT,
    CONSTRAINT merge_authorization_repo_check CHECK (repo ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
    CONSTRAINT merge_authorization_pr_check CHECK (pr_number > 0),
    CONSTRAINT merge_authorization_base_check CHECK (base_branch ~ '^[A-Za-z0-9._/-]{1,255}$'),
    CONSTRAINT merge_authorization_head_check CHECK (head_sha ~ '^[0-9a-f]{40}$'),
    CONSTRAINT merge_authorization_hash_check CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT merge_authorization_ttl_check CHECK (expires_at > verified_at AND expires_at <= verified_at + interval '15 minutes')
);

CREATE INDEX merge_authorization_work_item_idx ON oms.merge_authorization (work_item_id, verified_at DESC);
-- Prevents concurrent live merge authorizations for the same PR, regardless of repo casing.
CREATE UNIQUE INDEX IF NOT EXISTS uq_merge_auth_live
  ON oms.merge_authorization (lower(repo), pr_number)
  WHERE completed_at IS NULL;

-- Preserve authorization immutability while allowing its single terminal timestamp transition.
CREATE FUNCTION oms_private.guard_merge_authorization_update() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'SAM16: merge authorization is already completed; re-termination is forbidden'
      USING ERRCODE='SAM16';
  END IF;
  IF NEW.completed_at IS NULL THEN
    RAISE EXCEPTION 'SAM16: merge authorization cannot be resurrected by clearing completed_at'
      USING ERRCODE='SAM16';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.work_item_id IS DISTINCT FROM OLD.work_item_id
     OR NEW.execution_attempt_id IS DISTINCT FROM OLD.execution_attempt_id
     OR NEW.review_assignment_id IS DISTINCT FROM OLD.review_assignment_id
     OR NEW.approval_decision_id IS DISTINCT FROM OLD.approval_decision_id
     OR NEW.manifest_evidence_id IS DISTINCT FROM OLD.manifest_evidence_id
     OR NEW.repo IS DISTINCT FROM OLD.repo
     OR NEW.pr_number IS DISTINCT FROM OLD.pr_number
     OR NEW.base_branch IS DISTINCT FROM OLD.base_branch
     OR NEW.head_sha IS DISTINCT FROM OLD.head_sha
     OR NEW.manifest_hash IS DISTINCT FROM OLD.manifest_hash
     OR NEW.verified_by_principal_id IS DISTINCT FROM OLD.verified_by_principal_id
     OR NEW.verified_db_role IS DISTINCT FROM OLD.verified_db_role
     OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'SAM16: immutable columns modified on merge_authorization'
      USING ERRCODE='SAM16';
  END IF;
  RETURN NEW;
END
$$;

CREATE TABLE oms.merge_result (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    merge_authorization_id uuid NOT NULL,
    work_item_id uuid NOT NULL,
    execution_attempt_id uuid NOT NULL,
    repo text NOT NULL,
    pr_number integer NOT NULL,
    outcome text NOT NULL,
    merge_sha text,
    reconciles_merge_result_id uuid,
    result_evidence_id uuid NOT NULL,
    recorded_by_principal_id uuid NOT NULL,
    recorded_db_role name DEFAULT SESSION_USER NOT NULL,
    observed_at timestamp with time zone NOT NULL,
    recorded_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    reconciled_at timestamp with time zone,
    reconciled_by uuid,
    reconciliation_evidence text,
    CONSTRAINT merge_result_pkey PRIMARY KEY (id),
    CONSTRAINT merge_result_authorization_fkey FOREIGN KEY (merge_authorization_id) REFERENCES oms.merge_authorization(id) ON DELETE RESTRICT,
    CONSTRAINT merge_result_work_item_fkey FOREIGN KEY (work_item_id) REFERENCES oms.work_item(id) ON DELETE RESTRICT,
    CONSTRAINT merge_result_attempt_fkey FOREIGN KEY (execution_attempt_id) REFERENCES oms.execution_attempt(id) ON DELETE RESTRICT,
    CONSTRAINT merge_result_reconciles_fkey FOREIGN KEY (reconciles_merge_result_id) REFERENCES oms.merge_result(id) ON DELETE RESTRICT,
    CONSTRAINT merge_result_evidence_fkey FOREIGN KEY (result_evidence_id) REFERENCES oms.evidence_ref(id) ON DELETE RESTRICT,
    CONSTRAINT merge_result_actor_fkey FOREIGN KEY (recorded_by_principal_id) REFERENCES oms.principal(id) ON DELETE RESTRICT,
    CONSTRAINT merge_result_outcome_check CHECK (outcome IN ('dispatched','merged','not_merged','ambiguous','reconciled_merged','reconciled_not_merged')),
    CONSTRAINT merge_result_sha_format_check CHECK (merge_sha IS NULL OR merge_sha ~ '^[0-9a-f]{40}$'),
    CONSTRAINT merge_result_sha_by_outcome_check CHECK ((outcome = ANY (ARRAY['merged'::text, 'reconciled_merged'::text])) = (merge_sha IS NOT NULL)),
    CONSTRAINT merge_result_reconciliation_check CHECK ((outcome IN ('reconciled_merged','reconciled_not_merged')) = (reconciles_merge_result_id IS NOT NULL)),
    CONSTRAINT merge_result_reconciliation_audit_check CHECK ((outcome IN ('reconciled_merged','reconciled_not_merged')) = (reconciled_at IS NOT NULL AND reconciled_by IS NOT NULL AND reconciliation_evidence IS NOT NULL)),
    CONSTRAINT merge_result_not_self_check CHECK (reconciles_merge_result_id IS NULL OR reconciles_merge_result_id <> id)
);

-- At most one merge per repository pull request, regardless of authorization.
CREATE UNIQUE INDEX merge_result_one_merge_per_pr_uq ON oms.merge_result (lower(repo), pr_number)
  WHERE outcome IN ('merged', 'reconciled_merged');
-- Finding 9: exactly one dispatch per authorization (persisted BEFORE the external GitHub call).
CREATE UNIQUE INDEX merge_result_one_dispatch_per_authorization_uq ON oms.merge_result (merge_authorization_id)
  WHERE outcome = 'dispatched';
-- At most one primary (non-dispatch, non-reconciliation) result per authorization.
CREATE UNIQUE INDEX merge_result_one_primary_per_authorization_uq ON oms.merge_result (merge_authorization_id)
  WHERE outcome NOT IN ('reconciled_merged','reconciled_not_merged') AND outcome <> 'dispatched';
-- At most one reconciliation per ambiguous result.
CREATE UNIQUE INDEX merge_result_one_reconciliation_uq ON oms.merge_result (reconciles_merge_result_id)
  WHERE reconciles_merge_result_id IS NOT NULL;

-- Enforce append-only transitions. 'dispatched' is retained as the pre-GitHub claim state.
CREATE FUNCTION oms_private.validate_merge_result_transition() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_prior_outcome text;
  v_prior_id uuid;
BEGIN
  SELECT mr.outcome,mr.id INTO v_prior_outcome,v_prior_id FROM oms.merge_result mr
   WHERE mr.merge_authorization_id=NEW.merge_authorization_id AND mr.id<>NEW.id
   ORDER BY mr.recorded_at DESC,mr.id DESC LIMIT 1;
  IF v_prior_outcome IS NULL THEN
    IF NEW.outcome <> 'dispatched' THEN
      RAISE EXCEPTION 'SAM16: invalid first merge result %',NEW.outcome USING ERRCODE='SAM16';
    END IF;
    RETURN NEW;
  END IF;
  IF v_prior_outcome IN ('merged','not_merged','reconciled_merged','reconciled_not_merged') THEN
    RAISE EXCEPTION 'SAM16: cannot append result after terminal outcome % for authorization %',v_prior_outcome,NEW.merge_authorization_id USING ERRCODE='SAM16';
  END IF;
  IF v_prior_outcome='dispatched' AND NEW.outcome IN ('merged','not_merged','ambiguous') THEN RETURN NEW; END IF;
  IF v_prior_outcome IN ('ambiguous','dispatched') AND NEW.outcome='reconciled_merged'
     AND NEW.reconciles_merge_result_id=v_prior_id THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'SAM16: invalid transition from % to %',v_prior_outcome,NEW.outcome USING ERRCODE='SAM16';
END
$$;
CREATE TRIGGER trg_validate_merge_result_transition BEFORE INSERT ON oms.merge_result
  FOR EACH ROW EXECUTE FUNCTION oms_private.validate_merge_result_transition();

ALTER TABLE oms.blocker DROP CONSTRAINT IF EXISTS blocker_blocker_type_check;
ALTER TABLE oms.blocker ADD CONSTRAINT blocker_blocker_type_check
  CHECK (blocker_type IN ('approval','dependency','quota','technical','access','information','other','merge_ambiguous'));

CREATE TRIGGER merge_authorization_immutable_row BEFORE UPDATE ON oms.merge_authorization
  FOR EACH ROW EXECUTE FUNCTION oms_private.guard_merge_authorization_update();
CREATE TRIGGER merge_authorization_immutable_delete BEFORE DELETE ON oms.merge_authorization
  FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();
CREATE TRIGGER merge_authorization_immutable_truncate BEFORE TRUNCATE ON oms.merge_authorization
  FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();
CREATE TRIGGER merge_result_immutable_row BEFORE DELETE OR UPDATE ON oms.merge_result
  FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();
CREATE TRIGGER merge_result_immutable_truncate BEFORE TRUNCATE ON oms.merge_result
  FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();

-- -----------------------------------------------------------------------------
-- 5b. Finding 5: persist the concrete reviewer deployment chosen by assign_reviewer (new table, no baseline change).
CREATE TABLE oms.review_assignment_deployment (
    review_assignment_id uuid NOT NULL,
    agent_deployment_id uuid NOT NULL,
    reviewer_principal_id uuid NOT NULL,
    assigned_at timestamp with time zone NOT NULL,
    CONSTRAINT review_assignment_deployment_pkey PRIMARY KEY (review_assignment_id),
    CONSTRAINT review_assignment_deployment_review_fkey FOREIGN KEY (review_assignment_id) REFERENCES oms.review_assignment(id) ON DELETE RESTRICT,
    CONSTRAINT review_assignment_deployment_deployment_fkey FOREIGN KEY (agent_deployment_id) REFERENCES oms.agent_deployment(id) ON DELETE RESTRICT
);
CREATE TRIGGER review_assignment_deployment_immutable_row BEFORE DELETE OR UPDATE ON oms.review_assignment_deployment
  FOR EACH ROW EXECUTE FUNCTION oms_private.reject_mutation();
CREATE TRIGGER review_assignment_deployment_immutable_truncate BEFORE TRUNCATE ON oms.review_assignment_deployment
  FOR EACH STATEMENT EXECUTE FUNCTION oms_private.reject_mutation();

-- 5c. Finding 5: a pinned criteria version cannot be silently replaced at review completion.
-- record_review_result (baseline, unchanged) writes max(criteria_version); if criteria changed after assignment
-- the completion is rejected instead of being overwritten.
CREATE FUNCTION oms_private.guard_pinned_criteria_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- Legacy assignments have no OMS-008 deployment marker and remain mutable for compatibility.
  IF EXISTS (SELECT 1 FROM oms.review_assignment_deployment d WHERE d.review_assignment_id = OLD.id)
     AND OLD.criteria_version IS NOT NULL AND NEW.criteria_version IS DISTINCT FROM OLD.criteria_version THEN
    RAISE EXCEPTION 'review criteria version is pinned at assignment; stale criteria rejected' USING ERRCODE = 'SAM02';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER review_assignment_pinned_criteria_version BEFORE UPDATE OF criteria_version ON oms.review_assignment
  FOR EACH ROW EXECUTE FUNCTION oms_private.guard_pinned_criteria_version();

-- 5d. Finding 5 PATCH (flagged for architectural review before production): oms_private.assert_assigned_reviewer
-- is shared by record_review_result and the reviewer branch of attach_evidence. Body is identical to the baseline
-- except the final deployment-identity check. Owner and ACL are preserved by CREATE OR REPLACE. Assignments created
-- by the baseline path (no review_assignment_deployment row) behave exactly as before.
-- NOT patched here (pending decision): oms.get_task_status, whose reviewer visibility is principal-scoped only.
CREATE OR REPLACE FUNCTION oms_private.assert_assigned_reviewer(p_now timestamp with time zone, p_actor oms.db_login_binding, p_review_assignment_id uuid, p_lock boolean DEFAULT false) RETURNS oms.review_assignment
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v oms.review_assignment;
  v_expected_deployment uuid;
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
  -- OMS-008 patch: when assign_reviewer persisted a concrete deployment, only that deployment may act.
  SELECT d.agent_deployment_id INTO v_expected_deployment
    FROM oms.review_assignment_deployment d
   WHERE d.review_assignment_id = v.id;
  IF FOUND AND v_expected_deployment IS DISTINCT FROM p_actor.agent_deployment_id THEN
    RAISE EXCEPTION 'SAM05: reviewer deployment mismatch (expected %, got %)',
      v_expected_deployment, p_actor.agent_deployment_id USING ERRCODE = 'SAM05';
  END IF;
  RETURN v;
END
$$;

-- 5e. Finding 5 PATCH (flagged for architectural review): oms.get_task_status reviewer visibility honours the
-- persisted reviewer deployment. Body identical to baseline except the two marked NOT EXISTS clauses.
-- Owner (sam_oms_api), SECURITY DEFINER and ACL are preserved by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION oms.get_task_status(p_work_item_id uuid) RETURNS jsonb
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
 AND e.agent_profile_id<>a.agent_profile_id AND ap.principal_id IS DISTINCT FROM a.principal_id
 AND NOT EXISTS(SELECT 1 FROM oms.review_assignment_deployment rd WHERE rd.review_assignment_id=ra.id
   AND rd.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id))));  -- OMS-008 patch
 IF NOT FOUND THEN RAISE EXCEPTION 'task not available' USING ERRCODE='SAM02';END IF;
 WITH allowed_attempts AS (
  SELECT e.*, s.agent_deployment_id AS deployment_id
    FROM oms.execution_attempt e
    LEFT JOIN oms.assignment s ON s.id=e.assignment_id
   WHERE e.work_item_id=w.id AND (
   (a.can_execute AND e.agent_profile_id=a.agent_profile_id AND EXISTS(
    SELECT 1 FROM oms.assignment s WHERE s.id=e.assignment_id AND s.agent_profile_id=a.agent_profile_id
    AND (s.agent_deployment_id IS NULL OR s.agent_deployment_id=a.agent_deployment_id)))
   OR (a.can_review AND e.agent_profile_id<>a.agent_profile_id AND EXISTS(
    SELECT 1 FROM oms.review_assignment ra JOIN oms.agent_profile ap ON ap.id=e.agent_profile_id
    WHERE ra.execution_attempt_id=e.id AND ra.work_item_id=e.work_item_id AND ra.reviewer_principal_id=a.principal_id
    AND ra.status IN ('pending','in_progress') AND ra.assigned_at<=n AND (ra.due_at IS NULL OR ra.due_at>n)
    AND ap.principal_id IS DISTINCT FROM a.principal_id
    AND NOT EXISTS(SELECT 1 FROM oms.review_assignment_deployment rd WHERE rd.review_assignment_id=ra.id
      AND rd.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id))))  -- OMS-008 patch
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
 'id',e.id,'attempt_number',e.attempt_number,'status',e.status,'deployment_id',e.deployment_id,'started_at',e.started_at,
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

-- 6. Private helpers
-- -----------------------------------------------------------------------------
-- Control operations: agent actor, neither executor nor reviewer capacity, and
-- an active workspace membership whose role is registered for this operation.
CREATE FUNCTION oms_private.assert_control_actor(p_now timestamp with time zone, p_actor oms.db_login_binding, p_workspace_id uuid, p_operation text, p_project_id uuid) RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- Finding 4: a missing object and an out-of-scope object must return this same denial (no existence oracle).
  IF p_now IS NULL OR p_actor.id IS NULL OR p_actor.capacity IS DISTINCT FROM 'agent'
     OR p_actor.can_execute OR p_actor.can_review OR p_workspace_id IS NULL OR p_operation IS NULL THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
  IF NOT EXISTS (
       SELECT 1
         FROM oms.workspace_membership m
         JOIN oms.api_allowed_control_role c ON c.role_id = m.role_id AND c.operation = p_operation
                                            AND c.revoked_at IS NULL AND c.registered_at <= p_now
                                            AND (c.agent_deployment_id IS NULL OR c.agent_deployment_id = p_actor.agent_deployment_id)
                                            AND c.project_id = p_project_id
         JOIN oms.role_definition rd ON rd.id = m.role_id AND rd.status = 'active'
         JOIN oms.workspace ws ON ws.id = m.workspace_id AND ws.status = 'active'
        WHERE m.workspace_id = p_workspace_id
          AND m.principal_id = p_actor.principal_id
          AND m.valid_from <= p_now
          AND (m.valid_until IS NULL OR m.valid_until > p_now)) THEN
    RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
  END IF;
END
$$;

-- Agent identity admitted for a concrete capacity on a concrete profile/deployment.
CREATE FUNCTION oms_private.assert_admitted_agent(p_now timestamp with time zone, p_principal_id uuid, p_profile_id uuid, p_deployment_id uuid, p_capacity text) RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF p_capacity IS NULL OR p_capacity NOT IN ('executor', 'reviewer') THEN
    RAISE EXCEPTION 'invalid agent capacity' USING ERRCODE = 'SAM03';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM oms.db_login_binding b
        WHERE b.principal_id = p_principal_id
          AND b.capacity = 'agent'
          AND b.agent_profile_id = p_profile_id
          AND b.agent_deployment_id = p_deployment_id
          AND ((p_capacity = 'executor' AND b.can_execute) OR (p_capacity = 'reviewer' AND b.can_review))
          AND b.valid_from <= p_now
          AND b.admitted_at IS NOT NULL AND b.admitted_at <= p_now
          AND (b.expires_at IS NULL OR b.expires_at > p_now)
          AND (b.revoked_at IS NULL OR b.revoked_at > p_now)) THEN
    RAISE EXCEPTION 'agent is not admitted for capacity' USING ERRCODE = 'SAM02';
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 7. Public operations
-- -----------------------------------------------------------------------------

-- 7.1 create_pipeline_task: atomically creates work item, versioned criteria
--     (version 1) and the single active assignment to a concrete executor deployment.
-- Prevents duplicate work items for the same external reference within a project by indexing code.
-- Partial: excludes cancelled/archived items and rows with NULL code.
-- Approved by Rodolfo (2026-11-24, decision #5).
CREATE UNIQUE INDEX IF NOT EXISTS uq_work_item_project_external_ref
  ON oms.work_item (project_id, code)
  WHERE code IS NOT NULL
    AND status NOT IN ('cancelled', 'archived');

CREATE FUNCTION oms.create_pipeline_task(p_idempotency_key text, p_workspace_id uuid, p_project_id uuid, p_external_ref text, p_title text,
    p_executor_deployment_id uuid, p_authority_ref text, p_criteria jsonb, p_task_class_id uuid DEFAULT NULL::uuid,
    p_description text DEFAULT ''::text, p_work_type text DEFAULT 'task'::text, p_priority text DEFAULT 'normal'::text,
    p_complexity text DEFAULT 'unknown'::text, p_due_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
    p_target_at timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp(); n2 timestamptz; a oms.db_login_binding; a2 oms.db_login_binding; pj oms.project; w oms.work_item;
 d oms.agent_deployment; ap oms.agent_profile; asg oms.assignment; h text; r record;
 v_class uuid; v_item jsonb; v_ords integer[]:='{}'; v_ord text; v_method text;
 v_required integer:=0; v_count integer:=0; v_result jsonb;
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 h:=oms_private.payload_hash('create_pipeline_task',jsonb_build_object(
  'workspace_id',p_workspace_id,'project_id',p_project_id,'external_ref',p_external_ref,'title',p_title,
  'executor_deployment_id',p_executor_deployment_id,'authority_ref',p_authority_ref,'criteria',p_criteria,
  'task_class_id',p_task_class_id,'description',p_description,'work_type',p_work_type,'priority',p_priority,
  'complexity',p_complexity,'due_at',extract(epoch FROM p_due_at),'target_at',extract(epoch FROM p_target_at)));
 -- Finding 6: current control authority is checked BEFORE any replay is revealed; time is refreshed after lock waits.
 PERFORM oms_private.assert_control_actor(n,a,p_workspace_id,'create_pipeline_task',p_project_id);
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'create_pipeline_task',p_idempotency_key,h);
 n:=clock_timestamp();
 a2:=oms_private.resolve_actor(n,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 PERFORM oms_private.assert_control_actor(n,a,p_workspace_id,'create_pipeline_task',p_project_id);
 IF r.o_replay THEN RETURN r.o_saved_result;END IF;
 -- Finding 6: serialize concurrent creators of the same (project, external_ref) regardless of idempotency key.
 PERFORM pg_catalog.pg_advisory_xact_lock(1396788530, pg_catalog.hashtext(p_project_id::pg_catalog.text || pg_catalog.chr(31) || p_external_ref));
 -- Re-validate actor after lock wait.
 n2:=pg_catalog.clock_timestamp();
 a2:=oms_private.resolve_actor(n2,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'SAM08: actor binding changed during lock wait (principal: % -> %, deployment: % -> %)',
     a.principal_id, a2.principal_id, a.agent_deployment_id, a2.agent_deployment_id USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 n:=n2;
 PERFORM oms_private.assert_control_actor(n,a,p_workspace_id,'create_pipeline_task',p_project_id);
 IF p_work_type IS NULL OR p_work_type NOT IN ('epic','feature','story','task','incident','research','decision','change')
    OR p_priority IS NULL OR p_priority NOT IN ('critical','high','normal','low')
    OR p_complexity IS NULL OR p_complexity NOT IN ('unknown','small','medium','large','very_large') THEN
   RAISE EXCEPTION 'invalid task classification' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.check_text('external_ref',p_external_ref,1,100);
 IF p_external_ref !~ '^[A-Za-z0-9][A-Za-z0-9._:/#-]*$' THEN RAISE EXCEPTION 'invalid external reference' USING ERRCODE='SAM03';END IF;
 PERFORM oms_private.check_text('title',p_title,1,300);
 PERFORM oms_private.check_text('description',p_description,0,8000);
 PERFORM oms_private.check_text('authority_ref',p_authority_ref,1,500);
 PERFORM oms_private.assert_redacted_json('pipeline task text',jsonb_build_object('title',p_title,'description',p_description,
  'authority_ref',p_authority_ref,'external_ref',p_external_ref),32768,'object');
 IF p_due_at IS NOT NULL AND p_due_at<=n THEN RAISE EXCEPTION 'due date must be in the future' USING ERRCODE='SAM03';END IF;
 IF p_target_at IS NOT NULL AND p_target_at<=n THEN RAISE EXCEPTION 'target date must be in the future' USING ERRCODE='SAM03';END IF;
 IF p_criteria IS NULL OR jsonb_typeof(p_criteria)<>'array' THEN RAISE EXCEPTION 'criteria must be a JSON array' USING ERRCODE='SAM03';END IF;
 IF jsonb_array_length(p_criteria) NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'criteria count out of range' USING ERRCODE='SAM03';END IF;
 PERFORM oms_private.assert_redacted_json('criteria',p_criteria,65536,'array');

 SELECT pr.* INTO pj FROM oms.project pr WHERE pr.id=p_project_id AND pr.workspace_id=p_workspace_id
    AND pr.status IN ('approved','active');
 IF NOT FOUND THEN RAISE EXCEPTION 'project not available' USING ERRCODE='SAM02';END IF;

 SELECT dp.* INTO d FROM oms.agent_deployment dp WHERE dp.id=p_executor_deployment_id AND dp.status='active';
 IF NOT FOUND THEN RAISE EXCEPTION 'executor not available' USING ERRCODE='SAM02';END IF;
 SELECT ap0.* INTO ap FROM oms.agent_profile ap0 JOIN oms.principal pr ON pr.id=ap0.principal_id
    AND pr.status='active' AND pr.principal_type='agent'
  WHERE ap0.id=d.agent_profile_id AND ap0.status='active';
 IF NOT FOUND THEN RAISE EXCEPTION 'executor profile not available' USING ERRCODE='SAM02';END IF;
 IF ap.principal_id=a.principal_id OR ap.id=a.agent_profile_id THEN
   RAISE EXCEPTION 'self-assignment is not permitted' USING ERRCODE='SAM02';
 END IF;
 PERFORM oms_private.assert_admitted_agent(n,ap.principal_id,ap.id,d.id,'executor');
 -- Finding 4: recipient scope. The executor profile must be an active member of an active agent group of this workspace.
 IF NOT EXISTS(SELECT 1 FROM oms.agent_group_member gm JOIN oms.agent_group g ON g.id=gm.agent_group_id
     WHERE gm.agent_profile_id=ap.id AND gm.membership_status='active' AND gm.valid_from<=n
       AND (gm.valid_until IS NULL OR gm.valid_until>n) AND g.workspace_id=p_workspace_id AND g.status='active') THEN
   RAISE EXCEPTION 'executor not available' USING ERRCODE='SAM02';
 END IF;

 v_class:=coalesce(p_task_class_id,'00000000-0000-0000-0000-000000000001'::uuid);
 IF NOT EXISTS(SELECT 1 FROM oms.task_class tc WHERE tc.id=v_class AND tc.status='active') THEN
   RAISE EXCEPTION 'task class unavailable' USING ERRCODE='SAM03';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.work_item x WHERE x.project_id=p_project_id AND x.code=p_external_ref) THEN
   RAISE EXCEPTION 'external reference already registered' USING ERRCODE='SAM02';
 END IF;

 INSERT INTO oms.work_item(workspace_id,project_id,code,title,description,work_type,status,priority,complexity,
   requester_id,target_at,task_class_id,created_at,updated_at)
 VALUES(p_workspace_id,p_project_id,p_external_ref,p_title,p_description,p_work_type,'assigned',p_priority,p_complexity,
   a.principal_id,p_target_at,v_class,n,n)
 RETURNING * INTO w;

 FOR v_item IN SELECT value FROM jsonb_array_elements(p_criteria) LOOP
   v_count:=v_count+1;
   IF jsonb_typeof(v_item)<>'object' THEN RAISE EXCEPTION 'invalid criterion shape' USING ERRCODE='SAM03';END IF;
   IF EXISTS(SELECT 1 FROM jsonb_object_keys(v_item) k WHERE k NOT IN ('ordinal','criterion_text','required','verification_method')) THEN
     RAISE EXCEPTION 'invalid criterion shape' USING ERRCODE='SAM03';
   END IF;
   v_ord:=v_item->>'ordinal';
   IF v_ord IS NULL OR v_ord !~ '^[1-9][0-9]?$' THEN RAISE EXCEPTION 'invalid criterion ordinal' USING ERRCODE='SAM03';END IF;
   IF v_ord::integer = ANY(v_ords) THEN RAISE EXCEPTION 'duplicate criterion ordinal' USING ERRCODE='SAM03';END IF;
   v_ords:=array_append(v_ords,v_ord::integer);
   PERFORM oms_private.check_text('criterion_text',v_item->>'criterion_text',1,2000);
   IF v_item ? 'required' AND jsonb_typeof(v_item->'required')<>'boolean' THEN
     RAISE EXCEPTION 'criterion required flag must be boolean' USING ERRCODE='SAM03';
   END IF;
   v_method:=coalesce(v_item->>'verification_method','review');
   IF v_method NOT IN ('review','automated','demonstration','measurement','other') THEN
     RAISE EXCEPTION 'invalid verification method' USING ERRCODE='SAM03';
   END IF;
   INSERT INTO oms.acceptance_criterion(work_item_id,criteria_version,ordinal,criterion_text,required,verification_method,created_at)
   VALUES(w.id,1,v_ord::integer,v_item->>'criterion_text',coalesce((v_item->>'required')::boolean,true),v_method,n);
   IF coalesce((v_item->>'required')::boolean,true) THEN v_required:=v_required+1;END IF;
 END LOOP;
 IF v_required=0 THEN RAISE EXCEPTION 'at least one required criterion is needed' USING ERRCODE='SAM03';END IF;

 INSERT INTO oms.assignment(work_item_id,agent_profile_id,agent_deployment_id,assigned_by,assignment_status,authority_ref,assigned_at,due_at,created_at,updated_at)
 VALUES(w.id,ap.id,d.id,a.principal_id,'active',p_authority_ref,n,p_due_at,n,n)
 RETURNING * INTO asg;

 PERFORM oms_private.append_work_item_event(n,w.id,'pipeline_task_created',a.principal_id,NULL,'assigned',
   'pipeline task created by control actor','ADR-006',NULL,
   jsonb_build_object('assignment_id',asg.id,'agent_deployment_id',d.id,'criteria_version',1,'criterion_count',v_count));
 PERFORM oms_private.append_audit(n,a.principal_id,'pipeline_task_created','work_item',w.id,
   p_reason=>'pipeline task created',p_policy_ref=>'ADR-006',
   p_payload=>jsonb_build_object('assignment_id',asg.id,'agent_deployment_id',d.id,'criteria_version',1));

 v_result:=jsonb_build_object('work_item_id',w.id,'assignment_id',asg.id,'agent_profile_id',ap.id,
   'agent_deployment_id',d.id,'criteria_version',1,'criterion_count',v_count,'status','assigned');
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'create_pipeline_task',p_idempotency_key,h,v_result);
 RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'create_pipeline_task', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'create_pipeline_task', SQLSTATE;
  RAISE;
END
$_$;

-- 7.2 assign_reviewer: control operation; derives reviewer profile/principal from a
--     concrete deployment, checks independence and admission, creates a pending
--     review_assignment pinned to the current criteria version.
CREATE FUNCTION oms.assign_reviewer(p_idempotency_key text, p_work_item_id uuid, p_attempt_id uuid, p_reviewer_deployment_id uuid,
    p_criteria_version integer, p_due_at timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp(); n2 timestamptz; a oms.db_login_binding; a2 oms.db_login_binding; w oms.work_item; e oms.execution_attempt;
 d oms.agent_deployment; rp oms.agent_profile; ra oms.review_assignment; v_ws uuid; v_producer uuid;
 v_version integer; h text; r record; v_result jsonb; v_project uuid;
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 h:=oms_private.payload_hash('assign_reviewer',jsonb_build_object('work_item_id',p_work_item_id,'attempt_id',p_attempt_id,
  'reviewer_deployment_id',p_reviewer_deployment_id,'criteria_version',p_criteria_version,'due_at',extract(epoch FROM p_due_at)));
 SELECT wi.workspace_id, wi.project_id INTO v_ws, v_project FROM oms.work_item wi WHERE wi.id=p_work_item_id;
 -- Findings 4/6: unknown and out-of-scope work items produce the same denial; authority precedes replay.
 PERFORM oms_private.assert_control_actor(n,a,v_ws,'assign_reviewer',v_project);
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'assign_reviewer',p_idempotency_key,h);
 n:=clock_timestamp();
 a2:=oms_private.resolve_actor(n,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 SELECT wi.workspace_id,wi.project_id INTO v_ws,v_project FROM oms.work_item wi WHERE wi.id=p_work_item_id;
 PERFORM oms_private.assert_control_actor(n,a,v_ws,'assign_reviewer',v_project);
 IF r.o_replay THEN RETURN r.o_saved_result;END IF;

 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=p_work_item_id FOR UPDATE;
 IF w.status IS DISTINCT FROM 'in_review' THEN RAISE EXCEPTION 'review target not available' USING ERRCODE='SAM02';END IF;
 SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id=p_attempt_id AND ea.work_item_id=w.id FOR UPDATE;
 IF NOT FOUND OR e.status NOT IN ('succeeded','partial') THEN RAISE EXCEPTION 'review target not available' USING ERRCODE='SAM02';END IF;
 -- Re-validate actor after all lock waits.
 n2:=pg_catalog.clock_timestamp();
 a2:=oms_private.resolve_actor(n2,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'SAM08: actor binding changed during lock wait (principal: % -> %, deployment: % -> %)',
     a.principal_id, a2.principal_id, a.agent_deployment_id, a2.agent_deployment_id USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 n:=n2;
 PERFORM oms_private.assert_control_actor(n,a,w.workspace_id,'assign_reviewer',w.project_id);
 IF e.id IS DISTINCT FROM (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id=w.id ORDER BY z.attempt_number DESC LIMIT 1) THEN
   RAISE EXCEPTION 'attempt is not current' USING ERRCODE='SAM02';
 END IF;
 SELECT ap0.principal_id INTO v_producer FROM oms.agent_profile ap0 WHERE ap0.id=e.agent_profile_id;
 IF v_producer IS NULL THEN RAISE EXCEPTION 'review target not available' USING ERRCODE='SAM02';END IF;

 SELECT max(c.criteria_version) INTO v_version FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id;
 IF v_version IS NULL OR p_criteria_version IS DISTINCT FROM v_version THEN
   RAISE EXCEPTION 'criteria version is stale' USING ERRCODE='SAM02';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=v_version AND c.required) THEN
   RAISE EXCEPTION 'required criteria are missing' USING ERRCODE='SAM02';
 END IF;

 SELECT dp.* INTO d FROM oms.agent_deployment dp WHERE dp.id=p_reviewer_deployment_id AND dp.status='active';
 IF NOT FOUND THEN RAISE EXCEPTION 'reviewer not available' USING ERRCODE='SAM02';END IF;
 SELECT ap0.* INTO rp FROM oms.agent_profile ap0 JOIN oms.principal pr ON pr.id=ap0.principal_id
    AND pr.status='active' AND pr.principal_type='agent'
  WHERE ap0.id=d.agent_profile_id AND ap0.status='active';
 IF NOT FOUND THEN RAISE EXCEPTION 'reviewer profile not available' USING ERRCODE='SAM02';END IF;
 IF rp.principal_id=v_producer OR rp.id=e.agent_profile_id OR rp.principal_id=a.principal_id THEN
   RAISE EXCEPTION 'reviewer is not independent' USING ERRCODE='SAM02';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.execution_attempt x JOIN oms.agent_profile xp ON xp.id=x.agent_profile_id
            WHERE x.work_item_id=w.id AND xp.principal_id=rp.principal_id) THEN
   RAISE EXCEPTION 'reviewer is not independent' USING ERRCODE='SAM02';
 END IF;
 PERFORM oms_private.assert_admitted_agent(n,rp.principal_id,rp.id,d.id,'reviewer');
 -- Finding 4: recipient scope for the reviewer, same rule as the executor.
 IF NOT EXISTS(SELECT 1 FROM oms.agent_group_member gm JOIN oms.agent_group g ON g.id=gm.agent_group_id
     WHERE gm.agent_profile_id=rp.id AND gm.membership_status='active' AND gm.valid_from<=n
       AND (gm.valid_until IS NULL OR gm.valid_until>n) AND g.workspace_id=w.workspace_id AND g.status='active') THEN
   RAISE EXCEPTION 'reviewer not available' USING ERRCODE='SAM02';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.review_assignment x WHERE x.execution_attempt_id=e.id
            AND x.reviewer_principal_id=rp.principal_id AND x.status IN ('pending','in_progress')) THEN
   RAISE EXCEPTION 'reviewer already assigned' USING ERRCODE='SAM02';
 END IF;
 IF p_due_at IS NOT NULL AND p_due_at<=n THEN RAISE EXCEPTION 'due date must be in the future' USING ERRCODE='SAM03';END IF;

 INSERT INTO oms.review_assignment(work_item_id,execution_attempt_id,reviewer_principal_id,assigned_by,status,due_at,
   assigned_at,criteria_version,created_at,updated_at)
 VALUES(w.id,e.id,rp.principal_id,a.principal_id,'pending',p_due_at,n,v_version,n,n)
 RETURNING * INTO ra;
 -- Finding 5: persist the concrete deployment selected and admitted above.
 INSERT INTO oms.review_assignment_deployment(review_assignment_id,agent_deployment_id,reviewer_principal_id,assigned_at)
 VALUES(ra.id,d.id,rp.principal_id,n);

 PERFORM oms_private.append_work_item_event(n,w.id,'reviewer_assigned',a.principal_id,w.status,w.status,
   'independent reviewer assigned','ADR-006',NULL,
   jsonb_build_object('review_assignment_id',ra.id,'attempt_id',e.id,'criteria_version',v_version));
 PERFORM oms_private.append_audit(n,a.principal_id,'reviewer_assigned','review_assignment',ra.id,
   p_payload=>jsonb_build_object('attempt_id',e.id,'criteria_version',v_version));

 v_result:=jsonb_build_object('review_assignment_id',ra.id,'work_item_id',w.id,'attempt_id',e.id,
   'reviewer_principal_id',rp.principal_id,'criteria_version',v_version,'status','pending');
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'assign_reviewer',p_idempotency_key,h,v_result);
 RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'assign_reviewer', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'assign_reviewer', SQLSTATE;
  RAISE;
END
$_$;

-- 7.3 verify_merge_authorization: validates the full chain before any GitHub call and
--     issues a short-lived, append-only merge_authorization.
--     Manifest locator contract: evidence(type=github, external_system='sam.merge_manifest',
--     external_id='<repo>#<pr>@<base_branch>:<head_sha>', content_hash=manifest SHA-256).
-- Finding 7: the destination (repo, PR, base, HEAD) is DERIVED from the canonical manifest whose SHA-256 is the
-- human-approved hash. Canonical text contract = PostgreSQL jsonb text output (keys ordered by length then bytes,
-- ', ' and ': ' separators, UTF-8). The producer, reviewer, approver and bot hash exactly these bytes.
CREATE FUNCTION oms.verify_merge_authorization(p_idempotency_key text, p_work_item_id uuid, p_attempt_id uuid,
    p_manifest jsonb, p_ttl_seconds integer DEFAULT 900) RETURNS TABLE(
      authorized boolean, authorization_id uuid, repo text, pr_number integer, base_branch text,
      expected_head_sha text, replayed boolean, manifest_hash text,
      approval_request_id uuid, approval_decision_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp(); n2 timestamptz; a oms.db_login_binding; a2 oms.db_login_binding; w oms.work_item; e oms.execution_attempt;
 v_ws uuid; v_project uuid; v_producer uuid; v_version integer; v_locator text; v_auth_id uuid:=gen_random_uuid();
 er oms.evidence_ref; ra oms.review_assignment; ad oms.approval_decision; h text; r record; v_result jsonb;
 v_approval_request_id uuid; v_decision_id uuid; v_decision_value text;
 v_retired oms.merge_authorization; v_retired_ws uuid; v_retired_project uuid;
 p_repo text; p_pr_number integer; p_base_branch text; p_head_sha text; p_manifest_hash text; v_pr text;
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 h:=oms_private.payload_hash('verify_merge_authorization',jsonb_build_object('work_item_id',p_work_item_id,'attempt_id',p_attempt_id,
  'manifest',p_manifest,'ttl_seconds',p_ttl_seconds));
 SELECT wi.workspace_id, wi.project_id INTO v_ws, v_project FROM oms.work_item wi WHERE wi.id=p_work_item_id;
 -- Findings 4/6: unknown and out-of-scope work items produce the same denial; authority precedes replay.
 PERFORM oms_private.assert_control_actor(n,a,v_ws,'verify_merge_authorization',v_project);
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'verify_merge_authorization',p_idempotency_key,h);
 n:=clock_timestamp();
 a2:=oms_private.resolve_actor(n,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 SELECT wi.workspace_id,wi.project_id INTO v_ws,v_project FROM oms.work_item wi WHERE wi.id=p_work_item_id;
 PERFORM oms_private.assert_control_actor(n,a,v_ws,'verify_merge_authorization',v_project);
 IF r.o_replay THEN
   authorized:=coalesce((r.o_saved_result->>'authorized')::boolean,false)
     AND EXISTS(SELECT 1 FROM oms.merge_authorization ma WHERE ma.id=(r.o_saved_result->>'merge_authorization_id')::uuid
       AND ma.completed_at IS NULL AND ma.expires_at>n);
   authorization_id:=(r.o_saved_result->>'merge_authorization_id')::uuid;
   repo:=r.o_saved_result->>'repo';
   pr_number:=(r.o_saved_result->>'pr_number')::integer;
   base_branch:=r.o_saved_result->>'base_branch';
   expected_head_sha:=r.o_saved_result->>'head_sha';
   replayed:=true;
   manifest_hash:=r.o_saved_result->>'manifest_hash';
   approval_request_id:=(r.o_saved_result->>'approval_request_id')::uuid;
   approval_decision_id:=(r.o_saved_result->>'approval_decision_id')::uuid;
   RETURN NEXT;
   RETURN;
 END IF;

 IF p_manifest IS NULL OR jsonb_typeof(p_manifest)<>'object' THEN RAISE EXCEPTION 'invalid manifest' USING ERRCODE='SAM03';END IF;
 PERFORM oms_private.assert_redacted_json('manifest',p_manifest,65536,'object');
 -- Validate required manifest fields before processing or writing authorization state.
 IF p_manifest->>'diff_sha256' IS NULL OR length(p_manifest->>'diff_sha256') <> 64 THEN
   RAISE EXCEPTION 'SAM09: manifest.diff_sha256 is required and must be 64-char hex SHA-256' USING ERRCODE='SAM09';
 END IF;
 IF p_manifest->>'diff_sha256' !~ '^[0-9a-f]{64}$' THEN
   RAISE EXCEPTION 'SAM09: manifest.diff_sha256 must be lowercase hex' USING ERRCODE='SAM09';
 END IF;
 IF p_manifest->>'repo' IS NULL OR p_manifest->>'repo' = '' THEN
   RAISE EXCEPTION 'SAM10: manifest.repo is required' USING ERRCODE='SAM10';
 END IF;
 IF jsonb_typeof(p_manifest->'pr_number') IS DISTINCT FROM 'number'
    OR coalesce(p_manifest->>'pr_number', '') !~ '^[1-9][0-9]{0,8}$' THEN
   RAISE EXCEPTION 'SAM10: manifest.pr_number is required' USING ERRCODE='SAM10';
 END IF;
 IF p_manifest->>'base_branch' IS NULL OR p_manifest->>'base_branch' = '' THEN
   RAISE EXCEPTION 'SAM10: manifest.base_branch is required' USING ERRCODE='SAM10';
 END IF;
 IF p_manifest->>'head_sha' IS NULL OR p_manifest->>'head_sha' !~ '^[0-9a-f]{40}$' THEN
   RAISE EXCEPTION 'SAM10: manifest.head_sha is required and must be 40-char hex' USING ERRCODE='SAM10';
 END IF;
 IF p_manifest ?| ARRAY['approval_decision_id','merge_sha','review_assignment_id','merge_authorization_id'] THEN
   RAISE EXCEPTION 'manifest must not contain post-review identifiers' USING ERRCODE='SAM03';
 END IF;
 IF NOT (p_manifest ?& ARRAY['repo','pr_number','base_branch','head_sha','diff_sha256','artifacts']) THEN
   RAISE EXCEPTION 'manifest is missing required fields' USING ERRCODE='SAM03';
 END IF;
 IF jsonb_typeof(p_manifest->'repo')<>'string' OR jsonb_typeof(p_manifest->'base_branch')<>'string'
    OR jsonb_typeof(p_manifest->'head_sha')<>'string' OR jsonb_typeof(p_manifest->'pr_number')<>'number'
    OR jsonb_typeof(p_manifest->'artifacts')<>'array' OR (p_manifest->>'diff_sha256') !~ '^[0-9a-f]{64}$' THEN
   RAISE EXCEPTION 'manifest field types are invalid' USING ERRCODE='SAM03';
 END IF;
 v_pr:=p_manifest->>'pr_number';
 IF v_pr !~ '^[1-9][0-9]{0,8}$' THEN RAISE EXCEPTION 'invalid pull request number' USING ERRCODE='SAM03';END IF;
 p_repo:=lower(p_manifest->>'repo'); p_pr_number:=v_pr::integer; p_base_branch:=p_manifest->>'base_branch';
 p_head_sha:=p_manifest->>'head_sha';
 p_manifest_hash:=encode(sha256(convert_to(p_manifest::text,'UTF8')),'hex');

 IF p_repo IS NULL OR p_repo !~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' THEN RAISE EXCEPTION 'invalid repository' USING ERRCODE='SAM03';END IF;
 IF p_pr_number IS NULL OR p_pr_number<1 THEN RAISE EXCEPTION 'invalid pull request number' USING ERRCODE='SAM03';END IF;
 IF p_base_branch IS NULL OR p_base_branch !~ '^[A-Za-z0-9._/-]{1,255}$' THEN RAISE EXCEPTION 'invalid base branch' USING ERRCODE='SAM03';END IF;
 IF p_head_sha IS NULL OR p_head_sha !~ '^[0-9a-f]{40}$' THEN RAISE EXCEPTION 'invalid head sha' USING ERRCODE='SAM03';END IF;
 IF p_manifest_hash IS NULL OR p_manifest_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid manifest hash' USING ERRCODE='SAM03';END IF;
 IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 900 THEN RAISE EXCEPTION 'invalid ttl' USING ERRCODE='SAM03';END IF;

 PERFORM pg_advisory_xact_lock(1396788531,hashtext(lower(p_repo)||'#'||p_pr_number::text));
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=p_work_item_id FOR UPDATE;
 IF w.status IS DISTINCT FROM 'done' THEN RAISE EXCEPTION 'work item is not accepted' USING ERRCODE='SAM02';END IF;
 SELECT ea.* INTO e FROM oms.execution_attempt ea WHERE ea.id=p_attempt_id AND ea.work_item_id=w.id AND ea.status='succeeded' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'attempt not available' USING ERRCODE='SAM02';END IF;
 -- Re-validate actor and current control authority after all lock waits.
 n2:=pg_catalog.clock_timestamp();
 a2:=oms_private.resolve_actor(n2,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'SAM08: actor binding changed during lock wait (principal: % -> %, deployment: % -> %)',
     a.principal_id, a2.principal_id, a.agent_deployment_id, a2.agent_deployment_id USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 n:=n2;
 PERFORM oms_private.assert_control_actor(n,a,w.workspace_id,'verify_merge_authorization',w.project_id);
 IF e.id IS DISTINCT FROM (SELECT z.id FROM oms.execution_attempt z WHERE z.work_item_id=w.id ORDER BY z.attempt_number DESC LIMIT 1) THEN
   RAISE EXCEPTION 'attempt is not current' USING ERRCODE='SAM02';
 END IF;
 SELECT ap0.principal_id INTO v_producer FROM oms.agent_profile ap0 WHERE ap0.id=e.agent_profile_id;
 IF v_producer IS NULL OR v_producer=a.principal_id THEN RAISE EXCEPTION 'merge actor is not independent' USING ERRCODE='SAM02';END IF;
 IF EXISTS(SELECT 1 FROM oms.review_assignment x WHERE x.work_item_id=w.id AND x.reviewer_principal_id=a.principal_id)
    OR EXISTS(SELECT 1 FROM oms.approval_decision x JOIN oms.approval_request q ON q.id=x.approval_request_id
               WHERE q.subject_id=w.id AND x.approver_id=a.principal_id) THEN
   RAISE EXCEPTION 'merge actor is not independent' USING ERRCODE='SAM02';
 END IF;

 SELECT max(c.criteria_version) INTO v_version FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id;
 IF v_version IS NULL THEN RAISE EXCEPTION 'acceptance criteria are missing' USING ERRCODE='SAM02';END IF;

 v_locator:=(p_manifest->>'repo')||'#'||p_pr_number::text||'@'||p_base_branch||':'||p_head_sha;
 SELECT x.* INTO er FROM oms.evidence_ref x
  WHERE x.execution_attempt_id=e.id AND x.produced_by=v_producer AND x.evidence_type='github'
    AND x.external_system='sam.merge_manifest' AND x.external_id=v_locator AND x.content_hash=p_manifest_hash
    AND NOT EXISTS(SELECT 1 FROM oms.evidence_ref z WHERE z.supersedes_id=x.id)
  ORDER BY x.created_at DESC,x.id DESC LIMIT 1;
 IF NOT FOUND THEN RAISE EXCEPTION 'approved manifest is not current' USING ERRCODE='SAM02';END IF;

 SELECT rv.* INTO ra FROM oms.review_assignment rv
   JOIN oms.agent_profile rp ON rp.principal_id=rv.reviewer_principal_id
  WHERE rv.execution_attempt_id=e.id AND rv.work_item_id=w.id AND rv.status='completed' AND rv.recommendation='accept'
    AND rv.reviewed_subject_hash=p_manifest_hash AND rv.reviewed_evidence_id=er.id AND rv.criteria_version=v_version
    AND rv.reviewer_principal_id<>v_producer AND rv.reviewer_principal_id<>a.principal_id
    AND rp.id<>e.agent_profile_id AND er.created_at<=rv.assigned_at
  ORDER BY rv.completed_at DESC,rv.id DESC LIMIT 1;
 IF NOT FOUND THEN RAISE EXCEPTION 'independent acceptance review is not current' USING ERRCODE='SAM02';END IF;

 IF NOT EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=v_version AND c.required) THEN
   RAISE EXCEPTION 'required criteria are missing' USING ERRCODE='SAM02';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=v_version AND c.required
    AND NOT EXISTS(SELECT 1 FROM oms.criterion_result cr WHERE cr.execution_attempt_id=e.id AND cr.acceptance_criterion_id=c.id
      AND cr.reviewer_id=ra.reviewer_principal_id AND cr.result IN ('met','not_applicable')
      AND (cr.result<>'not_applicable' OR btrim(cr.rationale)<>''))) THEN
   RAISE EXCEPTION 'required criteria are not satisfied' USING ERRCODE='SAM02';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.quality_finding q WHERE q.work_item_id=w.id AND q.status='open' AND q.severity IN ('critical','high')) THEN
   RAISE EXCEPTION 'open critical or high finding blocks merge' USING ERRCODE='SAM02';
 END IF;

 -- Follow the existing source chain: selected review -> its deliverable request -> decisions on that request.
 -- approval_request has no review_assignment FK, so its source is represented by subject_id (work item),
 -- subject_version (attempt), subject_hash, and requested_by (the selected review's reviewer).
 -- A UNIQUE index on these fields would conflate separate reviews with the same reviewer and deliverable;
 -- retain the runtime STRICT check until the schema models the review_assignment relationship directly.
 BEGIN
   SELECT ar.id INTO STRICT v_approval_request_id FROM oms.approval_request ar
    WHERE ar.subject_type='deliverable' AND ar.subject_id=w.id AND ar.subject_version=e.id::text
      AND ar.subject_hash=p_manifest_hash AND ar.workspace_id=w.workspace_id
      AND ar.project_id IS NOT DISTINCT FROM w.project_id
      AND ar.requested_by=ra.reviewer_principal_id AND ar.policy_ref='ADR-006:human-deliverable-gate'
      AND ar.requested_at>=ra.assigned_at AND ar.requested_at<=ra.completed_at;
 EXCEPTION
   WHEN TOO_MANY_ROWS THEN
     RAISE EXCEPTION 'SAM15: ambiguous approval chain — multiple requests match for this review' USING ERRCODE='SAM15';
   WHEN NO_DATA_FOUND THEN
     RAISE EXCEPTION 'SAM05: no matching approval request found for this review' USING ERRCODE='SAM05';
 END;
 SELECT x.* INTO ad FROM oms.approval_decision x
  WHERE x.approval_request_id=v_approval_request_id AND x.decided_at<=n
  ORDER BY x.decided_at DESC,x.id DESC LIMIT 1;
 IF NOT FOUND THEN
   RAISE EXCEPTION 'SAM11: approval not valid (request_id=%, latest decision: none)', v_approval_request_id USING ERRCODE='SAM11';
 END IF;
 v_decision_id:=ad.id;
 v_decision_value:=ad.decision;
 IF v_decision_value IS DISTINCT FROM 'approved' THEN
   RAISE EXCEPTION 'SAM11: approval not valid (request_id=%, latest decision: %)',
     v_approval_request_id, v_decision_value USING ERRCODE='SAM11';
 END IF;
 IF EXISTS(SELECT 1 FROM oms.review_assignment rv2 WHERE rv2.execution_attempt_id=e.id AND rv2.status='completed'
            AND rv2.recommendation<>'accept' AND rv2.completed_at>=ra.completed_at) THEN
   RAISE EXCEPTION 'current human approval not found' USING ERRCODE='SAM02';
 END IF;
 -- Finding 8: the approver must still hold an active principal, an active workspace role registered for approvals,
 -- and an admitted human binding (ADR-006 assert_human_approver conditions re-evaluated now).
 IF NOT EXISTS(SELECT 1 FROM oms.principal pr WHERE pr.id=ad.approver_id AND pr.status='active' AND pr.principal_type='human')
    OR NOT EXISTS(SELECT 1 FROM oms.workspace_membership wm
        JOIN oms.api_allowed_approval_role ar ON ar.role_id=wm.role_id AND ar.revoked_at IS NULL
        JOIN oms.role_definition rd ON rd.id=wm.role_id AND rd.status='active'
       WHERE wm.workspace_id=w.workspace_id AND wm.principal_id=ad.approver_id AND wm.valid_from<=n
         AND (wm.valid_until IS NULL OR wm.valid_until>n)) THEN
   RAISE EXCEPTION 'approver authority is not current' USING ERRCODE='SAM02';
 END IF;
 IF ad.approver_id=v_producer OR ad.approver_id=a.principal_id
    OR EXISTS(SELECT 1 FROM oms.review_assignment x WHERE x.work_item_id=w.id AND x.reviewer_principal_id=ad.approver_id) THEN
   RAISE EXCEPTION 'approver is not independent' USING ERRCODE='SAM02';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM oms.db_login_binding b WHERE b.principal_id=ad.approver_id AND b.capacity='human'
    AND b.valid_from<=n AND b.admitted_at IS NOT NULL AND b.admitted_at<=n
    AND (b.expires_at IS NULL OR b.expires_at>n) AND (b.revoked_at IS NULL OR b.revoked_at>n)) THEN
   RAISE EXCEPTION 'approver is not admitted' USING ERRCODE='SAM02';
 END IF;

 IF EXISTS(SELECT 1 FROM oms.merge_result m WHERE lower(m.repo)=lower(p_repo) AND m.pr_number=p_pr_number
    AND m.outcome IN ('merged','reconciled_merged')) THEN
   RAISE EXCEPTION 'pull request is already merged' USING ERRCODE='SAM02';
 END IF;
 -- Block new authorization while any live authorization's latest append-only result is ambiguous.
 IF EXISTS (
   SELECT 1 FROM (
     SELECT DISTINCT ON (mr.merge_authorization_id) mr.outcome
       FROM oms.merge_result mr
       JOIN oms.merge_authorization ma ON ma.id=mr.merge_authorization_id
      WHERE lower(ma.repo)=lower(p_repo)
        AND ma.pr_number=p_pr_number
        AND ma.completed_at IS NULL
      ORDER BY mr.merge_authorization_id,mr.recorded_at DESC,mr.id DESC
   ) latest
   WHERE latest.outcome='ambiguous'
 ) THEN
   RAISE EXCEPTION 'SAM15: cannot authorize merge for %/PR#% — ambiguous result pending reconciliation',
     p_repo,p_pr_number USING ERRCODE='SAM15';
 END IF;
 -- Findings 9/10: an open dispatch (dispatched, possibly ambiguous, with no terminal outcome) blocks any new
 -- authorization for the same repo/PR until GitHub is queried and the outcome is reconciled.
 IF EXISTS(SELECT 1 FROM oms.merge_result m WHERE lower(m.repo)=lower(p_repo) AND m.pr_number=p_pr_number AND m.outcome='dispatched'
    AND NOT EXISTS(SELECT 1 FROM oms.merge_result x WHERE x.merge_authorization_id=m.merge_authorization_id
                    AND x.outcome IN ('merged','not_merged','reconciled_merged','reconciled_not_merged'))) THEN
   RAISE EXCEPTION 'unresolved merge dispatch must be reconciled first' USING ERRCODE='SAM02';
 END IF;
 -- Retire only expired authorizations that never acquired ANY dispatch/result.
 -- The canonical PR lock prevents a retirement racing a dispatch or replacement.
 FOR v_retired IN SELECT old.* FROM oms.merge_authorization old
   WHERE lower(old.repo)=lower(p_repo) AND old.pr_number=p_pr_number
     AND old.completed_at IS NULL AND old.expires_at<=n
     AND NOT EXISTS(SELECT 1 FROM oms.merge_result mr WHERE mr.merge_authorization_id=old.id)
   FOR UPDATE
 LOOP
   SELECT wi.workspace_id,wi.project_id INTO v_retired_ws,v_retired_project
     FROM oms.work_item wi WHERE wi.id=v_retired.work_item_id;
   PERFORM oms_private.assert_control_actor(n,a,v_retired_ws,'verify_merge_authorization',v_retired_project);
   UPDATE oms.merge_authorization SET completed_at=n WHERE id=v_retired.id AND completed_at IS NULL;
   PERFORM oms_private.append_audit(n,a.principal_id,'merge_authorization_retired','merge_authorization',v_retired.id,
     p_reason=>'expired authorization never dispatched',p_policy_ref=>'ADR-006',
     p_payload=>jsonb_build_object('repo',v_retired.repo,'pr_number',v_retired.pr_number,'reason','expired_undispatched'));
 END LOOP;
 -- Finding 9: one live (unexpired, undispatched) authorization per repo/PR; a replay returns the old one but
 -- cannot create a second dispatchable authorization.
 IF EXISTS(SELECT 1 FROM oms.merge_authorization ma WHERE lower(ma.repo)=lower(p_repo) AND ma.pr_number=p_pr_number AND ma.completed_at IS NULL AND ma.expires_at>n
    AND NOT EXISTS(SELECT 1 FROM oms.merge_result m2 WHERE m2.merge_authorization_id=ma.id AND m2.outcome='dispatched')) THEN
   RAISE EXCEPTION 'a live authorization already exists for this pull request' USING ERRCODE='SAM02';
 END IF;

 INSERT INTO oms.merge_authorization(id,work_item_id,execution_attempt_id,review_assignment_id,approval_decision_id,
   manifest_evidence_id,repo,pr_number,base_branch,head_sha,manifest_hash,verified_by_principal_id,verified_at,expires_at)
 VALUES(v_auth_id,w.id,e.id,ra.id,ad.id,er.id,p_repo,p_pr_number,p_base_branch,p_head_sha,p_manifest_hash,
   a.principal_id,n,n+(p_ttl_seconds*interval '1 second'));

 PERFORM oms_private.append_audit(n,a.principal_id,'merge_authorized','merge_authorization',v_auth_id,
   p_payload=>jsonb_build_object('attempt_id',e.id,'pr_number',p_pr_number,'head_sha',p_head_sha,'manifest_hash',p_manifest_hash));

 v_result:=jsonb_build_object('authorized',true,'merge_authorization_id',v_auth_id,'work_item_id',w.id,'attempt_id',e.id,
   'repo',p_repo,'pr_number',p_pr_number,'base_branch',p_base_branch,'head_sha',p_head_sha,'manifest_hash',p_manifest_hash,
   'approval_request_id',v_approval_request_id,'approval_decision_id',v_decision_id,
   'expires_at',n+(p_ttl_seconds*interval '1 second'));
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'verify_merge_authorization',p_idempotency_key,h,v_result);
 authorized:=true;
 authorization_id:=v_auth_id;
 repo:=p_repo;
 pr_number:=p_pr_number;
 base_branch:=p_base_branch;
 expected_head_sha:=p_head_sha;
 replayed:=false;
 manifest_hash:=p_manifest_hash;
 approval_request_id:=v_approval_request_id;
 approval_decision_id:=v_decision_id;
 RETURN NEXT;
 RETURN;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'verify_merge_authorization', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'verify_merge_authorization', SQLSTATE;
  RAISE;
END
$_$;

-- Scoped recovery metadata: runtime identities retain EXECUTE-only access.
CREATE FUNCTION oms.get_merge_dispatch_state(p_authorization_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $state$
DECLARE
 n timestamptz:=clock_timestamp(); a oms.db_login_binding; a2 oms.db_login_binding;
 au oms.merge_authorization; w oms.work_item; last_result oms.merge_result; v_request uuid;
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 SELECT ma.* INTO au FROM oms.merge_authorization ma WHERE ma.id=p_authorization_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE='SAM07';END IF;
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=au.work_item_id;
 n:=clock_timestamp();a2:=oms_private.resolve_actor(n,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 PERFORM oms_private.assert_control_actor(n,a,w.workspace_id,'record_merge_result',w.project_id);
 IF au.verified_by_principal_id IS DISTINCT FROM a.principal_id OR au.verified_db_role IS DISTINCT FROM SESSION_USER THEN
   RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE='SAM07';
 END IF;
 SELECT mr.* INTO last_result FROM oms.merge_result mr WHERE mr.merge_authorization_id=au.id
  ORDER BY mr.recorded_at DESC,mr.id DESC LIMIT 1;
 SELECT ad.approval_request_id INTO v_request FROM oms.approval_decision ad WHERE ad.id=au.approval_decision_id;
 RETURN jsonb_build_object('authorization_id',au.id,'merge_authorization_id',au.id,'work_item_id',au.work_item_id,
   'attempt_id',au.execution_attempt_id,'repo',lower(au.repo),'pr_number',au.pr_number,'base_branch',au.base_branch,
   'expected_head_sha',au.head_sha,'manifest_hash',au.manifest_hash,'expires_at',au.expires_at,'completed_at',au.completed_at,
   'approval_request_id',v_request,'approval_decision_id',au.approval_decision_id,
   'latest_outcome',last_result.outcome,'latest_merge_result_id',last_result.id,'latest_merge_sha',last_result.merge_sha,
   'reconcilable_merge_result_id',CASE WHEN last_result.outcome IN ('dispatched','ambiguous') THEN last_result.id
     WHEN last_result.outcome IN ('reconciled_merged','reconciled_not_merged') THEN last_result.reconciles_merge_result_id END,
   'authorization_state',CASE WHEN au.completed_at IS NOT NULL AND last_result.id IS NULL THEN 'retired_expired'
      WHEN last_result.outcome IS NOT NULL THEN last_result.outcome
      WHEN au.expires_at<=n THEN 'expired_undispatched' ELSE 'authorized' END);
END
$state$;

-- Negative observations cannot release an uncertain external mutation automatically.
CREATE FUNCTION oms.reconcile_merge_result(p_idempotency_key text, p_authorization_id uuid,
    p_observed_merged boolean, p_merge_sha text DEFAULT NULL::text, p_evidence_ref text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $reconcile$
DECLARE
 state jsonb; v_result jsonb; v_result_hash text; v_internal_key text;
BEGIN
 state:=oms.get_merge_dispatch_state(p_authorization_id);
 IF p_observed_merged IS DISTINCT FROM true THEN
   RAISE EXCEPTION 'uncertain negative observation requires a human recovery contract; ambiguity retained' USING ERRCODE='SAM17';
 END IF;
 IF p_merge_sha IS NULL OR p_merge_sha !~ '^[0-9a-f]{40}$'
    OR p_evidence_ref IS NULL OR btrim(p_evidence_ref)='' THEN
   RAISE EXCEPTION 'confirmed merged observation requires sha and evidence' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.check_text('idempotency_key',p_idempotency_key,16,128);
 IF p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:~-]*$' THEN
   RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE='SAM03';
 END IF;
 v_internal_key:='oms008.reconcile.'||encode(sha256(convert_to(p_idempotency_key||chr(31)||p_authorization_id::text,'UTF8')),'hex');
 v_result_hash:=encode(sha256(convert_to(p_evidence_ref||':true:'||p_merge_sha,'UTF8')),'hex');
 v_result:=oms.record_merge_result(v_internal_key,p_authorization_id,'reconciled_merged',v_result_hash,
   p_merge_sha,(state->>'reconcilable_merge_result_id')::uuid,NULL,p_evidence_ref);
 RETURN (v_result->>'merge_result_id')::uuid;
END
$reconcile$;

-- 7.4 record_merge_result: only the actor that obtained the authorization may record
--     its outcome. Writes its own evidence row (produced_by = merge actor), never the
--     producer's attempt attribution. Ambiguous outcomes must be reconciled.
CREATE FUNCTION oms.record_merge_result(p_idempotency_key text, p_merge_authorization_id uuid, p_outcome text, p_result_hash text,
    p_merge_sha text DEFAULT NULL::text, p_reconciles_merge_result_id uuid DEFAULT NULL::uuid,
    p_observed_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_summary text DEFAULT ''::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
 n timestamptz:=clock_timestamp(); a oms.db_login_binding; a2 oms.db_login_binding; au oms.merge_authorization; w oms.work_item;
 ad oms.approval_decision; req oms.approval_request; rev oms.review_assignment; att oms.execution_attempt;
 v_dispatch uuid; v_version integer;
 v_ref oms.merge_result; v_ws uuid; v_project uuid; v_observed timestamptz; v_evidence uuid:=gen_random_uuid(); v_result_id uuid:=gen_random_uuid();
 h text; r record; v_result jsonb;
BEGIN
 a:=oms_private.resolve_actor(n,'agent');
 h:=oms_private.payload_hash('record_merge_result',jsonb_build_object('merge_authorization_id',p_merge_authorization_id,
  'outcome',p_outcome,'result_hash',p_result_hash,'merge_sha',p_merge_sha,'reconciles_merge_result_id',p_reconciles_merge_result_id,
  'observed_at',extract(epoch FROM p_observed_at),'summary',p_summary));
 SELECT ma.* INTO au FROM oms.merge_authorization ma WHERE ma.id=p_merge_authorization_id;
 IF NOT FOUND THEN
   RAISE EXCEPTION 'SAM07: access denied on requested object' USING ERRCODE = 'SAM07';
 END IF;
 SELECT wi.workspace_id, wi.project_id INTO v_ws, v_project FROM oms.work_item wi WHERE wi.id=au.work_item_id;
 PERFORM oms_private.assert_control_actor(n,a,v_ws,'record_merge_result',v_project);
 IF a.principal_id IS DISTINCT FROM au.verified_by_principal_id OR au.verified_db_role IS DISTINCT FROM SESSION_USER THEN
   RAISE EXCEPTION 'merge authorization not available' USING ERRCODE='SAM02';
 END IF;
 PERFORM pg_advisory_xact_lock(1396788531,hashtext(lower(au.repo)||'#'||au.pr_number::text));
 SELECT wi.* INTO w FROM oms.work_item wi WHERE wi.id=au.work_item_id FOR UPDATE;
 SELECT ma.* INTO au FROM oms.merge_authorization ma WHERE ma.id=p_merge_authorization_id FOR UPDATE;
 n:=clock_timestamp();a2:=oms_private.resolve_actor(n,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'actor binding changed during wait' USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 PERFORM oms_private.assert_control_actor(n,a,w.workspace_id,'record_merge_result',w.project_id);
 IF a.principal_id IS DISTINCT FROM au.verified_by_principal_id OR au.verified_db_role IS DISTINCT FROM SESSION_USER THEN
   RAISE EXCEPTION 'merge authorization not available' USING ERRCODE='SAM02';
 END IF;
 IF p_outcome='reconciled_not_merged' THEN
   RAISE EXCEPTION 'negative recovery requires a human confirmation contract; ambiguity retained' USING ERRCODE='SAM17';
 END IF;
 SELECT * INTO r FROM oms_private.idempotency_begin(a.principal_id,'record_merge_result',p_idempotency_key,h);
 n:=clock_timestamp();a2:=oms_private.resolve_actor(n,'agent');
 IF a2.id IS DISTINCT FROM a.id OR a2.principal_id IS DISTINCT FROM a.principal_id
    OR a2.agent_profile_id IS DISTINCT FROM a.agent_profile_id
    OR a2.agent_deployment_id IS DISTINCT FROM a.agent_deployment_id THEN
   RAISE EXCEPTION 'actor binding changed during idempotency wait' USING ERRCODE='SAM08';
 END IF;
 a:=a2;
 PERFORM oms_private.assert_control_actor(n,a,w.workspace_id,'record_merge_result',w.project_id);
 IF r.o_replay THEN
   RETURN r.o_saved_result||oms.get_merge_dispatch_state(au.id)||jsonb_build_object('replayed',true,'fresh_claim',false);
 END IF;
 -- All writers hold the canonical PR and work-item locks. Keep append-only chronology strict.
 SELECT greatest(n,coalesce(max(m.recorded_at)+interval '1 microsecond',n)) INTO n
   FROM oms.merge_result m WHERE m.merge_authorization_id=au.id;
 IF p_outcome IS NULL OR p_outcome NOT IN ('dispatched','merged','not_merged','ambiguous','reconciled_merged','reconciled_not_merged') THEN
   RAISE EXCEPTION 'invalid merge outcome' USING ERRCODE='SAM03';
 END IF;
 IF p_result_hash IS NULL OR p_result_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid result hash' USING ERRCODE='SAM03';END IF;
 IF p_outcome IN ('merged','reconciled_merged') THEN
   IF p_merge_sha IS NULL OR p_merge_sha !~ '^[0-9a-f]{40}$' THEN RAISE EXCEPTION 'merge sha required' USING ERRCODE='SAM03';END IF;
 ELSIF p_merge_sha IS NOT NULL THEN
   RAISE EXCEPTION 'merge sha only allowed for merged outcomes' USING ERRCODE='SAM03';
 END IF;
 PERFORM oms_private.check_text('summary',p_summary,0,4000);
 PERFORM oms_private.assert_redacted_json('merge result text',jsonb_build_object('summary',p_summary),16384,'object');
 v_observed:=coalesce(p_observed_at,n);
 IF v_observed>n+interval '5 seconds' OR v_observed<au.verified_at-interval '1 day' THEN
   RAISE EXCEPTION 'invalid observation time' USING ERRCODE='SAM03';
 END IF;

 IF p_outcome='dispatched' THEN
   -- Findings 9/10: the dispatch claim is persisted BEFORE the GitHub call. It requires a live authorization,
   -- an accepted work item, no other open dispatch for the repo/PR, and no earlier merge. The work_item row lock
   -- above serializes concurrent claims for the same work item; the unique indexes serialize per authorization/PR.
   IF au.expires_at<=n THEN RAISE EXCEPTION 'merge authorization expired' USING ERRCODE='SAM02';END IF;
   IF au.completed_at IS NOT NULL THEN RAISE EXCEPTION 'merge authorization completed' USING ERRCODE='SAM02';END IF;
   IF w.status IS DISTINCT FROM 'done' THEN RAISE EXCEPTION 'work item is not accepted' USING ERRCODE='SAM02';END IF;
   IF p_merge_sha IS NOT NULL OR p_reconciles_merge_result_id IS NOT NULL THEN
     RAISE EXCEPTION 'dispatch records carry no merge sha or reconciliation' USING ERRCODE='SAM03';
   END IF;
   SELECT m.id INTO v_dispatch FROM oms.merge_result m WHERE m.merge_authorization_id=au.id AND m.outcome='dispatched';
   IF FOUND THEN
     v_result:=oms.get_merge_dispatch_state(au.id)||jsonb_build_object('merge_result_id',v_dispatch,
       'outcome','dispatched','replayed',true,'fresh_claim',false);
     PERFORM oms_private.idempotency_commit(n,a.principal_id,'record_merge_result',p_idempotency_key,h,v_result);
     RETURN v_result;
   END IF;
   -- Revalidate the exact stored approval and reviewed artifact at the claim boundary.
   SELECT d.* INTO ad FROM oms.approval_decision d WHERE d.id=au.approval_decision_id;
   SELECT q.* INTO req FROM oms.approval_request q WHERE q.id=ad.approval_request_id;
   IF ad.id IS NULL OR req.id IS NULL OR ad.decision IS DISTINCT FROM 'approved'
      OR ad.id IS DISTINCT FROM (SELECT d.id FROM oms.approval_decision d WHERE d.approval_request_id=req.id
                                ORDER BY d.decided_at DESC,d.id DESC LIMIT 1)
      OR req.status IS DISTINCT FROM 'approved' OR req.subject_type IS DISTINCT FROM 'deliverable'
      OR req.subject_id IS DISTINCT FROM w.id OR req.subject_version IS DISTINCT FROM au.execution_attempt_id::text
      OR req.workspace_id IS DISTINCT FROM w.workspace_id OR req.project_id IS DISTINCT FROM w.project_id
      OR req.subject_hash IS DISTINCT FROM au.manifest_hash THEN
     RAISE EXCEPTION 'approval changed before dispatch' USING ERRCODE='SAM12';
   END IF;
   SELECT rv.* INTO rev FROM oms.review_assignment rv WHERE rv.id=au.review_assignment_id;
   SELECT ea.* INTO att FROM oms.execution_attempt ea WHERE ea.id=au.execution_attempt_id;
   SELECT max(c.criteria_version) INTO v_version FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id;
   IF att.status IS DISTINCT FROM 'succeeded' OR att.work_item_id IS DISTINCT FROM w.id
      OR att.id IS DISTINCT FROM (SELECT ea.id FROM oms.execution_attempt ea WHERE ea.work_item_id=w.id ORDER BY ea.attempt_number DESC LIMIT 1)
      OR rev.work_item_id IS DISTINCT FROM w.id OR rev.execution_attempt_id IS DISTINCT FROM att.id
      OR rev.status IS DISTINCT FROM 'completed' OR rev.recommendation IS DISTINCT FROM 'accept'
      OR rev.reviewed_evidence_id IS DISTINCT FROM au.manifest_evidence_id
      OR rev.reviewed_subject_hash IS DISTINCT FROM au.manifest_hash OR rev.criteria_version IS DISTINCT FROM v_version
      OR req.requested_by IS DISTINCT FROM rev.reviewer_principal_id
      OR EXISTS(SELECT 1 FROM oms.evidence_ref newer WHERE newer.supersedes_id=au.manifest_evidence_id)
      OR EXISTS(SELECT 1 FROM oms.review_assignment rv WHERE rv.execution_attempt_id=att.id AND rv.status='completed'
                AND rv.recommendation<>'accept' AND rv.completed_at>=rev.completed_at)
      OR EXISTS(SELECT 1 FROM oms.quality_finding q WHERE q.work_item_id=w.id AND q.status='open' AND q.severity IN ('critical','high'))
      OR NOT EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=v_version AND c.required)
      OR EXISTS(SELECT 1 FROM oms.acceptance_criterion c WHERE c.work_item_id=w.id AND c.criteria_version=v_version AND c.required
          AND NOT EXISTS(SELECT 1 FROM oms.criterion_result cr WHERE cr.execution_attempt_id=att.id
              AND cr.acceptance_criterion_id=c.id AND cr.reviewer_id=rev.reviewer_principal_id
              AND cr.result IN ('met','not_applicable') AND (cr.result<>'not_applicable' OR btrim(cr.rationale)<>''))) THEN
     RAISE EXCEPTION 'reviewed artifact or acceptance state changed' USING ERRCODE='SAM14';
   END IF;
   IF NOT EXISTS(SELECT 1 FROM oms.principal pr WHERE pr.id=ad.approver_id AND pr.status='active' AND pr.principal_type='human')
      OR NOT EXISTS(SELECT 1 FROM oms.db_login_binding b WHERE b.principal_id=ad.approver_id
          AND b.capacity='human' AND b.principal_type='human' AND NOT b.can_execute AND NOT b.can_review
          AND b.admitted_at IS NOT NULL AND b.admitted_at<=n AND b.valid_from<=n
          AND (b.expires_at IS NULL OR b.expires_at>n) AND (b.revoked_at IS NULL OR b.revoked_at>n))
      OR NOT EXISTS(SELECT 1 FROM oms.workspace_membership wm
           JOIN oms.api_allowed_approval_role ar ON ar.role_id=wm.role_id AND ar.revoked_at IS NULL
           JOIN oms.role_definition rd ON rd.id=wm.role_id AND rd.status='active'
          WHERE wm.workspace_id=w.workspace_id AND wm.principal_id=ad.approver_id AND wm.valid_from<=n
            AND (wm.valid_until IS NULL OR wm.valid_until>n)) THEN
     RAISE EXCEPTION 'human approver authority changed before dispatch' USING ERRCODE='SAM13';
   END IF;
   IF EXISTS(SELECT 1 FROM oms.merge_result m WHERE lower(m.repo)=lower(au.repo) AND m.pr_number=au.pr_number
      AND m.outcome IN ('merged','reconciled_merged')) THEN
     RAISE EXCEPTION 'pull request is already merged' USING ERRCODE='SAM02';
   END IF;
   IF EXISTS(SELECT 1 FROM oms.merge_result m WHERE lower(m.repo)=lower(au.repo) AND m.pr_number=au.pr_number AND m.outcome='dispatched'
      AND NOT EXISTS(SELECT 1 FROM oms.merge_result x WHERE x.merge_authorization_id=m.merge_authorization_id
                      AND x.outcome IN ('merged','not_merged','reconciled_merged','reconciled_not_merged'))) THEN
     RAISE EXCEPTION 'unresolved merge dispatch must be reconciled first' USING ERRCODE='SAM02';
   END IF;
 ELSIF p_outcome IN ('merged','not_merged','ambiguous') THEN
   -- Finding 10: outcomes may be recorded AFTER the authorization expired, but only for a persisted dispatch.
   IF NOT EXISTS(SELECT 1 FROM oms.merge_result m WHERE m.merge_authorization_id=au.id AND m.outcome='dispatched') THEN
     RAISE EXCEPTION 'no persisted dispatch for this authorization' USING ERRCODE='SAM02';
   END IF;
   IF EXISTS(SELECT 1 FROM oms.merge_result m WHERE m.merge_authorization_id=au.id
      AND m.outcome NOT IN ('reconciled_merged','reconciled_not_merged') AND m.outcome<>'dispatched') THEN
     RAISE EXCEPTION 'authorization already has a primary result' USING ERRCODE='SAM02';
   END IF;
   IF p_outcome='merged' AND EXISTS(SELECT 1 FROM oms.merge_result m WHERE lower(m.repo)=lower(au.repo) AND m.pr_number=au.pr_number
      AND m.outcome IN ('merged','reconciled_merged')) THEN
     RAISE EXCEPTION 'pull request is already merged' USING ERRCODE='SAM02';
   END IF;
 ELSE
   -- Finding 10: reconciliation may reference an ambiguous result OR an orphaned dispatch (crash between the
   -- external call and the write) that has no primary result yet.
   IF p_reconciles_merge_result_id IS NULL THEN RAISE EXCEPTION 'reconciliation reference required' USING ERRCODE='SAM03';END IF;
   SELECT m.* INTO v_ref FROM oms.merge_result m WHERE m.id=p_reconciles_merge_result_id
      AND m.merge_authorization_id=au.id AND (m.outcome='ambiguous' OR (m.outcome='dispatched'
        AND NOT EXISTS(SELECT 1 FROM oms.merge_result y WHERE y.merge_authorization_id=au.id
                        AND y.outcome IN ('merged','not_merged','ambiguous'))));
   -- No row lock needed: merge_result is append-only and the work_item row lock above serializes writers.
   IF NOT FOUND THEN RAISE EXCEPTION 'reconcilable dispatch not available' USING ERRCODE='SAM02';END IF;
   IF p_outcome='reconciled_merged' AND EXISTS(SELECT 1 FROM oms.merge_result m WHERE lower(m.repo)=lower(au.repo) AND m.pr_number=au.pr_number
      AND m.outcome IN ('merged','reconciled_merged')) THEN
     RAISE EXCEPTION 'pull request is already merged' USING ERRCODE='SAM02';
   END IF;
 END IF;

 INSERT INTO oms.evidence_ref(id,work_item_id,execution_attempt_id,evidence_type,external_system,external_id,url,title,
   content_hash,classification,verified_by,verified_at,created_at,produced_by,recorded_db_role,supersedes_id)
 VALUES(v_evidence,au.work_item_id,au.execution_attempt_id,'github','sam.merge_result',au.repo||'#'||au.pr_number::text,NULL,
   'merge result '||p_outcome,p_result_hash,'internal',NULL,NULL,n,a.principal_id,SESSION_USER,NULL);

 INSERT INTO oms.merge_result(id,merge_authorization_id,work_item_id,execution_attempt_id,repo,pr_number,outcome,merge_sha,
   reconciles_merge_result_id,result_evidence_id,recorded_by_principal_id,recorded_db_role,observed_at,recorded_at,
   reconciled_at,reconciled_by,reconciliation_evidence)
 VALUES(v_result_id,au.id,au.work_item_id,au.execution_attempt_id,au.repo,au.pr_number,p_outcome,p_merge_sha,
   p_reconciles_merge_result_id,v_evidence,a.principal_id,SESSION_USER,v_observed,n,
   CASE WHEN p_outcome IN ('reconciled_merged','reconciled_not_merged') THEN n END,
   CASE WHEN p_outcome IN ('reconciled_merged','reconciled_not_merged') THEN a.principal_id END,
   CASE WHEN p_outcome IN ('reconciled_merged','reconciled_not_merged') THEN coalesce(p_summary,p_result_hash) END);
 IF p_outcome IN ('merged','not_merged','reconciled_merged','reconciled_not_merged') THEN
   UPDATE oms.merge_authorization
      SET completed_at=clock_timestamp()
    WHERE id=au.id AND completed_at IS NULL;
 END IF;

 -- Ambiguous outcomes create a merge_ambiguous blocker tied to this merge_result through its result evidence reference.
 -- Finding 10: integration incident evidence using the real oms.blocker columns. An ambiguous or refused merge opens a
 -- technical blocker tied to the bot's own evidence; a reconciliation resolves the blocker opened for the reconciled row.
 -- The work_item status is NOT changed: 'done' keeps meaning "deliverable accepted", never "merged".
 IF p_outcome IN ('ambiguous','not_merged') THEN
   INSERT INTO oms.blocker(work_item_id,execution_attempt_id,title,details,blocker_type,status,opened_at,evidence_ref,created_at,updated_at)
   VALUES(au.work_item_id,au.execution_attempt_id,'Merge '||p_outcome||' for '||au.repo||'#'||au.pr_number::text,
     left(p_summary,2000),CASE WHEN p_outcome='ambiguous' THEN 'merge_ambiguous' ELSE 'technical' END,'open',n,v_result_id::text,n,n);
 ELSIF p_outcome IN ('reconciled_merged','reconciled_not_merged') THEN
   -- v_ref is the ORIGINAL ambiguous/dispatched row selected by p_reconciles_merge_result_id;
   -- the blocker points to that row's id, not the new reconciliation row or its evidence.
   UPDATE oms.blocker SET status='resolved',resolved_at=n,resolution='Reconciled from GitHub: '||p_outcome
    WHERE work_item_id=au.work_item_id
      AND execution_attempt_id=au.execution_attempt_id
      AND blocker_type='merge_ambiguous'
      AND status='open' AND resolved_at IS NULL
      AND evidence_ref=v_ref.id::text;
   IF v_ref.outcome='dispatched' THEN
     -- Orphaned dispatch (crash between call and write): record the incident even though it is reconciled now.
     INSERT INTO oms.blocker(work_item_id,execution_attempt_id,title,details,blocker_type,status,opened_at,resolved_at,resolution,evidence_ref,created_at,updated_at)
     VALUES(au.work_item_id,au.execution_attempt_id,'Orphaned merge dispatch for '||au.repo||'#'||au.pr_number::text,
       left(p_summary,2000),'technical','resolved',n,n,'Reconciled from GitHub: '||p_outcome,v_evidence::text,n,n);
   END IF;
 END IF;
 -- Finding 10: distinct event type per outcome (merge_dispatched, merge_ambiguous, merge_not_merged, ...).
 PERFORM oms_private.append_work_item_event(n,au.work_item_id,'merge_'||p_outcome,a.principal_id,w.status,w.status,
   left(p_summary,1500),'ADR-006',v_evidence::text,
   jsonb_build_object('merge_result_id',v_result_id,'outcome',p_outcome,'pr_number',au.pr_number));
 PERFORM oms_private.append_audit(n,a.principal_id,'merge_result_recorded','merge_result',v_result_id,
   p_evidence_ref=>v_evidence::text,
   p_payload=>jsonb_build_object('permit_ref',au.id,'outcome',p_outcome,'pr_number',au.pr_number,'result_hash',p_result_hash));

 v_result:=jsonb_build_object('merge_result_id',v_result_id,'merge_authorization_id',au.id,'work_item_id',au.work_item_id,
   'outcome',p_outcome,'evidence_id',v_evidence,'authorization_id',au.id,
   'repo',lower(au.repo),'pr_number',au.pr_number,'base_branch',au.base_branch,'expected_head_sha',au.head_sha,
   'manifest_hash',au.manifest_hash,'latest_outcome',p_outcome,'replayed',false,'fresh_claim',p_outcome='dispatched');
 PERFORM oms_private.idempotency_commit(n,a.principal_id,'record_merge_result',p_idempotency_key,h,v_result);
 RETURN v_result;
EXCEPTION
 WHEN query_canceled THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_merge_result', SQLSTATE;
  RAISE;
 WHEN OTHERS THEN
  RAISE LOG 'SAM_API_FAILURE session_user=% operation=% sqlstate=%', SESSION_USER, 'record_merge_result', SQLSTATE;
  RAISE;
END
$_$;

-- -----------------------------------------------------------------------------
-- 8. Ownership, PUBLIC revocation, exact grants, post-checks
-- -----------------------------------------------------------------------------
DO $acl$
DECLARE
  v_owner text := current_setting('oms.api_owner');
  v_tab   text := current_setting('oms.table_owner');
  v_ctl   text := current_setting('oms.control_group');
  v_mrg   text := current_setting('oms.merge_group');
  v_fn    text;
  v_control_usage_preexisting boolean;
BEGIN
  -- Record direct schema provenance so rollback in another maintenance session can preserve prior rights.
  SELECT EXISTS(SELECT 1 FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) x
    WHERE n.nspname='oms' AND x.grantee=(SELECT oid FROM pg_roles WHERE rolname=v_ctl)
      AND x.privilege_type='USAGE') INTO v_control_usage_preexisting;
  -- No private-schema or runtime table privilege is introduced.
  IF NOT v_control_usage_preexisting THEN
    EXECUTE format('GRANT USAGE ON SCHEMA oms TO %I',v_ctl);
  END IF;
  -- Tables: table owner (sam_oms_owner in the captured catalog). Access only through definer functions.
  -- Finding 2: revoke the schema-default grants that sam_app/sam_reader receive on new oms tables.
  EXECUTE format('ALTER TABLE oms.api_allowed_control_role OWNER TO %I', v_tab);
  EXECUTE format('ALTER TABLE oms.merge_authorization OWNER TO %I', v_tab);
  EXECUTE format('ALTER TABLE oms.merge_result OWNER TO %I', v_tab);
  REVOKE ALL ON oms.api_allowed_control_role, oms.merge_authorization, oms.merge_result FROM PUBLIC, sam_app, sam_reader, sam_verify;
  -- The API owner reads and inserts merge records and sets completed_at on terminal outcomes.
  EXECUTE format('GRANT SELECT ON oms.api_allowed_control_role TO %I', v_owner);
  EXECUTE format('GRANT SELECT, INSERT ON oms.merge_authorization, oms.merge_result TO %I', v_owner);
  EXECUTE format('GRANT UPDATE (completed_at) ON oms.merge_authorization TO %I', v_owner);
  EXECUTE format('ALTER TABLE oms.review_assignment_deployment OWNER TO %I', v_tab);
  REVOKE ALL ON oms.review_assignment_deployment FROM PUBLIC, sam_app, sam_reader, sam_verify;
  EXECUTE format('GRANT SELECT, INSERT ON oms.review_assignment_deployment TO %I', v_owner);
  EXECUTE format('ALTER FUNCTION oms_private.guard_pinned_criteria_version() OWNER TO %I', v_tab);
  EXECUTE format('ALTER FUNCTION oms_private.guard_control_role_update() OWNER TO %I', v_tab);

  -- Helpers: table owner; EXECUTE only for the API owner (definers call them), never PUBLIC.
  EXECUTE format('ALTER FUNCTION oms_private.guard_control_role_update() OWNER TO %I', v_tab);
  EXECUTE format('ALTER FUNCTION oms_private.guard_merge_authorization_update() OWNER TO %I', v_tab);
  EXECUTE format('ALTER FUNCTION oms_private.validate_merge_result_transition() OWNER TO %I', v_tab);
  EXECUTE format('ALTER FUNCTION oms_private.assert_control_actor(timestamptz,oms.db_login_binding,uuid,text,uuid) OWNER TO %I', v_tab);
  EXECUTE format('ALTER FUNCTION oms_private.assert_admitted_agent(timestamptz,uuid,uuid,uuid,text) OWNER TO %I', v_tab);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms_private.assert_control_actor(timestamptz,oms.db_login_binding,uuid,text,uuid) TO %I', v_owner);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms_private.assert_admitted_agent(timestamptz,uuid,uuid,uuid,text) TO %I', v_owner);
  REVOKE ALL ON FUNCTION oms_private.guard_control_role_update() FROM PUBLIC;
  REVOKE ALL ON FUNCTION oms_private.guard_merge_authorization_update() FROM PUBLIC;
  REVOKE ALL ON FUNCTION oms_private.validate_merge_result_transition() FROM PUBLIC;
  REVOKE ALL ON FUNCTION oms_private.assert_control_actor(timestamptz,oms.db_login_binding,uuid,text,uuid) FROM PUBLIC;
  REVOKE ALL ON FUNCTION oms_private.assert_admitted_agent(timestamptz,uuid,uuid,uuid,text) FROM PUBLIC;

  -- Public operations: owner, SECURITY DEFINER already set, PUBLIC revoked, exact group grant.
  FOREACH v_fn IN ARRAY ARRAY[
    'oms.create_pipeline_task(text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,timestamptz,timestamptz)',
    'oms.assign_reviewer(text,uuid,uuid,uuid,integer,timestamptz)',
    'oms.verify_merge_authorization(text,uuid,uuid,jsonb,integer)',
    'oms.record_merge_result(text,uuid,text,text,text,uuid,timestamptz,text)',
    'oms.reconcile_merge_result(text,uuid,boolean,text,text)',
    'oms.get_merge_dispatch_state(uuid)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', v_fn, v_owner);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
  END LOOP;
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms.create_pipeline_task(text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,timestamptz,timestamptz) TO %I', v_ctl);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms.assign_reviewer(text,uuid,uuid,uuid,integer,timestamptz) TO %I', v_ctl);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms.verify_merge_authorization(text,uuid,uuid,jsonb,integer) TO %I', v_mrg);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms.record_merge_result(text,uuid,text,text,text,uuid,timestamptz,text) TO %I', v_mrg);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms.reconcile_merge_result(text,uuid,boolean,text,text) TO %I', v_mrg);
  EXECUTE format('GRANT EXECUTE ON FUNCTION oms.get_merge_dispatch_state(uuid) TO %I', v_mrg);

  EXECUTE format('COMMENT ON FUNCTION oms.create_pipeline_task(text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,timestamptz,timestamptz) IS %L',
    jsonb_build_object('kind','OMS-008-bootstrap','control_group',v_ctl,'merge_group',v_mrg,'control_usage_preexisting',v_control_usage_preexisting)::text);
  -- Finding 2: oms_private.idempotency_begin keeps its existing owner (CREATE OR REPLACE preserves it).
END
$acl$;

DO $post$
DECLARE
  v_owner text := current_setting('oms.api_owner');
  v_bad   integer;
BEGIN
  IF has_function_privilege('public','oms.create_pipeline_task(text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,timestamptz,timestamptz)','EXECUTE')
     OR has_function_privilege('public','oms.assign_reviewer(text,uuid,uuid,uuid,integer,timestamptz)','EXECUTE')
     OR has_function_privilege('public','oms.verify_merge_authorization(text,uuid,uuid,jsonb,integer)','EXECUTE')
     OR has_function_privilege('public','oms.record_merge_result(text,uuid,text,text,text,uuid,timestamptz,text)','EXECUTE')
     OR has_function_privilege('public','oms.reconcile_merge_result(text,uuid,boolean,text,text)','EXECUTE')
     OR has_function_privilege('public','oms.get_merge_dispatch_state(uuid)','EXECUTE')
     OR has_function_privilege('public','oms_private.assert_control_actor(timestamptz,oms.db_login_binding,uuid,text,uuid)','EXECUTE')
     OR has_function_privilege('public','oms_private.assert_admitted_agent(timestamptz,uuid,uuid,uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'OMS-008 post-check: PUBLIC still has EXECUTE on an OMS-008 object';
  END IF;
  IF has_function_privilege(current_setting('oms.control_group'),'oms.record_merge_result(text,uuid,text,text,text,uuid,timestamptz,text)','EXECUTE')
     OR has_function_privilege(current_setting('oms.merge_group'),'oms.create_pipeline_task(text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,timestamptz,timestamptz)','EXECUTE') THEN
    RAISE EXCEPTION 'OMS-008 post-check: control and merge grants are crossed';
  END IF;
  IF has_table_privilege('public','oms.merge_result','SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'OMS-008 post-check: PUBLIC privilege on merge_result';
  END IF;
  SELECT count(*) INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='oms' AND p.proname IN ('create_pipeline_task','assign_reviewer','verify_merge_authorization','record_merge_result','reconcile_merge_result','get_merge_dispatch_state')
     AND (NOT p.prosecdef OR pg_get_userbyid(p.proowner) <> v_owner);
  IF v_bad<>0 THEN RAISE EXCEPTION 'OMS-008 post-check: definer or owner mismatch'; END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conname='api_request_operation_check' AND pg_get_constraintdef(oid) LIKE '%record_merge_result%')<>1 THEN
    RAISE EXCEPTION 'OMS-008 post-check: operation CHECK not extended';
  END IF;
END
$post$;

COMMIT;
