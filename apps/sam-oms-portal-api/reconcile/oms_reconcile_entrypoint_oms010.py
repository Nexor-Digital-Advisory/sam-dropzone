#!/usr/bin/env python3
"""F4-INF-04E operator-only, one-shot, read-only ADR-006/OMS-008 reconcile entrypoint.  PREPARED, NOT INSTALLED.

Replacement entrypoint for the existing one-shot reconcile service. Not an agent daemon or controller.
Fixed deployment layout (this directory): merge_bot_reference_overlay.py, oms008_reference_profile.py,
capture_oms008_catalog.sql and inputs/* (each reviewed module enforces its own strict source/reference pins).

Behaviour, all fixed (no arguments are accepted):
  1. Verify ALL inputs first (SHA256 of the overlay, the profile and the 008 capture SQL; the 007 capture SQL must be
     byte-identical to the 008 SQL with only its search_path line replaced), then load the two modules by exact local
     path from the verified bytes only (no ambient module-name resolution, not registered in sys.modules).
  2. Run ONLY pinned capture SQL (explicit BEGIN READ ONLY, 20s statement / 3s lock): the 008 SQL first to read the
     registry; for an exact 001..007 registry a second capture with the 007 SQL (historical deparse context) must
     confirm 001..007 and sam_verify, else NO_GO. Each capture runs through
     docker exec --user postgres sam-postgres psql -X -qAt -v ON_ERROR_STOP=1 -U sam_verify -d sam_operational -f -
     as an argument list (no shell), bounded to 35s.
  3. Select the profile ONLY from an exact migration registry: 001..007 -> closed core-007 merge-bot overlay,
     001..008 -> strict OMS-008 profile, 001..009 -> reviewed OMS-009 profile (core capture + pinned OMS-009
     controller supplement capture), 001..010 -> the same OMS-009 profile on the core catalog (OMS-010 objects removed
     from the core serialization only) PLUS the OMS-010 portal delta on its own pinned capture.
     Anything else -> no profile, failure. A registry whose profile is not installed fails closed (never a fallback).
     No fallback if the selected profile fails, and no 001..010 verdict while the OMS-009 profile is not installed.
     [P6-01 OMS-010 PROPOSAL: not installed, not reviewed.]
  4. Add shared hard checks in both modes (identity, required fields, timeouts via the reviewed profile parser,
     approved config keys only, no per-database overrides, typed groups without parent membership).
  5. Print minimal JSON: time, profile, hashes, passed, error count and closed error categories. Never raw SQL,
     configuration values, catalog contents, stderr or exception text. Exit 0 pass, 1 checks failed, 2 failure.
No baseline learning, reference capture, fixtures, suspended mode, skips or alternative targets exist.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PINS = {
    "oms008_reference_profile.py": "253ad9fc1a1ed489ca55d634f30626956566a6db0308242f1bd38b7d5c1bcd28",
    "merge_bot_reference_overlay.py": "7699054b6c6c7853f91136c0a136bc64c242b61b2df6cd2b2af6a35e90036fbc",
    "capture_oms008_catalog.sql": "bbcaf769db2c66f09e6f0eb6080918a2b957d564cc75e0405b6b755c9ae315dd",
}
# P6-01 OMS-009/OMS-010 (PROPOSAL): optional reviewed inputs, pinned to the files proposed in sam-dropzone PR #6.
# Loaded only when present AND matching their pins; absence keeps 007/008 behaviour byte-for-byte and makes the
# corresponding registry (001..009 or 001..010) fail closed. Re-pin after independent review if any file changes.
OPTIONAL_PINS = {
    "oms009_reference_profile.py": "47f246b87bc831d744332cc98df6bed35d40cdca4f67c6adfe38da9859769521",
    "capture_oms009_controller.sql": "eac387724dc978619af7abf2bb76ab35edce900f3f0451f306feb93808b5eec7",
    "oms010_portal_profile.py": "6cde13570dda55444a8ec2f2cce447d7f65279c8d0785421cf4ceb706f3def4f",
    "capture_oms010_portal.sql": "ece69584f1453659097ab57847f8ce630250bb01711eebcde59a3bcf10a65eb8",
}
# Serialization-only normalization of the CORE snapshot for 001..010 (the deployed objects are not changed): every
# OMS-010 object is removed from the core view because the portal delta verifies it exactly (owner, body, ACL).
PORTAL_FUNCTION_PREFIXES = ("oms.portal_", "oms_private.portal_")
PORTAL_API_OWNED_PREFIX = "function oms.portal_"
PORTAL_ROLES = ("sam_portal_reader", "sam_login_portal_reader")
PORTAL_SCHEMA_ACL_ENTRY = {"grantee": "sam_portal_reader", "grantor": "sam_oms_owner", "grantable": False, "privilege": "USAGE"}
# F4-INF-04F: core-007 capture = the pinned 008 capture with exactly ONE line changed, to reproduce the historical
# 007 deparse context (pg_catalog first, the protected oms schema, pg_temp explicitly last). It is accepted only when
# its bytes equal this deterministic derivation of the pinned 008 bytes, which binds it to the 008 pin.
CAPTURE_007_FILE = "capture_oms007_catalog.sql"
SEARCH_PATH_008 = b"SET LOCAL search_path TO pg_catalog, pg_temp;\n"
SEARCH_PATH_007 = b"SET LOCAL search_path TO pg_catalog, oms, pg_temp;\n"
CAPTURE_ARGV = ("docker", "exec", "-i", "--user", "postgres", "sam-postgres",
                "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "sam_verify", "-d", "sam_operational", "-f", "-")
CAPTURE_TIMEOUT_S = 35            # cap for any single capture
# F4-INF-04H (B2): ONE shared monotonic budget for the whole capture sequence (one capture for 008, two for 007).
# Each capture gets min(remaining, 35s); with less than MIN_CAPTURE_SLOT_S left, no further capture is started.
# Reviewed unit: User=root, Type=oneshot, TimeoutStartSec=45 (unchanged); 35s + startup margin stays below 45s.
TOTAL_CAPTURE_BUDGET_S = 35
MIN_CAPTURE_SLOT_S = 1.0
UNIT_TIMEOUT_START_S = 45
STARTUP_MARGIN_S = 8              # interpreter start, pin checks, module load, evaluation and output
CAPTURE_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
VERSIONS_007 = ["001", "002", "003", "004", "005", "006", "007"]
VERSIONS_008 = VERSIONS_007 + ["008"]
VERSIONS_009 = VERSIONS_008 + ["009"]
VERSIONS_010 = VERSIONS_009 + ["010"]
APPROVED_CONFIG_KEYS = ("statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout")
TYPED_GROUP_EXACT = ("sam_human_approver", "sam_oms_control")
REQUIRED_FIELDS = {"session_user": str, "versions": list, "bindings": list, "memberships": list}
ROLE_NAME = re.compile(r"[a-z_][a-z0-9_]{0,62}")
ERROR_CATEGORIES = (  # closed mapping from internal error text to printable category; first match wins
    ("registry", ("Migration", "Unrecognized migration registry", "OMS-009 reference profile", "OMS-010 portal delta profile")),
    ("controller", ("OMS-009 controller",)),
    ("identity", ("Verification identity",)),
    ("capture_shape", ("Capture lacks", "Required capture field")),
    ("catalog", ("Protected function/schema/table/role catalog",)),
    ("inventory", ("API function", "Private helper", "Expected 13", "API owner owns", "Overlay: OMS-008")),
    ("privilege", ("API owner has default", "Protected role has CREATE", "Overprivileged LOGIN")),
    ("timeout", ("Missing finite default",)),
    ("config", ("Unapproved role config", "Per-database role config", "Capture exposed")),
    ("binding", ("LOGIN has expired", "Ambiguous active binding", "Group member lacks", "LOGIN must have")),
    ("membership", ("Typed group", "Unsafe membership", "Forbidden owner", "sam_app inherits", "Overlay: sam_agent_merge_bot")),
    ("portal", ("Portal",)),
)


class EntrypointFailure(Exception):
    """Generic failure. Its message is a fixed code; never raw output, SQL, values or stderr."""


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _verified_bytes(root, name, pins):
    path = Path(root) / name
    data = path.read_bytes()
    if _sha256(data) != pins[name]:
        raise EntrypointFailure("PIN_MISMATCH")
    return path, data


def derive_capture_007(capture_008):
    """The only allowed 007 capture: the pinned 008 bytes with the single search_path line replaced."""
    if capture_008.count(SEARCH_PATH_008) != 1 or SEARCH_PATH_007 in capture_008:
        raise EntrypointFailure("PIN_MISMATCH")
    return capture_008.replace(SEARCH_PATH_008, SEARCH_PATH_007, 1)


def load_reviewed_modules(root=HERE, pins=PINS):
    """ALL four inputs are verified first (three SHA256 pins + the derivation-bound 007 capture); only then are the
    verified bytes of the two modules executed in modules bound to their exact local paths."""
    verified = {name: _verified_bytes(root, name, pins) for name in pins}
    capture_008 = verified["capture_oms008_catalog.sql"][1]
    capture_007 = (Path(root) / CAPTURE_007_FILE).read_bytes()
    if capture_007 != derive_capture_007(capture_008):
        raise EntrypointFailure("PIN_MISMATCH")
    modules = {"capture_sql": capture_008, "capture_sql_007": capture_007,
               "capture_007_sha256": _sha256(capture_007)}
    for name, key in (("merge_bot_reference_overlay.py", "overlay007"), ("oms008_reference_profile.py", "profile008")):
        path, data = verified[name]
        spec = importlib.util.spec_from_file_location("oms_reconcile_reviewed_" + key, path)
        module = importlib.util.module_from_spec(spec)
        exec(compile(data, str(path), "exec"), module.__dict__)
        modules[key] = module
    _load_optional_modules(root, modules)
    return modules


def _load_optional_modules(root, modules, pins=OPTIONAL_PINS):
    """P6-01 OMS-010 (PROPOSAL). Each optional input is used only if its file exists and matches its pin."""
    for name, key in (("oms009_reference_profile.py", "profile009"), ("oms010_portal_profile.py", "portal010")):
        path = Path(root) / name
        if not path.exists():
            continue
        path, data = _verified_bytes(root, name, pins)
        spec = importlib.util.spec_from_file_location("oms_reconcile_reviewed_" + key, path)
        module = importlib.util.module_from_spec(spec)
        exec(compile(data, str(path), "exec"), module.__dict__)
        modules[key] = module
    for name, key in (("capture_oms009_controller.sql", "capture_sql_009"), ("capture_oms010_portal.sql", "capture_sql_010")):
        if (Path(root) / name).exists():
            modules[key] = _verified_bytes(root, name, pins)[1]


def capture_snapshot(capture_sql, runner=subprocess.run, timeout=CAPTURE_TIMEOUT_S):
    """Run the pinned capture only. Generic failure on any non-success; stderr is never read into the output."""
    if not (0 < timeout <= CAPTURE_TIMEOUT_S):
        raise EntrypointFailure("CAPTURE_BUDGET_EXHAUSTED")
    try:
        completed = runner(list(CAPTURE_ARGV), input=capture_sql, capture_output=True, timeout=timeout,
                           shell=False, check=False, env=dict(CAPTURE_ENV))
    except subprocess.TimeoutExpired:
        raise EntrypointFailure("CAPTURE_TIMEOUT") from None
    except (OSError, ValueError):
        raise EntrypointFailure("CAPTURE_UNAVAILABLE") from None
    if completed.returncode != 0:
        raise EntrypointFailure("CAPTURE_FAILED")
    try:
        lines = [line for line in completed.stdout.decode("utf-8").splitlines() if line.strip()]
    except (UnicodeError, AttributeError):
        raise EntrypointFailure("CAPTURE_OUTPUT_INVALID") from None
    if len(lines) != 1:
        raise EntrypointFailure("CAPTURE_OUTPUT_INVALID")
    try:
        snapshot = json.loads(lines[0], parse_constant=_reject_constant, object_pairs_hook=_no_duplicates)
    except (ValueError, RecursionError):
        raise EntrypointFailure("CAPTURE_OUTPUT_INVALID") from None
    if not isinstance(snapshot, dict):
        raise EntrypointFailure("CAPTURE_OUTPUT_INVALID")
    return snapshot


def _reject_constant(_name):
    raise ValueError("non-finite")


def _no_duplicates(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate")
        out[key] = value
    return out


def _role(name):
    return name if isinstance(name, str) and ROLE_NAME.fullmatch(name) else "<invalid-role>"


def _is_typed_group(name):
    return isinstance(name, str) and (name.startswith("sam_agent_") or name in TYPED_GROUP_EXACT)


def shared_hard_checks(snapshot, profile008):
    """Applied in BOTH modes. Error texts contain only approved key names and sanitized role names."""
    errors = []
    for field, kind in REQUIRED_FIELDS.items():
        if not isinstance(snapshot.get(field), kind):
            errors.append("Required capture field missing or malformed: " + field)
    if snapshot.get("session_user") != "sam_verify":
        errors.append("Verification identity must be sam_verify")
    for b in snapshot.get("bindings") if isinstance(snapshot.get("bindings"), list) else []:
        if not isinstance(b, dict):
            errors.append("Capture lacks well-formed binding entries")
            continue
        role = _role(b.get("role"))
        keys, per_db, config = b.get("config_keys"), b.get("per_database_config_keys"), b.get("config")
        if not isinstance(keys, list) or not isinstance(per_db, list) or not isinstance(config, list):
            errors.append("Capture lacks config key inventory: " + role)
            continue
        if any(k not in APPROVED_CONFIG_KEYS for k in keys):
            errors.append("Unapproved role config key(s) present for: " + role)
        if per_db:
            errors.append("Per-database role config present for: " + role)
        values = {}
        for item in config:
            if not isinstance(item, str) or "=" not in item or item.split("=", 1)[0] not in APPROVED_CONFIG_KEYS:
                errors.append("Capture exposed non-approved config values for: " + role)
                break
            key, value = item.split("=", 1)
            values[key] = value
        for key in APPROVED_CONFIG_KEYS:
            if profile008.timeout_ms(values.get(key)) is None:
                errors.append("Missing finite default " + key + ": " + role)
    for m in snapshot.get("memberships") if isinstance(snapshot.get("memberships"), list) else []:
        if not isinstance(m, dict):
            errors.append("Capture lacks well-formed membership entries")
        elif _is_typed_group(m.get("member")):
            errors.append("Typed group must not be a member of any role: " + _role(m.get("member")))
    return errors


def select_profile(versions):
    if versions == VERSIONS_007:
        return "overlay007"
    if versions == VERSIONS_008:
        return "profile008"
    if versions == VERSIONS_009:
        return "profile009"
    if versions == VERSIONS_010:
        return "profile010"
    return None


def _core_without_portal(snapshot):
    """Core view for the OMS-009 profile. Removes ONLY OMS-010 objects from the serialization:
    - functions oms.portal_* (owned by sam_oms_api, so the pinned 008 capture sees them) and the
      oms_private.portal_assert_reader guard (every oms_private function is captured);
    - the four 'function oms.portal_*' entries of api_owned_objects;
    - memberships whose role or member is a portal role;
    - the single USAGE entry for sam_portal_reader in the ACL of schema oms.
    Everything removed here is asserted exactly by the portal delta profile on its own capture."""
    core = {k: v for k, v in snapshot.items() if k != "portal010"}   # the delta capture is verified by the delta profile
    core["functions"] = [f for f in snapshot.get("functions") or []
                         if not (isinstance(f, dict) and str(f.get("signature", "")).startswith(PORTAL_FUNCTION_PREFIXES))]
    if isinstance(snapshot.get("api_owned_objects"), list):
        core["api_owned_objects"] = [o for o in snapshot["api_owned_objects"]
                                     if not (isinstance(o, str) and o.startswith(PORTAL_API_OWNED_PREFIX))]
    if isinstance(snapshot.get("memberships"), list):
        core["memberships"] = [m for m in snapshot["memberships"]
                               if not (isinstance(m, dict) and (m.get("role") in PORTAL_ROLES or m.get("member") in PORTAL_ROLES))]
    if isinstance(snapshot.get("schemas"), list):
        # OMS-010 grants USAGE on schema oms to the reader group; only that exact ACL entry is removed here
        # (asserted by the delta as reader_schema_usage oms=true, oms_private=false). Any other change still fails.
        core["schemas"] = [dict(s, acl=[a for a in s["acl"] if a != PORTAL_SCHEMA_ACL_ENTRY])
                           if isinstance(s, dict) and s.get("name") == "oms" and isinstance(s.get("acl"), list) else s
                           for s in snapshot["schemas"]]
    return core


def _evaluate_009(snapshot, modules):
    if "profile009" not in modules:
        return None, ["OMS-009 reference profile not installed; a 001..009 registry cannot be verified"]
    result = modules["profile009"].evaluate(snapshot)
    return result, list(result["errors"])


def _evaluate_010(snapshot, modules):
    if "profile009" not in modules:
        return None, ["OMS-009 reference profile not installed; a 001..010 registry cannot be verified"]
    if "portal010" not in modules:
        return None, ["OMS-010 portal delta profile not installed; a 001..010 registry cannot be verified"]
    if not isinstance(snapshot.get("portal010"), dict):
        return None, ["Migration 010 present but the OMS-010 portal delta was not captured"]
    core = modules["profile009"].evaluate(_core_without_portal(snapshot))
    delta = modules["portal010"].evaluate(snapshot["portal010"])
    combined = {"profile": "oms010", "profile_version": 1, "reference_sha256": core.get("reference_sha256")}
    return combined, list(core["errors"]) + list(delta["errors"])


def evaluate_snapshot(snapshot, modules):
    """Pure. Profile chosen ONLY by exact registry; selected profile's errors are kept intact; no fallback."""
    if not isinstance(snapshot, dict):
        raise EntrypointFailure("SNAPSHOT_INVALID")
    errors = shared_hard_checks(snapshot, modules["profile008"])
    selected = select_profile(snapshot.get("versions"))
    profile_result = None
    if selected is None:
        errors.append("Unrecognized migration registry; no profile selected")
    elif selected in ("profile009", "profile010"):
        profile_result, profile_errors = (_evaluate_009 if selected == "profile009" else _evaluate_010)(snapshot, modules)
        errors.extend(profile_errors)
    else:
        profile_result = modules[selected].evaluate(snapshot)
        errors.extend(profile_result["errors"])
    errors = sorted(set(errors))
    return {"profile": profile_result["profile"] if profile_result else None,
            "profile_version": profile_result["profile_version"] if profile_result else None,
            "reference_sha256": profile_result["reference_sha256"] if profile_result else None,
            "passed": not errors, "errors": errors}


def _capture_slot(deadline, clock):
    remaining = deadline - clock()
    if remaining < MIN_CAPTURE_SLOT_S:
        raise EntrypointFailure("CAPTURE_BUDGET_EXHAUSTED")
    return min(remaining, CAPTURE_TIMEOUT_S)


def run_reconcile(modules, runner=subprocess.run, clock=time.monotonic):
    """First capture (pinned 008 SQL) decides the registry. 001..007 -> a second capture with the derivation-bound
    007 SQL, which must again report EXACT 001..007 and sam_verify, else NO_GO with no profile. 001..008 -> the single
    008 capture. Unknown registry -> no second query, no profile. Never a fallback between profiles.
    All captures share ONE monotonic budget of TOTAL_CAPTURE_BUDGET_S (clock is injectable for offline tests)."""
    deadline = clock() + TOTAL_CAPTURE_BUDGET_S
    first = capture_snapshot(modules["capture_sql"], runner, _capture_slot(deadline, clock))
    selected = select_profile(first.get("versions"))
    extra = []
    if selected in ("profile009", "profile010") and "capture_sql_009" in modules:
        extra.append(("controller009", modules["capture_sql_009"]))
    if selected == "profile010" and "capture_sql_010" in modules:
        extra.append(("portal010", modules["capture_sql_010"]))
    for key, sql in extra:
        supplement = capture_snapshot(sql, runner, _capture_slot(deadline, clock))
        if supplement.get("versions") != first.get("versions"):
            return {"profile": None, "profile_version": None, "reference_sha256": None, "passed": False,
                    "errors": ["Migration registry changed between captures; NO_GO"]}
        first = dict(first, **{key: supplement})
    if select_profile(first.get("versions")) != "overlay007" or first.get("session_user") != "sam_verify":
        return evaluate_snapshot(first, modules)
    second = capture_snapshot(modules["capture_sql_007"], runner, _capture_slot(deadline, clock))
    errors = []
    if second.get("versions") != VERSIONS_007:
        errors.append("Migration registry changed between captures; NO_GO")
    if second.get("session_user") != "sam_verify":
        errors.append("Verification identity must be sam_verify")
    if errors:
        return {"profile": None, "profile_version": None, "reference_sha256": None, "passed": False, "errors": sorted(errors)}
    return evaluate_snapshot(second, modules)


def categories(errors):
    found = set()
    for error in errors:
        for category, prefixes in ERROR_CATEGORIES:
            if any(error.startswith(p) for p in prefixes):
                found.add(category)
                break
        else:
            found.add("other")
    return sorted(found)


def summary(result, capture_007_sha256=None):
    return {"timestamp": dt.datetime.now(dt.timezone.utc).isoformat(), "profile": result["profile"],
            "profile_version": result["profile_version"], "reference_sha256": result["reference_sha256"],
            "entrypoint_pins": dict(PINS), "capture_007_sha256": capture_007_sha256,
            "passed": result["passed"], "error_count": len(result["errors"]),
            "error_categories": categories(result["errors"]), "failed": False, "production_modified": False}


def _failure(code):
    return {"timestamp": dt.datetime.now(dt.timezone.utc).isoformat(), "failed": True, "passed": False,
            "failure": code, "production_modified": False}


_FAILURE_CODES = {"PIN_MISMATCH", "CAPTURE_TIMEOUT", "CAPTURE_UNAVAILABLE", "CAPTURE_FAILED",
                  "CAPTURE_OUTPUT_INVALID", "SNAPSHOT_INVALID", "CAPTURE_BUDGET_EXHAUSTED"}


def main(argv=None, *, runner=subprocess.run, root=HERE, clock=time.monotonic):
    args = sys.argv[1:] if argv is None else list(argv)
    if args:
        print(json.dumps(_failure("ARGUMENTS_NOT_ACCEPTED")))
        return 2
    try:
        modules = load_reviewed_modules(root)
        result = run_reconcile(modules, runner, clock)
        print(json.dumps(summary(result, modules["capture_007_sha256"])))
        return 0 if result["passed"] else 1
    except EntrypointFailure as exc:
        code = str(exc) if str(exc) in _FAILURE_CODES else "FAILED"
        print(json.dumps(_failure(code)))
        return 2
    except Exception:   # any other error: fixed code only, never exception text
        print(json.dumps(_failure("FAILED")))
        return 2


if __name__ == "__main__":
    sys.exit(main())
