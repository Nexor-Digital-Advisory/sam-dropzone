# OMS-009 reference profile for sam-oms-api-reconcile (PROPOSAL — not installed, not independently reviewed)

Accepts the exact registry **001..009** of the active catalog. Derived from the reviewed `oms008_reference_profile.py`
with identical rules; only the pinned references, the counts (14 public / 37 private), the required version and one
added check (17 OMS-009 controller functions) change. OMS-010 objects are excluded by construction: they are not
applied, and the proposed entrypoint keeps a 001..010 registry failing closed until the OMS-010 delta is installed.

## Files

| File | Role |
|---|---|
| `oms009_reference_profile.py` | Pure, offline profile (`evaluate(current, …)`); pins the two references and the legacy `stable()` source. |
| `capture_oms009_controller.sql` | Supplementary read-only capture (as `sam_verify`) of the OMS-009 public functions owned by `sam_oms_owner`, which the pinned 008 capture does not include. |
| `REVIEW_MANIFEST.json` | Hashes, provenance, capture command, no-write evidence, trace of every difference to OMS-009 source, dry-run results. |

## References (private, not in this public bridge)

`inputs/catalog_reference_009.json` (sha256 `7823ff0d…a4afd475`, 266,824 B) and
`inputs/controller_reference_009.json` (sha256 `41d619d7…6ee6375b3f07`, 11,351 B) were captured read-only from the
active catalog on 2026-12-04 and kept at `/home/sam-ops/oms009-profile-20261204/inputs` (0400). They hold live
catalog metadata (role names, login bindings, ACLs), so they are not published to `sam-dropzone`, which is public.
Installation copies them next to the profile from that location after review.

## Why a live capture is acceptable here

The OMS-008 reference was a disposable restore. This one is a live capture, accepted **only** because the review
trace shows the live catalog equals the reviewed OMS-008 reference plus exactly what the reviewed OMS-009 source
(`codex/sam-controller-v1` @ `01f87f2`) declares: all 36 OMS-009 function bodies are byte-identical to source, every
other difference is an OMS-009 table, index, trigger, constraint or the `assign_reviewer` ACL narrowing that the
OMS-009 gates assert, and nothing is unexplained. Independent review must confirm this before installation.

## Dry-run (no installation)

- Installed verifier today: `registry` failure (unchanged).
- Proposed entrypoint + this profile, live 001..009: `profile oms009`, `passed true`, 0 errors.
- Proposed entrypoint, 001..010 (offline, real modules, live snapshot with the registry extended): fails closed
  with `OMS-010 portal delta profile not installed; a 001..010 registry cannot be verified`.
