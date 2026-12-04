"""OMS-009 reference profile (proposal). The real pinned references are private (live catalog metadata, not
published to the public bridge); these tests inject a synthetic reference and a stand-in for the legacy stable()."""
import copy
import hashlib
import importlib.util
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PROFILE = ROOT / "reconcile" / "oms009" / "oms009_reference_profile.py"
VERSIONS = ["001", "002", "003", "004", "005", "006", "007", "008", "009"]


def _load():
    spec = importlib.util.spec_from_file_location("oms009_profile_under_test", PROFILE)
    module = importlib.util.module_from_spec(spec)
    sys.modules["oms009_profile_under_test"] = module
    spec.loader.exec_module(module)
    return module


class FakeLegacy:
    GROUPS = ["sam_agent_codex", "sam_human_approver"]

    @staticmethod
    def stable(snapshot, mode):  # same top-level pops as the legacy stable(); everything else compared exactly
        s = copy.deepcopy(snapshot)
        for k in ("session_user", "memberships", "bindings", "versions", "api_owned_objects"):
            s.pop(k, None)
        return s


def _fn(sig, schema, owner, body="b"):
    return {"signature": sig, "schema": schema, "owner": owner, "name": sig.split("(")[0].split(".")[1],
            "definer": True, "config": ["search_path=pg_catalog, pg_temp"], "body_sha256": body, "acl": []}


def make_reference():
    functions = [_fn(f"oms.api_{i}(x uuid)", "oms", "sam_oms_api") for i in range(14)]
    functions += [_fn(f"oms_private.helper_{i}()", "oms_private", "sam_oms_owner") for i in range(37)]
    roles = [{"name": "sam_oms_control", "login": False, "super": False, "createdb": False, "createrole": False,
              "inherit": False, "replication": False, "bypassrls": False},
             {"name": "sam_agent_merge_bot", "login": False, "super": False, "createdb": False, "createrole": False,
              "inherit": True, "replication": False, "bypassrls": False}]
    return {"session_user": "sam_verify", "versions": VERSIONS, "functions": functions, "roles": roles,
            "schemas": [], "table_acls": [], "triggers": [], "indexes": [], "constraints": [], "create_checks": [],
            "api_default_acls": 0, "api_owned_objects": [f"function oms.api_{i}(uuid)" for i in range(14)],
            "bindings": [], "memberships": []}


def make_controller():
    return {"session_user": "sam_verify", "versions": VERSIONS,
            "owner_functions": [_fn(f"oms.controller_{i}(x uuid)", "oms", "sam_oms_owner") for i in range(17)]}


@pytest.fixture
def env(monkeypatch):
    p = _load()
    ref = json.dumps(make_reference(), sort_keys=True).encode()
    ctl = json.dumps(make_controller(), sort_keys=True).encode()
    monkeypatch.setattr(p, "REFERENCE_SHA256", hashlib.sha256(ref).hexdigest())
    monkeypatch.setattr(p, "CONTROLLER_REFERENCE_SHA256", hashlib.sha256(ctl).hexdigest())
    monkeypatch.setattr(p, "load_legacy", lambda source=None: FakeLegacy())
    monkeypatch.setattr(p.load_reference, "__defaults__", (None, hashlib.sha256(ref).hexdigest()))
    monkeypatch.setattr(p.load_controller_reference, "__defaults__", (None, hashlib.sha256(ctl).hexdigest()))
    current = dict(make_reference(), controller009=make_controller())
    return p, ref, ctl, current


def ev(p, ref, ctl, current):
    return p.evaluate(current, ref, controller_reference_bytes=ctl)


def test_reference_snapshot_passes_and_supplement_is_not_part_of_core(env):
    p, ref, ctl, current = env
    r = ev(p, ref, ctl, current)
    assert r["profile"] == "oms009" and r["passed"] is True and r["errors"] == []
    assert r["reference_sha256"] == hashlib.sha256(ref).hexdigest() and r["production_modified"] is False


def test_portal_delta_key_is_also_separated_from_core(env):
    p, ref, ctl, current = env
    current["portal010"] = {"anything": True}
    assert ev(p, ref, ctl, current)["passed"] is True


def test_missing_supplement_fails_closed(env):
    p, ref, ctl, current = env
    del current["controller009"]
    assert ev(p, ref, ctl, current)["errors"] == [
        "OMS-009 controller supplement capture missing; controller functions cannot be verified"]


@pytest.mark.parametrize("mutate,expected", [
    (lambda c: c["controller009"]["owner_functions"][0]["acl"].append({"grantee": "PUBLIC"}),
     "OMS-009 controller function set, owner, body or ACL differs from the reviewed reference"),
    (lambda c: c["controller009"]["owner_functions"].pop(),
     "OMS-009 controller function set, owner, body or ACL differs from the reviewed reference"),
    (lambda c: c["controller009"].update(versions=VERSIONS[:-1]), "Migration registry changed between captures; NO_GO"),
    (lambda c: c["functions"].pop(), "Private helper signature set differs from the 37 reviewed signatures"),
    (lambda c: c.update(versions=VERSIONS[:-1]), "Migration 009 is not registered in schema_migrations; OMS-009 profile is NO_GO"),
    (lambda c: c.update(api_owned_objects=c["api_owned_objects"] + ["function oms.extra(uuid)"]), "API owner owns unexpected objects"),
    (lambda c: c.update(session_user="sam_admin"), "Verification identity must be sam_verify"),
])
def test_deviations_are_reported(env, mutate, expected):
    p, ref, ctl, current = env
    mutate(current)
    assert expected in ev(p, ref, ctl, current)["errors"]


def test_pinned_reference_bytes_are_enforced(env):
    p, ref, ctl, current = env
    with pytest.raises(p.ProfileError):
        p.evaluate(current, ref + b" ", controller_reference_bytes=ctl)
    with pytest.raises(p.ProfileError):
        p.evaluate(current, ref, controller_reference_bytes=ctl + b" ")


def test_profile_pins_the_private_live_references():
    p = _load()
    assert p.REFERENCE_SHA256 == "7823ff0d5fd3ed5330367b032f5506eab0ff3b0feac2815acdc5b188a4afd475"
    assert p.CONTROLLER_REFERENCE_SHA256 == "41d619d7be2227659fdceae06b877e8f0407d8de24fd8fd7854e6ee6375b3f07"
    assert p.LEGACY_SHA256 == "7d0cd50bcc095870e55f1376c61559bcb00a1acdb4258f6d2c794223150cb01a"  # same legacy pin as OMS-008
    assert (p.PUBLIC_COUNT, p.PRIVATE_COUNT, p.CONTROLLER_COUNT, p.REQUIRED_VERSION) == (14, 37, 17, "009")
