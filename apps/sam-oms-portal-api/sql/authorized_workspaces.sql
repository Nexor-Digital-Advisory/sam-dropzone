-- Workspaces the session's human principal may read (proposed OMS 010 function;
-- membership rule identical to apps/sam-oms-portal-adapter/snapshot.sql).
SELECT workspace_id FROM oms.portal_authorized_workspaces(%(human_id)s::uuid);
