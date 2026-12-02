"""Offline contract and SELECT boundary checks; no PostgreSQL connection."""

import json
from pathlib import Path
import re
import sys
import tempfile
import unittest

ADAPTER = Path(__file__).resolve().parents[1]
ROOT = ADAPTER.parents[1]
sys.path.insert(0, str(ADAPTER))
from validate_snapshot import load_snapshot, validate_snapshot  # noqa: E402

SCHEMA = json.loads((ADAPTER / "snapshot.schema.json").read_text(encoding="utf-8"))


def empty_snapshot():
    """Synthetic empty test object; not evidence of database content."""
    limits = {"workspaces": 100, "projects": 200, "tasks": 500, "agents": 200,
              "approvals": 200, "blockers": 200, "communications": 200, "changelog": 300}
    return {
        "schema_version": "1.0", "captured_at": "2026-11-25T00:00:00+00:00",
        "mode": "snapshot", "read_only": True, "source": "PostgreSQL OMS",
        "accepted_production": False,
        "authorization_boundary": "trusted operator snapshot; not database RLS or multiuser authentication",
        "scope": {
            "human_id": "70000000-0000-4000-8000-000000000020",
            "workspace_id": "70000000-0000-4000-8000-000000000010",
            "role_codes": ["sponsor"], "authorized_workspace_count": 0,
            "label": "Historical PO01 workspace; not the SAM project or production",
        },
        "overview": {
            "workspaces": [], "project_count": 0, "task_count": 0, "scoped_agent_count": 0,
            "agent_registry_count": None, "observed_healthy_agent_count": None,
            "agent_status_basis": "declared registry status; observed health unknown",
            "pending_approval_count": 0, "open_blocker_count": 0,
            "communication_count": 0, "changelog_count": 0, "row_limits": limits,
            "truncated": {key: False for key in limits},
        },
        "projects": [], "tasks": [], "agents": [], "approvals": [], "blockers": [],
        "communications": [], "changelog": [],
    }


def synthetic_project():
    """Use only known scope/project UUIDs; content here is synthetic test text."""
    return {
        "id": "70000000-0000-4000-8000-000000000120",
        "workspace_id": "70000000-0000-4000-8000-000000000010",
        "code": "synthetic-test", "name": "<img src=x onerror=alert(1)>",
        "status": "proposed", "priority": "normal", "owner_label": None,
        "target_date": None, "updated_at": "2026-11-25T00:00:00Z",
    }


class SnapshotContractTests(unittest.TestCase):
    def test_empty_snapshot_and_missing_values_are_valid(self):
        snapshot = empty_snapshot()
        snapshot["projects"] = [synthetic_project()]
        self.assertEqual([], validate_snapshot(snapshot, SCHEMA))

    def test_text_is_data_not_sanitized_html(self):
        snapshot = empty_snapshot()
        snapshot["projects"] = [synthetic_project()]
        self.assertEqual([], validate_snapshot(snapshot, SCHEMA))
        self.assertIn("onerror", snapshot["projects"][0]["name"])

    def test_forbidden_extra_fields_are_rejected_at_each_depth(self):
        for location in ("root", "overview", "project"):
            with self.subTest(location=location):
                snapshot = empty_snapshot()
                snapshot["projects"] = [synthetic_project()]
                target = snapshot if location == "root" else snapshot["overview"] if location == "overview" else snapshot["projects"][0]
                target["secret_ref"] = "synthetic forbidden field"
                self.assertTrue(validate_snapshot(snapshot, SCHEMA))

    def test_provenance_cannot_silently_claim_live_or_production(self):
        for key, value in (("mode", "live"), ("read_only", False), ("read_only", 1),
                           ("source", "local-fixture"), ("accepted_production", True)):
            with self.subTest(key=key, value=value):
                snapshot = empty_snapshot()
                snapshot[key] = value
                self.assertTrue(validate_snapshot(snapshot, SCHEMA))

    def test_unknown_health_is_not_converted_into_zero(self):
        for key in ("agent_registry_count", "observed_healthy_agent_count"):
            with self.subTest(key=key):
                snapshot = empty_snapshot()
                snapshot["overview"][key] = 0
                self.assertTrue(validate_snapshot(snapshot, SCHEMA))

    def test_invalid_scope_dates_lengths_and_row_limits(self):
        cases = []
        snapshot = empty_snapshot()
        snapshot["scope"]["human_id"] = "70000000-0000-4000-8000-000000000021"
        cases.append(snapshot)
        snapshot = empty_snapshot()
        snapshot["scope"]["role_codes"] = ["any-active-role"]
        cases.append(snapshot)
        snapshot = empty_snapshot()
        snapshot["captured_at"] = "2026-11-25T00:00:00"
        cases.append(snapshot)
        snapshot = empty_snapshot()
        snapshot["projects"] = [synthetic_project()]
        snapshot["projects"][0]["target_date"] = "2026-02-30"
        cases.append(snapshot)
        snapshot = empty_snapshot()
        snapshot["projects"] = [synthetic_project()]
        snapshot["projects"][0]["name"] = "x" * 161
        cases.append(snapshot)
        snapshot = empty_snapshot()
        snapshot["projects"] = [synthetic_project()] * 201
        cases.append(snapshot)
        for index, case in enumerate(cases):
            with self.subTest(index=index):
                self.assertTrue(validate_snapshot(case, SCHEMA))

    def test_duplicate_json_keys_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "duplicate.json"
            path.write_text('{"mode":"snapshot","mode":"live"}', encoding="utf-8")
            with self.assertRaises(ValueError):
                load_snapshot(path)

    def test_all_object_shapes_are_closed(self):
        def inspect(node):
            if type(node) is dict:
                if node.get("type") == "object":
                    self.assertIs(node.get("additionalProperties"), False)
                    self.assertEqual(set(node["properties"]), set(node["required"]))
                for child in node.values():
                    inspect(child)
            elif type(node) is list:
                for child in node:
                    inspect(child)
        inspect(SCHEMA)


class SelectBoundaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sql = (ADAPTER / "snapshot.sql").read_text(encoding="utf-8")
        cls.code = re.sub(r"--[^\n]*", "", cls.sql)
        cls.code = re.sub(r"'(?:''|[^'])*'", "''", cls.code)

    def test_one_statement_without_mutation_or_locking(self):
        self.assertEqual(1, self.code.count(";"))
        self.assertTrue(self.code.strip().upper().startswith("WITH"))
        self.assertTrue(self.code.strip().endswith(";"))
        forbidden = r"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|SET|RESET|LOCK|INTO|TEMP|VACUUM|ANALYZE)\b"
        self.assertIsNone(re.search(forbidden, self.code, re.I))
        self.assertNotRegex(self.code, r"\bFOR\s+(?:UPDATE|SHARE|KEY|NO)\b")
        self.assertNotRegex(self.code, r"\boms_private\.")
        self.assertNotRegex(self.code, r"\boms\.[a-z_]+\s*\(")

    def test_only_approved_source_tables_are_read(self):
        allowed = {
            "workspace", "workspace_membership", "principal", "role_definition", "project",
            "work_item", "assignment", "agent_profile", "approval_request", "blocker",
            "communication_item", "work_item_event", "audit_event",
        }
        actual = set(re.findall(r"\boms\.([a-z_]+)", self.code))
        self.assertEqual(allowed, actual)
        forbidden_columns = r"\b(secret_ref|attributes|execution_limits|escalation_rules|event_payload|event_data|body_summary|external_url|external_id|notion_url|github_repository_url|description|rationale|reason|evidence_ref|config_ref)\b"
        self.assertIsNone(re.search(forbidden_columns, self.code, re.I))

    def test_source_columns_exist_in_baseline(self):
        baseline = ROOT / "reference" / "oms" / "baseline_schema.sql"
        if not baseline.exists():
            self.skipTest("Historical baseline is not present in this checkout")
        schema = baseline.read_text(encoding="utf-8")
        aliases = dict((alias, table) for table, alias in re.findall(
            r"\b(?:FROM|JOIN)\s+oms\.([a-z_]+)\s+AS\s+([a-z_]+)", self.code, re.I))
        for alias, table in aliases.items():
            definition = re.search(r"CREATE TABLE oms\." + table + r" \((.*?)\n\);", schema, re.S)
            self.assertIsNotNone(definition, table)
            columns = set(re.findall(r"^\s+([a-z_]+)\s+", definition.group(1), re.M))
            for column in re.findall(r"\b" + alias + r"\.([a-z_]+)\b", self.code):
                self.assertIn(column, columns, f"{alias}.{column} not in oms.{table}")

    def test_explicit_scope_and_bounds_remain(self):
        self.assertIn("'70000000-0000-4000-8000-000000000020'::uuid AS human_id", self.sql)
        self.assertIn("'70000000-0000-4000-8000-000000000010'::uuid AS workspace_id", self.sql)
        self.assertIn("ARRAY['sponsor']::text[] AS role_codes", self.sql)
        self.assertIn("rd.code = ANY (cfg.role_codes)", self.sql)
        self.assertIn("member.valid_from <= cfg.captured_at", self.sql)
        self.assertIn("member.valid_until > cfg.captured_at", self.sql)
        self.assertIn("human.principal_type = 'human'", self.sql)
        for limit in (100, 200, 300, 500):
            self.assertRegex(self.sql, rf"ORDER BY[^\n]*LIMIT {limit}\b")
        self.assertNotRegex(self.code, r"\bSELECT\s+(?:[a-z_]+\.)?\*")


if __name__ == "__main__":
    unittest.main()
