# OMS-I1-READ-ENABLEMENT-001 — isolated implementation candidate

Status: **PARTIAL**. Working code, generated SQL, reversible candidate migration,
fixtures and author tests are supplied. **No live OMS access or change occurred.**
PostgreSQL execution is **BLOCKED / NOT RUN**, not passed by the Node tests.

## Source and reuse

- Base checkout: `df4db08271f578d85249596048a9454e80de1ce9`, isolated branch
  `codex/oms-i1-read-enablement`. Existing checkouts left unchanged.
- Schema: `reference/oms/baseline_schema.sql` in that revision, PostgreSQL 16.16
  reference dump. This is not a capture of the live catalog.
- Director D-I1-01–07: Notion `42ed2390f50881988657c784e12f2c44`, observed
  edition `2026-12-08T22:33:43.140Z`; DATA report
  `430d2390f508813d8890ecc66ec22353`, edition `2026-12-08T21:23:50.912Z`.
- Historical `oms-read-source.mjs` invokes `portal_list_projects/tasks`; the
  pinned baseline declares neither. Live reconciliation remains required.
  The migration stops if either reader is discovered instead of overwriting it.
- DATA's final `operations.v1.json`/bundle is not available here. Reports cite
  both `f97b7b8` and `c3ffd95`. The 27 DA/HU mappings are documentary inputs;
  **internal aliases are not verified canonical public operation IDs**.

## Delivered components

- `reader.mjs`: existing Portal API injectable reader, fixed parameterized SQL,
  mandatory trusted session and authorization callbacks, signed scope/query-bound
  cursors, projection validation, delivery revalidation, bounded recovery and
  optional existing administrator/provider channels. No HTTP service or gateway.
- `resources.mjs`: 27 DA mappings, 16 fixed source projections, parent joins and
  independent collections. No `SELECT *`, arbitrary SQL, secret/config payloads
  or global polymorphic audit reads. Assessments join through execution attempts.
- `sql/candidate-v1.up.sql`: adds one SECURITY DEFINER function in existing `oms`,
  fixed `pg_catalog,pg_temp` search path; fully qualified objects; PUBLIC execute
  revoked in the creation transaction. Existing role/owner are mandatory.
- `sql/candidate-v1.down.sql`: guarded `DROP FUNCTION ... RESTRICT`; no business
  records, existing roles/grants, or ledger are changed. No migration ID reserved.
- `sql/metadata-preflight.sql`: catalog-only candidate, no routine bodies or
  ledger/business records. Its execution itself needs an authorized perimeter.
- `sql/reconcile-identity.sql` + `scripts/identity-plan.mjs`: exact workspace/code
  and authenticated external subject reconciliation, ambiguity/missing-state plan,
  no automatic registration, hardcoded Rodolfo ID or historical owner repair.
- `handoff/interfaces.candidate.json`: exact candidate SQL arguments, DA/HU/source
  crosswalk and limitations for FB WSL. This is not public `portal.v1.1/v2.0`.

## Authorization boundary: reuse, not a new policy service

The existing server must implement `verifySession` and `authorize`. HTTP clients
cannot supply principal, workspace, binding, fields, grants or SQL. The database
additionally checks the existing `integration_binding`: verified workspace scope,
allowed DA operation, `SESSION_USER`, admitted requester IDs, explicit resource
row/project/field allowlists and current active human workspace membership.
No GUC value, display label, executor or network address grants authority.

`allowed_resources` candidate shape:

```json
{
  "db_role": "<verified actual Portal service SESSION_USER>",
  "requester_principal_ids": ["<verified requester principal UUID>"],
  "project_ids": ["<authorized project UUID>"],
  "resources": {
    "projects": {
      "row_ids": ["<authorized project UUID>"],
      "fields": ["id", "workspace_id", "name", "owner_principal_id", "owner"],
      "allow_total": false
    }
  }
}
```

These are placeholders, not approved identity/grants. `all_rows` / `all_projects`
must be explicit owner-approved alternatives, never inferred from membership.
`owner_label` is an additional disclosure permission. Numeric totals require
`allow_total` and matching `totalAuthorized` in the server authorization receipt.
Absent field grants or row/project scope fail closed. Existing PUBLIC/inherited
permissions are inspected and must be reconciled, never automatically revoked.
The initial migration conservatively requires a standalone role with no membership
paths; accepting existing membership requires an evidence-based revision.

The backend service is a **trusted delegated actor**, not the human: its credential
could assert any human on its approved binding. Consequently the binding must
limit requester IDs and the server must derive the requester from authentication.
This is not a claim that PostgreSQL independently authenticates the human token.
No credential is provisioned or retrieved by this package.

## Owner, coverage and recovery

- Owner is a source relation, never executor. Legacy NULL is UNKNOWN. Confirmed
  absence needs a per-row authorized `owner_absence_evidence` reference, not NULL.
  A named owner additionally needs label permission. Five read states preserved.
- New-project owner-from-authenticated-requester is an **I4 writer invariant**.
  I1 does not add a trigger/NOT NULL constraint, mass backfill or create projects.
- Every SQL collection counts/paginates only after authorized filtering and parent
  workspace/project joins. Cursor order is ID ascending for this internal candidate,
  not a unilateral change to the public contract. A terminal continuation is not
  labelled complete global coverage. Statement observation is not source update
  time; the SQL response supplies its own observation timestamp.
- Normal pagination does not trigger recovery. Unexpected truncation/total
  mismatch permits at most one same-query/scope read after reauthorization.
  Changed source is recorded; still-incomplete output has partial coverage and
  no numeric total. Denial/permanent source errors are never retried. Existing
  alert channel receives a sanitized deduplication key; its durable deduplication
  is the channel's responsibility. No polling, cache or new persistence.
- Provider opening requires a separately authorized Notion/GitHub destination,
  direct provider authentication, no forwarded credentials or URL secrets.

## Run author verification

Requires only the existing Node.js installation; no npm install or dependencies.

```text
cd apps/sam-oms-portal-api/i1-read
node scripts/capture-evidence.mjs
```

`evidence/author-results.json` separates static generation, component tests,
component-only measurement and blocked PostgreSQL execution. TAP and raw timing
samples are retained. The SHA-256 manifest covers **this candidate**, not the old
DATA pin or a deployed artifact. Author evidence is not independent QA acceptance.

## PostgreSQL integration, intentionally not auto-connected

An operator must supply an owner-approved isolated PostgreSQL 16 cluster and empty
database named `sam_i1_test_*`; no live records, copied backups, credentials or
shared production roles. Load the pinned schema, then
`test/postgres-fixture.sql`. It creates two **test-only** nonlogin roles and synthetic
records; no runtime software is installed. On that same authorized local target,
set `SAM_I1_ALLOW_ISOLATED_SQL=1`, `PGHOST` to loopback, `PGDATABASE` to the exact
test database, and optionally `SAM_I1_PSQL` to the installed client path. Supply
operator credentials privately through the approved mechanism; never command-line
passwords. Run `node scripts/test-postgres.mjs`.

The script applies UP, runs SQL scope/ACL/NULL/same-principal-two-workspace smoke
checks, and applies DOWN. Exit 3 is BLOCKED, never PASS. Failure preserves the
test target for review; there is no automatic destructive cleanup. An operator
must remove only package-owned test roles/database after retaining approved
evidence. The candidate's PL/pgSQL compilation and rollback have **not** been
executed in this session. Full AC/NFR and independent SQL security review remain.

## Remaining capabilities and handoff

The internal dispatcher covers 27 IDs, not 306 accepted AC. Known data gaps are
explicitly UNKNOWN: human definition validation/rubric, operational telemetry,
historical identity exceptions, confirmed impediment impact/actions/closure,
independent evidence acceptance, full audit mapping, external reference resolver
and recovery of a previously stored original query. Additional source reads are
separate authorized collections; they are not silently merged into a complete
detail. FB WSL must reconcile its exact contract and compose them using real
relationships; no name matching or inferred ownership/history.

See `handoff/OWNER-AUTHORIZATION.md` for the one consolidated live-change request.
Unknown instance/identity/records mean it is **not yet approvable or runnable**.
No merge, push, live change, claim of PG0 or acceptance of the public contract.

## Private transfer to FB WSL

The existing Notion report receives a downloadable `source-package.json` (gzip
of UTF-8 source-files JSON, base64 encoded), the interface manifest, and the export/
unpack runner as text. Save that runner as `export-package.mjs`, then:

```text
node export-package.mjs --unpack source-package.json NEW_TARGET_DIRECTORY
```

Use a new module directory in an approved checkout with the pinned schema reference
available for tests. The runner checks package SHA-256, rejects existing targets,
path traversal and symbolic-link exports. No history, credentials or other working
trees are transferred. Source-package integrity is distinct from DATA pin integrity.

Technical references: PostgreSQL 16 CREATE FUNCTION and Row Security Policies:
https://www.postgresql.org/docs/16/sql-createfunction.html
https://www.postgresql.org/docs/16/ddl-rowsecurity.html
