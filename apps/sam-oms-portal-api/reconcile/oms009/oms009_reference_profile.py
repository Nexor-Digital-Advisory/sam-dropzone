#!/usr/bin/env python3
"""P6-01: strict OFFLINE OMS-009 reference profile (registry 001-009, active mode only).  PROPOSAL — NOT INSTALLED,
NOT REVIEWED.  Derived from the reviewed oms008_reference_profile.py (sha256 253ad9fc…bcd28); identical rules, with only
these changes: pinned OMS-009 references, 14 public / 37 private signatures, required version '009', and one added
check of the OMS-009 controller functions from a supplementary capture.

Inputs (pinned before any parsing or code execution; no skip or fallback):
  inputs/catalog_reference_009.json     read-only capture of the ACTIVE catalog (registry exactly 001..009) taken on
                                        2026-12-04 as sam_verify with the pinned capture_oms008_catalog.sql (bbcaf769…).
                                        Unlike the 008 reference it is not a disposable restore: it is accepted only
                                        because every difference from the reviewed OMS-008 reference was traced to the
                                        reviewed OMS-009 source (codex/sam-controller-v1 @ 01f87f2; all 36 OMS-009
                                        function bodies byte-identical) — see the review manifest. Independent review
                                        is still required before installation.
  inputs/controller_reference_009.json  same session, capture_oms009_controller.sql: the 17 OMS-009 public functions
                                        owned by sam_oms_owner, which the pinned 008 capture does not include.
  inputs/reconcile_oms_api_007.py       legacy reconciler; only its stable() normalisation is reused (same pin as 008).

evaluate(current, ...) is pure: no database, process, network, CLI, capture or file write. current["controller009"]
must hold the supplementary capture taken in the same verification run.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
import types
from decimal import ROUND_HALF_EVEN, Decimal, Inexact, InvalidOperation, Rounded, localcontext
from pathlib import Path

HERE = Path(__file__).resolve().parent
REFERENCE_PATH = HERE / "inputs" / "catalog_reference_009.json"
CONTROLLER_REFERENCE_PATH = HERE / "inputs" / "controller_reference_009.json"
LEGACY_PATH = HERE / "inputs" / "reconcile_oms_api_007.py"
REFERENCE_SHA256 = "7823ff0d5fd3ed5330367b032f5506eab0ff3b0feac2815acdc5b188a4afd475"
CONTROLLER_REFERENCE_SHA256 = "41d619d7be2227659fdceae06b877e8f0407d8de24fd8fd7854e6ee6375b3f07"
LEGACY_SHA256 = "7d0cd50bcc095870e55f1376c61559bcb00a1acdb4258f6d2c794223150cb01a"

PROFILE = "oms009"
PROFILE_VERSION = 1
MODE = "active"
PUBLIC_COUNT, PRIVATE_COUNT, CONTROLLER_COUNT = 14, 37, 17
MERGE_GROUP, CONTROL_GROUP = "sam_agent_merge_bot", "sam_oms_control"
EXPECTED_GROUP_FLAGS = {
    CONTROL_GROUP: {"login": False, "super": False, "createdb": False, "createrole": False, "inherit": False,
                    "replication": False, "bypassrls": False},
    MERGE_GROUP: {"login": False, "super": False, "createdb": False, "createrole": False, "inherit": True,
                  "replication": False, "bypassrls": False},
}
TIMEOUT_KEYS = ("statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout")
APPROVED_CONFIG_KEYS = frozenset(TIMEOUT_KEYS)
REQUIRED_VERSION = "009"
SUPPLEMENT_KEYS = ("controller009", "portal010")
EXPECTED_VERSIONS = ["001", "002", "003", "004", "005", "006", "007", "008", "009"]
CHECK_SCOPE = ("exact protected catalog via legacy stable() (functions: signature/body/owner/config/definer/ACL; schemas; "
               "tables/columns ACL; triggers; indexes; constraints; roles; CREATE checks; API default ACL) + API-owned "
               "objects + exact 14 public / 19 private signatures + admitted unique typed LOGIN bindings + finite timeouts "
               "+ approved config keys only + membership options + no typed-group parent membership + control/merge "
               "flags + explicit '009' registration + exact 17 OMS-009 controller functions (owner/definer/config/body/ACL)")


class ProfileError(ValueError):
    """Integrity failure of pinned inputs: the profile refuses to evaluate at all."""


def _require(condition, message):
    if not condition:
        raise ProfileError(message)


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def strict_json(data):
    def no_duplicates(pairs):
        out = {}
        for key, value in pairs:
            _require(key not in out, "JSON contains duplicate keys")
            out[key] = value
        return out

    def reject_constant(_name):
        raise ProfileError("JSON contains a non-finite number")
    try:
        return json.loads(bytes(data).decode("utf-8"), object_pairs_hook=no_duplicates, parse_constant=reject_constant)
    except (UnicodeError, json.JSONDecodeError, RecursionError):
        raise ProfileError("input is not valid UTF-8 JSON") from None


def load_reference(reference_bytes=None, expected_sha256=REFERENCE_SHA256):
    data = REFERENCE_PATH.read_bytes() if reference_bytes is None else reference_bytes
    _require(isinstance(data, (bytes, bytearray)), "reference must be bytes")
    _require(_sha256(bytes(data)) == expected_sha256, "reference bytes differ from the pinned SHA256")
    reference = strict_json(data)
    _require(isinstance(reference, dict) and isinstance(reference.get("functions"), list), "reference structure invalid")
    public, private = _public_signatures(reference), _private_signatures(reference)
    _require(len(public) == PUBLIC_COUNT and len(set(public)) == PUBLIC_COUNT, "reference must contain exactly 14 public API signatures")
    _require(len(private) == PRIVATE_COUNT and len(set(private)) == PRIVATE_COUNT, "reference must contain exactly 37 private signatures")
    _require(reference.get("versions") == EXPECTED_VERSIONS, "reference registry must be exactly 001..009")
    roles = {r["name"]: r for r in reference.get("roles") or []}
    for group, flags in EXPECTED_GROUP_FLAGS.items():
        _require(group in roles and {k: v for k, v in roles[group].items() if k != "name"} == flags,
                 f"reference flags for {group} differ from the reviewed expectation")
    return reference


def load_controller_reference(controller_bytes=None, expected_sha256=CONTROLLER_REFERENCE_SHA256):
    data = CONTROLLER_REFERENCE_PATH.read_bytes() if controller_bytes is None else controller_bytes
    _require(isinstance(data, (bytes, bytearray)), "controller reference must be bytes")
    _require(_sha256(bytes(data)) == expected_sha256, "controller reference bytes differ from the pinned SHA256")
    ref = strict_json(data)
    _require(isinstance(ref, dict) and isinstance(ref.get("owner_functions"), list), "controller reference structure invalid")
    _require(len(ref["owner_functions"]) == CONTROLLER_COUNT, "controller reference must contain exactly 17 OMS-009 functions")
    _require(ref.get("versions") == EXPECTED_VERSIONS, "controller reference registry must be exactly 001..009")
    return ref


def _canonical_functions(items):
    return sorted(json.dumps(f, sort_keys=True, separators=(",", ":")) for f in items or [] if isinstance(f, dict))


def load_legacy(source_bytes=None):
    """Hash is checked on the exact bytes executed, before execution. Private instance, never registered."""
    data = LEGACY_PATH.read_bytes() if source_bytes is None else bytes(source_bytes)
    _require(_sha256(data) == LEGACY_SHA256, "legacy reconciler source differs from the pinned SHA256; not loaded")
    module = types.ModuleType("oms008_profile_legacy_instance")
    module.__file__ = str(LEGACY_PATH)
    exec(compile(data, str(LEGACY_PATH), "exec"), module.__dict__)
    module.GROUPS = list(module.GROUPS) + [MERGE_GROUP, CONTROL_GROUP]   # this instance only
    return module


def _public_signatures(snapshot):
    return sorted(f["signature"] for f in snapshot.get("functions") or []
                  if f.get("schema") == "oms" and f.get("owner") == "sam_oms_api")


def _private_signatures(snapshot):
    return sorted(f["signature"] for f in snapshot.get("functions") or [] if f.get("schema") == "oms_private")


# R-F4-06: fail-closed timeout parser over an APPROVED SUBSET of PostgreSQL GUC syntax (not the full grammar):
#   <digits>[.<digits>] optionally followed directly by one unit: ms | s | min | h | d; no unit = milliseconds.
#   No sign, exponent, whitespace, quotes or other units; at most 40 characters (giant-number abuse fails closed).
#   R-F4-07: the EXACT, UNROUNDED value in milliseconds must satisfy 1 <= ms <= 2147483647 BEFORE any rounding, so
#   every sub-millisecond value is rejected even when PostgreSQL might round it up (PG16 turned the real value
#   0.50000000000000001ms into 0 = disabled). Floating-point boundary semantics are deliberately not emulated.
#   The unit multiplication runs in a Decimal context that TRAPS any rounding, so precision limits can never turn
#   0.999...9ms into 1ms. Anything else - zeros, sub-ms, negatives, NaN/Infinity, empty, non-string - fails.
#   Raw values are never echoed by callers.
_TIMEOUT_SYNTAX = re.compile(r"([0-9]+(?:\.[0-9]+)?)(ms|s|min|h|d)?")
_TIMEOUT_MAX_CHARS = 40
_UNIT_MS = {None: Decimal(1), "ms": Decimal(1), "s": Decimal(1000), "min": Decimal(60000),
            "h": Decimal(3600000), "d": Decimal(86400000)}
_MAX_TIMEOUT_MS = Decimal(2147483647)


def timeout_ms(value):
    """Whole milliseconds (half-to-even, informational only) of an approved finite timeout, else None.
    Approval is decided on the exact unrounded value; the returned rounding is never used for a decision."""
    if not isinstance(value, str) or len(value) > _TIMEOUT_MAX_CHARS:
        return None
    match = _TIMEOUT_SYNTAX.fullmatch(value)
    if match is None:
        return None
    try:
        with localcontext() as ctx:
            ctx.prec = 100                     # 40 input characters x 8-digit unit factor fit exactly
            ctx.traps[Inexact] = True
            ctx.traps[Rounded] = True
            amount = Decimal(match.group(1)) * _UNIT_MS[match.group(2)]
            if not amount.is_finite() or not (Decimal(1) <= amount <= _MAX_TIMEOUT_MS):
                return None
            return int(amount.to_integral_value(rounding=ROUND_HALF_EVEN))
    except (InvalidOperation, KeyError, Inexact, Rounded):
        return None


def _safe_key(name):
    return name if isinstance(name, str) and re.fullmatch(r"[a-z_][a-z0-9_.]{0,62}", name) else "<invalid-key>"


def _errors(legacy, current, reference):
    groups = legacy.GROUPS
    errors = []
    # 1. Exact protected catalog (legacy normalisation; both sides in active mode, no fixtures).
    if legacy.stable(current, "active") != legacy.stable(reference, "active"):
        errors.append("Protected function/schema/table/role catalog differs from reviewed OMS-009 reference")
    # 2. Exact inventories by signature (replaces legacy 8 API names / 13 helpers).
    if _public_signatures(current) != _public_signatures(reference):
        errors.append("API function signature set differs from the 14 reviewed signatures")
    if _private_signatures(current) != _private_signatures(reference):
        errors.append("Private helper signature set differs from the 37 reviewed signatures")
    # 3. Ownership, defaults, CREATE (unchanged legacy rules).
    if set(current.get("api_owned_objects") or []) != set(reference.get("api_owned_objects") or []):
        errors.append("API owner owns unexpected objects")
    if current.get("api_default_acls") != 0:
        errors.append("API owner has default ACL entries")
    if any(x.get("allowed") for x in current.get("create_checks") or []):
        errors.append("Protected role has CREATE privilege")
    # 4. Bindings (legacy rules + approved config keys only).
    valid = {}
    for b in current.get("bindings") or []:
        if b.get("valid"):
            valid.setdefault(b["role"], []).append(b)
        if b.get("login"):
            if not b.get("valid"):
                errors.append("LOGIN has expired or unadmitted binding: " + b["role"])
            if any(b.get(x) for x in ("super", "createdb", "createrole", "replication", "bypassrls", "app_or_reader", "direct_table_access")):
                errors.append("Overprivileged LOGIN: " + b["role"])
            keys, per_db = b.get("config_keys"), b.get("per_database_config_keys")
            if not isinstance(keys, list) or not isinstance(per_db, list):
                errors.append("Capture lacks config key inventory (use capture_oms008_catalog.sql): " + b["role"])
            else:
                unapproved = sorted({_safe_key(k) for k in keys} - APPROVED_CONFIG_KEYS)
                if unapproved:
                    errors.append("Unapproved role config key(s) for " + b["role"] + ": " + ", ".join(unapproved))
                if per_db:
                    errors.append("Per-database role config present for " + b["role"] + ": " + ", ".join(sorted({_safe_key(k) for k in per_db})))
            cfg_items = b.get("config") or []
            if any(not isinstance(x, str) or x.split("=", 1)[0] not in APPROVED_CONFIG_KEYS for x in cfg_items):
                errors.append("Capture exposed non-approved config values for " + b["role"] + " (values not shown)")
            cfg = dict(x.split("=", 1) for x in cfg_items if isinstance(x, str) and "=" in x and x.split("=", 1)[0] in APPROVED_CONFIG_KEYS)
            for name in TIMEOUT_KEYS:
                if timeout_ms(cfg.get(name)) is None:   # never echo the raw value
                    errors.append("Missing finite default " + name + ": " + b["role"])
    if any(len(v) != 1 for v in valid.values()):
        errors.append("Ambiguous active binding")
    # 5. Memberships (legacy rules + no typed-group parent membership).
    memberships = current.get("memberships") or []
    for m in memberships:
        role, member = m["role"], m["member"]
        if role in ("sam_oms_api", "sam_oms_owner") or member in ("sam_oms_api", "sam_oms_owner", "sam_human_approver"):
            errors.append("Forbidden owner/API/human-group membership: " + member + " -> " + role)
        if member == "sam_app" and (role in groups or role in ("sam_oms_owner", "sam_oms_api")):
            errors.append("sam_app inherits protected role")
        if member in groups:
            errors.append("Typed group must not be a member of any role: " + member + " -> " + role)
        if role in groups:
            bindings = valid.get(member, [])
            kind = "human" if role == "sam_human_approver" else "agent"
            if len(bindings) != 1 or bindings[0]["kind"] != kind or not bindings[0]["login"]:
                errors.append("Group member lacks unique typed admitted LOGIN: " + member)
            if not m["inherit"] or m["set"] or m["admin"]:
                errors.append("Unsafe membership options: " + member)
    for role, bindings in valid.items():
        member_of = [m["role"] for m in memberships if m["member"] == role]
        expected_kind = bindings[0]["kind"]
        if len(member_of) != 1 or member_of[0] not in groups or (member_of[0] == "sam_human_approver") != (expected_kind == "human"):
            errors.append("LOGIN must have exactly one typed platform/human group: " + role)
    # 6. Dedicated control/merge groups (explicit, in addition to the exact role comparison).
    roles = [r for r in current.get("roles") or []]
    for group, flags in EXPECTED_GROUP_FLAGS.items():
        found = [r for r in roles if r.get("name") == group]
        if len(found) != 1 or {k: v for k, v in found[0].items() if k != "name"} != flags:
            errors.append("Typed group flags differ from the reviewed expectation: " + group)
    # 7. Identity and explicit migration registration (never a profile selector).
    if current.get("session_user") != "sam_verify":
        errors.append("Verification identity must be sam_verify")
    versions = current.get("versions")
    if not isinstance(versions, list) or REQUIRED_VERSION not in versions:
        errors.append("Migration 009 is not registered in schema_migrations; OMS-009 profile is NO_GO")
    return sorted(set(errors))


def _controller_errors(current, controller_reference):
    supplement = current.get("controller009")
    if not isinstance(supplement, dict) or not isinstance(supplement.get("owner_functions"), list):
        return ["OMS-009 controller supplement capture missing; controller functions cannot be verified"]
    errors = []
    if supplement.get("session_user") != "sam_verify":
        errors.append("Verification identity must be sam_verify")
    if supplement.get("versions") != current.get("versions"):
        errors.append("Migration registry changed between captures; NO_GO")
    if _canonical_functions(supplement["owner_functions"]) != _canonical_functions(controller_reference["owner_functions"]):
        errors.append("OMS-009 controller function set, owner, body or ACL differs from the reviewed reference")
    return errors


def evaluate(current, reference_bytes=None, *, legacy_source_bytes=None, controller_reference_bytes=None):
    legacy = load_legacy(legacy_source_bytes)
    raw = REFERENCE_PATH.read_bytes() if reference_bytes is None else bytes(reference_bytes)
    reference = load_reference(raw)
    controller_reference = load_controller_reference(controller_reference_bytes)
    _require(isinstance(current, dict), "current snapshot must be a JSON object")
    snapshot = copy.deepcopy(current)
    # The legacy stable() keeps unknown top-level keys, so the supplement (and any later delta capture) is separated
    # from the core snapshot before the core comparison; it is verified on its own by _controller_errors.
    core = {k: v for k, v in snapshot.items() if k not in SUPPLEMENT_KEYS}
    errors = sorted(set(_errors(legacy, core, reference) + _controller_errors(snapshot, controller_reference)))
    return {"profile": PROFILE, "profile_version": PROFILE_VERSION, "mode": MODE,
            "reference_sha256": _sha256(raw), "legacy_source_sha256": LEGACY_SHA256, "check_scope": CHECK_SCOPE,
            "passed": not errors, "errors": errors, "production_modified": False}
