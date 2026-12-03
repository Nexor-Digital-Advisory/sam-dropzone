SELECT wi.id, wi.workspace_id, wi.project_id, left(wi.code, 120) AS code, left(wi.title, 240) AS title,
       wi.status, wi.priority, wi.work_type, wi.target_at, wi.updated_at
FROM oms.work_item AS wi
WHERE wi.workspace_id = ANY (%(workspace_ids)s::uuid[])
  AND (%(project_id)s::uuid IS NULL OR wi.project_id = %(project_id)s::uuid)
  AND (wi.project_id IS NULL OR EXISTS (
        SELECT 1 FROM oms.project AS prj
        WHERE prj.id = wi.project_id AND prj.workspace_id = wi.workspace_id))
  AND (%(after_ts)s::timestamptz IS NULL
       OR (wi.updated_at, wi.id) < (%(after_ts)s::timestamptz, %(after_id)s::uuid))
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT %(limit)s;
