SELECT prj.id, prj.workspace_id, left(prj.code, 120) AS code, left(prj.name, 160) AS name,
       prj.status, prj.priority, prj.target_date, prj.updated_at
FROM oms.project AS prj
WHERE prj.workspace_id = ANY (%(workspace_ids)s::uuid[])
  AND (%(after_ts)s::timestamptz IS NULL
       OR (prj.updated_at, prj.id) < (%(after_ts)s::timestamptz, %(after_id)s::uuid))
ORDER BY prj.updated_at DESC, prj.id DESC
LIMIT %(limit)s;
