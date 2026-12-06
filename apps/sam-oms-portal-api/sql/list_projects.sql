SELECT id, workspace_id, code, name, status, priority, target_date, updated_at
FROM oms.portal_list_projects(%(human_id)s::uuid, %(after_ts)s::timestamptz, %(after_id)s::uuid, %(limit)s::integer);
