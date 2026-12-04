-- =============================================================================
-- FIX-06 — revoke EXECUTE from PUBLIC on the large-object WRITE functions of
-- database sam_operational. PROPOSAL. NOT APPROVED. Independent of OMS-010.
--
-- Why: with PostgreSQL's default function ACL, every role that can connect to
-- sam_operational can create, write, truncate and unlink large objects through
-- the pg_catalog lo_* functions (a read-only session default does not stop it:
-- the session can change it). No OMS code uses large objects and the database
-- holds none.
--
-- What: of the fixed candidate list below, ONLY the functions whose real ACL
-- (aclexplode over proacl, or the default ACL when proacl is NULL) grants EXECUTE
-- to PUBLIC are revoked. No privilege is granted to anyone (no substitute grants):
-- each function's ACL afterwards is exactly its prior ACL minus the PUBLIC entry.
-- Read functions (lo_open, loread, lo_get, lo_lseek*, lo_tell*, lo_close) are not
-- touched; lo_import/lo_export are already restricted to the owner.
-- Superusers are unaffected (they bypass function ACLs).
--
-- Ledger: this script writes NO row to oms.schema_migrations (the reconcile
-- selects its profile from the exact ledger version list, and OMS-010's rollback
-- refuses later versions). Its identity is the immutable audit event
-- 'large_object_write.public_revoked' (object_type 'database_acl') written in the
-- same transaction as the REVOKEs, with the captured pre-state ACLs.
--
-- Run as sam_admin (bootstrap superuser, owner and grantor of the functions),
-- in one transaction, with an evidence reference and the approving human:
--   psql -X -v ON_ERROR_STOP=1 -1 -U sam_admin -d sam_operational \
--        -v evidence_ref=<ticket/Notion URL of the approval> \
--        -v actor_principal_id=<uuid of the approving active human principal> \
--        -f fix06_revoke_public_lo_write.sql
-- A missing variable leaves a literal :'name' and fails before any change.
-- Rollback: fix06_revoke_public_lo_write_rollback.sql. Read-only status: fix06_verify.sql.
-- =============================================================================

-- READ COMMITTED is forced and verified: after the serialization lock, every statement sees the other run's commit.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
-- Serialize every FIX-06 apply and rollback (transaction-scoped advisory lock; requires psql -1).
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public'));
SELECT pg_catalog.set_config('sam.fix06_evidence_ref', :'evidence_ref', true),
       pg_catalog.set_config('sam.fix06_actor', :'actor_principal_id', true),
       pg_catalog.set_config('sam.fix06_candidates',
         '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]',
         true);

DO $pre$
DECLARE
  c text; o oid; acl jsonb; pub boolean;
  pre jsonb := '[]'::jsonb; tgt jsonb := '[]'::jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'FIX06: must run at READ COMMITTED (got %)', current_setting('transaction_isolation') USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                   AND objid = (pg_catalog.hashtext('sam.fix06.lo_write_public')::bigint & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FIX06: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  IF current_database() <> 'sam_operational' THEN
    RAISE EXCEPTION 'FIX06: only for database sam_operational (got %)', current_database() USING ERRCODE = 'SAM02';
  END IF;
  IF session_user <> 'sam_admin' OR current_user <> session_user
     OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    RAISE EXCEPTION 'FIX06: must run as sam_admin (superuser, no SET ROLE)' USING ERRCODE = 'SAM02';
  END IF;
  IF length(btrim(current_setting('sam.fix06_evidence_ref'))) < 8 THEN
    RAISE EXCEPTION 'FIX06: evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active') THEN
    RAISE EXCEPTION 'FIX06: actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  -- Real ACL capture of every candidate; the revoke target is exactly the set PUBLIC can execute.
  FOR c IN SELECT jsonb_array_elements_text(current_setting('sam.fix06_candidates')::jsonb) LOOP
    o := to_regprocedure(c);
    IF o IS NULL OR (SELECT pronamespace FROM pg_proc WHERE oid = o) <> 'pg_catalog'::regnamespace THEN
      RAISE EXCEPTION 'FIX06: candidate % not found in pg_catalog', c USING ERRCODE = 'SAM02';
    END IF;
    IF (SELECT proowner FROM pg_proc WHERE oid = o) <> (SELECT oid FROM pg_roles WHERE rolname = session_user) THEN
      RAISE EXCEPTION 'FIX06: % is not owned by %; the revoke must be made by the grantor', c, session_user USING ERRCODE = 'SAM02';
    END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb),
           coalesce(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false)
      INTO acl, pub
      FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    pre := pre || jsonb_build_array(jsonb_build_object('function', c, 'proacl', (SELECT proacl::text FROM pg_proc WHERE oid = o),
                                                       'acl', acl, 'public_execute', pub));
    IF pub THEN
      tgt := tgt || jsonb_build_array(c);
    END IF;
  END LOOP;
  IF jsonb_array_length(tgt) = 0 THEN
    RAISE EXCEPTION 'FIX06: no candidate is executable by PUBLIC; nothing to revoke' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_largeobject_metadata) THEN
    RAISE EXCEPTION 'FIX06: large objects exist (%); their owners would lose the write path; refusing',
      (SELECT count(*) FROM pg_largeobject_metadata) USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND p.prolang NOT IN (SELECT oid FROM pg_language WHERE lanname IN ('c', 'internal'))
                AND p.prosrc ~* '\m(lo_creat|lo_create|lo_from_bytea|lowrite|lo_put|lo_truncate|lo_truncate64|lo_unlink|lo_import)\s*\(') THEN
    RAISE EXCEPTION 'FIX06: a non-system function calls a large-object write function; refusing' USING ERRCODE = 'SAM02';
  END IF;
  PERFORM set_config('sam.fix06_pre', pre::text, true);
  PERFORM set_config('sam.fix06_target', tgt::text, true);
END
$pre$;

-- Record the change first (immutable audit event, existing helper, owner session).
SET LOCAL ROLE sam_oms_owner;
SELECT oms_private.append_audit(
  pg_catalog.clock_timestamp(),
  current_setting('sam.fix06_actor')::uuid,
  'large_object_write.public_revoked',
  'database_acl',
  NULL,
  'FIX-06: EXECUTE revoked from PUBLIC on the large-object write functions PUBLIC could execute',
  'fix06_revoke_public_lo_write.sql',
  NULL,
  current_setting('sam.fix06_evidence_ref'),
  pg_catalog.jsonb_build_object(
    'database', current_database(),
    'executed_by', session_user,
    'txid', pg_catalog.txid_current()::text,
    'revoked', current_setting('sam.fix06_target')::jsonb,
    'pre', current_setting('sam.fix06_pre')::jsonb));
RESET ROLE;

DO $revoke$
DECLARE c text;
BEGIN
  FOR c IN SELECT jsonb_array_elements_text(current_setting('sam.fix06_target')::jsonb) LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', to_regprocedure(c)::oid::regprocedure);
  END LOOP;
END
$revoke$;

DO $post$
DECLARE e jsonb; o oid; post jsonb; expected jsonb;
BEGIN
  FOR e IN SELECT jsonb_array_elements(current_setting('sam.fix06_pre')::jsonb) LOOP
    o := to_regprocedure(e ->> 'function');
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
      INTO post FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    IF (e ->> 'public_execute')::boolean THEN
      SELECT coalesce(jsonb_agg(x ORDER BY ord), '[]'::jsonb) INTO expected
        FROM jsonb_array_elements(e -> 'acl') WITH ORDINALITY t(x, ord) WHERE x ->> 'grantee' <> 'PUBLIC';
      IF has_function_privilege('public', o, 'EXECUTE') THEN
        RAISE EXCEPTION 'FIX06: % is still executable by PUBLIC', e ->> 'function' USING ERRCODE = 'SAM02';
      END IF;
    ELSE
      expected := e -> 'acl';
    END IF;
    IF post IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'FIX06: ACL of % is not exactly its prior ACL minus PUBLIC (got %, expected %)',
        e ->> 'function', post, expected USING ERRCODE = 'SAM02';
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles r, jsonb_array_elements_text(current_setting('sam.fix06_target')::jsonb) f
              WHERE NOT r.rolsuper AND has_function_privilege(r.oid, to_regprocedure(f), 'EXECUTE')) THEN
    RAISE EXCEPTION 'FIX06: a non-superuser role can still execute a revoked function' USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_revoked'
                   AND object_type = 'database_acl' AND event_payload ->> 'txid' = pg_catalog.txid_current()::text
                   AND evidence_ref = current_setting('sam.fix06_evidence_ref')
                   AND actor_id = current_setting('sam.fix06_actor')::uuid) THEN
    RAISE EXCEPTION 'FIX06: audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$post$;
