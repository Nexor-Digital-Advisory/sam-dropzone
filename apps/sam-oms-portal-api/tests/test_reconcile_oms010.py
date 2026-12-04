"""OMS-010 reconcile proposal: pure delta profile and the patched entrypoint logic (fakes only)."""
import copy
import hashlib
import importlib.util
import re
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
RECON = ROOT / "reconcile"
MIGRATION = ROOT / "sql" / "proposed" / "oms_010_portal_read_api.sql"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


delta = _load("oms010_portal_profile", RECON / "oms010_portal_profile.py")
entry = _load("oms_reconcile_entrypoint_oms010", RECON / "oms_reconcile_entrypoint_oms010.py")

OWNER, GROUP, LOGIN = "sam_oms_owner", "sam_portal_reader", "sam_login_portal_reader"


def good_portal():
    functions = []
    for sig, body in delta.EXPECTED_FUNCTIONS.items():
        acl = [{"grantee": OWNER, "grantor": OWNER, "privilege": "EXECUTE", "grantable": False}]
        if sig != delta.GUARD:
            acl.append({"grantee": GROUP, "grantor": OWNER, "privilege": "EXECUTE", "grantable": False})
        functions.append({"signature": sig, "schema": sig.split(".")[0], "owner": OWNER, "definer": True,
                          "volatility": "s", "config": ["search_path=pg_catalog, pg_temp"], "body_sha256": body,
                          "acl": acl})
    flags = {"super": False, "createdb": False, "createrole": False, "replication": False, "bypassrls": False}
    return {"session_user": "sam_verify", "versions": list(delta.VERSIONS_010), "portal_functions": functions,
            "portal_roles": [dict(name=LOGIN, login=True, inherit=True, config=list(delta.EXPECTED_LOGIN_CONFIG), **flags),
                             dict(name=GROUP, login=False, inherit=True, config=[], **flags)],
            "portal_memberships": [{"role": GROUP, "member": LOGIN, "inherit": True, "set": False, "admin": False}],
            "reader_schema_usage": {"oms": True, "oms_private": False}, "reader_table_grants": 0}


def test_body_pins_match_the_migration_sql():
    sql = MIGRATION.read_text()
    found = {m.group(1): hashlib.sha256(m.group(2).encode()).hexdigest()
             for m in re.finditer(r"CREATE FUNCTION ([a-z_]+\.[a-z_]+)\(.*?AS \$\$(.*?)\$\$;", sql, re.S)}
    pinned = {sig.split("(")[0]: body for sig, body in delta.EXPECTED_FUNCTIONS.items()}
    assert found == pinned


def test_good_snapshot_passes():
    result = delta.evaluate(good_portal())
    assert result == {"profile": "oms010_portal_delta", "profile_version": 1, "reference_sha256": None,
                      "passed": True, "errors": []}


def _mutate(path, value):
    snap = good_portal()
    target = snap
    for key in path[:-1]:
        target = target[key]
    if value is KeyError:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    return snap


@pytest.mark.parametrize("path,value,prefix", [
    (("versions",), delta.VERSIONS_010[:-1], "Portal delta requires the exact registry"),
    (("portal_functions", 1, "owner"), "sam_oms_api", "Portal function attributes differ"),
    (("portal_functions", 1, "definer"), False, "Portal function attributes differ"),
    (("portal_functions", 1, "config"), ["search_path=pg_catalog, public"], "Portal function attributes differ"),
    (("portal_functions", 2, "body_sha256"), "0" * 64, "Portal function body differs"),
    (("portal_functions", 3, "acl"), [{"grantee": "PUBLIC", "grantor": OWNER, "privilege": "EXECUTE", "grantable": False}],
     "Portal function ACL differs"),
    (("portal_functions", 4), KeyError, "Portal function inventory differs"),
    (("portal_roles", 0, "config"), ["statement_timeout=3s"], "Portal reader login config differs"),
    (("portal_roles", 0, "createrole"), True, "Portal reader login missing"),
    (("portal_roles", 1, "login"), True, "Portal reader group missing"),
    (("portal_memberships",), [{"role": GROUP, "member": LOGIN, "inherit": True, "set": True, "admin": False}],
     "Portal membership differs"),
    (("reader_schema_usage", "oms_private"), True, "Portal reader schema privileges differ"),
    (("reader_table_grants",), 1, "Portal reader has table privileges"),
])
def test_each_deviation_is_reported(path, value, prefix):
    if value is KeyError and path[0] == "portal_functions":
        snap = good_portal()
        snap["portal_functions"].pop(path[1])
    else:
        snap = _mutate(path, value)
    result = delta.evaluate(snap)
    assert not result["passed"]
    assert any(e.startswith(prefix) for e in result["errors"]), result["errors"]
    assert all(e.startswith("Portal") for e in result["errors"])


def test_extra_portal_function_is_reported():
    snap = good_portal()
    snap["portal_functions"].append(dict(snap["portal_functions"][1], signature="oms.portal_write(x uuid)"))
    assert "Portal function inventory differs from OMS-010" in delta.evaluate(snap)["errors"]


# --- proposed entrypoint ------------------------------------------------------------------------

class FakeProfile:
    def __init__(self, errors=(), name="oms009"):
        self.errors, self.name, self.seen = list(errors), name, None

    def evaluate(self, snapshot):
        self.seen = snapshot
        return {"profile": self.name, "profile_version": 1, "reference_sha256": "f" * 64, "errors": list(self.errors)}

    @staticmethod
    def timeout_ms(value):
        return 1 if value else None


def core_snapshot(versions):
    return {"session_user": "sam_verify", "versions": list(versions), "bindings": [], "memberships": [],
            "functions": [{"signature": "oms_private.portal_assert_reader()"}, {"signature": "oms_private.other()"}]}


def test_existing_registries_keep_their_profiles():
    assert entry.select_profile(entry.VERSIONS_007) == "overlay007"
    assert entry.select_profile(entry.VERSIONS_008) == "profile008"
    assert entry.select_profile(entry.VERSIONS_010) == "profile010"
    assert entry.select_profile(entry.VERSIONS_008 + ["009"]) is None  # 009 alone: still unrecognized (unchanged)


def test_010_without_reviewed_009_profile_fails_closed():
    modules = {"profile008": FakeProfile(), "portal010": delta}
    snap = dict(core_snapshot(entry.VERSIONS_010), portal010=good_portal())
    result = entry.evaluate_snapshot(snap, modules)
    assert result["passed"] is False and result["profile"] is None
    assert result["errors"] == ["OMS-009 reference profile not installed; a 001..010 registry cannot be verified"]
    assert entry.categories(result["errors"]) == ["registry"]


def test_010_without_portal_capture_fails_closed():
    modules = {"profile008": FakeProfile(), "profile009": FakeProfile(), "portal010": delta}
    result = entry.evaluate_snapshot(core_snapshot(entry.VERSIONS_010), modules)
    assert result["passed"] is False
    assert result["errors"] == ["Migration 010 present but the OMS-010 portal delta was not captured"]


def test_010_passes_with_009_profile_and_good_delta_and_hides_guard_from_core():
    p009 = FakeProfile()
    modules = {"profile008": FakeProfile(), "profile009": p009, "portal010": delta}
    snap = dict(core_snapshot(entry.VERSIONS_010), portal010=good_portal())
    result = entry.evaluate_snapshot(snap, modules)
    assert result["passed"] is True and result["profile"] == "oms010"
    assert [f["signature"] for f in p009.seen["functions"]] == ["oms_private.other()"]


def test_010_delta_failure_is_reported_in_portal_category():
    modules = {"profile008": FakeProfile(), "profile009": FakeProfile(), "portal010": delta}
    portal = good_portal()
    portal["reader_table_grants"] = 3
    result = entry.evaluate_snapshot(dict(core_snapshot(entry.VERSIONS_010), portal010=portal), modules)
    assert result["passed"] is False and entry.categories(result["errors"]) == ["portal"]


def test_optional_inputs_are_pinned_placeholders_until_review():
    assert set(entry.OPTIONAL_PINS) == {"oms009_reference_profile.py", "oms010_portal_profile.py",
                                        "capture_oms010_portal.sql"}
    assert all(v.startswith("<pin") for v in entry.OPTIONAL_PINS.values())
    assert entry.PINS == {  # existing pins untouched
        "oms008_reference_profile.py": "253ad9fc1a1ed489ca55d634f30626956566a6db0308242f1bd38b7d5c1bcd28",
        "merge_bot_reference_overlay.py": "7699054b6c6c7853f91136c0a136bc64c242b61b2df6cd2b2af6a35e90036fbc",
        "capture_oms008_catalog.sql": "bbcaf769db2c66f09e6f0eb6080918a2b957d564cc75e0405b6b755c9ae315dd",
    }


def test_registry_change_between_captures_is_no_go():
    outputs = iter([core_snapshot(entry.VERSIONS_010), dict(good_portal(), versions=entry.VERSIONS_008)])

    class Completed:
        def __init__(self, snap):
            import json
            self.returncode, self.stdout = 0, (json.dumps(snap) + "\n").encode()

    runner = lambda *a, **k: Completed(next(outputs))
    modules = {"capture_sql": b"x", "capture_sql_010": b"y", "profile008": FakeProfile(), "portal010": delta}
    result = entry.run_reconcile(modules, runner=runner, clock=iter(range(0, 100)).__next__)
    assert result["passed"] is False and result["errors"] == ["Migration registry changed between captures; NO_GO"]


def test_patch_file_matches_the_proposed_copy():
    patch = (RECON / "entrypoint-oms010.patch").read_text()
    assert patch.startswith("--- installed/oms_reconcile_entrypoint.py (sha256 d8b62452")
    for line in ('+VERSIONS_010 = VERSIONS_008 + ["009", "010"]', '+    if versions == VERSIONS_010:',
                 '+    ("portal", ("Portal",)),'):
        assert line in patch
