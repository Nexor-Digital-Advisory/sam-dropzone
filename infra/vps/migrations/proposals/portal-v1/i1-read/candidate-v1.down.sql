\set ON_ERROR_STOP on
\if :{?expected_database}
\else
\echo 'BLOCKED: expected_database required'
\quit 3
\endif
-- Review checksum/diff and dependent consumers before running. Never CASCADE.
BEGIN;
SELECT set_config('sam.i1.expected_database', :'expected_database', true);
DO $guard$ BEGIN
 IF current_database()<>current_setting('sam.i1.expected_database') THEN RAISE EXCEPTION 'wrong database'; END IF;
 IF obj_description(to_regprocedure('oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text)'),'pg_proc') IS DISTINCT FROM 'OMS-I1-READ-ENABLEMENT-001 candidate-v1' THEN RAISE EXCEPTION 'unexpected function release'; END IF;
END $guard$;
DROP FUNCTION oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text) RESTRICT;
-- No role/schema/table grants were changed by UP. Existing business data/bindings are preserved.
COMMIT;
