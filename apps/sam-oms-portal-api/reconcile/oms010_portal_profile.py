"""OMS-010 delta profile for sam-oms-api-reconcile.  PROPOSAL — NOT INSTALLED, NOT REVIEWED.

evaluate(snapshot) is pure (no database, process, network or file access). The
snapshot is the one-line JSON produced by capture_oms010_portal.sql. It checks
only what OMS-010 / OMS-010a add; the core catalog (001..009) is the job of the
reviewed base profile selected by the entrypoint. Error strings start with the
prefixes the entrypoint maps to closed categories ("Portal ...").
"""
from __future__ import annotations

PROFILE = "oms010_portal_delta"
PROFILE_VERSION = 6
VERSIONS_010 = ["001", "002", "003", "004", "005", "006", "007", "008", "009", "010"]
SEARCH_PATH = ["search_path=pg_catalog, pg_temp"]
PRIVATE_OWNER = "sam_oms_owner"   # oms_private helpers (pinned OMS-008 convention)
API_OWNER = "sam_oms_api"        # public service functions (pinned OMS-008 convention)
GROUP = "sam_portal_reader"
LOGIN = "sam_login_portal_reader"

# signature -> sha256 of prosrc (function body between the $$ markers of
# sql/proposed/oms_010_portal_read_api.sql; re-derived by the unit tests).
EXPECTED_FUNCTIONS = {
    "oms_private.portal_assert_reader()":
        "caff533f129307ad19d75b6c7d82c1616dcd770b8c1aedf2de7c2afa02a606c3",
    "oms.portal_authorized_workspaces(p_human_id uuid)":
        "a1ddb108b4871f6f602613d98b9d4cb69432037cd52100586aa091bae107ba6a",
    "oms.portal_list_projects(p_human_id uuid, p_after_ts timestamp with time zone, p_after_id uuid, p_limit integer)":
        "855d4ac10d31124068a140cc582d09762abe33e190531c134b1e1b5e6c793ff2",
    "oms.portal_project_in_scope(p_human_id uuid, p_project_id uuid)":
        "b904505d1adc50d81467ee2b4d8d17d61daf6355897df9a245dfb690feeba1ed",
    "oms.portal_list_tasks(p_human_id uuid, p_project_id uuid, p_after_ts timestamp with time zone, p_after_id uuid, p_limit integer)":
        "283cba51338267fa4446607ae7c3c3aee9cb2ca26f46513c209439e05b0663c5",
}
GUARD = "oms_private.portal_assert_reader()"
# Every pg_proc attribute that changes call semantics is pinned per function (values captured from the
# migration applied on a disposable clone; re-derived from the SQL text by the unit tests). A STRICT, VOLATILE,
# LEAKPROOF, PARALLEL, COST/ROWS, language, result or argument-default drift is a failure, never a pass.
FUNCTION_KEYS = frozenset({"signature", "schema", "owner", "definer", "volatility", "config", "strict", "leakproof",
                           "retset", "kind", "parallel", "language", "cost", "rows", "support", "result", "arguments",
                           "body_sha256", "acl"})
_COMMON = {"definer": True, "volatility": "s", "config": SEARCH_PATH, "strict": False, "leakproof": False,
           "kind": "f", "parallel": "u", "language": "plpgsql", "cost": 100, "support": "-"}
EXPECTED_ATTRIBUTES = {
    GUARD: dict(_COMMON, schema="oms_private", owner=PRIVATE_OWNER, retset=False, rows=0, result="void", arguments=""),
    "oms.portal_authorized_workspaces(p_human_id uuid)":
        dict(_COMMON, schema="oms", owner=API_OWNER, retset=True, rows=1000, result="TABLE(workspace_id uuid)",
             arguments="p_human_id uuid"),
    "oms.portal_list_projects(p_human_id uuid, p_after_ts timestamp with time zone, p_after_id uuid, p_limit integer)":
        dict(_COMMON, schema="oms", owner=API_OWNER, retset=True, rows=1000,
             result="TABLE(id uuid, workspace_id uuid, code text, name text, status text, priority text, "
                    "target_date date, updated_at timestamp with time zone)",
             arguments="p_human_id uuid, p_after_ts timestamp with time zone, p_after_id uuid, p_limit integer"),
    "oms.portal_project_in_scope(p_human_id uuid, p_project_id uuid)":
        dict(_COMMON, schema="oms", owner=API_OWNER, retset=False, rows=0, result="boolean",
             arguments="p_human_id uuid, p_project_id uuid"),
    "oms.portal_list_tasks(p_human_id uuid, p_project_id uuid, p_after_ts timestamp with time zone, p_after_id uuid, p_limit integer)":
        dict(_COMMON, schema="oms", owner=API_OWNER, retset=True, rows=1000,
             result="TABLE(id uuid, workspace_id uuid, project_id uuid, code text, title text, status text, "
                    "priority text, work_type text, target_at timestamp with time zone, updated_at timestamp with time zone)",
             arguments="p_human_id uuid, p_project_id uuid, p_after_ts timestamp with time zone, p_after_id uuid, p_limit integer"),
}
EXPECTED_LOGIN_CONFIG = sorted(["default_transaction_read_only=on", "statement_timeout=3s",
                                "lock_timeout=1s", "idle_in_transaction_session_timeout=5s"])


def _same(actual, expected) -> bool:
    """Equal value and kind: True never matches 1, "100" never matches 100; 100 matches 100.0 (float4 cost)."""
    def num(x):
        return isinstance(x, (int, float)) and not isinstance(x, bool)
    if num(expected):
        return num(actual) and actual == expected
    return type(actual) is type(expected) and actual == expected


def _acl(function: dict) -> set[tuple]:
    return {(a.get("grantee"), a.get("privilege"), a.get("grantor"), bool(a.get("grantable")))
            for a in function.get("acl") or []}


def _errors(snapshot: dict) -> list[str]:
    errors: list[str] = []
    if snapshot.get("session_user") != "sam_verify":   # the delta capture's own identity, independent of the core
        errors.append("Portal capture identity must be sam_verify")
    if snapshot.get("versions") != VERSIONS_010:
        errors.append("Portal delta requires the exact registry 001..010")

    functions = snapshot.get("portal_functions")
    if not isinstance(functions, list):
        return errors + ["Portal capture lacks portal_functions"]
    by_sig = {f.get("signature"): f for f in functions if isinstance(f, dict)}
    if len(by_sig) != len(functions) or set(by_sig) != set(EXPECTED_FUNCTIONS):
        errors.append("Portal function inventory differs from OMS-010")
    for sig, body in EXPECTED_FUNCTIONS.items():
        f = by_sig.get(sig)
        if f is None:
            continue
        expected = EXPECTED_ATTRIBUTES[sig]
        if set(f) != FUNCTION_KEYS or not all(_same(f.get(k), v) for k, v in expected.items()):
            errors.append(f"Portal function attributes differ: {sig}")
        if f.get("body_sha256") != body:
            errors.append(f"Portal function body differs: {sig}")
        if sig == GUARD:   # owner + the API owner (the public functions run as sam_oms_api and call it)
            expected_acl = {(PRIVATE_OWNER, "EXECUTE", PRIVATE_OWNER, False), (API_OWNER, "EXECUTE", PRIVATE_OWNER, False)}
        else:              # owner + the reader group, granted by the API owner
            expected_acl = {(API_OWNER, "EXECUTE", API_OWNER, False), (GROUP, "EXECUTE", API_OWNER, False)}
        if _acl(f) != expected_acl:
            errors.append(f"Portal function ACL differs: {sig}")

    roles = {r.get("name"): r for r in snapshot.get("portal_roles") or [] if isinstance(r, dict)}
    group, login = roles.get(GROUP), roles.get(LOGIN)
    flags = ("super", "createdb", "createrole", "replication", "bypassrls")

    def plain(role):   # explicit booleans, unlimited connections, no password expiry; missing keys fail
        return all(type(role.get(k)) is bool for k in flags + ("login", "inherit")) \
            and role.get("connlimit") == -1 and type(role.get("connlimit")) is int \
            and "valid_until" in role and role.get("valid_until") is None

    if group is None or group.get("login") is not False or group.get("inherit") is not True \
            or any(group.get(k) for k in flags) or group.get("config") or not plain(group):
        errors.append("Portal reader group missing or not as intended")
    if login is None or login.get("login") is not True or login.get("inherit") is not True \
            or any(login.get(k) for k in flags) or not plain(login):
        errors.append("Portal reader login missing or not as intended")
    elif sorted(login.get("config") or []) != EXPECTED_LOGIN_CONFIG:
        errors.append("Portal reader login config differs (read-only and 3s/1s/5s timeouts expected)")

    # Every pg_db_role_setting row of both roles: only the four cluster-wide login defaults; no per-database
    # override for the login; nothing at all for the group. A missing capture key fails closed.
    settings = snapshot.get("portal_role_settings")
    if not isinstance(settings, list):
        errors.append("Portal capture lacks portal_role_settings")
    else:
        if [s for s in settings if not isinstance(s, dict) or s.get("role") != LOGIN]:
            errors.append("Portal reader group missing or not as intended (role settings present)")
        if [s for s in settings if isinstance(s, dict) and s.get("role") == LOGIN] != \
                [{"role": LOGIN, "database": None, "settings": EXPECTED_LOGIN_CONFIG}]:
            errors.append("Portal reader login config differs (per-database or cluster settings not exactly as intended)")

    memberships = snapshot.get("portal_memberships")
    expected_membership = [{"role": GROUP, "member": LOGIN, "inherit": True, "set": False, "admin": False}]
    if memberships != expected_membership:
        errors.append("Portal membership differs (only the login may belong to the group, inherit only)")

    usage = snapshot.get("reader_schema_usage") or {}
    if usage.get("oms") is not True or usage.get("oms_private") is not False:
        errors.append("Portal reader schema privileges differ (USAGE on oms only)")
    database = snapshot.get("reader_database")
    # Named-group-only policy: no PUBLIC entry at all, login CONNECT only through the group, no CREATE/TEMP.
    expected_db = {"login_connect": True, "create": False, "temp": False, "public_acl": [], "other_databases_acl": [],
                   "acl": [{"grantee": GROUP, "grantor": PRIVATE_OWNER, "privilege": "CONNECT", "grantable": False}]}
    if database != expected_db:
        errors.append("Portal reader database privileges differ (CONNECT via the group from sam_oms_owner only; no PUBLIC, CREATE, TEMP or other database)")
    # Catalog-level view (aclexplode over pg_class/pg_attribute/pg_default_acl/pg_proc/pg_namespace), independent of the
    # caller's enabled roles: the portal roles hold exactly USAGE on schema oms (from sam_oms_owner) and nothing else.
    expected_grants = {"relations": [], "columns": [], "default_acls": [], "other_functions": [], "owned_objects": 0,
                       "schemas": [{"schema": "oms", "grantee": GROUP, "grantor": PRIVATE_OWNER, "privilege": "USAGE",
                                    "grantable": False}]}
    # Effective reach of the login by ANY path (group, PUBLIC, predefined roles): only the portal API is reachable.
    expected_effective = {"schemas_usage": ["information_schema", "oms", "pg_catalog"], "schemas_create": [],
                          "relations": [], "functions": sorted(s for s in EXPECTED_FUNCTIONS if s.startswith("oms.")),
                          "large_objects": 0, "lo_compat_privileges": "off", "servers": 0, "fdws": 0,
                          "tablespaces_create": 0, "parameter_acl": 0, "user_mappings": 0, "predefined_roles": []}
    if snapshot.get("effective") != expected_effective:
        errors.append("Portal login can reach objects beyond the portal API (effective privileges differ)")
    if snapshot.get("reader_object_grants") != expected_grants:
        errors.append("Portal reader has table, column, function, schema or default privileges beyond OMS-010")
    if snapshot.get("api_owner_create") != {"oms": False, "oms_private": False}:
        errors.append("Portal migration left CREATE with the API owner")
    return errors


def evaluate(snapshot: dict) -> dict:
    if not isinstance(snapshot, dict):
        errors = ["Portal capture lacks a JSON object"]
    else:
        errors = sorted(set(_errors(snapshot)))
    return {"profile": PROFILE, "profile_version": PROFILE_VERSION, "reference_sha256": None,
            "passed": not errors, "errors": errors}
