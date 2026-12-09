# FB-V02-I1-BE-05 — Integrated Backend Delivery — Results

Candidate commit: (working tree, see git log)
Base: SAM BE-04 candidate `8a23bc99cd1cf481940413550a9b0756ab3f34f6`
Date: 2026-12-09

## V1 — Identity and authorization
- Reused existing session boundary (`session.mjs`), revocation registry, rate limiter. No new auth implementation. Scope continues to be derived from the verified session only; no actor params accepted by the HTTP layer.

## V2 — Projects
- portal.v1 `/v1/projects` unchanged (137 tests green). DATA `data.projects.list/resolve/detail` now served over HTTP via `/v1/data/*`.

## V3 — Work items
- portal.v1 `/v1/tasks` unchanged. DATA `data.work-items.list/resolve/detail` served via `/v1/data/*`.

## V4–V7 (dependency order)
- V4 directory (actors/definition/deployments/operations/exceptions) — served via `/v1/data/directory.*`.
- V5 blockers (list/resolve/detail/ownership/resolution) — served via `/v1/data/blockers.*`.
- V6 references/evidence/source-access/recovery — served via `/v1/data/references.*`, `/v1/data/evidence.detail`, `/v1/data/recovery.read`.
- V7 traceability/informational/identity/authorization — served via `/v1/data/*`.

## HTTP integration of all 27 DATA operations
- New module `apps/sam-oms-portal-api/src/data-http.mjs`: `createDataBridge`, `operationFromPath`, `parseDataParams`, `dispatchData`.
- `http.mjs` `createApp` gained an additive `dataSource` option and a `/v1/data/*` routing branch. Existing `/v1/projects` and `/v1/tasks` behavior untouched.
- Response bodies are the `portal-data.v1` envelope produced by `createI1ReadSource.read`; portal.v1.1 compatibility preserved (0 conflicts).
- Smoke test `tests/portal-api/data-http.test.mjs`: 5 tests, all pass, including a loop over all 27 operations (200 + contract_version check).

## Test results
- portal-api: `node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs` → 144 tests, 142 pass, 0 fail, 2 skipped (HTTP-06, HTTP-08).
- DATA: `node --test` (in apps/sam-portal-data) → 104 tests, 104 pass, 0 fail.
- DATA smoke: 5/5 pass.

## Security
- No write endpoints added (reads only). Actor/workspace/binding come from the trusted session. Query/body parameters naming identity are still refused by the portal.v1 path; DATA path parses only admissible params.
- Anonymous requests remain 401. Rate limiting applies per principal.

## Performance
- No change to existing budgets. DATA reads use the in-process synthetic transport in this environment (R8 residual); production binds a PostgreSQL reader role.

## Publish
- BLOCKED: the provided PAT authenticates as `rodolfozamarripatirado` but lacks `repo` creation/write scope (403 on POST /user/repos and on SAM repo access). No push performed. Public Dropzone (`sam-dropzone`) deliberately not used.
- Candidate remains in `/workspace/SAM` and `/tmp/fb-i1-r02`.

## Final API handoff for FB Mobile
- Base URL: private host loopback (`PORTAL_API_HOST`/`PORTAL_API_PORT`), session Bearer token required.
- portal.v1 resources: `GET /v1/projects`, `GET /v1/tasks` (unchanged contract).
- DATA resources: `GET /v1/data/<operation>` where `<operation>` is the wire id with dots (e.g. `data.projects.list`, `data.projects.resolve?code=...`, `data.projects.detail?id=...`). `POST /v1/data/recovery.read` with JSON body `{resource, workspace_id}`.
- All DATA responses: `portal-data.v1` envelope (contract_version, operation, resource, state, generated_at, authority, provenance, warnings, ...). See `apps/sam-portal-data/contract/public/portal.v1.1.json` and `operations.v1.json`.
- Auth: `Authorization: Bearer <session-token>`; 401 if missing/invalid, 403 if workspace mismatch, 429 with Retry-After when budget exhausted.
- Read-only: no write surface. Writes are `proposed`.

## Final integration (session-to-reader, authorization)

- DATA reads now resolve `principal_id`, `workspace_id` from the verified session on every request; `binding_id` is server-side configuration, never client-supplied. A session scoped to a foreign principal/workspace is denied by the reader (`403 out_of_scope`), not by a client parameter.
- `/v1/data/*` applies the same authorization controls as `/v1/*`: identity-bearing and unknown query parameters are refused (`400 forbidden_actor_field` / `400 unknown_field`), repeated parameters are rejected, anonymous requests are `401`, and per-principal rate limiting applies. Reader denials (`not_authorized`, `not_found`, `invalid_query`, `unavailable`, `conflict`) are mapped to the corresponding HTTP statuses instead of a generic 500.
- DATA responses remain the `portal-data.v1` envelope; `portal.v1.1` is the published public contract consumed for compatibility (0 conflicts, 27/27 reconciled). The portal-api's own `portal.v1` surface (projects/tasks/supervision) is unchanged.
- Synthetic vs real: this environment runs the in-process synthetic transport (R8). The same code path binds a PostgreSQL reader role (`oms.portal_i1_read`) in production; no production OMS was modified and no write surface was added.

## Residual blockers (unchanged)
- R8: no PostgreSQL in this environment; DATA runs against in-process emulation.
- Roles/permissions model undefined by contract.
- HTTP-06/HTTP-08 skipped (no write endpoint / idempotency store).
- DEF-01/DEF-02/DA-14/DA-26 keep declared UNKNOWN dimensions.
- `references_first_page` SQL optimization pending.
- Notion results page not written (no Notion credential/tool in this runtime).
