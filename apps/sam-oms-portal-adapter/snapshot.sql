-- Trusted-operator, SELECT-only export. This is not RLS or multiuser authentication.
-- Change constants only after the human has authorized that read scope.
-- Default workspace is historical PO01; it is not the SAM project or production.
-- Execute inside a separate BEGIN TRANSACTION READ ONLY / ROLLBACK wrapper.
WITH
params AS (
    SELECT
        '70000000-0000-4000-8000-000000000020'::uuid AS human_id,
        '70000000-0000-4000-8000-000000000010'::uuid AS workspace_id,
        ARRAY['sponsor']::text[] AS role_codes,
        statement_timestamp() AS captured_at
),
authorized_workspaces AS MATERIALIZED (
    SELECT ws.id, left(ws.code, 80) AS code, left(ws.name, 160) AS name, ws.status
    FROM oms.workspace AS ws
    CROSS JOIN params AS cfg
    WHERE (cfg.workspace_id IS NULL OR ws.id = cfg.workspace_id)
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
            AND member.valid_from <= cfg.captured_at
            AND (member.valid_until IS NULL OR member.valid_until > cfg.captured_at)
      )
),
scoped_projects AS MATERIALIZED (
    SELECT prj.id, prj.workspace_id, left(prj.code, 120) AS code,
           left(prj.name, 160) AS name, prj.status, prj.priority,
           CASE WHEN position('@' in owner.display_name) = 0 THEN left(owner.display_name, 120) END AS owner_label,
           prj.target_date, prj.updated_at
    FROM oms.project AS prj
    JOIN authorized_workspaces AS aws ON aws.id = prj.workspace_id
    LEFT JOIN oms.principal AS owner ON owner.id = prj.owner_principal_id
),
scoped_tasks AS MATERIALIZED (
    SELECT wi.id, wi.workspace_id, wi.project_id, left(wi.code, 120) AS code,
           left(wi.title, 240) AS title, wi.status, wi.priority, wi.work_type,
           CASE WHEN position('@' in owner.display_name) = 0 THEN left(owner.display_name, 120) END AS owner_label,
           wi.target_at, wi.updated_at
    FROM oms.work_item AS wi
    JOIN authorized_workspaces AS aws ON aws.id = wi.workspace_id
    LEFT JOIN oms.principal AS owner ON owner.id = wi.owner_id
    WHERE wi.project_id IS NULL OR EXISTS (
        SELECT 1 FROM scoped_projects AS sp
        WHERE sp.id = wi.project_id AND sp.workspace_id = wi.workspace_id
    )
),
scoped_assignments AS MATERIALIZED (
    SELECT asgn.id, asgn.work_item_id, asgn.agent_profile_id,
           asgn.assignment_status, asgn.assigned_at, asgn.due_at, asgn.released_at
    FROM oms.assignment AS asgn
    JOIN scoped_tasks AS st ON st.id = asgn.work_item_id
),
scoped_agents AS MATERIALIZED (
    SELECT ap.id, ap.principal_id, left(ap.code, 120) AS code,
           left(ap.name, 160) AS name, ap.status AS declared_status,
           'unknown'::text AS health_status,
           (SELECT count(*) FROM scoped_assignments AS sa CROSS JOIN params AS cfg
            WHERE sa.agent_profile_id = ap.id AND sa.assignment_status = 'active'
              AND sa.assigned_at <= cfg.captured_at AND sa.released_at IS NULL
              AND (sa.due_at IS NULL OR sa.due_at > cfg.captured_at)) AS active_assignment_count,
           ap.updated_at
    FROM oms.agent_profile AS ap
    WHERE EXISTS (SELECT 1 FROM scoped_assignments AS sa WHERE sa.agent_profile_id = ap.id)
       OR EXISTS (
           SELECT 1 FROM oms.workspace_membership AS member
           JOIN authorized_workspaces AS aws ON aws.id = member.workspace_id
           JOIN oms.principal AS agent_principal ON agent_principal.id = member.principal_id
           JOIN oms.role_definition AS rd ON rd.id = member.role_id
           CROSS JOIN params AS cfg
           WHERE member.principal_id = ap.principal_id
             AND agent_principal.principal_type = 'agent'
             AND rd.status = 'active'
             AND member.valid_from <= cfg.captured_at
             AND (member.valid_until IS NULL OR member.valid_until > cfg.captured_at)
       )
),
scoped_approvals AS MATERIALIZED (
    SELECT req.id, req.workspace_id, req.project_id, req.subject_type, req.subject_id,
           left(req.requested_action, 300) AS requested_action, req.status,
           CASE WHEN position('@' in requester.display_name) = 0 THEN left(requester.display_name, 120) END AS requested_by_label,
           req.requested_at, req.due_at
    FROM oms.approval_request AS req
    JOIN authorized_workspaces AS aws ON aws.id = req.workspace_id
    LEFT JOIN oms.principal AS requester ON requester.id = req.requested_by
    WHERE req.project_id IS NULL OR EXISTS (
        SELECT 1 FROM scoped_projects AS sp
        WHERE sp.id = req.project_id AND sp.workspace_id = req.workspace_id
    )
),
scoped_blockers AS MATERIALIZED (
    SELECT blk.id, st.workspace_id, st.project_id, blk.work_item_id AS task_id,
           left(blk.title, 240) AS title, blk.blocker_type, blk.status,
           CASE WHEN position('@' in owner.display_name) = 0 THEN left(owner.display_name, 120) END AS owner_label,
           blk.opened_at, blk.updated_at
    FROM oms.blocker AS blk
    JOIN scoped_tasks AS st ON st.id = blk.work_item_id
    LEFT JOIN oms.principal AS owner ON owner.id = blk.owner_id
),
scoped_communications AS MATERIALIZED (
    SELECT ci.id, ci.workspace_id, ci.project_id, ci.work_item_id AS task_id,
           ci.source_system, left(ci.subject, 240) AS subject, ci.communication_type,
           CASE WHEN position('@' in sender.display_name) = 0 THEN left(sender.display_name, 120) END AS sender_label,
           ci.created_at
    FROM oms.communication_item AS ci
    JOIN authorized_workspaces AS aws ON aws.id = ci.workspace_id
    LEFT JOIN oms.principal AS sender ON sender.id = ci.sender_id
    WHERE (ci.project_id IS NULL OR EXISTS (
        SELECT 1 FROM scoped_projects AS sp
        WHERE sp.id = ci.project_id AND sp.workspace_id = ci.workspace_id
    )) AND (ci.work_item_id IS NULL OR EXISTS (
        SELECT 1 FROM scoped_tasks AS st
        WHERE st.id = ci.work_item_id AND st.workspace_id = ci.workspace_id
          AND (ci.project_id IS NULL OR st.project_id = ci.project_id)
    ))
),
scoped_audit_objects AS MATERIALIZED (
    SELECT 'workspace'::text AS object_type, id AS object_id FROM authorized_workspaces
    UNION ALL SELECT 'project', id FROM scoped_projects
    UNION ALL SELECT 'work_item', id FROM scoped_tasks
    UNION ALL SELECT 'approval_request', id FROM scoped_approvals
    UNION ALL SELECT 'blocker', id FROM scoped_blockers
    UNION ALL SELECT 'communication_item', id FROM scoped_communications
),
scoped_changelog AS MATERIALIZED (
    SELECT wie.id, 'work_item_event'::text AS source_table,
           left(wie.event_type, 160) AS action, wie.occurred_at,
           'work_item'::text AS object_type, wie.work_item_id AS object_id,
           CASE WHEN position('@' in actor.display_name) = 0 THEN left(actor.display_name, 120) END AS actor_label
    FROM oms.work_item_event AS wie
    JOIN scoped_tasks AS st ON st.id = wie.work_item_id
    LEFT JOIN oms.principal AS actor ON actor.id = wie.actor_id
    UNION ALL
    SELECT aud.id, 'audit_event', left(aud.event_type, 160), aud.occurred_at,
           aud.object_type, aud.object_id,
           CASE WHEN position('@' in actor.display_name) = 0 THEN left(actor.display_name, 120) END
    FROM oms.audit_event AS aud
    JOIN scoped_audit_objects AS sao
      ON sao.object_type = aud.object_type AND sao.object_id = aud.object_id
    LEFT JOIN oms.principal AS actor ON actor.id = aud.actor_id
),
workspace_rows AS (SELECT id, code, name, status FROM authorized_workspaces ORDER BY id LIMIT 100),
project_rows AS (SELECT id, workspace_id, code, name, status, priority, owner_label, target_date, updated_at
                FROM scoped_projects ORDER BY updated_at DESC, id DESC LIMIT 200),
task_rows AS (SELECT id, workspace_id, project_id, code, title, status, priority, work_type, owner_label, target_at, updated_at
             FROM scoped_tasks ORDER BY updated_at DESC, id DESC LIMIT 500),
agent_rows AS (SELECT id, principal_id, code, name, declared_status, health_status, active_assignment_count, updated_at
              FROM scoped_agents ORDER BY updated_at DESC, id DESC LIMIT 200),
approval_rows AS (SELECT id, workspace_id, project_id, subject_type, subject_id, requested_action, status,
                        requested_by_label, requested_at, due_at
                 FROM scoped_approvals ORDER BY requested_at DESC, id DESC LIMIT 200),
blocker_rows AS (SELECT id, workspace_id, project_id, task_id, title, blocker_type, status, owner_label, opened_at, updated_at
                FROM scoped_blockers ORDER BY opened_at DESC, id DESC LIMIT 200),
communication_rows AS (SELECT id, workspace_id, project_id, task_id, source_system, subject, communication_type, sender_label, created_at
                      FROM scoped_communications ORDER BY created_at DESC, id DESC LIMIT 200),
changelog_rows AS (SELECT id, source_table, action, occurred_at, object_type, object_id, actor_label
                   FROM scoped_changelog ORDER BY occurred_at DESC, source_table, id DESC LIMIT 300)
SELECT jsonb_build_object(
    'schema_version', '1.0',
    'captured_at', cfg.captured_at,
    'mode', 'snapshot',
    'read_only', true,
    'source', 'PostgreSQL OMS',
    'accepted_production', false,
    'authorization_boundary', 'trusted operator snapshot; not database RLS or multiuser authentication',
    'scope', jsonb_build_object(
        'human_id', cfg.human_id,
        'workspace_id', cfg.workspace_id,
        'role_codes', cfg.role_codes,
        'authorized_workspace_count', (SELECT count(*) FROM authorized_workspaces),
        'label', CASE WHEN cfg.workspace_id = '70000000-0000-4000-8000-000000000010'::uuid
                      THEN 'Historical PO01 workspace; not the SAM project or production'
                      ELSE 'Operator-selected authorized workspace scope' END
    ),
    'overview', jsonb_build_object(
        'workspaces', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM workspace_rows AS r), '[]'::jsonb),
        'project_count', (SELECT count(*) FROM scoped_projects),
        'task_count', (SELECT count(*) FROM scoped_tasks),
        'scoped_agent_count', (SELECT count(*) FROM scoped_agents),
        'agent_registry_count', NULL,
        'observed_healthy_agent_count', NULL,
        'agent_status_basis', 'declared registry status; observed health unknown',
        'pending_approval_count', (SELECT count(*) FROM scoped_approvals WHERE status = 'pending'),
        'open_blocker_count', (SELECT count(*) FROM scoped_blockers WHERE status IN ('open', 'working')),
        'communication_count', (SELECT count(*) FROM scoped_communications),
        'changelog_count', (SELECT count(*) FROM scoped_changelog),
        'row_limits', jsonb_build_object('workspaces', 100, 'projects', 200, 'tasks', 500, 'agents', 200,
                                        'approvals', 200, 'blockers', 200, 'communications', 200, 'changelog', 300),
        'truncated', jsonb_build_object(
            'workspaces', (SELECT count(*) > 100 FROM authorized_workspaces),
            'projects', (SELECT count(*) > 200 FROM scoped_projects),
            'tasks', (SELECT count(*) > 500 FROM scoped_tasks),
            'agents', (SELECT count(*) > 200 FROM scoped_agents),
            'approvals', (SELECT count(*) > 200 FROM scoped_approvals),
            'blockers', (SELECT count(*) > 200 FROM scoped_blockers),
            'communications', (SELECT count(*) > 200 FROM scoped_communications),
            'changelog', (SELECT count(*) > 300 FROM scoped_changelog)
        )
    ),
    'projects', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.updated_at DESC, r.id DESC) FROM project_rows AS r), '[]'::jsonb),
    'tasks', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.updated_at DESC, r.id DESC) FROM task_rows AS r), '[]'::jsonb),
    'agents', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.updated_at DESC, r.id DESC) FROM agent_rows AS r), '[]'::jsonb),
    'approvals', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.requested_at DESC, r.id DESC) FROM approval_rows AS r), '[]'::jsonb),
    'blockers', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.opened_at DESC, r.id DESC) FROM blocker_rows AS r), '[]'::jsonb),
    'communications', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at DESC, r.id DESC) FROM communication_rows AS r), '[]'::jsonb),
    'changelog', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.occurred_at DESC, r.source_table, r.id DESC) FROM changelog_rows AS r), '[]'::jsonb)
) AS snapshot
FROM params AS cfg;
