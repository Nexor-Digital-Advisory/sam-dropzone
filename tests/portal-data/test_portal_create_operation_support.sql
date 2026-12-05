-- MVP-CC-OPERATION-SUPPORT-01 checks. Run once, after migration 0005a, in a disposable clone only.
-- All writes are rolled back. No row contents are printed.

BEGIN;

-- A1: helper differs from the original only by the appended names; all 14 operations accepted
--     by idempotency_begin and by idempotency_commit / api_request_operation_check.
DO $a1$
DECLARE
  c_fn     constant regprocedure := 'oms_private.idempotency_begin(uuid, text, text, text)'::regprocedure;
  c_added  constant text := ', ''portal_create_project'', ''portal_create_task'')';
  c_ops    constant text[] := ARRAY[
    'register_attempt', 'record_tool_call', 'record_model_usage', 'attach_evidence',
    'record_review_result', 'request_handoff', 'record_human_decision', 'create_pipeline_task',
    'assign_reviewer', 'verify_merge_authorization', 'record_merge_result', 'reconcile_merge_result',
    'portal_create_project', 'portal_create_task'];
  v_def    text := pg_catalog.pg_get_functiondef(c_fn);
  v_pid    uuid;
  v_op     text;
  v_key    text;
  v_hash   text;
  v_replay boolean;
BEGIN
  IF (length(v_def) - length(replace(v_def, c_added, ''))) / length(c_added) <> 1 THEN
    RAISE EXCEPTION 'A1: appended names not found exactly once';
  END IF;
  IF encode(sha256(convert_to(replace(v_def, c_added, ')'), 'UTF8')), 'hex')
       <> 'f88c8cde0c5deed98fd212c40db334770ed0d4da19bce3e88acb2b76a0ecd01f' THEN
    RAISE EXCEPTION 'A1: helper changed beyond the appended operation names';
  END IF;

  SELECT ar.principal_id INTO v_pid FROM oms.api_request ar LIMIT 1;
  IF v_pid IS NULL THEN
    RAISE EXCEPTION 'A1: no existing principal_id available in clone';
  END IF;

  FOREACH v_op IN ARRAY c_ops LOOP
    v_key  := 'opsupport-a1-' || md5(v_op || clock_timestamp()::text);
    v_hash := encode(sha256(convert_to(v_key, 'UTF8')), 'hex');

    SELECT b.o_replay INTO v_replay FROM oms_private.idempotency_begin(v_pid, v_op, v_key, v_hash) b;
    IF v_replay IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'A1: begin did not start fresh for %', v_op;
    END IF;

    PERFORM oms_private.idempotency_commit(now(), v_pid, v_op, v_key, v_hash, '{"check":"a1"}'::jsonb);

    SELECT b.o_replay INTO v_replay FROM oms_private.idempotency_begin(v_pid, v_op, v_key, v_hash) b;
    IF v_replay IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'A1: committed request not replayed for %', v_op;
    END IF;
  END LOOP;
END
$a1$;

-- A2: unknown operation rejected by helper (SAM03) and by the CHECK constraint (23514).
--     Inner blocks catch only the expected error; assertions are raised outside them.
DO $a2$
DECLARE
  c_op    constant text := 'portal_unknown_operation';
  v_pid   uuid;
  v_key   text := 'opsupport-a2-' || md5(clock_timestamp()::text);
  v_hash  text;
  v_msg   text;
  v_con   text;
BEGIN
  v_hash := encode(sha256(convert_to(v_key, 'UTF8')), 'hex');
  SELECT ar.principal_id INTO v_pid FROM oms.api_request ar LIMIT 1;
  IF v_pid IS NULL THEN
    RAISE EXCEPTION 'A2: no existing principal_id available in clone';
  END IF;

  BEGIN
    PERFORM oms_private.idempotency_begin(v_pid, c_op, v_key, v_hash);
  EXCEPTION WHEN SQLSTATE 'SAM03' THEN
    v_msg := SQLERRM;
  END;
  IF v_msg IS DISTINCT FROM 'unknown operation' THEN
    RAISE EXCEPTION 'A2: helper did not reject unknown operation with SAM03';
  END IF;

  BEGIN
    PERFORM oms_private.idempotency_commit(now(), v_pid, c_op, v_key, v_hash, '{"check":"a2"}'::jsonb);
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
  END;
  IF v_con IS DISTINCT FROM 'api_request_operation_check' THEN
    RAISE EXCEPTION 'A2: api_request_operation_check did not reject unknown operation';
  END IF;
END
$a2$;

-- A3: helper owner, ACL and search_path unchanged; idempotency_commit untouched.
DO $a3$
DECLARE
  v_owner  text;
  v_acl    text;
  v_config text[];
BEGIN
  SELECT pg_get_userbyid(p.proowner), p.proacl::text, p.proconfig
    INTO STRICT v_owner, v_acl, v_config
    FROM pg_proc p
   WHERE p.oid = 'oms_private.idempotency_begin(uuid, text, text, text)'::regprocedure;

  IF v_owner IS DISTINCT FROM 'sam_oms_owner' THEN
    RAISE EXCEPTION 'A3: helper owner changed';
  END IF;
  IF v_acl IS DISTINCT FROM '{sam_oms_owner=X/sam_oms_owner,sam_oms_api=X/sam_oms_owner}' THEN
    RAISE EXCEPTION 'A3: helper ACL changed';
  END IF;
  IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp'] THEN
    RAISE EXCEPTION 'A3: helper search_path changed';
  END IF;

  IF encode(sha256(convert_to(pg_get_functiondef(
       'oms_private.idempotency_commit(timestamptz, uuid, text, text, text, jsonb)'::regprocedure), 'UTF8')), 'hex')
       <> '982c0186eaf27d039eaefa4c12dec6e2b4bfef570b6c50c422968a07a3a69399' THEN
    RAISE EXCEPTION 'A3: idempotency_commit definition changed';
  END IF;
END
$a3$;

ROLLBACK;
