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

OWNER, API, GROUP, LOGIN = "sam_oms_owner", "sam_oms_api", "sam_portal_reader", "sam_login_portal_reader"


def good_portal():
    functions = []
    for sig, body in delta.EXPECTED_FUNCTIONS.items():
        if sig == delta.GUARD:
            owner = OWNER
            acl = [{"grantee": OWNER, "grantor": OWNER, "privilege": "EXECUTE", "grantable": False},
                   {"grantee": API, "grantor": OWNER, "privilege": "EXECUTE", "grantable": False}]
        else:
            owner = API
            acl = [{"grantee": API, "grantor": API, "privilege": "EXECUTE", "grantable": False},
                   {"grantee": GROUP, "grantor": API, "privilege": "EXECUTE", "grantable": False}]
        functions.append({"signature": sig, "schema": sig.split(".")[0], "owner": owner, "definer": True,
                          "volatility": "s", "config": ["search_path=pg_catalog, pg_temp"], "body_sha256": body,
                          "acl": acl})
    flags = {"super": False, "createdb": False, "createrole": False, "replication": False, "bypassrls": False}
    return {"session_user": "sam_verify", "versions": list(delta.VERSIONS_010), "portal_functions": functions,
            "portal_roles": [dict(name=LOGIN, login=True, inherit=True, config=list(delta.EXPECTED_LOGIN_CONFIG), **flags),
                             dict(name=GROUP, login=False, inherit=True, config=[], **flags)],
            "portal_memberships": [{"role": GROUP, "member": LOGIN, "inherit": True, "set": False, "admin": False}],
            "reader_schema_usage": {"oms": True, "oms_private": False}, "reader_table_grants": 0,
            "api_owner_create": {"oms": False, "oms_private": False}}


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
    (("portal_functions", 1, "owner"), "sam_oms_owner", "Portal function attributes differ"),   # public must be sam_oms_api
    (("portal_functions", 0, "owner"), "sam_oms_api", "Portal function attributes differ"),     # guard must stay sam_oms_owner
    (("portal_functions", 0, "acl"), [{"grantee": "sam_oms_owner", "grantor": "sam_oms_owner", "privilege": "EXECUTE", "grantable": False}],
     "Portal function ACL differs"),                                                             # guard lost its API grant
    (("api_owner_create", "oms"), True, "Portal migration left CREATE with the API owner"),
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
    assert entry.select_profile(entry.VERSIONS_009) == "profile009"
    assert entry.select_profile(entry.VERSIONS_010) == "profile010"
    assert entry.select_profile(entry.VERSIONS_008 + ["010"]) is None   # gaps are never accepted
    assert entry.select_profile(entry.VERSIONS_010 + ["011"]) is None


def test_010_without_reviewed_009_profile_fails_closed():
    modules = {"profile008": FakeProfile(), "portal010": delta}
    snap = dict(core_snapshot(entry.VERSIONS_010), portal010=good_portal())
    result = entry.evaluate_snapshot(snap, modules)
    assert result["passed"] is False and result["profile"] is None
    assert result["errors"] == ["OMS-009 reference profile not installed; a 001..010 registry cannot be verified"]
    assert entry.categories(result["errors"]) == ["registry"]


def test_009_without_reviewed_profile_fails_closed():
    modules = {"profile008": FakeProfile()}
    result = entry.evaluate_snapshot(core_snapshot(entry.VERSIONS_009), modules)
    assert result["passed"] is False and result["profile"] is None
    assert result["errors"] == ["OMS-009 reference profile not installed; a 001..009 registry cannot be verified"]


def test_009_uses_the_reviewed_profile():
    p009 = FakeProfile()
    modules = {"profile008": FakeProfile(), "profile009": p009}
    result = entry.evaluate_snapshot(core_snapshot(entry.VERSIONS_009), modules)
    assert result["passed"] is True and result["profile"] == "oms009"


def test_010_without_installed_portal_delta_fails_closed():
    modules = {"profile008": FakeProfile(), "profile009": FakeProfile()}
    snap = dict(core_snapshot(entry.VERSIONS_010), portal010=good_portal())
    result = entry.evaluate_snapshot(snap, modules)
    assert result["passed"] is False
    assert result["errors"] == ["OMS-010 portal delta profile not installed; a 001..010 registry cannot be verified"]


def test_010_without_portal_capture_fails_closed():
    modules = {"profile008": FakeProfile(), "profile009": FakeProfile(), "portal010": delta}
    result = entry.evaluate_snapshot(core_snapshot(entry.VERSIONS_010), modules)
    assert result["passed"] is False
    assert result["errors"] == ["Migration 010 present but the OMS-010 portal delta was not captured"]


def test_010_passes_and_core_view_drops_only_oms010_objects():
    p009 = FakeProfile()
    modules = {"profile008": FakeProfile(), "profile009": p009, "portal010": delta}
    snap = dict(core_snapshot(entry.VERSIONS_010), portal010=good_portal())
    snap["functions"] += [{"signature": "oms.portal_list_tasks(p_human_id uuid)"}, {"signature": "oms.get_task_status(x uuid)"}]
    snap["api_owned_objects"] = ["function oms.get_task_status(uuid)", "function oms.portal_list_tasks(uuid,uuid,timestamptz,uuid,integer)"]
    snap["memberships"] = [{"role": GROUP, "member": LOGIN}, {"role": "sam_agent_codex", "member": "sam_login_codex"}]
    result = entry.evaluate_snapshot(snap, modules)
    assert result["passed"] is True and result["profile"] == "oms010"
    assert [f["signature"] for f in p009.seen["functions"]] == ["oms_private.other()", "oms.get_task_status(x uuid)"]
    assert "portal010" not in p009.seen
    assert p009.seen["api_owned_objects"] == ["function oms.get_task_status(uuid)"]
    assert p009.seen["memberships"] == [{"role": "sam_agent_codex", "member": "sam_login_codex"}]
    # the original snapshot is not mutated (serialization-only normalization)
    assert len(snap["functions"]) == 4 and len(snap["api_owned_objects"]) == 2


def test_010_core_view_drops_only_the_reader_usage_on_schema_oms():
    p009 = FakeProfile()
    modules = {"profile008": FakeProfile(), "profile009": p009, "portal010": delta}
    owner_usage = {"grantee": "sam_oms_owner", "grantor": "sam_oms_owner", "grantable": False, "privilege": "USAGE"}
    reader_usage = {"grantee": GROUP, "grantor": "sam_oms_owner", "grantable": False, "privilege": "USAGE"}
    reader_create = {"grantee": GROUP, "grantor": "sam_oms_owner", "grantable": False, "privilege": "CREATE"}
    snap = dict(core_snapshot(entry.VERSIONS_010), portal010=good_portal())
    snap["schemas"] = [{"name": "oms", "owner": "sam_oms_owner", "acl": [owner_usage, reader_usage, reader_create]},
                       {"name": "oms_private", "owner": "sam_oms_owner", "acl": [owner_usage, reader_usage]}]
    assert entry.evaluate_snapshot(snap, modules)["passed"] is True
    # only the exact USAGE entry on oms is removed; anything else stays visible to the reviewed 009 comparison
    assert p009.seen["schemas"][0]["acl"] == [owner_usage, reader_create]
    assert p009.seen["schemas"][1]["acl"] == [owner_usage, reader_usage]
    assert snap["schemas"][0]["acl"] == [owner_usage, reader_usage, reader_create]


def test_010_delta_failure_is_reported_in_portal_category():
    modules = {"profile008": FakeProfile(), "profile009": FakeProfile(), "portal010": delta}
    portal = good_portal()
    portal["reader_table_grants"] = 3
    result = entry.evaluate_snapshot(dict(core_snapshot(entry.VERSIONS_010), portal010=portal), modules)
    assert result["passed"] is False and entry.categories(result["errors"]) == ["portal"]


def test_optional_pins_match_the_proposed_files():
    files = {"oms009_reference_profile.py": RECON / "oms009" / "oms009_reference_profile.py",
             "capture_oms009_controller.sql": RECON / "oms009" / "capture_oms009_controller.sql",
             "oms010_portal_profile.py": RECON / "oms010_portal_profile.py",
             "capture_oms010_portal.sql": RECON / "capture_oms010_portal.sql"}
    assert set(entry.OPTIONAL_PINS) == set(files)
    for name, path in files.items():
        assert entry.OPTIONAL_PINS[name] == hashlib.sha256(path.read_bytes()).hexdigest(), name
    assert entry.PINS == {  # existing pins untouched
        "oms008_reference_profile.py": "253ad9fc1a1ed489ca55d634f30626956566a6db0308242f1bd38b7d5c1bcd28",
        "merge_bot_reference_overlay.py": "7699054b6c6c7853f91136c0a136bc64c242b61b2df6cd2b2af6a35e90036fbc",
        "capture_oms008_catalog.sql": "bbcaf769db2c66f09e6f0eb6080918a2b957d564cc75e0405b6b755c9ae315dd",
    }


def test_009_run_takes_the_controller_supplement():
    import json as _json
    seen = []

    class Completed:
        def __init__(self, snap):
            self.returncode, self.stdout = 0, (_json.dumps(snap) + "\n").encode()

    outputs = iter([core_snapshot(entry.VERSIONS_009), {"session_user": "sam_verify", "versions": entry.VERSIONS_009,
                                                         "owner_functions": []}])

    def runner(argv, input, **kwargs):
        seen.append(input)
        return Completed(next(outputs))

    p009 = FakeProfile()
    modules = {"capture_sql": b"core", "capture_sql_009": b"ctl", "profile008": FakeProfile(), "profile009": p009}
    result = entry.run_reconcile(modules, runner=runner, clock=iter(range(0, 100)).__next__)
    assert seen == [b"core", b"ctl"] and result["passed"] is True
    assert p009.seen["controller009"]["owner_functions"] == []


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
    for line in ('+VERSIONS_009 = VERSIONS_008 + ["009"]', '+VERSIONS_010 = VERSIONS_009 + ["010"]',
                 '+    if versions == VERSIONS_009:', '+    if versions == VERSIONS_010:',
                 '+    ("portal", ("Portal",)),', '+    ("controller", ("OMS-009 controller",)),',
                 '+PORTAL_SCHEMA_ACL_ENTRY = {"grantee": "sam_portal_reader", "grantor": "sam_oms_owner", "grantable": False, "privilege": "USAGE"}'):
        assert line in patch
