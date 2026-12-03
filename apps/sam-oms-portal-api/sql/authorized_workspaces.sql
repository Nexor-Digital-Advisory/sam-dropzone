-- Workspaces the session's human principal may read. Same rule as
-- apps/sam-oms-portal-adapter/snapshot.sql (active human, active role,
-- membership valid at %(at)s). Read-only; run inside READ ONLY transaction.
SELECT ws.id
FROM oms.workspace AS ws
WHERE EXISTS (
    SELECT 1
    FROM oms.workspace_membership AS member
    JOIN oms.principal AS human ON human.id = member.principal_id
    JOIN oms.role_definition AS rd ON rd.id = member.role_id
    WHERE member.workspace_id = ws.id
      AND human.id = %(human_id)s::uuid
      AND human.principal_type = 'human'
      AND human.status = 'active'
      AND rd.status = 'active'
      AND member.valid_from <= %(at)s
      AND (member.valid_until IS NULL OR member.valid_until > %(at)s)
)
ORDER BY ws.id
LIMIT 100;
