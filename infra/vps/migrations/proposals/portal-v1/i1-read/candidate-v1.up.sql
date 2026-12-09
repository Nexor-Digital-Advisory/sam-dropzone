\set ON_ERROR_STOP on
-- Explicit arguments: expected_database, reader_role, function_owner. No credentials in arguments.
\if :{?expected_database}
\else
\echo 'BLOCKED: expected_database required'
\quit 3
\endif
\if :{?reader_role}
\else
\echo 'BLOCKED: reader_role required'
\quit 3
\endif
\if :{?function_owner}
\else
\echo 'BLOCKED: function_owner required'
\quit 3
\endif
BEGIN;
SELECT set_config('sam.i1.expected_database', :'expected_database', true);
SELECT set_config('sam.i1.reader_role', :'reader_role', true);
SELECT set_config('sam.i1.function_owner', :'function_owner', true);
DO $guard$
DECLARE r pg_catalog.pg_roles; o pg_catalog.pg_roles;
BEGIN
 IF current_database()<>current_setting('sam.i1.expected_database') THEN RAISE EXCEPTION 'wrong database'; END IF;
 IF current_setting('server_version_num')::integer NOT BETWEEN 160000 AND 169999 THEN RAISE EXCEPTION 'PostgreSQL 16 catalog must be reconciled'; END IF;
 SELECT * INTO STRICT r FROM pg_catalog.pg_roles WHERE rolname=current_setting('sam.i1.reader_role');
 SELECT * INTO STRICT o FROM pg_catalog.pg_roles WHERE rolname=current_setting('sam.i1.function_owner');
 IF r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR r.oid=o.oid THEN RAISE EXCEPTION 'unsafe reader role'; END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) THEN RAISE EXCEPTION 'reader membership/SET ROLE closure requires reconciliation; candidate assumes standalone role'; END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles inherited WHERE inherited.oid<>r.oid AND pg_has_role(r.oid,inherited.oid,'MEMBER') AND (inherited.rolsuper OR inherited.rolcreaterole OR inherited.rolcreatedb OR inherited.rolreplication OR inherited.rolbypassrls)) THEN RAISE EXCEPTION 'unsafe role membership/SET ROLE path'; END IF;
 IF o.rolsuper OR o.rolcanlogin OR o.rolbypassrls THEN RAISE EXCEPTION 'owner must be existing nonlogin non-superuser role'; END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('oms','oms_private') AND c.relkind IN ('r','p','v','m') AND (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE'))) THEN RAISE EXCEPTION 'reader has direct business privileges: review ACL; no automatic revoke'; END IF;
 IF has_schema_privilege(r.oid,'oms','CREATE') OR has_schema_privilege(r.oid,'oms_private','CREATE') THEN RAISE EXCEPTION 'reader can create objects'; END IF;
 IF NOT has_schema_privilege(r.oid,'oms','USAGE') THEN RAISE EXCEPTION 'existing schema USAGE required; request exact separate grant/rollback if absent'; END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('oms','oms_private') AND p.prokind='f' AND has_function_privilege(r.oid,p.oid,'EXECUTE')) THEN RAISE EXCEPTION 'reader can execute other routines, including PUBLIC; ACL review required'; END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='oms' AND p.proname IN ('portal_list_projects','portal_list_tasks')) THEN RAISE EXCEPTION 'existing portal readers require reuse/signature reconciliation before this candidate'; END IF;
 IF to_regprocedure('oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text)') IS NOT NULL THEN RAISE EXCEPTION 'candidate function exists; do not overwrite'; END IF;
END $guard$;
-- Candidate local migration. NOT APPLIED TO OMS. Uses existing oms/integration_binding.
-- Service authentication is trusted-server delegated; p_actor NEVER comes from HTTP input.
-- Existing binding must explicitly admit SESSION_USER, requester, operation, rows/projects/fields.
CREATE FUNCTION oms.portal_i1_read(p_binding uuid,p_actor uuid,p_workspace uuid,p_operation text,
  p_limit integer DEFAULT 50,p_after uuid DEFAULT NULL,p_project uuid DEFAULT NULL,p_id uuid DEFAULT NULL,p_code text DEFAULT NULL,p_source text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $reader$
DECLARE v_resources jsonb; v_resource text; v_config jsonb; v_fields jsonb; v_result jsonb;
BEGIN
  IF p_binding IS NULL OR p_actor IS NULL OR p_workspace IS NULL OR p_operation IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 OR length(p_code)>80 THEN
    RAISE EXCEPTION 'invalid read request' USING ERRCODE='22023'; END IF;
  v_resource := CASE p_operation WHEN 'DA-01' THEN 'identity'
    WHEN 'DA-02' THEN 'identity'
    WHEN 'DA-03' THEN 'identity'
    WHEN 'DA-04' THEN 'projects'
    WHEN 'DA-05' THEN 'trace'
    WHEN 'DA-06' THEN 'projects'
    WHEN 'DA-07' THEN 'projects'
    WHEN 'DA-08' THEN 'tasks'
    WHEN 'DA-09' THEN 'projects'
    WHEN 'DA-10' THEN 'tasks'
    WHEN 'DA-11' THEN 'tasks'
    WHEN 'DA-12' THEN 'agents'
    WHEN 'DA-13' THEN 'agents'
    WHEN 'DA-14' THEN 'agents'
    WHEN 'DA-15' THEN 'deployments'
    WHEN 'DA-16' THEN 'deployments'
    WHEN 'DA-17' THEN 'agents'
    WHEN 'DA-18' THEN 'blockers'
    WHEN 'DA-19' THEN 'blockers'
    WHEN 'DA-20' THEN 'blockers'
    WHEN 'DA-21' THEN 'blockers'
    WHEN 'DA-22' THEN 'blockers'
    WHEN 'DA-23' THEN 'references'
    WHEN 'DA-24' THEN 'versions'
    WHEN 'DA-25' THEN 'evidence'
    WHEN 'DA-26' THEN 'references'
    WHEN 'DA-27' THEN 'projects' ELSE NULL END;
  IF v_resource IS NULL THEN RAISE EXCEPTION 'invalid read request' USING ERRCODE='22023'; END IF;
  IF p_source IS NOT NULL THEN
    IF NOT (p_source = ANY(CASE p_operation WHEN 'DA-01' THEN ARRAY['identity']
    WHEN 'DA-02' THEN ARRAY['identity']
    WHEN 'DA-03' THEN ARRAY['identity']
    WHEN 'DA-04' THEN ARRAY['projects']
    WHEN 'DA-05' THEN ARRAY['trace','approvals','decisions']
    WHEN 'DA-06' THEN ARRAY['projects']
    WHEN 'DA-07' THEN ARRAY['projects']
    WHEN 'DA-08' THEN ARRAY['tasks']
    WHEN 'DA-09' THEN ARRAY['projects','tasks','blockers','references']
    WHEN 'DA-10' THEN ARRAY['tasks']
    WHEN 'DA-11' THEN ARRAY['tasks','attempts','criteria','assessments','blockers','evidence']
    WHEN 'DA-12' THEN ARRAY['agents']
    WHEN 'DA-13' THEN ARRAY['agents','deployments']
    WHEN 'DA-14' THEN ARRAY['agents']
    WHEN 'DA-15' THEN ARRAY['deployments']
    WHEN 'DA-16' THEN ARRAY['deployments']
    WHEN 'DA-17' THEN ARRAY['agents']
    WHEN 'DA-18' THEN ARRAY['blockers']
    WHEN 'DA-19' THEN ARRAY['blockers']
    WHEN 'DA-20' THEN ARRAY['blockers','relations','tasks']
    WHEN 'DA-21' THEN ARRAY['blockers']
    WHEN 'DA-22' THEN ARRAY['blockers','evidence']
    WHEN 'DA-23' THEN ARRAY['references']
    WHEN 'DA-24' THEN ARRAY['versions','references']
    WHEN 'DA-25' THEN ARRAY['evidence','assessments','attempts']
    WHEN 'DA-26' THEN ARRAY['references']
    WHEN 'DA-27' THEN ARRAY['projects'] ELSE ARRAY[]::text[] END)) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
    v_resource := p_source;
  END IF;
  SELECT b.allowed_resources INTO v_resources FROM oms.integration_binding b
    WHERE b.id=p_binding AND b.scope_type='workspace' AND b.scope_id=p_workspace
      AND b.status='verified' AND b.verified_at IS NOT NULL AND b.verified_at<=statement_timestamp()
      AND b.allowed_operations @> ARRAY[p_operation]
      AND b.allowed_resources->>'db_role'=SESSION_USER::text
      AND jsonb_typeof(b.allowed_resources->'requester_principal_ids')='array'
      AND b.allowed_resources->'requester_principal_ids' ? p_actor::text;
  IF v_resources IS NULL OR NOT EXISTS (
    SELECT 1 FROM oms.workspace_membership m JOIN oms.principal a ON a.id=m.principal_id
    JOIN oms.role_definition rd ON rd.id=m.role_id AND rd.status='active'
    JOIN oms.workspace ws ON ws.id=m.workspace_id AND ws.status='active'
    WHERE m.principal_id=p_actor AND m.workspace_id=p_workspace AND a.principal_type='human' AND a.status='active'
      AND m.valid_from<=statement_timestamp() AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())
  ) THEN RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
  v_config := v_resources#>ARRAY['resources',v_resource]; v_fields := v_config->'fields';
  IF jsonb_typeof(v_config) IS DISTINCT FROM 'object' OR jsonb_typeof(v_fields) IS DISTINCT FROM 'array' OR NOT (v_fields ? 'id') OR jsonb_typeof(v_config->'fields') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
  IF (v_config->>'all_rows') IS DISTINCT FROM 'true' AND jsonb_typeof(v_config->'row_ids') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
  IF v_resource IN ('projects','tasks','trace','blockers','relations','attempts','criteria','approvals','decisions','references','versions','evidence','assessments')
    AND (v_resources->>'all_projects') IS DISTINCT FROM 'true' AND jsonb_typeof(v_resources->'project_ids') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
  IF v_resource = 'identity' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','principal_type','display_name','status','updated_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'principal_type' THEN jsonb_build_object('principal_type',r.principal_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'display_name' THEN jsonb_build_object('display_name',r.display_name) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END) AS item
      FROM oms.principal r
      WHERE r.id = p_actor AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'projects' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','workspace_id','code','name','objective','status','priority','owner_principal_id','target_date','updated_at','owner','owner_label'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
    IF v_fields ? 'owner' AND NOT (v_fields ? 'owner_principal_id') THEN RAISE EXCEPTION 'owner projection requires authorized reference' USING ERRCODE='42501'; END IF;
    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'workspace_id' THEN jsonb_build_object('workspace_id',r.workspace_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'code' THEN jsonb_build_object('code',r.code) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'name' THEN jsonb_build_object('name',r.name) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'objective' THEN jsonb_build_object('objective',r.objective) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'priority' THEN jsonb_build_object('priority',r.priority) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'owner_principal_id' THEN jsonb_build_object('owner_principal_id',r.owner_principal_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'target_date' THEN jsonb_build_object('target_date',r.target_date) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'owner' THEN jsonb_build_object('owner',CASE
    WHEN r.owner_principal_id IS NULL AND jsonb_typeof(v_config#>ARRAY['owner_absence_evidence',r.id::text])='string' AND length(v_config#>>ARRAY['owner_absence_evidence',r.id::text])>0 THEN jsonb_build_object('state','absence_confirmed','label',NULL,'evidence_ref',v_config#>>ARRAY['owner_absence_evidence',r.id::text])
    WHEN r.owner_principal_id IS NULL THEN jsonb_build_object('state','unknown','label',NULL)
    WHEN NOT (v_fields ? 'owner_principal_id') THEN jsonb_build_object('state','unknown','label',NULL)
    WHEN v_fields ? 'owner_label' AND op.display_name IS NOT NULL THEN jsonb_build_object('state','confirmed_named','ref',r.owner_principal_id,'label',op.display_name)
    ELSE jsonb_build_object('state','confirmed_unnamed','ref',r.owner_principal_id,'label',NULL) END) ELSE '{}'::jsonb END) AS item
      FROM oms.project r LEFT JOIN oms.principal op ON op.id=r.owner_principal_id
      WHERE r.workspace_id = p_workspace AND (p_project IS NULL OR r.id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (r.id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=r.id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (r.id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND (p_code IS NULL OR r.code=p_code)
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'tasks' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','workspace_id','project_id','code','title','work_type','status','priority','owner_id','target_at','updated_at','owner','owner_label'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
    IF v_fields ? 'owner' AND NOT (v_fields ? 'owner_id') THEN RAISE EXCEPTION 'owner projection requires authorized reference' USING ERRCODE='42501'; END IF;
    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'workspace_id' THEN jsonb_build_object('workspace_id',r.workspace_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'project_id' THEN jsonb_build_object('project_id',r.project_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'code' THEN jsonb_build_object('code',r.code) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'title' THEN jsonb_build_object('title',r.title) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'work_type' THEN jsonb_build_object('work_type',r.work_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'priority' THEN jsonb_build_object('priority',r.priority) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'owner_id' THEN jsonb_build_object('owner_id',r.owner_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'target_at' THEN jsonb_build_object('target_at',r.target_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'owner' THEN jsonb_build_object('owner',CASE
    WHEN r.owner_id IS NULL AND jsonb_typeof(v_config#>ARRAY['owner_absence_evidence',r.id::text])='string' AND length(v_config#>>ARRAY['owner_absence_evidence',r.id::text])>0 THEN jsonb_build_object('state','absence_confirmed','label',NULL,'evidence_ref',v_config#>>ARRAY['owner_absence_evidence',r.id::text])
    WHEN r.owner_id IS NULL THEN jsonb_build_object('state','unknown','label',NULL)
    WHEN NOT (v_fields ? 'owner_id') THEN jsonb_build_object('state','unknown','label',NULL)
    WHEN v_fields ? 'owner_label' AND op.display_name IS NOT NULL THEN jsonb_build_object('state','confirmed_named','ref',r.owner_id,'label',op.display_name)
    ELSE jsonb_build_object('state','confirmed_unnamed','ref',r.owner_id,'label',NULL) END) ELSE '{}'::jsonb END) AS item
      FROM oms.work_item r LEFT JOIN oms.principal op ON op.id=r.owner_id
      WHERE r.workspace_id = p_workspace AND (p_project IS NULL OR r.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (r.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=r.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (r.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND (p_code IS NULL OR r.code=p_code)
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'trace' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','work_item_id','event_type','previous_status','new_status','actor_id','occurred_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'work_item_id' THEN jsonb_build_object('work_item_id',r.work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'event_type' THEN jsonb_build_object('event_type',r.event_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'previous_status' THEN jsonb_build_object('previous_status',r.previous_status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'new_status' THEN jsonb_build_object('new_status',r.new_status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'actor_id' THEN jsonb_build_object('actor_id',r.actor_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'occurred_at' THEN jsonb_build_object('occurred_at',r.occurred_at) ELSE '{}'::jsonb END) AS item
      FROM oms.work_item_event r JOIN oms.work_item w ON w.id = r.work_item_id
      WHERE w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'agents' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','principal_id','code','name','mandate','specialty','status','updated_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'principal_id' THEN jsonb_build_object('principal_id',r.principal_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'code' THEN jsonb_build_object('code',r.code) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'name' THEN jsonb_build_object('name',r.name) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'mandate' THEN jsonb_build_object('mandate',r.mandate) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'specialty' THEN jsonb_build_object('specialty',r.specialty) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END) AS item
      FROM oms.agent_profile r
      WHERE EXISTS (SELECT 1 FROM oms.workspace_membership am WHERE am.principal_id = r.principal_id AND am.workspace_id = p_workspace AND am.valid_from <= statement_timestamp() AND (am.valid_until IS NULL OR am.valid_until > statement_timestamp())) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text))
        AND (p_id IS NULL OR r.id=p_id) AND (p_code IS NULL OR r.code=p_code)
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'deployments' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','agent_profile_id','runtime_instance_id','deployment_code','status','deployed_version','observed_at','updated_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'agent_profile_id' THEN jsonb_build_object('agent_profile_id',r.agent_profile_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'runtime_instance_id' THEN jsonb_build_object('runtime_instance_id',r.runtime_instance_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'deployment_code' THEN jsonb_build_object('deployment_code',r.deployment_code) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'deployed_version' THEN jsonb_build_object('deployed_version',r.deployed_version) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'observed_at' THEN jsonb_build_object('observed_at',r.observed_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END) AS item
      FROM oms.agent_deployment r JOIN oms.agent_profile a ON a.id = r.agent_profile_id
      WHERE EXISTS (SELECT 1 FROM oms.workspace_membership am WHERE am.principal_id = a.principal_id AND am.workspace_id = p_workspace AND am.valid_from <= statement_timestamp() AND (am.valid_until IS NULL OR am.valid_until > statement_timestamp())) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'blockers' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','work_item_id','title','details','blocker_type','status','owner_id','opened_at','resolved_at','resolution','updated_at','owner','owner_label'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;
    IF v_fields ? 'owner' AND NOT (v_fields ? 'owner_id') THEN RAISE EXCEPTION 'owner projection requires authorized reference' USING ERRCODE='42501'; END IF;
    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'work_item_id' THEN jsonb_build_object('work_item_id',r.work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'title' THEN jsonb_build_object('title',r.title) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'details' THEN jsonb_build_object('details',r.details) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'blocker_type' THEN jsonb_build_object('blocker_type',r.blocker_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'owner_id' THEN jsonb_build_object('owner_id',r.owner_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'opened_at' THEN jsonb_build_object('opened_at',r.opened_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'resolved_at' THEN jsonb_build_object('resolved_at',r.resolved_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'resolution' THEN jsonb_build_object('resolution',r.resolution) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'owner' THEN jsonb_build_object('owner',CASE
    WHEN r.owner_id IS NULL AND jsonb_typeof(v_config#>ARRAY['owner_absence_evidence',r.id::text])='string' AND length(v_config#>>ARRAY['owner_absence_evidence',r.id::text])>0 THEN jsonb_build_object('state','absence_confirmed','label',NULL,'evidence_ref',v_config#>>ARRAY['owner_absence_evidence',r.id::text])
    WHEN r.owner_id IS NULL THEN jsonb_build_object('state','unknown','label',NULL)
    WHEN NOT (v_fields ? 'owner_id') THEN jsonb_build_object('state','unknown','label',NULL)
    WHEN v_fields ? 'owner_label' AND op.display_name IS NOT NULL THEN jsonb_build_object('state','confirmed_named','ref',r.owner_id,'label',op.display_name)
    ELSE jsonb_build_object('state','confirmed_unnamed','ref',r.owner_id,'label',NULL) END) ELSE '{}'::jsonb END) AS item
      FROM oms.blocker r JOIN oms.work_item w ON w.id = r.work_item_id LEFT JOIN oms.principal op ON op.id=r.owner_id
      WHERE w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'relations' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','source_work_item_id','target_work_item_id','relation_type','created_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'source_work_item_id' THEN jsonb_build_object('source_work_item_id',r.source_work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'target_work_item_id' THEN jsonb_build_object('target_work_item_id',r.target_work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'relation_type' THEN jsonb_build_object('relation_type',r.relation_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'created_at' THEN jsonb_build_object('created_at',r.created_at) ELSE '{}'::jsonb END) AS item
      FROM oms.work_item_relation r JOIN oms.work_item w ON w.id = r.source_work_item_id JOIN oms.work_item tw ON tw.id = r.target_work_item_id
      WHERE w.workspace_id = p_workspace AND tw.workspace_id = p_workspace AND (p_project IS NULL OR (w.project_id = p_project AND tw.project_id = p_project)) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text)) AND (((v_resources#>>'{resources,tasks,all_rows}')='true') OR ((v_resources#>'{resources,tasks,row_ids}') ? r.source_work_item_id::text AND (v_resources#>'{resources,tasks,row_ids}') ? r.target_work_item_id::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'attempts' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','work_item_id','agent_profile_id','attempt_number','status','started_at','ended_at','updated_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'work_item_id' THEN jsonb_build_object('work_item_id',r.work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'agent_profile_id' THEN jsonb_build_object('agent_profile_id',r.agent_profile_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'attempt_number' THEN jsonb_build_object('attempt_number',r.attempt_number) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'started_at' THEN jsonb_build_object('started_at',r.started_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'ended_at' THEN jsonb_build_object('ended_at',r.ended_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END) AS item
      FROM oms.execution_attempt r JOIN oms.work_item w ON w.id = r.work_item_id
      WHERE w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'criteria' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','work_item_id','criteria_version','ordinal','criterion_text','required','verification_method','created_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'work_item_id' THEN jsonb_build_object('work_item_id',r.work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'criteria_version' THEN jsonb_build_object('criteria_version',r.criteria_version) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'ordinal' THEN jsonb_build_object('ordinal',r.ordinal) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'criterion_text' THEN jsonb_build_object('criterion_text',r.criterion_text) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'required' THEN jsonb_build_object('required',r.required) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'verification_method' THEN jsonb_build_object('verification_method',r.verification_method) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'created_at' THEN jsonb_build_object('created_at',r.created_at) ELSE '{}'::jsonb END) AS item
      FROM oms.acceptance_criterion r JOIN oms.work_item w ON w.id = r.work_item_id
      WHERE w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'approvals' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','workspace_id','project_id','subject_type','subject_id','subject_version','status','requested_at','updated_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'workspace_id' THEN jsonb_build_object('workspace_id',r.workspace_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'project_id' THEN jsonb_build_object('project_id',r.project_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'subject_type' THEN jsonb_build_object('subject_type',r.subject_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'subject_id' THEN jsonb_build_object('subject_id',r.subject_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'subject_version' THEN jsonb_build_object('subject_version',r.subject_version) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'requested_at' THEN jsonb_build_object('requested_at',r.requested_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END) AS item
      FROM oms.approval_request r
      WHERE r.workspace_id = p_workspace AND (p_project IS NULL OR r.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (r.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=r.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (r.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'decisions' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','approval_request_id','decision','approver_id','decided_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'approval_request_id' THEN jsonb_build_object('approval_request_id',r.approval_request_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'decision' THEN jsonb_build_object('decision',r.decision) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'approver_id' THEN jsonb_build_object('approver_id',r.approver_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'decided_at' THEN jsonb_build_object('decided_at',r.decided_at) ELSE '{}'::jsonb END) AS item
      FROM oms.approval_decision r JOIN oms.approval_request ar ON ar.id = r.approval_request_id
      WHERE ar.workspace_id = p_workspace AND (p_project IS NULL OR ar.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (ar.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=ar.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (ar.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'references' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','workspace_id','project_id','external_system','external_id','canonical_url','document_type','title','status','last_seen_edited_at','updated_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'workspace_id' THEN jsonb_build_object('workspace_id',r.workspace_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'project_id' THEN jsonb_build_object('project_id',r.project_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'external_system' THEN jsonb_build_object('external_system',r.external_system) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'external_id' THEN jsonb_build_object('external_id',r.external_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'canonical_url' THEN jsonb_build_object('canonical_url',r.canonical_url) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'document_type' THEN jsonb_build_object('document_type',r.document_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'title' THEN jsonb_build_object('title',r.title) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'status' THEN jsonb_build_object('status',r.status) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'last_seen_edited_at' THEN jsonb_build_object('last_seen_edited_at',r.last_seen_edited_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'updated_at' THEN jsonb_build_object('updated_at',r.updated_at) ELSE '{}'::jsonb END) AS item
      FROM oms.document_ref r
      WHERE r.workspace_id = p_workspace AND (p_project IS NULL OR r.project_id = p_project) AND r.classification IN ('public','internal') AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (r.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=r.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (r.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'versions' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','document_ref_id','version_label','content_hash','source_edited_at','captured_at','approved','supersedes_id'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'document_ref_id' THEN jsonb_build_object('document_ref_id',r.document_ref_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'version_label' THEN jsonb_build_object('version_label',r.version_label) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'content_hash' THEN jsonb_build_object('content_hash',r.content_hash) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'source_edited_at' THEN jsonb_build_object('source_edited_at',r.source_edited_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'captured_at' THEN jsonb_build_object('captured_at',r.captured_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'approved' THEN jsonb_build_object('approved',r.approved) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'supersedes_id' THEN jsonb_build_object('supersedes_id',r.supersedes_id) ELSE '{}'::jsonb END) AS item
      FROM oms.document_version r JOIN oms.document_ref d ON d.id = r.document_ref_id
      WHERE d.workspace_id = p_workspace AND (p_project IS NULL OR d.project_id = p_project) AND d.classification IN ('public','internal') AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (d.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=d.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (d.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'evidence' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','work_item_id','execution_attempt_id','evidence_type','external_system','external_id','url','title','content_hash','verified_at','created_at','supersedes_id'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'work_item_id' THEN jsonb_build_object('work_item_id',r.work_item_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'execution_attempt_id' THEN jsonb_build_object('execution_attempt_id',r.execution_attempt_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'evidence_type' THEN jsonb_build_object('evidence_type',r.evidence_type) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'external_system' THEN jsonb_build_object('external_system',r.external_system) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'external_id' THEN jsonb_build_object('external_id',r.external_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'url' THEN jsonb_build_object('url',r.url) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'title' THEN jsonb_build_object('title',r.title) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'content_hash' THEN jsonb_build_object('content_hash',r.content_hash) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'verified_at' THEN jsonb_build_object('verified_at',r.verified_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'created_at' THEN jsonb_build_object('created_at',r.created_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'supersedes_id' THEN jsonb_build_object('supersedes_id',r.supersedes_id) ELSE '{}'::jsonb END) AS item
      FROM oms.evidence_ref r LEFT JOIN oms.execution_attempt e ON e.id = r.execution_attempt_id JOIN oms.work_item w ON w.id = COALESCE(r.work_item_id,e.work_item_id)
      WHERE w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (r.work_item_id IS NULL OR e.work_item_id IS NULL OR r.work_item_id = e.work_item_id) AND r.classification IN ('public','internal') AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  ELSIF v_resource = 'assessments' THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_fields) f WHERE NOT (f = ANY(ARRAY['id','execution_attempt_id','accepted','rework_required','assessor_id','assessed_at','created_at'])) ) THEN
      RAISE EXCEPTION 'read unavailable' USING ERRCODE='42501'; END IF;

    WITH authorized AS (
      SELECT r.id AS row_id, (CASE WHEN v_fields ? 'id' THEN jsonb_build_object('id',r.id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'execution_attempt_id' THEN jsonb_build_object('execution_attempt_id',r.execution_attempt_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'accepted' THEN jsonb_build_object('accepted',r.accepted) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'rework_required' THEN jsonb_build_object('rework_required',r.rework_required) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'assessor_id' THEN jsonb_build_object('assessor_id',r.assessor_id) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'assessed_at' THEN jsonb_build_object('assessed_at',r.assessed_at) ELSE '{}'::jsonb END || CASE WHEN v_fields ? 'created_at' THEN jsonb_build_object('created_at',r.created_at) ELSE '{}'::jsonb END) AS item
      FROM oms.outcome_assessment r JOIN oms.execution_attempt e ON e.id = r.execution_attempt_id JOIN oms.work_item w ON w.id = e.work_item_id
      WHERE w.workspace_id = p_workspace AND (p_project IS NULL OR w.project_id = p_project) AND (v_config->>'all_rows' = 'true' OR (jsonb_typeof(v_config->'row_ids')='array' AND v_config->'row_ids' ? r.id::text)) AND (w.project_id IS NULL OR EXISTS (SELECT 1 FROM oms.project sp WHERE sp.id=w.project_id AND sp.workspace_id=p_workspace)) AND ((v_resources->>'all_projects') = 'true' OR (jsonb_typeof(v_resources->'project_ids')='array' AND v_resources->'project_ids' ? (w.project_id)::text))
        AND (p_id IS NULL OR r.id=p_id) AND p_code IS NULL
    ), page AS (
      SELECT row_id,item FROM authorized WHERE p_after IS NULL OR row_id>p_after ORDER BY row_id LIMIT p_limit+1
    ), visible AS (SELECT row_id,item FROM page ORDER BY row_id LIMIT p_limit)
    SELECT jsonb_build_object('resource',v_resource,'items',COALESCE((SELECT jsonb_agg(item ORDER BY row_id) FROM visible),'[]'::jsonb),
      'total',CASE WHEN v_config->>'allow_total'='true' THEN (SELECT count(*) FROM authorized) ELSE NULL END,'has_more',(SELECT count(*)>p_limit FROM page),
      'next_after',CASE WHEN (SELECT count(*)>p_limit FROM page) THEN (SELECT row_id FROM visible ORDER BY row_id DESC LIMIT 1) ELSE NULL END,
      'observed_at',statement_timestamp(),'coverage','complete','integrity_incomplete',false) INTO v_result;
  END IF;
  RETURN v_result;
END
$reader$;
REVOKE ALL ON FUNCTION oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text) FROM PUBLIC;
COMMENT ON FUNCTION oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text) IS 'OMS-I1-READ-ENABLEMENT-001 candidate-v1';
ALTER FUNCTION oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text) OWNER TO :"function_owner";
GRANT EXECUTE ON FUNCTION oms.portal_i1_read(uuid,uuid,uuid,text,integer,uuid,uuid,uuid,text,text) TO :"reader_role";
-- Existing function-owner column/table privileges must already suffice. No broad table grants here.
COMMIT;
