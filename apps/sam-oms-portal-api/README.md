# sam-oms-portal-api (P6-01, increment 1: read-only)

Server-side, read-only API for the SAM OMS portal. Status: **review candidate,
not deployed**. No HTTP listener, DB driver, connection string or systemd unit
is included yet.

## Endpoints (GET only)

| Path | Query (closed allowlist) | Returns |
|---|---|---|
| `/api/v1/session` | none | `authenticated`, `authorized_workspace_count`, `provenance` |
| `/api/v1/projects` | `limit` (1-200, default 50), `cursor` | `items[]` (id, workspace_id, code, name, status, priority, target_date, updated_at), `next_cursor`, `provenance` |
| `/api/v1/tasks` | `limit`, `cursor`, `project_id` | `items[]` (id, workspace_id, project_id, code, title, status, priority, work_type, target_at, updated_at), `next_cursor`, `provenance` |

Errors: `{"error":{"code","message"}}` with fixed text only.
400 bad_request · 401 unauthenticated · 404 not_found (also used for
out-of-scope objects) · 405 method_not_allowed · 503 oms_unavailable.
Empty scope returns 200 with `items: []`; unreadable OMS returns 503.

## Security properties implemented

- Identity only from an opaque server-side session cookie (`sam_portal_session`);
  the store keeps only SHA-256 digests; expired sessions are rejected before OMS
  is touched.
- Workspace scope derived server-side from `oms.workspace_membership` (same
  rule as `apps/sam-oms-portal-adapter/snapshot.sql`). `workspace_id`,
  `human_id`, `role`, `approval` and other unknown params are rejected (400).
- Every object query is filtered by the server-computed workspace list.
- SQL is SELECT-only and parameterized (static test).
- Driver errors are mapped to 503 without echoing messages.

## OMS objects used (verified against reference/oms/baseline_schema.sql, not live)

Tables: `oms.workspace`, `oms.workspace_membership`, `oms.principal`,
`oms.role_definition`, `oms.project`, `oms.work_item`. No OMS function exposes
scoped project/task listings, so reads are direct SELECTs.

## Tests

    .venv/bin/pytest -q apps/sam-oms-portal-api

## Rollback

Code-only, not deployed: delete `apps/sam-oms-portal-api/` or revert the commit.
