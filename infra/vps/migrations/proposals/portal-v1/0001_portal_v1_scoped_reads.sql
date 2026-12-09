-- PROPOSAL ONLY. Not applied, not reviewed, not a migration to run.
-- Portal v1 scoped reads for projects and tasks (PV1-DATA-03).
--
-- Suggested psql parameters, supplied by the trusted service layer after it
-- resolves the human and the selected workspace:
--   :'portal_human_id'      uuid of the authenticated human principal
--   :'portal_workspace_id'  uuid of the selected workspace
--   :'portal_role_codes'    text[] of acceptable role codes
--   :'portal_as_of'         timestamptz observation instant
--   :'portal_limit'         integer page size, 1..200
--   :'portal_cursor_time'   timestamptz from the last row, or NULL
--   :'portal_cursor_id'     uuid from the last row, or NULL
--
-- Both statements are SELECT-only. They do not create roles, grants or RLS;
-- effective privileges remain unknown. Execute inside
-- BEGIN TRANSACTION READ ONLY / ROLLBACK if ever reviewed and approved.
--
-- Rollback: none required; both statements are SELECT-only and change no data.

-- Operation: projects
WITH params AS (
    SELECT :'portal_human_id'::uuid AS human_id,
           :'portal_workspace_id'::uuid AS workspace_id,
           :'portal_role_codes'::text[] AS role_codes,
           :'portal_as_of'::timestamptz AS as_of,
           :'portal_limit'::integer AS page_limit,
           :'portal_cursor_time'::timestamptz AS cursor_time,
           :'portal_cursor_id'::uuid AS cursor_id
),
authorized_workspace AS MATERIALIZED (
    SELECT ws.id
    FROM oms.workspace AS ws
    CROSS JOIN params AS cfg
    WHERE ws.id = cfg.workspace_id
      AND EXISTS (
          SELECT 1
          FROM oms.workspace_membership AS member
          JOIN oms.principal AS human ON human.id = member.principal_id
          JOIN oms.role_definition AS rd ON rd.id = member.role_id
          WHERE member.workspace_id = ws.id
            AND human.id = cfg.human_id
            AND human.principal_type = 'human'
            AND human.status = 'active'
            AND rd.status = 'active'
            AND rd.code = ANY (cfg.role_codes)
            AND member.valid_from <= cfg.as_of
            AND (member.valid_until IS NULL OR member.valid_until > cfg.as_of)
      )
),
scoped_projects AS MATERIALIZED (
    SELECT prj.id, prj.workspace_id, prj.portfolio_id,
           left(prj.code, 120) AS code,
           left(prj.name, 160) AS name,
           left(prj.objective, 2000) AS objective,
           prj.status, prj.priority, prj.owner_principal_id,
           CASE WHEN position('@' in owner.display_name) = 0
                THEN left(owner.display_name, 120) END AS owner_label,
           prj.target_date, prj.updated_at
    FROM oms.project AS prj
    JOIN authorized_workspace AS aws ON aws.id = prj.workspace_id
    LEFT JOIN oms.principal AS owner ON owner.id = prj.owner_principal_id
),
page AS (
    SELECT sp.*
    FROM scoped_projects AS sp
    CROSS JOIN params AS cfg
    WHERE cfg.cursor_time IS NULL
       OR (sp.updated_at, sp.id) < (cfg.cursor_time, cfg.cursor_id)
    ORDER BY sp.updated_at DESC, sp.id ASC
    LIMIT (SELECT page_limit FROM params)
)
SELECT (SELECT count(*) FROM scoped_projects) AS scoped_total,
       EXISTS (SELECT 1 FROM (SELECT 1 FROM scoped_projects
                              CROSS JOIN params AS cfg
                              WHERE cfg.cursor_time IS NULL
                                 OR (scoped_projects.updated_at, scoped_projects.id) < (cfg.cursor_time, cfg.cursor_id)
                              OFFSET :'portal_limit' LIMIT 1) AS probe) AS has_more,
       coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.updated_at DESC, p.id ASC) FROM page AS p), '[]'::jsonb) AS rows;

-- Operation: tasks
WITH params AS (
    SELECT :'portal_human_id'::uuid AS human_id,
           :'portal_workspace_id'::uuid AS workspace_id,
           :'portal_role_codes'::text[] AS role_codes,
           :'portal_as_of'::timestamptz AS as_of,
           :'portal_limit'::integer AS page_limit,
           :'portal_cursor_time'::timestamptz AS cursor_time,
           :'portal_cursor_id'::uuid AS cursor_id
),
authorized_workspace AS MATERIALIZED (
    SELECT ws.id
    FROM oms.workspace AS ws
    CROSS JOIN params AS cfg
    WHERE ws.id = cfg.workspace_id
      AND EXISTS (
          SELECT 1
          FROM oms.workspace_membership AS member
          JOIN oms.principal AS human ON human.id = member.principal_id
          JOIN oms.role_definition AS rd ON rd.id = member.role_id
          WHERE member.workspace_id = ws.id
            AND human.id = cfg.human_id
            AND human.principal_type = 'human'
            AND human.status = 'active'
            AND rd.status = 'active'
            AND rd.code = ANY (cfg.role_codes)
            AND member.valid_from <= cfg.as_of
            AND (member.valid_until IS NULL OR member.valid_until > cfg.as_of)
      )
),
scoped_projects AS MATERIALIZED (
    SELECT prj.id, prj.workspace_id
    FROM oms.project AS prj
    JOIN authorized_workspace AS aws ON aws.id = prj.workspace_id
),
scoped_tasks AS MATERIALIZED (
    SELECT wi.id, wi.workspace_id, wi.project_id,
           left(wi.code, 120) AS code,
           left(wi.title, 240) AS title,
           wi.status, wi.priority, wi.work_type, wi.owner_id,
           CASE WHEN position('@' in owner.display_name) = 0
                THEN left(owner.display_name, 120) END AS owner_label,
           wi.target_at, wi.updated_at
    FROM oms.work_item AS wi
    JOIN authorized_workspace AS aws ON aws.id = wi.workspace_id
    LEFT JOIN oms.principal AS owner ON owner.id = wi.owner_id
    WHERE wi.project_id IS NULL OR EXISTS (
        SELECT 1 FROM scoped_projects AS sp
        WHERE sp.id = wi.project_id AND sp.workspace_id = wi.workspace_id
    )
),
page AS (
    SELECT st.*
    FROM scoped_tasks AS st
    CROSS JOIN params AS cfg
    WHERE cfg.cursor_time IS NULL
       OR (st.updated_at, st.id) < (cfg.cursor_time, cfg.cursor_id)
    ORDER BY st.updated_at DESC, st.id ASC
    LIMIT (SELECT page_limit FROM params)
)
SELECT (SELECT count(*) FROM scoped_tasks) AS scoped_total,
       EXISTS (SELECT 1 FROM (SELECT 1 FROM scoped_tasks
                              CROSS JOIN params AS cfg
                              WHERE cfg.cursor_time IS NULL
                                 OR (scoped_tasks.updated_at, scoped_tasks.id) < (cfg.cursor_time, cfg.cursor_id)
                              OFFSET :'portal_limit' LIMIT 1) AS probe) AS has_more,
       coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.updated_at DESC, p.id ASC) FROM page AS p), '[]'::jsonb) AS rows;
