# Single consolidated owner request — OMS-I1-READ-ENABLEMENT-001

**PREPARED / BLOCKED — not submitted as a blank authorization.** Only isolated
candidate implementation is authorized. Fill and verify the actual perimeter
before the owner can approve a live action. Do not copy historical host/role IDs
as current evidence. No live SQL was executed in this session.

| Required item | Exact current candidate / missing evidence |
|---|---|
| Instance, host, port, DB, server version, environment | UNKNOWN. Historical sam-postgres references are not live identification. |
| Owner/operator/channel and execution window/origin | UNKNOWN; must be accredited by the resource owner. |
| Inspector identity for catalog capture | UNKNOWN. Metadata preflight requires explicit approval; no business rows/bodies in that file. |
| Actual Portal login / SESSION_USER / reader role closure | UNKNOWN. Reuse sam_portal_reader only if present and its exact privileges qualify. No automatic role creation, membership changes or PUBLIC revokes. |
| Existing function owner | UNKNOWN existing nonlogin, nonsuperuser, non-BYPASSRLS owner with necessary narrow underlying access. No application SELECT on 18 tables. |
| Exact change file | sql/candidate-v1.up.sql; signature below; no ledger ID reserved. Apply through the existing approved migration mechanism. |
| Rollback | sql/candidate-v1.down.sql, DROP RESTRICT of only the new function. UP changes no schema USAGE, table privileges or roles. Before rollback stop candidate consumers and verify unchanged release/checksum/dependencies. |
| Existing portal_list_projects/tasks | Metadata/identity arguments/return/owner/ACL unknown live. If found, stop and prefer reconciled reuse; this candidate does not replace them. |
| Binding identity/configuration | UNKNOWN existing integration_binding ID, current/prechange value, approved resource/operation/project/field/total/requester allowlists and official admission mechanism. No direct live INSERT/UPDATE supplied as an assumed official route. |
| Human authenticated subject | UNKNOWN verified external_system/external_id -> principal UUID; never match Rodolfo by display_name or use an executor ID. |
| Workspace and SAM-V02 project | UNKNOWN exact stable IDs and code; authorize the narrow reconciliation query first. Missing/ambiguous results lead to an official-registration plan, no fabricated IDs/backfill. |
| Final DATA artifact and compatibility | f97b7b8/c3ffd95 discrepancy unresolved; exact operations.v1.json and final bundle receipt required. Internal aliases are not the public contract. TPO selects compatible v1.1 vs breaking v2.0. |
| Service/binding rollback | Capture exact prior binding/configuration/version and consumer wiring; official mechanism restores that exact state after approval. These values cannot be invented before discovery. |
| Validation | 64 author component/reference tests PASS at first recorded run; PostgreSQL execution BLOCKED. Require isolated PG16 evidence, catalog match and independent review before a live change. |

Exact proposed function:

```text
oms.portal_i1_read(uuid, uuid, uuid, text, integer, uuid, uuid, uuid, text, text)
  -> jsonb
```

The only application grant made by UP is EXECUTE on that new signature to the
approved existing reader. PUBLIC EXECUTE on that signature is revoked in the
same transaction. Existing schema USAGE must already be evidenced. Existing
direct business privileges or other OMS routine EXECUTE (including through
PUBLIC or membership) stop application of this candidate. No automatic broad
REVOKE is allowed; any needed ACL repair must be enumerated from actual catalog
evidence and added to this same owner review with its prior-state rollback.

## Sequence for one owner disposition

1. Owner completes resource/identity/metadata allowlist and provides a sanitized
   catalog receipt or specifically authorizes that exact capture.
2. Separately approve the narrow identity/workspace/project read, with verified
   subject/code parameters and permitted output; it is not derived from metadata
   permission. Confirm records or identify official registration functions.
3. Reconcile existing functions/roles and DATA artifact. Update this exact package
   if required rather than applying a competing reader automatically.
4. Approve only the exact migration, grants, existing binding configuration,
   consumer wiring and rollback verified in isolation. No business mutations by
   the Portal. Registration, if needed, remains an official independently scoped
   administrative action with authenticated owner, not a Portal write capability.
5. Apply only after approval and independent disposition. Review read isolation,
   integrity, one bounded recovery, owner/null behavior and ratified NFR workloads
   on the approved environment; retain raw samples and sanitized receipts.

Stop on identity/resource/scope mismatch, dirty/unreconciled catalog, unexpected
grants, missing validation, secret-bearing output, execution cost or inability to
restore exact prior state. No installations, gateways, services, policy engines,
parallel schemas, production fixtures, automatic retries or approval fabrication.
