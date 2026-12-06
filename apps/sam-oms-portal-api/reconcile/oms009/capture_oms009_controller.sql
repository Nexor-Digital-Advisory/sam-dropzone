-- =============================================================================
-- OMS-009 controller supplement capture for sam-oms-api-reconcile. PROPOSAL.
-- The pinned OMS-008 capture only includes oms functions owned by sam_oms_api
-- (plus 4 trigger helpers); OMS-009 public functions are owned by sam_oms_owner
-- and would be invisible. This capture adds exactly those, in the same field
-- shapes. Read-only, sam_verify only, no row contents.
-- =============================================================================
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path TO pg_catalog, pg_temp;

DO $observer$
BEGIN
  IF session_user <> 'sam_verify' OR current_user <> 'sam_verify' THEN
    RAISE EXCEPTION 'OMS-009 supplement capture: must run as sam_verify without SET ROLE';
  END IF;
  IF current_setting('transaction_read_only') <> 'on' THEN
    RAISE EXCEPTION 'OMS-009 supplement capture: read-only transaction required';
  END IF;
END
$observer$;

SELECT jsonb_build_object(
 'session_user', session_user,
 'versions', (SELECT jsonb_agg(version ORDER BY version) FROM oms.schema_migrations),
 'owner_functions', (SELECT coalesce(jsonb_agg(jsonb_build_object(
     'signature', n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
     'schema', n.nspname, 'owner', pg_get_userbyid(p.proowner), 'definer', p.prosecdef,
     'volatility', p.provolatile, 'strict', p.proisstrict, 'leakproof', p.proleakproof, 'parallel', p.proparallel,
     'config', p.proconfig, 'body_sha256', encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex'),
     'acl', (SELECT jsonb_agg(jsonb_build_object('grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
              'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
              ORDER BY a.grantee, a.privilege_type)
             FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a))
     ORDER BY p.proname, p.oid), '[]'::jsonb)
   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'oms' AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = 'sam_oms_owner')
     AND p.proname NOT IN ('touch_updated_at', 'reject_immutable_mutation', 'validate_binding_scope_target',
                           'enforce_nonoverlapping_model_prices'))
);

ROLLBACK;
