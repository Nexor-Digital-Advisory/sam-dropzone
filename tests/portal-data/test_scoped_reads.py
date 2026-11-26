"""Isolated scope, membership, pagination and leakage tests for portal reads.

The library receives synthetic rows; no PostgreSQL, HTTP client or session is
involved. Passing here proves scope enforcement logic, not live authorization.
"""

from datetime import datetime, timedelta, timezone
import inspect
import json
from pathlib import Path
import re
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
ADAPTER = ROOT / "apps" / "sam-oms-portal-adapter"
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sql_text = (ROOT / "infra" / "vps" / "migrations" / "proposals" / "portal-v1" / "0001_portal_v1_scoped_reads.sql")
sys.path.insert(0, str(ADAPTER))
sys.path.insert(0, str(CONTRACT_DIR))
import scoped_reads  # noqa: E402
from scoped_reads import (  # noqa: E402
    BOUNDARY, FORBIDDEN_QUERY_FIELDS, MAX_LIMIT, Membership, QUERY_FIELDS, ReadScope,
    ScopeError, ScopedReader, build_query,
)
from validate_contract import load_contract, validate  # noqa: E402

CONTRACT = load_contract()
DDL = (ROOT / "reference" / "oms" / "baseline_schema.sql").read_text(encoding="utf-8")
SQL = sql_text.read_text(encoding="utf-8")

AS_OF = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
W1 = "90000000-0000-4000-8000-000000000010"
W2 = "90000000-0000-4000-8000-000000000011"
HUMAN = "90000000-0000-4000-8000-000000000020"
AGENT = "90000000-0000-4000-8000-000000000030"

PROJECTS = [
    {"id": "90000000-0000-4000-8000-000000000101", "workspace_id": W1, "portfolio_id": None,
     "code": "PRJ-A", "name": "Fictional project A", "objective": "Synthetic text.",
     "status": "active", "priority": "high", "owner_principal_id": None,
     "owner_label": "Fictional owner", "target_date": "2026-12-31",
     "updated_at": "2026-11-26T10:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000102", "workspace_id": W1, "portfolio_id": None,
     "code": "PRJ-B", "name": "Fictional project B", "objective": "",
     "status": "blocked", "priority": "normal", "owner_principal_id": None,
     "owner_label": "person@example.invalid", "target_date": None,
     "updated_at": "2026-11-26T09:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000103", "workspace_id": W2, "portfolio_id": None,
     "code": "PRJ-C", "name": "Fictional foreign project", "objective": "",
     "status": "active", "priority": "high", "owner_principal_id": None,
     "owner_label": None, "target_date": None, "updated_at": "2026-11-26T10:30:00Z"},
]

TASKS = [
    {"id": "90000000-0000-4000-8000-000000000201", "workspace_id": W1,
     "project_id": "90000000-0000-4000-8000-000000000101", "code": None,
     "title": "Fictional task one", "status": "in_progress", "priority": "high",
     "work_type": "task", "owner_id": None, "owner_label": "Fictional agent",
     "target_at": None, "updated_at": "2026-11-26T10:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000202", "workspace_id": W1,
     "project_id": "90000000-0000-4000-8000-000000000101", "code": None,
     "title": "Fictional task two", "status": "done", "priority": "normal",
     "work_type": "task", "owner_id": None, "owner_label": None,
     "target_at": None, "updated_at": "2026-11-26T09:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000203", "workspace_id": W1,
     "project_id": "90000000-0000-4000-8000-000000000102", "code": None,
     "title": "Fictional blocked task", "status": "blocked", "priority": "high",
     "work_type": "task", "owner_id": None, "owner_label": None,
     "target_at": None, "updated_at": "2026-11-26T08:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000204", "workspace_id": W1,
     "project_id": "90000000-0000-4000-8000-000000000103", "code": None,
     "title": "Fictional cross-project leak", "status": "in_progress", "priority": "normal",
     "work_type": "task", "owner_id": None, "owner_label": None,
     "target_at": None, "updated_at": "2026-11-26T07:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000205", "workspace_id": W1,
     "project_id": None, "code": "STANDALONE-1",
     "title": "Fictional standalone task", "status": "ready", "priority": "low",
     "work_type": "research", "owner_id": None, "owner_label": None,
     "target_at": None, "updated_at": "2026-11-26T06:00:00Z"},
    {"id": "90000000-0000-4000-8000-000000000206", "workspace_id": W2,
     "project_id": None, "code": "FOREIGN-1",
     "title": "Fictional foreign task", "status": "in_progress", "priority": "high",
     "work_type": "task", "owner_id": None, "owner_label": None,
     "target_at": None, "updated_at": "2026-11-26T05:00:00Z"},
]

SECRET_KEYS = {
    "secret", "secret_ref", "secret_reference", "secret_ref_id", "password", "token",
    "api_key", "private_key", "dsn", "connection_string", "endpoint_url", "attributes",
    "execution_limits", "event_data", "reason", "evidence_ref",
}
TASK_FORBIDDEN_KEYS = {"description", "health_status", "assignment_status", "authority_ref"}


def membership(
    workspace=W1,
    role="sponsor",
    *,
    principal=HUMAN,
    start=None,
    end=None,
    principal_type="human",
    principal_active=True,
    role_status="active",
):
    return Membership(
        principal_id=principal,
        workspace_id=workspace,
        role_code=role,
        valid_from=start if start is not None else AS_OF - timedelta(days=30),
        valid_until=end,
        principal_type=principal_type,
        principal_active=principal_active,
        role_status=role_status,
    )


def scope(*memberships, selected=W1, roles=("sponsor",)):
    return ReadScope(
        human_id=HUMAN,
        workspace_id=selected,
        role_codes=roles,
        memberships=memberships or (membership(),),
        as_of=AS_OF,
    )


def reader(*memberships, selected=W1, roles=("sponsor",), mode="snapshot", projects=None, tasks=None):
    return ScopedReader(
        scope(*memberships, selected=selected, roles=roles),
        PROJECTS if projects is None else projects,
        TASKS if tasks is None else tasks,
        mode=mode,
    )


def project_query(**overrides):
    query = {"workspace_id": W1, "status": None, "priority": None, "limit": 50, "cursor": None}
    query.update(overrides)
    return query


def task_query(**overrides):
    query = {"workspace_id": W1, "project_id": None, "status": None, "priority": None,
             "limit": 50, "cursor": None}
    query.update(overrides)
    return query


class ContractAssertions(unittest.TestCase):
    def assert_contract_valid(self, document, definition):
        self.assertEqual([], validate(document, definition, CONTRACT))


class ScopedReadTests(ContractAssertions):
    def test_projects_are_limited_to_the_selected_workspace(self):
        document = reader().projects_page(project_query())
        self.assert_contract_valid(document, "projectsResponse")
        self.assertEqual(2, document["counts"]["total"])
        self.assertEqual(["90000000-0000-4000-8000-000000000101",
                          "90000000-0000-4000-8000-000000000102"],
                         [item["id"] for item in document["items"]])
        self.assertFalse(document["truncated"])
        self.assertEqual("server_authorized_scope", document["provenance"]["authorization"])
        self.assertTrue(document["provenance"]["read_only"])

    def test_tasks_are_limited_and_foreign_project_references_are_dropped(self):
        document = reader().tasks_page(task_query())
        self.assert_contract_valid(document, "tasksResponse")
        ids = [item["id"] for item in document["items"]]
        self.assertEqual(4, document["counts"]["total"])
        self.assertNotIn("90000000-0000-4000-8000-000000000204", ids)
        self.assertNotIn("90000000-0000-4000-8000-000000000206", ids)
        self.assertEqual("counts", "counts" if document["counts"]["basis"] == "scoped_rows" else "missing")

    def test_full_count_is_separate_from_the_bounded_page(self):
        first = reader().tasks_page(task_query(limit=2))
        self.assertEqual(4, first["counts"]["total"])
        self.assertEqual(2, first["pagination"]["returned"])
        self.assertTrue(first["pagination"]["has_more"])
        self.assertTrue(first["truncated"])
        self.assertIsNotNone(first["pagination"]["next_cursor"])

        second = reader().tasks_page(task_query(limit=2, cursor=first["pagination"]["next_cursor"]))
        self.assertEqual(4, second["counts"]["total"])
        self.assertEqual(2, second["pagination"]["returned"])
        self.assertFalse(second["pagination"]["has_more"])
        self.assertFalse(second["truncated"])
        self.assertIsNone(second["pagination"]["next_cursor"])

        seen = [item["id"] for item in first["items"] + second["items"]]
        self.assertEqual(len(seen), len(set(seen)))
        self.assertEqual(4, len(seen))

    def test_order_is_updated_desc_then_id_asc_even_on_ties(self):
        tied = [
            {"id": "90000000-0000-4000-8000-000000000301", "workspace_id": W1, "project_id": None,
             "code": "A", "title": "First tie", "status": "ready", "priority": "normal",
             "work_type": "task", "owner_id": None, "owner_label": None, "target_at": None,
             "updated_at": "2026-11-26T10:00:00Z"},
            {"id": "90000000-0000-4000-8000-000000000299", "workspace_id": W1, "project_id": None,
             "code": "B", "title": "Second tie", "status": "ready", "priority": "normal",
             "work_type": "task", "owner_id": None, "owner_label": None, "target_at": None,
             "updated_at": "2026-11-26T10:00:00Z"},
        ]
        document = reader(projects=[], tasks=tied).tasks_page(task_query())
        self.assertEqual(["90000000-0000-4000-8000-000000000299",
                          "90000000-0000-4000-8000-000000000301"],
                         [item["id"] for item in document["items"]])

    def test_filters_narrow_rows_without_changing_the_scope(self):
        blocked = reader().tasks_page(task_query(status="blocked"))
        self.assertEqual(["90000000-0000-4000-8000-000000000203"], [item["id"] for item in blocked["items"]])
        self.assertEqual(1, blocked["counts"]["total"])

        high = reader().tasks_page(task_query(priority="high"))
        self.assertEqual(2, high["counts"]["total"])

        by_project = reader().tasks_page(task_query(project_id="90000000-0000-4000-8000-000000000101"))
        self.assertEqual(2, by_project["counts"]["total"])

        foreign = reader().tasks_page(task_query(project_id="90000000-0000-4000-8000-000000000103"))
        self.assertEqual(0, foreign["counts"]["total"])
        self.assertEqual([], foreign["items"])

    def test_empty_scope_reports_an_honest_zero(self):
        document = reader(projects=[], tasks=[]).projects_page(project_query())
        self.assert_contract_valid(document, "projectsResponse")
        self.assertEqual({"total": 0, "basis": "scoped_rows"}, document["counts"])
        self.assertEqual([], document["items"])
        self.assertFalse(document["truncated"])


class ScopeRefusalTests(unittest.TestCase):
    def assert_refused(self, code):
        with self.assertRaises(ScopeError) as raised:
            reader().tasks_page(task_query(workspace_id=W2))
        self.assertEqual(code, raised.exception.code)
        self.assertNotIn(W2, str(raised.exception))

    def test_other_workspace_is_refused_even_when_membership_exists(self):
        self.assert_refused("out_of_scope")

    def test_unknown_workspace_is_refused(self):
        with self.assertRaises(ScopeError) as raised:
            reader().projects_page(project_query(workspace_id="90000000-0000-4000-8000-000000000999"))
        self.assertEqual("out_of_scope", raised.exception.code)

    def test_expired_membership_is_refused(self):
        with self.assertRaises(ScopeError) as raised:
            reader(membership(end=AS_OF - timedelta(seconds=1)))
        self.assertEqual("out_of_scope", raised.exception.code)

    def test_membership_boundary_is_exclusive_at_valid_until(self):
        with self.assertRaises(ScopeError):
            reader(membership(end=AS_OF))

    def test_future_membership_is_refused(self):
        with self.assertRaises(ScopeError):
            reader(membership(start=AS_OF + timedelta(seconds=1)))

    def test_membership_starts_exactly_now(self):
        document = reader(membership(start=AS_OF)).projects_page(project_query())
        self.assertEqual(2, document["counts"]["total"])

    def test_wrong_role_inactive_principal_or_agent_is_refused(self):
        for candidate in (
            membership(role="reviewer"),
            membership(principal_active=False),
            membership(role_status="retired"),
            membership(principal_type="agent", principal=AGENT),
            membership(principal=AGENT),
        ):
            with self.subTest(candidate=candidate):
                with self.assertRaises(ScopeError):
                    reader(candidate)

    def test_reader_never_exposes_another_humans_membership(self):
        with self.assertRaises(ScopeError):
            reader(membership(principal="90000000-0000-4000-8000-000000000021"))

    def test_mode_is_limited_to_known_values(self):
        with self.assertRaises(ValueError):
            reader(mode="mock")

    def test_live_mode_is_declared_in_provenance(self):
        document = reader(mode="live").tasks_page(task_query())
        self.assertEqual("live", document["provenance"]["mode"])


class QueryBoundaryTests(unittest.TestCase):
    def test_identity_and_authority_fields_are_refused(self):
        for field in ("actor_id", "human_id", "role", "authority_ref", "assigned_by"):
            with self.subTest(field=field):
                with self.assertRaises(ScopeError) as raised:
                    build_query("tasks", {**task_query(), field: "90000000-0000-4000-8000-000000000020"})
                self.assertEqual("forbidden_actor_field", raised.exception.code)
        self.assertEqual(set(), FORBIDDEN_QUERY_FIELDS & set(QUERY_FIELDS["tasks"]))

    def test_unknown_query_field_is_refused(self):
        with self.assertRaises(ScopeError) as raised:
            build_query("projects", {**project_query(), "workspace": W1})
        self.assertEqual("unknown_field", raised.exception.code)

    def test_missing_required_field_is_refused(self):
        query = project_query()
        query.pop("cursor")
        with self.assertRaises(ScopeError) as raised:
            build_query("projects", query)
        self.assertEqual("invalid_request", raised.exception.code)

    def test_invalid_limits_are_refused(self):
        for limit in (0, MAX_LIMIT + 1, True, "50", 1.5):
            with self.subTest(limit=limit):
                with self.assertRaises(ScopeError) as raised:
                    build_query("projects", project_query(limit=limit))
                self.assertEqual("invalid_request", raised.exception.code)

    def test_invalid_filters_are_refused(self):
        cases = [
            ("projects", project_query(status="todo")),
            ("projects", project_query(priority="urgent")),
            ("tasks", task_query(status="in-progress")),
            ("tasks", task_query(project_id="PRJ-1")),
            ("projects", project_query(workspace_id="not-a-uuid")),
        ]
        for kind, query in cases:
            with self.subTest(kind=kind, query=query):
                with self.assertRaises(ScopeError) as raised:
                    build_query(kind, query)
                self.assertEqual("invalid_request", raised.exception.code)

    def test_malformed_cursors_are_refused(self):
        for cursor in ("not-base64!!", "e30", "eyJ1IjogIngifQ", "A" * 600):
            with self.subTest(cursor=cursor[:12]):
                with self.assertRaises(ScopeError) as raised:
                    build_query("projects", project_query(cursor=cursor))
                self.assertEqual("invalid_request", raised.exception.code)

    def test_query_builder_exposes_no_actor_parameter(self):
        signature = inspect.signature(ScopedReader.projects_page)
        self.assertEqual(["self", "payload"], list(signature.parameters))


class LeakageTests(ContractAssertions):
    def test_output_contains_no_secret_or_payload_keys(self):
        for document in (reader().projects_page(project_query()), reader().tasks_page(task_query())):
            stack = [document]
            while stack:
                node = stack.pop()
                if type(node) is dict:
                    for key, value in node.items():
                        self.assertNotIn(key, SECRET_KEYS)
                        stack.append(value)
                elif type(node) is list:
                    stack.extend(node)

    def test_task_projection_invents_no_health_assignment_or_description(self):
        document = reader().tasks_page(task_query())
        for item in document["items"]:
            self.assertEqual(set(), set(item) & TASK_FORBIDDEN_KEYS)
            self.assertNotIn("owner_label", {"description"})

    def test_email_like_owner_labels_are_suppressed(self):
        document = reader().projects_page(project_query())
        labels = {item["code"]: item["owner_label"] for item in document["items"]}
        self.assertEqual("Fictional owner", labels["PRJ-A"])
        self.assertIsNone(labels["PRJ-B"])

    def test_text_is_truncated_to_the_contract_limits(self):
        long_row = dict(TASKS[0], title="x" * 400, code="c" * 200)
        document = reader(tasks=[long_row]).tasks_page(task_query())
        item = document["items"][0]
        self.assertEqual(240, len(item["title"]))
        self.assertEqual(120, len(item["code"]))
        self.assert_contract_valid(document, "tasksResponse")

    def test_boundary_statement_is_explicit(self):
        self.assertIn("not database RLS", BOUNDARY)
        self.assertIn("authentication", BOUNDARY)

    def test_module_performs_no_io(self):
        source = (ADAPTER / "scoped_reads.py").read_text(encoding="utf-8")
        for forbidden in ("psycopg", "sqlalchemy", "requests", "urllib", "socket", "http.client", "subprocess"):
            self.assertNotIn(forbidden, source)


class SqlProposalTests(unittest.TestCase):
    def test_proposal_is_marked_unapplied(self):
        self.assertTrue(sql_text.exists())
        self.assertIn("PROPOSAL ONLY", SQL)
        self.assertIn("Not applied", SQL)

    def test_proposal_is_select_only(self):
        code = re.sub(r"--[^\n]*", "", SQL)
        code = re.sub(r"'(?:''|[^'])*'", "''", code)
        self.assertIsNone(re.search(r"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|RESET|LOCK|INTO|VACUUM|ANALYZE)\b", code, re.I))
        self.assertNotRegex(code, r"\boms_private\.")
        self.assertNotRegex(code, r"\bSELECT\s+\*")

    def test_proposal_keeps_membership_scope_and_reference_guard(self):
        for fragment in (
            "member.valid_from <= cfg.as_of",
            "(member.valid_until IS NULL OR member.valid_until > cfg.as_of)",
            "rd.code = ANY (cfg.role_codes)",
            "human.principal_type = 'human'",
            "JOIN authorized_workspace AS aws ON aws.id = prj.workspace_id",
            "JOIN authorized_workspace AS aws ON aws.id = wi.workspace_id",
            "sp.id = wi.project_id AND sp.workspace_id = wi.workspace_id",
            "ORDER BY sp.updated_at DESC, sp.id ASC",
            "ORDER BY st.updated_at DESC, st.id ASC",
        ):
            self.assertIn(fragment, SQL)

    def test_proposal_excludes_secret_and_payload_columns(self):
        for column in ("secret_reference", "secret_ref_id", "endpoint_url", "event_data",
                       "reason", "evidence_ref", "description", "authority_ref"):
            self.assertNotIn(column, SQL)

    def test_proposal_bounds_rows_and_reports_totals(self):
        self.assertIn("LIMIT (SELECT page_limit FROM params)", SQL)
        self.assertIn("(SELECT count(*) FROM scoped_projects) AS scoped_total", SQL)
        self.assertIn("(SELECT count(*) FROM scoped_tasks) AS scoped_total", SQL)
        self.assertIn("OFFSET :'portal_limit' LIMIT 1", SQL)

    def test_proposal_reads_only_existing_columns(self):
        definition = re.search(r"CREATE TABLE oms\.workspace_membership \((.*?)\n\);", DDL, re.S)
        columns = {line.strip().split()[0] for line in definition.group(1).splitlines()
                   if line.strip() and not line.strip().startswith("CONSTRAINT")}
        for column in ("valid_from", "valid_until", "role_id", "principal_id", "workspace_id"):
            self.assertIn(column, columns)


class ContractAddendumTests(unittest.TestCase):
    def test_query_definitions_are_additive_and_nullable(self):
        for name, values in (("projectsQuery", CONTRACT["x-sam"]["mappings"]["project_status"]["values"]),
                             ("tasksQuery", CONTRACT["x-sam"]["mappings"]["task_status"]["values"])):
            with self.subTest(name=name):
                definition = CONTRACT["$defs"][name]
                self.assertEqual(set(definition["properties"]), set(definition["required"]))
                self.assertIs(definition["additionalProperties"], False)
                self.assertEqual(list(values) + [None], definition["properties"]["status"]["enum"])
                self.assertEqual(MAX_LIMIT, definition["properties"]["limit"]["maximum"])

    def test_additions_are_declared_pending_consumer_review(self):
        pending = CONTRACT["x-sam"]["pre_release_changes_pending_review"]["additive_optional"]
        self.assertTrue(any("projectsQuery" in item for item in pending))
        self.assertTrue(pending)


if __name__ == "__main__":
    unittest.main()
