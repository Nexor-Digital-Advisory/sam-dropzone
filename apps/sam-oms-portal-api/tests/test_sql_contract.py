"""Static checks on the read SQL: SELECT-only, parameterized, scoped."""
import re
from pathlib import Path

SQL = Path(__file__).resolve().parents[1] / "sql"
FILES = sorted(SQL.glob("*.sql"))


def body(p):
    return re.sub(r"--[^\n]*", "", p.read_text())


def test_files_present():
    assert {p.name for p in FILES} == {"authorized_workspaces.sql", "list_projects.sql",
                                       "list_tasks.sql", "project_in_scope.sql"}


def test_select_only():
    for p in FILES:
        assert body(p).lstrip().upper().startswith("SELECT"), p.name
        assert not re.search(r"\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|COPY|SET)\b",
                             body(p), re.I), p.name


def test_no_string_interpolation():
    for p in FILES:
        assert "{" not in body(p) and "%s" not in body(p), p.name


def test_every_object_query_is_workspace_scoped():
    for name in ("list_projects.sql", "list_tasks.sql", "project_in_scope.sql"):
        assert "%(workspace_ids)s" in body(SQL / name), name
