# sam-oms-api-reconcile — OMS-010 support (PROPOSAL, not installed)

The installed verifier (`/usr/local/libexec/sam-oms-reconcile/e7940dd1ae1f59eec16e/oms_reconcile_entrypoint.py`,
sha256 `d8b62452f39b809c55a4296dfe167510d0cef9e657e1c072fbfd7232ba29157b`) selects a profile only from the
**exact** migration registry: 001..007 → merge-bot overlay, 001..008 → strict OMS-008 profile, anything else →
failure. Each profile compares the whole protected catalog with a pinned reference captured from a disposable
restore. Since the live registry moved past 008, the service already reports `error_categories: ["registry"]`.

## What this directory proposes

| File | Purpose |
|---|---|
| `oms010_portal_profile.py` | Pure delta profile for what OMS-010/010a add: 5 functions (owner, SECURITY DEFINER, STABLE, fixed `search_path`, body sha256, exact ACL), the two reader roles and their flags/config, the single inherit-only membership, schema USAGE and no table grants. Error texts start with `Portal`. |
| `capture_oms010_portal.sql` | Read-only, one-line JSON capture for that delta (same field shapes as `capture_oms008_catalog.sql`), run as `sam_verify`. |
| `oms_reconcile_entrypoint_oms010.py` | The installed entrypoint with the minimal change below. |
| `entrypoint-oms010.patch` | Unified diff against the installed entrypoint. |

The change keeps 007/008 behaviour unchanged and adds:

- `VERSIONS_010 = 001..010` → profile `oms010` = the **reviewed OMS-009 profile** on the core capture (with the
  OMS-010 guard `oms_private.portal_assert_reader()` removed, because the core capture includes every
  `oms_private` function) **plus** this delta profile on its own pinned capture.
- Optional inputs pinned in `OPTIONAL_PINS`; they are loaded only when present and matching their pins.
- Fail-closed: without an installed OMS-009 profile a 001..010 registry reports
  `OMS-009 reference profile not installed; a 001..010 registry cannot be verified` (category `registry`), never a
  fallback. A registry that changes between the two captures is `NO_GO`.

## Not done here (needs review and a separate, approved installation)

1. **OMS-009 reference profile does not exist yet.** Writing it requires a reviewed catalog reference of
   001..009 (disposable restore of 008 + 009 with reviewed grants), owned by the OMS-009/controller lane.
   Until then the 001..010 verdict is honestly "cannot be verified".
2. The `<pin: …>` placeholders in `OPTIONAL_PINS` are set at review time.
3. Installation into a new hash-pinned directory and the systemd drop-in change are deployment steps; not
   performed.
4. If `sam_login_portal_reader` ever receives a `db_login_binding`, the shared hard checks would flag
   `default_transaction_read_only` as an unapproved config key; the portal login is intentionally unbound.

## Evidence

The delta profile and capture were exercised in the disposable PostgreSQL 16.16 run documented in Notion
(R08: pass on applied 010, detects an EXECUTE grant to PUBLIC, passes again after revert; R11b after a full
rollback and re-apply). Unit tests: `tests/test_reconcile_oms010.py`.
