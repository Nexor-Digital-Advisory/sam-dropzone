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
-- each function's ACL afterwards is exactly its prior ACL minus the PUBLIC entry,
-- and afterwards no non-superuser role can execute ANY candidate. A candidate
-- with a grant to a named role other than its owner is refused (not revoked).
-- Read functions (lo_open, loread, lo_get, lo_lseek*, lo_tell*, lo_close) are not
-- touched; lo_import/lo_export are already restricted to the owner.
-- Superusers are unaffected (they bypass function ACLs).
--
-- Concurrency: pg_proc is locked in SHARE mode for the whole transaction (no
-- GRANT/REVOKE/CREATE FUNCTION can interleave) and the approving principal's row
-- FOR SHARE. lo_create releases its pg_largeobject_metadata lock right after the
-- insert, so the apply also refuses, before the REVOKE and again right before
-- commit, while any other client session of sam_operational holds a write
-- transaction or waits on pg_largeobject_metadata (run in a quiet window).
-- A statement that passed its EXECUTE check before this commit can still create
-- a large object after it (PostgreSQL checks function ACLs at statement start):
-- fix06_confirm.sql closes that window after the commit (see above).
--
-- Ledger: this script writes NO row to oms.schema_migrations (the reconcile
-- selects its profile from the exact ledger version list, and OMS-010's rollback
-- refuses later versions). Its identity is the immutable audit event
-- 'large_object_write.public_revoked' (object_type 'database_acl') written in the
-- same transaction as the REVOKEs, with the captured pre-state ACLs and the txid.
--
-- Run as sam_admin (bootstrap superuser, owner and grantor of the functions),
-- authenticated as sam_admin (no SET ROLE / SET SESSION AUTHORIZATION), in one
-- transaction, with an evidence reference and the approving human:
--   psql -X -v ON_ERROR_STOP=1 -1 -U sam_admin -d sam_operational \
--        -v evidence_ref=<ticket/Notion URL of the approval> \
--        -v actor_principal_id=<uuid of the approving active human principal> \
--        -f fix06_revoke_public_lo_write.sql
-- A missing variable leaves a literal :'name' and fails before any change.
-- MANDATORY next step, in a new transaction right after this one commits: fix06_confirm.sql (waits for every
-- transaction that could have passed the old EXECUTE check, re-checks large objects and stored callers, and either
-- confirms or safely restores the pre-state). Until confirmed, fix06_verify.sql reports pending_confirmation.
-- Rollback: fix06_revoke_public_lo_write_rollback.sql. Read-only status: fix06_verify.sql.
-- Persistence: a full ACL-preserving pg_dump (no --no-acl, no schema filter) restored by a superuser keeps the
-- REVOKEs (they differ from pg_init_privs); re-run fix06_verify.sql after any restore.
-- =============================================================================

-- READ COMMITTED is forced and verified: after the serialization lock, every statement sees the other run's commit.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path TO pg_catalog, pg_temp;
-- Every lock wait (advisory, principal row, catalogs) is bounded; a timeout aborts without any change.
SET LOCAL lock_timeout = '30s';
-- Serialize every FIX-06 apply and rollback (transaction-scoped advisory lock), and mark this transaction: the
-- transaction-local marker only survives to the checks below when everything runs in ONE transaction (psql -1).
SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public')),
       pg_catalog.set_config('sam.fix06_txn', pg_catalog.txid_current()::text, true);
-- BEGIN CATALOG LOCKS (identical in apply and confirm)
-- SHARE on every catalog the dependency scan reads (all pg_catalog tables with a regproc or pg_node_tree column, the
-- oid-typed function references, pg_extension, pg_aggregate) and on pg_largeobject_metadata: no DDL can add a stored
-- caller, and no GRANT/REVOKE can interleave, between the scan and the commit. Bounded by lock_timeout.
DO $catlocks$
DECLARE t text;
BEGIN
  FOR t IN SELECT DISTINCT pc.relname FROM pg_class pc JOIN pg_attribute a ON a.attrelid = pc.oid
            WHERE pc.relnamespace = 'pg_catalog'::regnamespace AND pc.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
              AND a.atttypid IN ('regproc'::regtype, 'pg_node_tree'::regtype)
           UNION SELECT unnest(ARRAY['pg_proc', 'pg_largeobject_metadata', 'pg_cast', 'pg_trigger', 'pg_event_trigger', 'pg_language',
                                     'pg_foreign_data_wrapper', 'pg_extension', 'pg_aggregate',
                                     -- role and schema metadata read by the guards (no concurrent role promotion/rename)
                                     'pg_authid', 'pg_auth_members', 'pg_namespace'])
           ORDER BY 1 LOOP
    EXECUTE format('LOCK TABLE pg_catalog.%I IN SHARE MODE', t);
  END LOOP;
END
$catlocks$;
-- END CATALOG LOCKS
SELECT pg_catalog.set_config('sam.fix06_evidence_ref', :'evidence_ref', true),
       pg_catalog.set_config('sam.fix06_actor', :'actor_principal_id', true);

DO $pre$
DECLARE
  c text; o oid; acl jsonb; pub boolean; named boolean; k bigint;
  cand_oids oid[]; reasons text[]; rp record; nref bigint;
  pre jsonb := '[]'::jsonb; tgt jsonb := '[]'::jsonb;
  v_evidence text; v_actor uuid; e jsonb; post jsonb; expected jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'FIX06: must run at READ COMMITTED (got %)', current_setting('transaction_isolation') USING ERRCODE = 'SAM02';
  END IF;
  -- One transaction: the marker set together with the lock is still visible and names this transaction.
  IF current_setting('sam.fix06_txn', true) IS DISTINCT FROM pg_catalog.txid_current()::text THEN
    RAISE EXCEPTION 'FIX06: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  -- The exact advisory lock (database, both key halves, exclusive, granted) is held by this backend.
  k := pg_catalog.hashtext('sam.fix06.lo_write_public')::bigint;
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                   AND mode = 'ExclusiveLock' AND objsubid = 1
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                   AND classid = ((k >> 32) & 4294967295)::oid AND objid = (k & 4294967295)::oid) THEN
    RAISE EXCEPTION 'FIX06: run with psql -1 (the serialization lock must be held for the whole transaction)' USING ERRCODE = 'SAM02';
  END IF;
  IF current_database() <> 'sam_operational' THEN
    RAISE EXCEPTION 'FIX06: only for database sam_operational (got %)', current_database() USING ERRCODE = 'SAM02';
  END IF;
  -- Authenticated, session and current identity are all sam_admin (pg_stat_activity keeps the authenticated role).
  IF session_user <> 'sam_admin' OR current_user <> 'sam_admin'
     OR (SELECT usename FROM pg_stat_activity WHERE pid = pg_backend_pid()) IS DISTINCT FROM 'sam_admin'
     OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = 'sam_admin') THEN
    RAISE EXCEPTION 'FIX06: must run as sam_admin (superuser, no SET ROLE / SET SESSION AUTHORIZATION)' USING ERRCODE = 'SAM02';
  END IF;
  -- No enabled event trigger may run inside this sam_admin session (GRANT/REVOKE fire ddl_command_* triggers);
  -- pg_event_trigger is SHARE-locked by the catalog locks, so none can be created or enabled until commit.
  IF EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled <> 'D') THEN
    RAISE EXCEPTION 'FIX06: enabled event triggers exist in %; refusing', current_database() USING ERRCODE = 'SAM02';
  END IF;
  IF length(btrim(current_setting('sam.fix06_evidence_ref'))) < 8 THEN
    RAISE EXCEPTION 'FIX06: evidence_ref is required' USING ERRCODE = 'SAM02';
  END IF;
  -- The approving principal stays active until commit (row locked FOR SHARE).
  IF current_setting('sam.fix06_actor') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR NOT EXISTS (SELECT 1 FROM oms.principal WHERE id = current_setting('sam.fix06_actor')::uuid
                    AND principal_type = 'human' AND status = 'active' FOR SHARE) THEN
    RAISE EXCEPTION 'FIX06: actor_principal_id must be an active human principal' USING ERRCODE = 'SAM02';
  END IF;
  -- Inputs were set by this script before any foreign code ran; read them once into locals.
  v_evidence := current_setting('sam.fix06_evidence_ref');
  v_actor := current_setting('sam.fix06_actor')::uuid;
  -- lo_export writes server files: a baseline where PUBLIC can execute it could not be preserved by a restore.
  IF has_function_privilege('public', 'pg_catalog.lo_export(oid,text)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'FIX06: PUBLIC can execute pg_catalog.lo_export(oid,text); not a baseline FIX-06 can restore; refusing'
      USING ERRCODE = 'SAM02';
  END IF;
  -- Real ACL capture of every candidate; the revoke target is exactly the set PUBLIC can execute.
  FOR c IN SELECT jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb) LOOP
    o := to_regprocedure(c);
    IF o IS NULL OR (SELECT pronamespace FROM pg_proc WHERE oid = o) <> 'pg_catalog'::regnamespace THEN
      RAISE EXCEPTION 'FIX06: candidate % not found in pg_catalog', c USING ERRCODE = 'SAM02';
    END IF;
    IF (SELECT proowner FROM pg_proc WHERE oid = o) <> (SELECT oid FROM pg_roles WHERE rolname = 'sam_admin') THEN
      RAISE EXCEPTION 'FIX06: % is not owned by sam_admin; the revoke must be made by the grantor', c USING ERRCODE = 'SAM02';
    END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb),
           coalesce(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false),
           coalesce(bool_or(a.grantee <> 0 AND a.grantee <> p.proowner), false)
      INTO acl, pub, named
      FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    IF named THEN
      RAISE EXCEPTION 'FIX06: % has a grant to a named role (%); not revoked by FIX-06, refusing', c, acl USING ERRCODE = 'SAM02';
    END IF;
    pre := pre || jsonb_build_array(jsonb_build_object('function', c, 'proacl', (SELECT proacl::text FROM pg_proc WHERE oid = o),
                                                       'acl', acl, 'public_execute', pub));
    -- Only what a rollback could restore exactly may be revoked: a write function with exactly the default ACL.
    IF pub AND (NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? c OR acl IS DISTINCT FROM '[{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}, {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": false, "privilege": "EXECUTE"}]'::jsonb) THEN
      RAISE EXCEPTION 'FIX06: PUBLIC can execute % but its ACL is not restorable by FIX-06 (%); refusing', c, acl USING ERRCODE = 'SAM02';
    END IF;
    IF pub THEN
      tgt := tgt || jsonb_build_array(c);
    END IF;
  END LOOP;
  IF jsonb_array_length(tgt) = 0 THEN
    RAISE EXCEPTION 'FIX06: no candidate is executable by PUBLIC; nothing to revoke' USING ERRCODE = 'SAM02';
  END IF;
  -- lo_create releases its pg_largeobject_metadata lock right after the insert, so an uncommitted large object is
  -- neither visible nor excluded by the SHARE lock: refuse while any other client session of this database holds a
  -- write transaction (assigned xid) or waits on pg_largeobject_metadata (run in a quiet window).
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
               AND a.backend_type IS DISTINCT FROM 'autovacuum worker' AND a.backend_xid IS NOT NULL)
     OR EXISTS (SELECT 1 FROM pg_locks l WHERE l.relation = 'pg_catalog.pg_largeobject_metadata'::regclass AND NOT l.granted) THEN
    RAISE EXCEPTION 'FIX06: concurrent write transactions in %; run in a quiet window', current_database() USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_largeobject_metadata) THEN
    RAISE EXCEPTION 'FIX06: large objects exist (%); their owners would lose the write path; refusing',
      (SELECT count(*) FROM pg_largeobject_metadata) USING ERRCODE = 'SAM02';
  END IF;
  -- BEGIN DEPENDENCY SCAN (identical in apply, confirm and verify; fills reasons)
  -- Built-in functions are pinned, so pg_depend records nothing about their callers. Exact OID references:
  -- (1) every parsed expression tree (pg_node_tree) for :funcid/:opfuncid/:aggfnoid/:winfnoid/:hashfuncid/:negfuncid;
  -- (2) every pg_catalog column of type regproc, plus the oid-typed function references; (3) pg_aggregate support
  -- functions. Unparsed routine bodies (plpgsql, non-atomic SQL) are matched textually as a superset: any mention of
  -- a write function name, case-insensitive and without word boundaries (quoted names and comments included).
  cand_oids := ARRAY(SELECT to_regprocedure(cj)::oid FROM jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb) cj);
  reasons := ARRAY(
    WITH trees AS (
      SELECT 'pg_proc.proargdefaults ' || p.oid::regprocedure::text AS obj, p.proargdefaults::text AS t FROM pg_proc p WHERE p.proargdefaults IS NOT NULL
      UNION ALL SELECT 'pg_proc.prosqlbody ' || p.oid::regprocedure::text, p.prosqlbody::text FROM pg_proc p WHERE p.prosqlbody IS NOT NULL
      UNION ALL SELECT 'pg_type.typdefaultbin ' || t.oid::regtype::text, t.typdefaultbin::text FROM pg_type t WHERE t.typdefaultbin IS NOT NULL
      UNION ALL SELECT 'pg_class.relpartbound ' || pc.oid::regclass::text, pc.relpartbound::text FROM pg_class pc WHERE pc.relpartbound IS NOT NULL
      UNION ALL SELECT 'pg_attrdef ' || d.adrelid::regclass::text, d.adbin::text FROM pg_attrdef d
      UNION ALL SELECT 'pg_constraint ' || kc.conname, kc.conbin::text FROM pg_constraint kc WHERE kc.conbin IS NOT NULL
      UNION ALL SELECT 'pg_index ' || i.indexrelid::regclass::text, coalesce(i.indexprs::text, '') || coalesce(i.indpred::text, '')
                  FROM pg_index i WHERE i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
      UNION ALL SELECT 'pg_statistic_ext ' || s.stxname, s.stxexprs::text FROM pg_statistic_ext s WHERE s.stxexprs IS NOT NULL
      UNION ALL SELECT 'pg_rewrite ' || r.rulename || ' on ' || r.ev_class::regclass::text, coalesce(r.ev_qual::text, '') || coalesce(r.ev_action::text, '')
                  FROM pg_rewrite r
      UNION ALL SELECT 'pg_trigger ' || g.tgname, g.tgqual::text FROM pg_trigger g WHERE g.tgqual IS NOT NULL
      UNION ALL SELECT 'pg_policy ' || po.polname, coalesce(po.polqual::text, '') || coalesce(po.polwithcheck::text, '') FROM pg_policy po
      UNION ALL SELECT 'pg_partitioned_table ' || pt.partrelid::regclass::text, pt.partexprs::text FROM pg_partitioned_table pt WHERE pt.partexprs IS NOT NULL
      UNION ALL SELECT 'pg_publication_rel ' || pr.prrelid::regclass::text, pr.prqual::text FROM pg_publication_rel pr WHERE pr.prqual IS NOT NULL)
    SELECT DISTINCT 'stored expression calls a write function: ' || trees.obj FROM trees, unnest(cand_oids) f
     WHERE trees.t ~ ('(:funcid|:opfuncid|:aggfnoid|:winfnoid|:hashfuncid|:negfuncid) ' || f::text || '([^0-9]|$)')
    UNION ALL
    SELECT 'routine body mentions a write function: ' || p.oid::regprocedure::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.oid >= 16384 AND p.prosqlbody IS NULL   -- every non-bootstrap routine, whatever its schema
       AND p.prosrc ~* '(lo_creat|lo_create|lo_from_bytea|lowrite|lo_put|lo_truncate|lo_truncate64|lo_unlink|lo_import)'
    UNION ALL
    SELECT 'aggregate uses a write function: ' || a.aggfnoid::regprocedure::text FROM pg_aggregate a
     WHERE ARRAY[a.aggtransfn, a.aggfinalfn, a.aggcombinefn, a.aggserialfn, a.aggdeserialfn, a.aggmtransfn, a.aggminvtransfn,
                 a.aggmfinalfn]::oid[] && cand_oids
    UNION ALL
    SELECT 'catalog reference to a write function: pg_cast ' || x.oid FROM pg_cast x WHERE x.castfunc = ANY (cand_oids)
    UNION ALL SELECT 'catalog reference to a write function: pg_trigger ' || x.tgname FROM pg_trigger x WHERE x.tgfoid = ANY (cand_oids)
    UNION ALL SELECT 'catalog reference to a write function: pg_event_trigger ' || x.evtname FROM pg_event_trigger x WHERE x.evtfoid = ANY (cand_oids)
    UNION ALL SELECT 'catalog reference to a write function: pg_language ' || x.lanname FROM pg_language x
               WHERE ARRAY[x.lanplcallfoid, x.laninline, x.lanvalidator]::oid[] && cand_oids
    UNION ALL SELECT 'catalog reference to a write function: pg_foreign_data_wrapper ' || x.fdwname FROM pg_foreign_data_wrapper x
               WHERE ARRAY[x.fdwhandler, x.fdwvalidator]::oid[] && cand_oids);
  FOR rp IN SELECT pc.relname, a.attname FROM pg_attribute a JOIN pg_class pc ON pc.oid = a.attrelid
             WHERE pc.relnamespace = 'pg_catalog'::regnamespace AND pc.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
               AND a.atttypid = 'regproc'::regtype ORDER BY 1, 2 LOOP
    EXECUTE format('SELECT count(*) FROM pg_catalog.%I WHERE %I::oid = ANY ($1)', rp.relname, rp.attname) INTO nref USING cand_oids;
    IF nref > 0 THEN
      reasons := reasons || ('catalog reference to a write function: ' || rp.relname || '.' || rp.attname || ' (' || nref || ')');
    END IF;
  END LOOP;
  -- Unscannable or wrapping code, and prepared transactions (which outlive pg_stat_activity), are refusal reasons too.
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'lo')
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                 WHERE p.proname = 'lo_manage' AND p.oid >= 16384) THEN
    reasons := reasons || 'the lo extension (lo_manage) is present'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE p.oid >= 16384
                AND p.prokind <> 'a'   -- aggregates are internal stubs; their support functions are checked via pg_aggregate
                AND p.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('c', 'internal'))) THEN
    reasons := reasons || 'non-system C/internal routines exist and cannot be scanned for large-object writes'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_roles r ON r.oid = p.proowner
              WHERE p.prosecdef AND r.rolsuper AND p.oid >= 16384) THEN
    reasons := reasons || 'superuser-owned SECURITY DEFINER routines exist (possible write wrappers)'::text;
  END IF;
  -- U& identifiers/strings are decoded at parse time, so an unparsed body using them cannot be matched textually.
  reasons := reasons || ARRAY(
    SELECT 'routine body uses Unicode escapes (U&) and cannot be scanned: ' || p.oid::regprocedure::text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.oid >= 16384 AND p.prosqlbody IS NULL AND p.prosrc ~* 'u&');
  IF current_setting('max_prepared_transactions')::int > 0 OR EXISTS (SELECT 1 FROM pg_prepared_xacts) THEN
    reasons := reasons || 'prepared transactions are enabled or exist (max_prepared_transactions must be 0)'::text;
  END IF;
  -- END DEPENDENCY SCAN
  IF cardinality(reasons) > 0 THEN
    RAISE EXCEPTION 'FIX06: a stored definition calls a large-object write function, or code cannot be scanned; refusing: %',
      array_to_string(reasons, '; ')
      USING ERRCODE = 'SAM02';
  END IF;
  -- BEGIN AUDIT PATH PIN (identical in apply, confirm and rollback)
  -- oms_private.append_audit, its callees, the trigger set and the definition of oms.audit_event execute inside this
  -- sam_admin session. Refuse unless they are exactly the reviewed ones (sha256 over their definitions; the catalogs
  -- are SHARE-locked until commit, so they cannot change between this check and the call).
  IF encode(sha256(convert_to((jsonb_build_object(
      'functions', (SELECT jsonb_agg(jsonb_build_object(
           'fn', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           'owner', pg_get_userbyid(p.proowner), 'secdef', p.prosecdef, 'config', p.proconfig, 'lang', l.lanname,
           'def', encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex')) ORDER BY n.nspname, p.proname)
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
        WHERE (n.nspname, p.proname) IN (('oms_private', 'append_audit'), ('oms_private', 'check_text'),
                                         ('oms_private', 'assert_redacted_json'), ('oms', 'reject_immutable_mutation'))),
      'triggers', (SELECT jsonb_agg(jsonb_build_object(
           'name', CASE WHEN t.tgisinternal THEN NULL ELSE t.tgname END, 'internal', t.tgisinternal,
           'fn', tn.nspname || '.' || tp.proname, 'type', t.tgtype, 'enabled', t.tgenabled::text,
           'constrrel', CASE WHEN t.tgconstrrelid = 0 THEN NULL ELSE t.tgconstrrelid::regclass::text END,
           'def', CASE WHEN t.tgisinternal THEN NULL ELSE pg_get_triggerdef(t.oid) END)
           ORDER BY t.tgisinternal, tn.nspname, tp.proname, t.tgtype)
         FROM pg_trigger t JOIN pg_proc tp ON tp.oid = t.tgfoid JOIN pg_namespace tn ON tn.oid = tp.pronamespace
        WHERE t.tgrelid = 'oms.audit_event'::regclass),
      'table', (SELECT jsonb_build_object(
           'owner', pg_get_userbyid(c.relowner), 'rls', c.relrowsecurity, 'force_rls', c.relforcerowsecurity, 'kind', c.relkind::text,
           'access_method', (SELECT am.amname FROM pg_am am WHERE am.oid = c.relam),   -- the INSERT dispatches through it
           'rules', (SELECT count(*) FROM pg_rewrite r WHERE r.ev_class = c.oid),
           'defaults', (SELECT jsonb_agg(a.attname || '=' || pg_get_expr(d.adbin, d.adrelid) ORDER BY a.attnum)
                          FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = c.oid),
           'columns', (SELECT jsonb_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || ty.typtype::text
                                        || ':notnull=' || a.attnotnull::text ORDER BY a.attnum)
                         FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid
                        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
           'constraints', (SELECT jsonb_agg(k.conname || ':' || k.contype::text || ':' || pg_get_constraintdef(k.oid) ORDER BY k.conname)
                             FROM pg_constraint k WHERE k.conrelid = c.oid),
           -- index expressions and predicates are evaluated by the helper's INSERT
           'indexes', (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY pg_get_indexdef(i.indexrelid))
                         FROM pg_index i WHERE i.indrelid = c.oid))
         FROM pg_class c WHERE c.oid = 'oms.audit_event'::regclass)))::text, 'UTF8')), 'hex') IS DISTINCT FROM 'e5be01c899c1b615115fbff8d0e8447dacfe01220cba5a04abbcef48d6ab3033' THEN
    RAISE EXCEPTION 'FIX06: the audit code path (oms_private.append_audit, its callees, oms.audit_event triggers or definition) differs from the pinned one; refusing'
      USING ERRCODE = 'SAM02';
  END IF;
  -- END AUDIT PATH PIN
  -- Record the change first (immutable audit event, pinned helper called as sam_admin, no role switch), then revoke. Everything below uses the
  -- local pre/tgt computed above and the literal policy; no session setting is trusted after the audit call.
  PERFORM oms_private.append_audit(pg_catalog.clock_timestamp(), v_actor, 'large_object_write.public_revoked', 'database_acl', NULL,
    'FIX-06: EXECUTE revoked from PUBLIC on the large-object write functions PUBLIC could execute',
    'fix06_revoke_public_lo_write.sql', NULL, v_evidence,
    pg_catalog.jsonb_build_object('database', current_database(), 'executed_by', session_user,
      'txid', pg_catalog.txid_current()::text, 'requires_confirmation', true,
      'candidates', '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb, 'revoked', tgt, 'pre', pre));
  -- BEGIN AFTER AUDIT CALL (identical in apply, confirm and rollback)
  EXECUTE 'RESET ROLE';
  EXECUTE 'SET LOCAL search_path TO pg_catalog, pg_temp';
  IF session_user <> 'sam_admin' OR current_user <> 'sam_admin' THEN
    RAISE EXCEPTION 'FIX06: identity changed during the audit call; refusing' USING ERRCODE = 'SAM02';
  END IF;
  -- END AFTER AUDIT CALL
  FOR c IN SELECT jsonb_array_elements_text(tgt) LOOP
    IF NOT '["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]'::jsonb ? c THEN
      RAISE EXCEPTION 'FIX06: % is not a write function', c USING ERRCODE = 'SAM02';
    END IF;
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', to_regprocedure(c)::oid::regprocedure);
  END LOOP;
  -- Postflight against the local pre-state.
  FOR e IN SELECT jsonb_array_elements(pre) LOOP
    o := to_regprocedure(e ->> 'function');
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,
             'grantor', pg_get_userbyid(a.grantor), 'privilege', a.privilege_type, 'grantable', a.is_grantable)
             ORDER BY a.grantee, a.grantor, a.privilege_type), '[]'::jsonb)
      INTO post FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = o;
    IF e -> 'public_execute' = 'true'::jsonb THEN
      SELECT coalesce(jsonb_agg(x ORDER BY ord), '[]'::jsonb) INTO expected
        FROM jsonb_array_elements(e -> 'acl') WITH ORDINALITY t(x, ord) WHERE x ->> 'grantee' <> 'PUBLIC';
    ELSE
      expected := e -> 'acl';
    END IF;
    IF post IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'FIX06: ACL of % is not exactly its prior ACL minus PUBLIC (got %, expected %)',
        e ->> 'function', post, expected USING ERRCODE = 'SAM02';
    END IF;
    IF has_function_privilege('public', o, 'EXECUTE') THEN
      RAISE EXCEPTION 'FIX06: % is still executable by PUBLIC', e ->> 'function' USING ERRCODE = 'SAM02';
    END IF;
  END LOOP;
  -- No non-superuser role can execute ANY candidate (revoked or not).
  IF EXISTS (SELECT 1 FROM pg_roles r, jsonb_array_elements_text('["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)", "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)", "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)", "pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]'::jsonb) f
              WHERE NOT r.rolsuper AND has_function_privilege(r.oid, to_regprocedure(f), 'EXECUTE')) THEN
    RAISE EXCEPTION 'FIX06: a non-superuser role can still execute a large-object write function' USING ERRCODE = 'SAM02';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_largeobject_metadata) THEN
    RAISE EXCEPTION 'FIX06: large objects appeared during the apply' USING ERRCODE = 'SAM02';
  END IF;
  -- Again right before commit: lo_create releases its pg_largeobject_metadata lock right after the insert, so an
  -- uncommitted large object is neither visible nor excluded by the SHARE lock (run in a quiet window).
  IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
               AND a.backend_type IS DISTINCT FROM 'autovacuum worker' AND a.backend_xid IS NOT NULL)
     OR EXISTS (SELECT 1 FROM pg_locks l WHERE l.relation = 'pg_catalog.pg_largeobject_metadata'::regclass AND NOT l.granted) THEN
    RAISE EXCEPTION 'FIX06: concurrent write transactions in %; run in a quiet window', current_database() USING ERRCODE = 'SAM02';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM oms.audit_event WHERE event_type = 'large_object_write.public_revoked'
                   AND object_type = 'database_acl' AND event_payload ->> 'txid' = pg_catalog.txid_current()::text
                   AND evidence_ref = v_evidence AND actor_id = v_actor) THEN
    RAISE EXCEPTION 'FIX06: audit event missing' USING ERRCODE = 'SAM02';
  END IF;
END
$pre$;
