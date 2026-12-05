-- MVP-CC-OPERATION-SUPPORT-01
-- Register portal_create_project and portal_create_task as idempotent operations.
-- Only changes: idempotency_begin allowlist and api_request_operation_check.
-- No new functions, roles, grants or table data changes.

BEGIN;

DO $migration$
DECLARE
  c_fn       constant pg_catalog.regprocedure :=
               'oms_private.idempotency_begin(uuid, text, text, text)'::pg_catalog.regprocedure;
  c_fn_sha   constant text := 'f88c8cde0c5deed98fd212c40db334770ed0d4da19bce3e88acb2b76a0ecd01f';
  c_con_sha  constant text := '096d7e62cc46de0a5dd4645f45305eb8ad218cfdc6080811df7389c23266f937';
  c_needle   constant text := '''reconcile_merge_result'') THEN';
  c_replace  constant text := '''reconcile_merge_result'', ''portal_create_project'', ''portal_create_task'') THEN';
  v_def      text;
  v_new      text;
  v_con      text;
BEGIN
  -- Drift guards: abort before any change if either current definition differs.
  v_def := pg_catalog.pg_get_functiondef(c_fn);
  IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_def, 'UTF8')), 'hex') <> c_fn_sha THEN
    RAISE EXCEPTION 'drift: oms_private.idempotency_begin definition hash mismatch';
  END IF;

  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO STRICT v_con
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'oms.api_request'::pg_catalog.regclass
     AND c.conname = 'api_request_operation_check';
  IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_con, 'UTF8')), 'hex') <> c_con_sha THEN
    RAISE EXCEPTION 'drift: api_request_operation_check definition hash mismatch';
  END IF;

  -- Append the two names after the existing list end; needle must occur exactly once.
  IF (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, c_needle, '')))
       / pg_catalog.length(c_needle) <> 1 THEN
    RAISE EXCEPTION 'expected exactly one allowlist needle in idempotency_begin';
  END IF;
  v_new := pg_catalog.replace(v_def, c_needle, c_replace);

  -- CREATE OR REPLACE keeps owner and ACL; search_path is part of the definition text.
  EXECUTE v_new;

  IF pg_catalog.pg_get_functiondef(c_fn) <> v_new THEN
    RAISE EXCEPTION 'idempotency_begin definition not applied as expected';
  END IF;
END
$migration$;

ALTER TABLE oms.api_request
  DROP CONSTRAINT api_request_operation_check,
  ADD CONSTRAINT api_request_operation_check CHECK (operation = ANY (ARRAY[
    'register_attempt'::text, 'record_tool_call'::text, 'record_model_usage'::text,
    'attach_evidence'::text, 'record_review_result'::text, 'request_handoff'::text,
    'record_human_decision'::text, 'create_pipeline_task'::text, 'assign_reviewer'::text,
    'verify_merge_authorization'::text, 'record_merge_result'::text, 'reconcile_merge_result'::text,
    'portal_create_project'::text, 'portal_create_task'::text
  ]));

COMMIT;
