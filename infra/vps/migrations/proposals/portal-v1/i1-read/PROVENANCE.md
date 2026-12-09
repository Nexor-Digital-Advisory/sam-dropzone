# OMS-I1-READ-ENABLEMENT-001 — provenance of the delivered reader

These files are the bytes delivered by Codex TEL, copied here unchanged so the joint
manifest can hash exactly what the DATA integration was reconciled against. Nothing
here was applied to any database, and this directory is a **proposal**, not a migration
that the repository runner may pick up.

| Item | Value |
| --- | --- |
| Source ZIP | `.freebuff/imports/i1/sql-artifacts-OMS-I1-READ-ENABLEMENT-001.zip` |
| ZIP SHA-256 | `d0197ab876e091c9153e41a58dff1e65f1911c5579a1b7e4dade2f3ef46e3c8e` |
| Package | `OMS-I1-READ-ENABLEMENT-001` |
| Candidate commit (declared) | `bc2527dc3ffe62f59a2938a87f5b48162fe8697e` |
| Base schema reference | `df4db08271f578d85249596048a9454e80de1ce9` |
| Function | `oms.portal_i1_read(uuid, uuid, uuid, text, integer, uuid, uuid, uuid, text, text)` |
| `candidate-v1.up.sql` SHA-256 | `1b62f7eab3083cd10440f50a5652b041e2058e7f852b385ef1dc5d8993a722c8` |

`candidate-v1.up.sql` matches the digest the package's own `evidence/author-results.json`
declares for its candidate, so these are the same bytes the isolated validation ran.

## Validation basis

- Isolated PostgreSQL 16.16 run (UP, readers, ACL/isolation smoke, DOWN) is recorded in
  the TEL checkpoint `https://app.notion.com/p/430d2390f50881b88eb6ff38e9ef364e`
  (`SAM-I1-UNBLOCK-002`, runner receipt `PASS — ISOLATED POSTGRES ONLY`).
- The package's bundled `evidence/postgres-status.json` still says `BLOCKED / NOT RUN`
  because it was captured before that run. That is a documentary discrepancy (residual
  R7), not a claim about the function.

## Relation to `../0004_portal_session_reads.sql`

The SQL-CP03 proposal in the parent directory declares `oms.portal_list_projects` and
`oms.portal_list_tasks`. The delivered candidate **aborts** if either exists
(`existing portal readers require reuse/signature reconciliation`). The two-reader
binding is therefore superseded and kept only for traceability; it was never applied.

## What must not be done from this directory

- Do not apply `candidate-v1.up.sql` to the active OMS database.
- Do not grant `EXECUTE` or create `oms.integration_binding` rows without the owner's
  approved perimeter; the package's `OWNER-AUTHORIZATION.md` lists every item still
  UNKNOWN.
- Do not copy the reader into the runtime and call it with a client-supplied actor,
  workspace or binding: the binding and the actor must come from the trusted session.
