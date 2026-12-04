# sam-oms-portal-api — P6-01 increment 2 (read API, review proposal)

Status: **proposal for review. Not deployed. No migration applied. No package
installed globally. No live OMS used.** All tests use fakes.

## What this increment adds

| Area | Module | Behaviour |
|---|---|---|
| PostgreSQL driver | `pg.py` | psycopg 3 behind an injected connect factory (lazy import, project `.venv` only). The connection user must equal the expected `sam_login_*` login. Errors become `RepositoryUnavailable(sqlstate)`; driver text, hosts and passwords are never chained. |
| Read-only transaction | `pg.py` | Per request: `BEGIN` → `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY` → `set_config(statement_timeout 3000ms, lock_timeout 1000ms, idle_in_transaction_session_timeout 5000ms, local)` → queries → `ROLLBACK` (always) → close. Never `COMMIT`. |
| OMS reads | `repository.py`, `sql/*.sql` | Only through the proposed SECURITY DEFINER functions `oms.portal_*`; scope recomputed in OMS from the session's human id. |
| Migration proposal | `sql/proposed/` | **OMS-010a** `oms_010a_portal_roles.sql` (administrator, idempotent): `sam_portal_reader` NOLOGIN, `sam_login_portal_reader` LOGIN INHERIT with read-only default and 3s/1s/5s timeouts, inherit-only membership. **OMS-010** `oms_010_portal_read_api.sql` (superuser session, own `BEGIN…COMMIT`): preflight (requires 009, refuses an applied 010, checks schema/table owners, the 010a roles and the pinned `sam_oms_api` privileges), guard + 4 read functions with `search_path` fixed to `pg_catalog, pg_temp`, ownership per the reconcile-pinned convention (4 public `oms.portal_*` → `sam_oms_api`, guard `oms_private.portal_assert_reader` → `sam_oms_owner`), `REVOKE ALL FROM PUBLIC`, EXECUTE-only grants, postflight with exact ACLs, ledger row `010` with `:'migration_sha256'`. **Rollback** `oms_010_rollback.sql` (requires the applied sha256, an evidence reference and an active human principal; records `schema_migration.reverted` in the immutable `oms.audit_event` via `oms_private.append_audit`, then deletes ledger row 010) followed by `oms_010a_portal_roles_rollback.sql`. **Do not apply.** |
| Reconcile proposal | `reconcile/` | OMS-010 delta profile + capture + patched `sam-oms-api-reconcile` entrypoint (not installed). A 001..010 registry fails closed until a reviewed OMS-009 profile exists. See `reconcile/README.md`. |
| API | `api.py` | One transaction per authenticated request; anonymous/expired/forged sessions and bad inputs never touch OMS. portal.v1 `provenance`, `pagination` (`updated_at_desc_id_asc`) and `errorResponse`. |
| Listener | `http_server.py` | stdlib `ThreadingHTTPServer`; Unix socket (0660) or literal loopback IP only; GET only (405 + `Allow: GET`); any body → 413; outside `/api/v1/` → 404; bounded concurrency → 503; security headers; access log without query, cookies or headers. |
| Cookies | `http_server.py` | `sam_portal_session=…; Path=/api; Max-Age=<ttl>; HttpOnly; Secure; SameSite=Strict`, set only by the single-use activation exchange. |
| Sessions | `session_store.py` | `SqliteSessionStore`: file 0600 (refuses group/other bits), digests only, survives restarts, expiry, revoke, revoke-by-principal, purge; single-use activation codes (5 min). `MemorySessionStore` for tests. |
| Operator issuer | `issue_session.py` | Host-only CLI, not exposed over HTTP. Prints the code only to a TTY; appends a JSON audit line (0600) without the code. |
| Config | `config.py` | Environment, no secrets. Refuses non-loopback binds, socket+port together, non-`sam_login_*` users, out-of-range timeouts. `SAM_PORTAL_DB_PASSWORD` is read once and removed from `os.environ`. |
| Deploy drafts | `deploy/*.example*` | BSM policy `portal-api` (service staging pattern, placeholders only) and a hardened systemd unit. **Not installed.** |

## HTTP contract

| Method/path | Query | Result |
|---|---|---|
| `GET /api/v1/session` | none | `authenticated`, `authorized_workspace_count`, `provenance` |
| `GET /api/v1/projects` | `limit` 1–200 (default 50), `cursor` ≤512 | `items[]`, `pagination`, `provenance` |
| `GET /api/v1/tasks` | `limit`, `cursor`, `project_id` | same; out-of-scope project = 404 like a missing one |
| `GET /api/v1/session/activate` | `code` only | sets the session cookie once; invalid/used/expired → 401 |

Errors (portal.v1 `errorResponse`): 400/405/413 `invalid_request`, 401 `unauthenticated`, 404 `not_found`, 503 `unavailable` (retryable).

Provenance of every read: `source=postgresql:oms`, `mode=live`, `authorization=server_authorized_scope`, `observed_at=statement_timestamp()`, `read_only=true`.

## Tests

    .venv/bin/pytest -q apps/sam-oms-portal-api

No database, network or driver is needed; the listener tests bind an ephemeral loopback port and a temporary Unix socket.

## Real execution procedure (when approved; not performed)

Confirmed live facts (read-only, 4 Dec 2026): `sam_admin` is superuser; `sam_oms_owner` exists NOLOGIN/NOSUPERUSER;
`sam_portal_reader` and `sam_login_portal_reader` do not exist yet; `oms.schema_migrations` holds exactly 001..009
and has no immutability trigger. **`sam_migrator` does not exist live** — it is a synthetic role of the disposable
test only.

1. Verified backup of `sam_operational`.
2. `sam_admin`: `psql -X -v ON_ERROR_STOP=1 -1 -f oms_010a_portal_roles.sql`; then set the login password out of band
   (client-side SCRAM verifier) and store it only in BSM.
3. `sam_admin`: `psql -X -v ON_ERROR_STOP=1 -v migration_sha256=<bundle sha256> -f oms_010_portal_read_api.sql`.
   The file does `SET LOCAL ROLE sam_oms_owner` for DDL, `RESET ROLE` only to give the four public functions to
   `sam_oms_api` (a superuser step: `sam_oms_api` has no CREATE on `oms`), `SET LOCAL ROLE sam_oms_api` for the API
   grants, and returns to `sam_oms_owner` for postflight and ledger, as in the OMS-009 runbook.
4. Rollback, only if needed: `oms_010_rollback.sql` with `expected_migration_sha256`, `rollback_evidence_ref` and
   `rollback_actor_principal_id`, then `oms_010a_portal_roles_rollback.sql`.

Ownership note: the OMS-008 reference pinned by the reconcile verifier gives all 14 public service functions to
`sam_oms_api` and every `oms_private` helper to `sam_oms_owner`; OMS-010 follows it. OMS-009's controller functions
are owned by `sam_oms_owner`, a divergence recorded here and left to the OMS-009 lane.

## Deployment blockers (not resolved here)

1. **`localhost:5432` does not exist on the host.** `sam-postgres` publishes no host port; the host reaches it only at `172.18.0.2:5432` via the `sam-private` bridge. `sam-controller.service` uses `localhost:5432` and cannot connect as configured. This blocks real connections (portal and controller), not development. Do not change DNS/hosts as a shortcut.
2. OMS-010/010a: disposable validation done (Notion, round 3: all PASS); still needs independent review and approval before any apply, plus a reviewed OMS-009 reconcile profile and installation of the reconcile change.
3. BSM: create the `sam_login_portal_reader` secret; install `portal-api` policy; add `portal-api` to `secrets-manifest.json` and to `sam-stage-service-secrets.py` SPECS.
4. Service user `sam-portal-api`, code under `/opt/sam/portal-api`, `.venv` with `requirements.txt`.
5. Tailscale: a tailnet-only `tailscale serve` route to the socket or loopback port (confirm the socket target is supported; otherwise use loopback TCP).
6. Operator snapshot test of PR5: first real OMS use, after 1–5.

## Not yet aligned with portal.v1 (increment 3)

`counts`, `truncated`, `resource`, `generated_at` and the project/task item schemas are not yet produced in the contract's exact shape; responses must be validated with `contracts/portal/v1/validate_contract.py` once the API branch includes the pinned contract (`d5492fd`).

## Rollback

Code-only and not deployed: revert the commit or delete the branch.
