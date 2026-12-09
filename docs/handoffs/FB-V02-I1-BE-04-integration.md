# FB-V02-I1-BE-04 — Backend Integration (resume, unblock-003)

Candidate commit: `94d689372abe56885439abfbafd1753cf875a04a`
Base backend commit: `958f6c86c45dbe99930a54d9c1751d58ecfc1e58`
Shared baseline: `4068d4990a27b475a89c6a2905cd4e1820b7a4af`
DATA candidate: `b111a046c0ed290e0445fbf928162d537f694de0`

## What was done

1. Verified integrity of all 10 artifacts in `/workspace/.freebuff/imports/i1/unblock-003-20261209/` (SHA-256SUMS all OK; bundles verified with `git bundle verify`).
2. Conciliated shared baseline 4068 into the isolated candidate (`/tmp/fb-i1-r02`): merged `contracts/`, `infra/`, `reference/` from baseline 4068 (non-destructive).
3. Integrated DATA DA-04 deliverables: copied `apps/sam-portal-data/` (contract portal.v1.1, i1-reader, sql-readers, tests, scripts), `docs/data/`, and `infra/vps/migrations/proposals/portal-v1/i1-read/`.
4. Preserved existing backend implementation and tests: `node --test tests/portal-api/*.test.mjs tests/portal-api/http-harness/*.test.mjs` → 139 tests · 137 pass · 0 fail · 2 skipped (HTTP-06, HTTP-08).
5. Verified reader SQL hash: `candidate-v1.up.sql` SHA-256 matches declared `1b62f7eab3083cd10440f50a5652b041e2058e7f852b385ef1dc5d8993a722c8`.
6. Synced candidate to `/workspace/SAM`.

## Blockers (concrete)

- **Base DATA library internals not delivered.** `apps/sam-portal-data/src/i1-reader.mjs` (and `sql-readers.mjs`, `index.mjs`) import `./errors.mjs`, `./informational.mjs`, `./owner.mjs`, `./query.mjs`, `./contract-view.mjs`, `./contract-spec.mjs`, `./schema.mjs`, `./validate.mjs` (and ~20 more), none of which are present in any delivered tar or bundle. Consequently the DA-04 tests cannot load (`ERR_MODULE_NOT_FOUND` for `errors.mjs`) and the 27 DATA operations cannot be executed in-process. The isolated PostgreSQL run is cited (checkpoint 430d2390) but not re-executed in this environment (no PG server, no reader role, no integration_binding row) — residual R8.
- **HTTP layer still serves only `/v1/projects` and `/v1/tasks`.** Mounting the 27 DATA routes (paths such as `/v1/projects/{project_id}`, `/v1/blockers/{blocker_id}/ownership`, `/v1/references/{document_id}/open`) requires a router rewrite in `apps/sam-oms-portal-api/src/http.mjs` and a session-to-`createI1ReadSource` bridge; blocked on the missing base DATA library above.
- **Contract adoption not switched.** The portal-api still loads the pinned `portal-contract.v1.json` (hash verified against `contract-manifest.v1.json`). Adopting `portal.v1.1` requires updating `PIN.json`/`contract-manifest.v1.json` and re-running the compatibility suite; the v1.1 candidate is present under `apps/sam-portal-data/contract/public/` but not yet wired as the served contract.
- **DEF-01/DEF-02/DA-14/DA-26 decisions** remain in inaccessible Notion pages; the adapter returns the declared UNKNOWN states rather than promoting them.
- **Model of roles/permissions** not defined by the contract; session-derived scope is the only authorization in place.
- **HTTP-06/HTTP-08** remain skipped: no write endpoint and no idempotency store; writes are `proposed`.
- **Performance `references_first_page`** pending SQL optimization; AC unchanged.
- **Publication** to `rodolfozamarripatirado/SAM` blocked: repo inaccessible (`could not read Username`); PAT committed is not usable; Dropzone public excluded.

## Vertical slice demonstrated

Existing HTTP harness covers `/healthz`, `/v1/projects`, `/v1/tasks` with session boundary, pagination, filters, 404 vs 503, and provenance deltas. All pass on the integrated candidate. SQL reader hash verified against the delivered package.

## Next steps (when unblocked)

1. Deliver the base DATA library (`apps/sam-portal-data/src/*.mjs` internals) so `i1-reader.mjs` loads and its 104 tests run.
2. Bridge `createI1ReadSource` into the portal-api HTTP layer and mount the 27 routes.
3. Switch the served contract to portal.v1.1 with an updated pin/manifest and re-run compatibility tests.
4. Run the suite against the isolated PostgreSQL cluster (R8) before any production binding.
5. Restore repo access and publish candidate `94d6893`.
