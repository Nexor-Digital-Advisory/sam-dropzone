"""Static checks on the runtime SQL and the proposed (not applied) OMS migration."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SQL = ROOT / "sql"
RUNTIME = sorted(SQL.glob("*.sql"))
PROPOSED = SQL / "proposed" / "oms_010_portal_read_api.sql"


def body(p):
    return re.sub(r"--[^\n]*", "", p.read_text())


def test_runtime_files_present():
    assert {p.name for p in RUNTIME} == {"authorized_workspaces.sql", "list_projects.sql", "list_tasks.sql",
                                         "observed_at.sql", "project_in_scope.sql"}


def test_runtime_sql_is_select_only_and_parameterized():
    for p in RUNTIME:
        text = body(p)
        assert text.lstrip().upper().startswith("SELECT"), p.name
        assert not re.search(r"\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|COPY|SET)\b", text, re.I), p.name
        assert "{" not in text and "%s" not in text, p.name


def test_runtime_reads_go_through_portal_functions_only():
    for p in RUNTIME:
        if p.name == "observed_at.sql":
            continue
        text = body(p)
        assert re.search(r"oms\.portal_[a-z_]+\(", text), p.name
        assert "%(human_id)s" in text, p.name
        assert not re.search(r"\boms\.(project|work_item|workspace|workspace_membership|principal)\b", text), p.name


def test_proposed_migration_is_marked_and_not_transactional():
    text = PROPOSED.read_text()
    assert "PROPOSAL ONLY. NOT APPROVED. NOT DEPLOYED. DO NOT APPLY." in text
    assert not re.search(r"^\s*(BEGIN|COMMIT)\s*;", text, re.M | re.I)
    assert not re.search(r"PASSWORD\s+'", text, re.I)


def test_proposed_functions_are_definer_with_fixed_search_path():
    text = body(PROPOSED)
    functions = re.findall(r"CREATE FUNCTION ([a-z_]+\.[a-z_]+)\((.*?)\)\s*(?:RETURNS)", text, re.S)
    names = [f for f, _ in functions]
    assert set(names) == {"oms_private.portal_assert_reader", "oms.portal_authorized_workspaces",
                          "oms.portal_list_projects", "oms.portal_project_in_scope", "oms.portal_list_tasks"}
    blocks = re.split(r"CREATE FUNCTION ", text)[1:]
    for block in blocks:
        head = block.split("AS $$")[0]
        assert "SECURITY DEFINER" in head and "STABLE" in head
        assert "SET search_path TO 'pg_catalog', 'pg_temp'" in head
    for name in names:
        assert re.search(rf"REVOKE ALL ON FUNCTION {re.escape(name)}\(.*?\) FROM PUBLIC;", text), name
        assert re.search(rf"ALTER FUNCTION {re.escape(name)}\(.*?\) OWNER TO sam_oms_owner;", text), name


def test_proposed_grants_only_execute_on_reads():
    text = body(PROPOSED)
    grants = re.findall(r"^GRANT .*?;", text, re.M)
    assert grants and all(g.startswith(("GRANT EXECUTE ON FUNCTION oms.portal_", "GRANT USAGE ON SCHEMA oms "))
                          for g in grants)
    assert not re.search(r"GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\b", text, re.I)
    assert "default_transaction_read_only = on" in text
    for setting in ("statement_timeout = '3s'", "lock_timeout = '1s'", "idle_in_transaction_session_timeout = '5s'"):
        assert setting in text


def test_every_public_function_checks_the_caller():
    text = body(PROPOSED)
    for block in re.split(r"CREATE FUNCTION ", text)[1:]:
        if block.startswith("oms."):
            assert "PERFORM oms_private.portal_assert_reader();" in block, block[:60]
