SELECT 1 FROM oms.project
WHERE id = %(project_id)s::uuid AND workspace_id = ANY (%(workspace_ids)s::uuid[]);
