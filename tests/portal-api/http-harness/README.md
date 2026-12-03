# Focused HTTP harness — portal backend (`portal.v1`)

Isolated harness for the eight HTTP behaviors requested for the portal
backend. It lives under `tests/portal-api/http-harness/` and **does not modify
the backend**: it starts the real `createApp` boundary on an ephemeral loopback
port with the synthetic fixture and sessions minted per test process.

## Contract source and status

| Item | Value |
|---|---|
| Pinned document | `apps/sam-oms-portal-api/contract/v1/portal-contract.v1.json` |
| Contract status | **READY FOR REVIEW** (`x-sam.status`), not final |
| SHA-256 | `bc1801b1517942f4a02eee085726cce8b2bb0c64e24cd993081bfcebd58e8bf3` |
| HTTP paths in contract | **none** (`paths` is absent; it is a document contract) |
| Codex final endpoint contract | **not available** in this checkout or environment |
| Endpoint paths used | `/v1/projects`, `/v1/tasks` and `/healthz`, as implemented by `src/http.mjs` |

Because Codex's final endpoint contract is not published here, the harness was
built from the documented (`READY FOR REVIEW`) contract plus the service's own
routing. Local execution below validates **this build**, not acceptance of the
final transport contract. Re-run unchanged against the preview once Codex
publishes the final contract and an authenticated preview exists.

## Environment prerequisites

- Node.js **>= 22** (executed here with `v24.22.3`); no dependencies to install.
- No database, no PostgreSQL, no network, no Tailscale/firewall/systemd changes.
- No credentials: the session secret is random per test process
  (`randomBytes(32)`), never persisted, and the fixture is synthetic.
- Loopback only (`127.0.0.1`, ephemeral port). Nothing listens publicly.
- No production write endpoint is called; two write cases are intentionally
  blocked.

## Command

```bash
cd SAM
node --test tests/portal-api/http-harness/*.test.mjs
```

Observed result (2026-12-02 and re-run 2026-12-03): **9 tests, 7 pass, 0 fail,
2 skipped** in ~2.5 s. Full `tests/portal-api` suite: 91 tests, 89 pass,
0 fail, 2 skipped.

## Case matrix

| ID | Case | Status | Evidence |
|---|---|---|---|
| HTTP-01 | Authenticated Projects read | **PASS** | `200`; contract-valid document; every item `workspace_id` = session workspace |
| HTTP-02 | Authenticated Tasks read | **PASS** | `200`; contract-valid document; `updated_at desc, id asc`; scoped |
| HTTP-03 | Anonymous denial | **PASS** | `401 unauthenticated` for `/v1/projects` and `/v1/tasks`; `WWW-Authenticate`; closed envelope; no fixture data |
| HTTP-04 | Expired-session denial | **PASS** | Validly signed token with `exp` in the past → `401 unauthenticated` |
| HTTP-05 | Cross-workspace denial | **PASS** | Unknown scope → `403 out_of_scope`; split store leaks no foreign row |
| HTTP-06 | Idempotent project/task creation | **BLOCKED** | No write endpoint; contract writes are `proposed` (`PV1-DATA-04/05`); service is GET-only |
| HTTP-07 | Safe error envelope | **PASS** | `400/404/500` with exactly `code, field, message, request_id, retryable`; no leak of field name, class or stack |
| HTTP-08 | Timeout / unknown-effect behavior | **BLOCKED** | Requires a write plus an idempotency record; nothing to observe without one |

`HTTP-06p` is an extra **prerequisite probe**, not a substitute for HTTP-06:
`POST /v1/projects` with a body → `400` "Request bodies are not accepted.";
without a body → `405` + `Allow: GET`. It confirms the write surface is really
absent rather than failing silently. Status: **PASS**.

## Expected request/response contract

Common headers: `Authorization: Bearer <session>` for `/v1/*`; response
`content-type: application/json; charset=utf-8`, `cache-control: no-store`,
`x-request-id` (UUID).

| Case | Request | Expected response |
|---|---|---|
| HTTP-01 | `GET /v1/projects` + session (`workspace_id` = fixture) | `200`; `projectsResponse`; `items[].workspace_id` = session scope; `counts.total = null`, `counts.basis = "unavailable"`; `provenance.mode = "synthetic"`, `authorization = "none"` |
| HTTP-02 | `GET /v1/tasks` + session | `200`; `tasksResponse`; order `updated_at desc, id asc`; same scope rules |
| HTTP-03 | `GET /v1/projects` or `/v1/tasks`, no `Authorization` | `401`; `WWW-Authenticate: Bearer realm="portal.v1"`; `error.code = "unauthenticated"`, `retryable=false` |
| HTTP-04 | `GET /v1/projects` + signed token whose `exp <= now` | `401`; `error.code = "unauthenticated"` (not `out_of_scope`) |
| HTTP-05 | `GET /v1/projects` + valid session for a workspace the store does not hold | `403`; `error.code = "out_of_scope"`; with a split store, only own rows are returned |
| HTTP-06 | `POST /v1/projects` / `POST /v1/tasks` with `idempotency_key` | **Not implemented.** Full expected contract once published: key 16–128 chars `[A-Za-z0-9._:~-]`; first write creates, replay with same payload returns the same resource without a second write, same key + different payload → `409 conflict` |
| HTTP-07 | `GET /v1/projects?limit=0`; `GET /v1/agents`; injected contract violation | `400 invalid_request` (`field="limit"`); `404 not_found`; `500 internal` (`message="Request failed."`); envelope keys exactly the five above; no SQL/stack/path/record content |
| HTTP-08 | Create whose response is lost, then retry with the same key | **Not implemented.** Expected: retry returns the original result (`200/201`, same id), never a duplicate; unknown effect is resolved by the idempotency record, not by guessing |

Document-level rules used by the happy paths: pagination `opaque_cursor`
(default 50, max 200), nullable fields always present, `truncated` mirrors
`has_more`, and `counts.total` is `null` for synthetic data.

## Branch and commit

Delivered through the `sam-dropzone` mailbox on branch
`freebuff-vps/http-harness-portal`, intended for
`rodolfozamarripatirado/SAM@codex/portal-v1-baseline`. The files land under
`tests/portal-api/http-harness/` in the target tree:

- `tests/portal-api/http-harness/harness.mjs`
- `tests/portal-api/http-harness/http-contract.test.mjs`
- `tests/portal-api/http-harness/README.md`

The exact commit SHA is recorded in the pull request against `sam-dropzone`
and cannot be embedded here without rewriting it.

## What would unblock the pending cases

1. Codex's final endpoint contract, pinned with a hash.
2. An authenticated preview or isolated test service where writes are enabled.
3. An idempotency store plus a way to force a lost response/timeout.

Even then, no production write endpoint is to be called: use the isolated test
service only.
