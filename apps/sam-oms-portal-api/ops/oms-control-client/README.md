# OMS controller client (`/usr/local/libexec/sam-oms-control-client.py`)

Source of the installed root-only, one-shot controller client (launcher policy `oms-controller`, login `sam_login_orchestrator`).
The first commit adds the installed file byte-for-byte (sha256 `c03aa31606f9c14c5cb05f3ee12f3855534b15a29ba7fee8a60b03c9f095636f`)
with its unit tests; later commits are reviewable diffs against it.

`inputs/migration_008.sql` (ledger 008 `ede035ec…`) and `inputs/009_controller_control.sql` (part of the deployed OMS-009
bundle `e5f093b4…`) are the signature sources the tests check against.

The launcher policy file is not published here. `PolicyTests` checks it only when a host copy is placed next to the tests.

Run: `python3 -I -m unittest discover -s . -t . -p 'test_oms_control_client.py'`

## controller_assign_reviewer

- **Why:** OMS-009 revoked the controller's EXECUTE on `oms.assign_reviewer`. The only reviewer path left for
  `sam_login_orchestrator` is `oms.controller_assign_reviewer`.
- **Signature:** `(text, uuid, uuid, uuid, integer, timestamptz DEFAULT NULL)`, exactly as in `inputs/009_controller_control.sql`.
- **Request:** same keys, validation and scope check as `assign_reviewer`. `reviewer_deployment_id` must equal the scope
  file's `reviewer_deployment_id`, otherwise the client returns `scope_mismatch` before contacting the database.
- **Result:** the v1 contract keys, each strictly validated.
- **Other operations:** the SQL templates, the auth guard and `assign_reviewer` are byte-identical to the baseline; a test pins their hashes.

## controller_reserve_slot / controller_release_slot

- **Reserve:** `controller_reserve_slot(text, uuid, text, uuid, uuid, integer, uuid)` with `operation_kind` fixed to
  `execute`. `deployment_id` must equal the scope's `executor_deployment_id` (`scope_mismatch` otherwise) and
  `lease_seconds` must be 60–3600.
- **Reserve results:** `{"outcome":"busy"}` or the full v1 `reserved` contract, checked as a fresh execute lease
  (candidate echoed, no attempt, no resume). A replay flag is accepted.
- **Release:** `controller_release_slot(text, uuid, bigint, text)` with the six deployed outcomes. The result must echo
  the lease, fence and outcome, and carries an attempt exactly when the outcome implies one.
