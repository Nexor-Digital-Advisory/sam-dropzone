-- MVP-CC-READ-API-FIX-01 tests. DISPOSABLE CLONED CLUSTER ONLY; everything rolls back.
-- No roles or passwords. Synthetic fixture rows (code prefix ZZPRT-) and test-only
-- grants exist only inside this transaction. No row contents are printed.
-- Requires 0004_portal_session_reads.sql applied in the clone.
--
-- Fixture ids (fixed, deterministic; uuid order a001 < a002 < a003):
--   own workspace 78ef26f0-...: projects a001,a002 (tie, newer), a003 (older)
--                               tasks    b001,b002 (tie, newer), b003 (older) in a001
--   foreign workspace c001 with project c002

BEGIN;

-- A1: pre-GRANT ACL and volatility. PUBLIC has no EXECUTE entry; application/login
-- roles have no effective EXECUTE; both functions are STABLE SECURITY DEFINER.
DO $t$
DECLARE f regprocedure; r name;
BEGIN
  FOREACH f IN ARRAY ARRAY[
      'oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid)'::regprocedure,
      'oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid)'::regprocedure] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f
                     AND p.provolatile = 's' AND p.prosecdef AND p.proacl IS NOT NULL)
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = f AND a.grantee = 0) THEN
      RAISE EXCEPTION 'A1 FAIL: volatility/secdef/PUBLIC acl';
    END IF;
    FOR r IN SELECT rolname FROM pg_roles
              WHERE rolname IN ('sam_app', 'sam_reader', 'sam_login_rodolfo') LOOP
      IF has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'A1 FAIL: unexpected effective EXECUTE before grant';
      END IF;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'A1 ok';
END $t$;

-- A2: synthetic fixtures (transaction-local). The project status/priority filter is
-- chosen so that NO pre-existing own-workspace project matches it; tasks are
-- isolated by the synthetic project filter. No existing rows are touched.
DO $t$
DECLARE
  ws  constant uuid := '78ef26f0-c058-4db0-aa72-8fc375f92e14';
  fws constant uuid := '00000000-0000-4000-8000-00000000c001';
  t_new constant timestamptz := '2026-01-02 00:00:00+00';
  t_old constant timestamptz := '2026-01-01 00:00:00+00';
  v_status text; v_priority text;
BEGIN
  SELECT s, pr INTO v_status, v_priority
    FROM unnest(ARRAY['proposed','discovery','awaiting_approval','approved','active',
                      'blocked','on_hold','completed','cancelled','archived']) s
   CROSS JOIN unnest(ARRAY['critical','high','normal','low']) pr
   WHERE NOT EXISTS (SELECT 1 FROM oms.project p
                      WHERE p.workspace_id = ws AND p.status = s AND p.priority = pr)
   ORDER BY s, pr LIMIT 1;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'A2 FAIL: no unused status/priority combination for isolation';
  END IF;
  PERFORM set_config('portal_test.status', v_status, true),
          set_config('portal_test.priority', v_priority, true);

  INSERT INTO oms.workspace (id, organization_id, business_unit_id, code, name,
                             workspace_type, status)
  SELECT fws, w.organization_id, w.business_unit_id, 'zzprt-foreign-ws',
         'ZZPRT foreign workspace', w.workspace_type, w.status
    FROM oms.workspace w WHERE w.id = ws;

  INSERT INTO oms.project (id, workspace_id, code, name, status, priority, created_at, updated_at)
  VALUES ('00000000-0000-4000-8000-00000000a001', ws, 'ZZPRT-P1', 'ZZPRT p1', v_status, v_priority, t_new, t_new),
         ('00000000-0000-4000-8000-00000000a002', ws, 'ZZPRT-P2', 'ZZPRT p2', v_status, v_priority, t_new, t_new),
         ('00000000-0000-4000-8000-00000000a003', ws, 'ZZPRT-P3', 'ZZPRT p3', v_status, v_priority, t_old, t_old),
         ('00000000-0000-4000-8000-00000000c002', fws, 'ZZPRT-F1', 'ZZPRT foreign', 'proposed', 'normal', t_new, t_new);

  INSERT INTO oms.work_item (id, workspace_id, project_id, code, title, created_at, updated_at)
  VALUES ('00000000-0000-4000-8000-00000000b001', ws, '00000000-0000-4000-8000-00000000a001', 'ZZPRT-T1', 'ZZPRT t1', t_new, t_new),
         ('00000000-0000-4000-8000-00000000b002', ws, '00000000-0000-4000-8000-00000000a001', 'ZZPRT-T2', 'ZZPRT t2', t_new, t_new),
         ('00000000-0000-4000-8000-00000000b003', ws, '00000000-0000-4000-8000-00000000a001', 'ZZPRT-T3', 'ZZPRT t3', t_old, t_old);

  -- Fixture timestamps must have persisted as given (tie + older)
  IF (SELECT count(*) FROM oms.project WHERE code LIKE 'ZZPRT-P_' AND workspace_id = ws
        AND updated_at = CASE WHEN code = 'ZZPRT-P3' THEN t_old ELSE t_new END) <> 3
     OR (SELECT count(*) FROM oms.work_item WHERE code LIKE 'ZZPRT-T_' AND workspace_id = ws
        AND updated_at = CASE WHEN code = 'ZZPRT-T3' THEN t_old ELSE t_new END) <> 3 THEN
    RAISE EXCEPTION 'A2 FAIL: fixture timestamps not persisted';
  END IF;
  RAISE NOTICE 'A2 ok';
END $t$;

-- Test-only grants (clone-only, rolled back)
GRANT EXECUTE ON FUNCTION oms.portal_list_projects(uuid, integer, text, text, timestamptz, uuid)
  TO sam_login_rodolfo, sam_app;
GRANT EXECUTE ON FUNCTION oms.portal_list_tasks(uuid, uuid, integer, text, text, timestamptz, uuid)
  TO sam_login_rodolfo, sam_app;

SET SESSION AUTHORIZATION sam_login_rodolfo;

-- A3: projects. Shape + workspace ownership of every returned row, then exact keyset
-- walk over the synthetic set with limit 1: a001, a002 (tie), a003 (terminal).
DO $t$
DECLARE
  ws constant text := '78ef26f0-c058-4db0-aa72-8fc375f92e14';
  ids constant text[] := ARRAY['00000000-0000-4000-8000-00000000a001',
                               '00000000-0000-4000-8000-00000000a002',
                               '00000000-0000-4000-8000-00000000a003'];
  ts constant timestamptz[] := ARRAY['2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00',
                                     '2026-01-01 00:00:00+00']::timestamptz[];
  r jsonb; c_ts timestamptz; c_id uuid;
BEGIN
  r := oms.portal_list_projects(ws::uuid, 200);
  IF NOT (r ?& ARRAY['resource','workspace_id','total','rows','has_more','next_cursor'])
     OR r->>'resource' <> 'projects' OR r->>'workspace_id' <> ws
     OR jsonb_typeof(r->'rows') <> 'array' OR (r->>'total')::int < 3
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(r->'rows') e WHERE e->>'workspace_id' <> ws) THEN
    RAISE EXCEPTION 'A3 FAIL: projects shape/workspace';
  END IF;
  FOR i IN 1..3 LOOP
    r := oms.portal_list_projects(ws::uuid, 1, current_setting('portal_test.status'),
                                  current_setting('portal_test.priority'), c_ts, c_id);
    IF (r->>'total')::int <> 3 OR jsonb_array_length(r->'rows') <> 1
       OR r->'rows'->0->>'id' <> ids[i] OR r->'rows'->0->>'workspace_id' <> ws
       OR (r->>'has_more')::boolean <> (i < 3)
       OR (i < 3 AND ((r->'next_cursor'->>'id') IS DISTINCT FROM ids[i]
                      OR (r->'next_cursor'->>'updated_at')::timestamptz IS DISTINCT FROM ts[i]))
       OR (i = 3 AND jsonb_typeof(r->'next_cursor') <> 'null') THEN
      RAISE EXCEPTION 'A3 FAIL: projects keyset page %', i;
    END IF;
    c_ts := (r->'next_cursor'->>'updated_at')::timestamptz;
    c_id := (r->'next_cursor'->>'id')::uuid;
  END LOOP;
  RAISE NOTICE 'A3 ok';
END $t$;

-- A4: tasks. Same checks; synthetic set isolated by project filter a001.
DO $t$
DECLARE
  ws constant text := '78ef26f0-c058-4db0-aa72-8fc375f92e14';
  pj constant uuid := '00000000-0000-4000-8000-00000000a001';
  ids constant text[] := ARRAY['00000000-0000-4000-8000-00000000b001',
                               '00000000-0000-4000-8000-00000000b002',
                               '00000000-0000-4000-8000-00000000b003'];
  ts constant timestamptz[] := ARRAY['2026-01-02 00:00:00+00', '2026-01-02 00:00:00+00',
                                     '2026-01-01 00:00:00+00']::timestamptz[];
  r jsonb; c_ts timestamptz; c_id uuid;
BEGIN
  r := oms.portal_list_tasks(ws::uuid, NULL, 200);
  IF NOT (r ?& ARRAY['resource','workspace_id','total','rows','has_more','next_cursor'])
     OR r->>'resource' <> 'tasks' OR r->>'workspace_id' <> ws
     OR jsonb_typeof(r->'rows') <> 'array' OR (r->>'total')::int < 3
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(r->'rows') e WHERE e->>'workspace_id' <> ws) THEN
    RAISE EXCEPTION 'A4 FAIL: tasks shape/workspace';
  END IF;
  FOR i IN 1..3 LOOP
    r := oms.portal_list_tasks(ws::uuid, pj, 1, NULL, NULL, c_ts, c_id);
    IF (r->>'total')::int <> 3 OR jsonb_array_length(r->'rows') <> 1
       OR r->'rows'->0->>'id' <> ids[i] OR r->'rows'->0->>'workspace_id' <> ws
       OR r->'rows'->0->>'project_id' <> pj::text
       OR (r->>'has_more')::boolean <> (i < 3)
       OR (i < 3 AND ((r->'next_cursor'->>'id') IS DISTINCT FROM ids[i]
                      OR (r->'next_cursor'->>'updated_at')::timestamptz IS DISTINCT FROM ts[i]))
       OR (i = 3 AND jsonb_typeof(r->'next_cursor') <> 'null') THEN
      RAISE EXCEPTION 'A4 FAIL: tasks keyset page %', i;
    END IF;
    c_ts := (r->'next_cursor'->>'updated_at')::timestamptz;
    c_id := (r->'next_cursor'->>'id')::uuid;
  END LOOP;
  RAISE NOTICE 'A4 ok';
END $t$;

-- A5: wrong workspace (real foreign c001 and absent id) -> SAM02 for BOTH APIs
DO $t$
DECLARE v_ok int := 0; w uuid;
BEGIN
  FOREACH w IN ARRAY ARRAY['00000000-0000-4000-8000-00000000c001',
                           '00000000-0000-4000-8000-000000000000']::uuid[] LOOP
    BEGIN
      PERFORM oms.portal_list_projects(w);
    EXCEPTION WHEN SQLSTATE 'SAM02' THEN v_ok := v_ok + 1;
    END;
    BEGIN
      PERFORM oms.portal_list_tasks(w);
    EXCEPTION WHEN SQLSTATE 'SAM02' THEN v_ok := v_ok + 1;
    END;
  END LOOP;
  IF v_ok <> 4 THEN RAISE EXCEPTION 'A5 FAIL: wrong workspace allowed'; END IF;
  RAISE NOTICE 'A5 ok';
END $t$;

-- A6: real foreign project c002 and absent project filters -> SAM02
DO $t$
DECLARE v_ok int := 0; p uuid;
BEGIN
  FOREACH p IN ARRAY ARRAY['00000000-0000-4000-8000-00000000c002',
                           '00000000-0000-4000-8000-0000000000aa']::uuid[] LOOP
    BEGIN
      PERFORM oms.portal_list_tasks('78ef26f0-c058-4db0-aa72-8fc375f92e14', p);
    EXCEPTION WHEN SQLSTATE 'SAM02' THEN v_ok := v_ok + 1;
    END;
  END LOOP;
  IF v_ok <> 2 THEN RAISE EXCEPTION 'A6 FAIL: project filter not denied'; END IF;
  RAISE NOTICE 'A6 ok';
END $t$;

-- A7: bad input -> SAM03 (limit 0; lone cursor field)
DO $t$
DECLARE v_ok int := 0;
BEGIN
  BEGIN
    PERFORM oms.portal_list_projects('78ef26f0-c058-4db0-aa72-8fc375f92e14', 0);
  EXCEPTION WHEN SQLSTATE 'SAM03' THEN v_ok := v_ok + 1;
  END;
  BEGIN
    PERFORM oms.portal_list_tasks('78ef26f0-c058-4db0-aa72-8fc375f92e14', NULL, 10, NULL, NULL,
              clock_timestamp(), NULL);
  EXCEPTION WHEN SQLSTATE 'SAM03' THEN v_ok := v_ok + 1;
  END;
  IF v_ok <> 2 THEN RAISE EXCEPTION 'A7 FAIL: bad input accepted'; END IF;
  RAISE NOTICE 'A7 ok';
END $t$;

RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION sam_app;

-- A8: sam_app has EXECUTE but no human binding -> SAM02 (grant does not bypass resolver)
DO $t$
BEGIN
  PERFORM oms.portal_list_projects('78ef26f0-c058-4db0-aa72-8fc375f92e14');
  RAISE EXCEPTION 'A8 FAIL: unbound login allowed';
EXCEPTION WHEN SQLSTATE 'SAM02' THEN RAISE NOTICE 'A8 ok';
END $t$;

RESET SESSION AUTHORIZATION;
ROLLBACK;
