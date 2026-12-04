"""PV1-DATA-08 offline evidence for permissions, performance and integration.

Every assertion reads committed bytes or synthetic rows. No database connection,
no SQL execution, no privilege catalog and no sam_admin session is used. The
timings printed here are a regression signal for these modules, not a production
SLA and not a query plan.
"""

from __future__ import annotations

import copy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
ADAPTER = ROOT / "apps" / "sam-oms-portal-adapter"
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sys.path.insert(0, str(ADAPTER))
sys.path.insert(0, str(CONTRACT_DIR))

import validation_dossier as dossier  # noqa: E402
from validate_contract import coverage_findings, provenance_findings  # noqa: E402
from scoped_reads import Membership, ReadScope, ScopedReader  # noqa: E402
from settings_catalog import catalog_document  # noqa: E402
from supervision import supervision_document, usage_document  # noqa: E402

LEDGER = json.loads((ROOT / dossier.LEDGER_PATH).read_text(encoding="utf-8"))
AS_OF = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
W1 = "90000000-0000-4000-8000-000000000010"
HUMAN = "90000000-0000-4000-8000-000000000020"
UPDATED = "2026-11-26T09:00:00Z"


def scope() -> ReadScope:
    membership = Membership(
        principal_id=HUMAN, workspace_id=W1, role_code="sponsor",
        valid_from=AS_OF - timedelta(days=30),
    )
    return ReadScope(human_id=HUMAN, workspace_id=W1, role_codes=("sponsor",),
                     memberships=(membership,), as_of=AS_OF)


def synthetic_id(index: int) -> str:
    return f"90000000-0000-4000-8000-{index:012d}"


def project_row(index: int) -> dict:
    return {
        "id": synthetic_id(100 + index), "workspace_id": W1, "portfolio_id": None,
        "code": f"PRJ-{index:04d}", "name": f"Synthetic project {index}",
        "objective": "Synthetic objective text.", "status": "active",
        "priority": "normal", "owner_principal_id": None, "owner_label": None,
        "target_date": None, "updated_at": UPDATED,
    }


def task_row(index: int, project_id: str | None) -> dict:
    return {
        "id": synthetic_id(1000 + index), "workspace_id": W1, "project_id": project_id,
        "code": None, "title": f"Synthetic task {index}", "status": "ready",
        "priority": "high", "work_type": "task", "owner_id": None,
        "owner_label": None, "target_at": None, "updated_at": UPDATED,
    }


PROJECTS = [project_row(index) for index in range(200)]
TASKS = [task_row(index, PROJECTS[index % len(PROJECTS)]["id"]) for index in range(500)]


def best_ms(call, repeats: int = 3) -> float:
    best = float("inf")
    for _ in range(repeats):
        started = time.perf_counter()
        call()
        best = min(best, time.perf_counter() - started)
    return best * 1000


class LedgerTests(unittest.TestCase):
    def test_ledger_declares_the_story_and_no_execution(self):
        self.assertEqual("portal_v1_validation_ledger", LEDGER["kind"])
        self.assertEqual("PV1-DATA-08", LEDGER["story"])
        self.assertEqual("READY FOR REVIEW", LEDGER["status"])
        self.assertEqual("portal.v1", LEDGER["contract_version"])
        for key in ("database_connection_used", "sql_executed", "privilege_catalog_read",
                    "administrator_login_used", "query_plans_observed", "index_proposed"):
            with self.subTest(key=key):
                self.assertIs(False, LEDGER["evidence"][key])
        self.assertIs(False, LEDGER["review"]["self_acceptance"])

    def test_sources_match_committed_bytes(self):
        self.assertEqual([], dossier.verify_sources(ROOT, LEDGER))
        self.assertGreaterEqual(len(LEDGER["sources"]), 15)

    def test_unlisted_source_is_reported(self):
        extra = set(dossier.observed_source_paths(ROOT)) | {"apps/sam-oms-portal-adapter/new_module.py"}
        violations = dossier.verify_sources(ROOT, LEDGER, observed=sorted(extra))
        self.assertEqual(1, len(violations))
        self.assertIn("new_module.py", violations[0])

    def test_a_changed_file_is_reported(self):
        changed = {"sources": [dict(entry) for entry in LEDGER["sources"]]}
        changed["sources"][0]["sha256"] = "0" * 64
        violations = dossier.verify_sources(ROOT, changed)
        self.assertTrue(any("bytes changed" in item for item in violations))

    def test_baseline_pins_the_reviewed_schema(self):
        inventory = json.loads((ROOT / dossier.INVENTORY_PATH).read_text(encoding="utf-8"))
        self.assertEqual(inventory["baseline"]["commit"], LEDGER["baseline"]["commit"])
        self.assertEqual(dossier.sha256_file(ROOT / dossier.SCHEMA_PATH),
                         LEDGER["baseline"]["schema_sha256"])
        self.assertTrue(LEDGER["baseline"]["schema_only_reference"])

    def test_contract_manifest_pins_exact_bytes(self):
        self.assertEqual([], dossier.manifest_findings(ROOT))

    def test_recorded_budgets_are_the_module_bounds(self):
        constants = dossier.module_constants(ROOT)
        budgets = LEDGER["budgets"]
        self.assertEqual(constants["MAX_LIMIT"], budgets["project_page_limit"])
        self.assertEqual(constants["MAX_LIMIT"], budgets["task_page_limit"])
        self.assertEqual(constants["LIST_LIMIT"], budgets["settings_list_limit"])
        self.assertEqual(constants["ATTENTION_LIMIT"], budgets["attention_limit"])
        self.assertEqual(constants["USAGE_LIMIT"], budgets["usage_observation_limit"])
        self.assertEqual(constants["MAX_CRITERIA"], budgets["criteria_limit"])


class ProvenanceCoverageTests(unittest.TestCase):
    def contract(self):
        return json.loads((CONTRACT_DIR / "portal-contract.v1.json").read_text(encoding="utf-8"))

    def test_every_entity_field_declares_a_source(self):
        self.assertEqual([], provenance_findings(self.contract()))

    def test_an_undeclared_entity_field_is_reported(self):
        contract = copy.deepcopy(self.contract())
        del contract["x-sam"]["field_provenance"]["attention_item"]["age_days"]
        findings = provenance_findings(contract)
        self.assertEqual(1, len(findings))
        self.assertIn("attentionItem.age_days", findings[0])

    def test_a_declaration_for_a_dropped_field_is_reported(self):
        contract = copy.deepcopy(self.contract())
        contract["x-sam"]["field_provenance"]["settings_tool"]["operation_class"] = "tool_definition.operation_class"
        findings = provenance_findings(contract)
        self.assertEqual(1, len(findings))
        self.assertIn("toolCounts.operation_class", findings[0])


class ExpectationsCoverageTests(unittest.TestCase):
    def manifest(self):
        return json.loads((CONTRACT_DIR / "contract-manifest.v1.json").read_text(encoding="utf-8"))

    def expectations(self):
        return json.loads((CONTRACT_DIR / "fixtures" / "expectations.v1.json").read_text(encoding="utf-8"))

    def test_expectations_cover_exactly_the_manifest_fixtures(self):
        manifest = self.manifest()
        self.assertEqual(42, len(manifest["fixtures"]))
        self.assertEqual([], coverage_findings(manifest, self.expectations()))

    def test_a_fixture_missing_from_expectations_is_reported(self):
        expectations = copy.deepcopy(self.expectations())
        dropped = expectations["fixtures"].pop()["path"]
        findings = coverage_findings(self.manifest(), expectations)
        self.assertEqual(1, len(findings))
        self.assertIn("not in expectations", findings[0])
        self.assertIn(Path(dropped).name, findings[0])

    def test_an_expectation_absent_from_the_manifest_is_reported(self):
        expectations = copy.deepcopy(self.expectations())
        expectations["fixtures"].append({"path": "fixtures/valid/not-in-manifest.response.json", "expect": "valid"})
        findings = coverage_findings(self.manifest(), expectations)
        self.assertEqual(1, len(findings))
        self.assertIn("not in the manifest", findings[0])

    def test_a_duplicate_entry_is_reported(self):
        expectations = copy.deepcopy(self.expectations())
        expectations["fixtures"].append(dict(expectations["fixtures"][0]))
        findings = coverage_findings(self.manifest(), expectations)
        self.assertTrue(any("duplicate" in finding for finding in findings), findings)

    def test_cli_runs_the_coverage_check_without_a_flag(self):
        result = subprocess.run(
            [sys.executable, str(CONTRACT_DIR / "validate_contract.py")],
            capture_output=True, text=True,
        )
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("42 manifest fixtures", result.stdout)

    def test_cli_fails_when_expectations_drift(self):
        with tempfile.TemporaryDirectory() as temporary:
            copy = Path(temporary) / "contracts" / "portal" / "v1"
            shutil.copytree(CONTRACT_DIR, copy)
            expectations_path = copy / "fixtures" / "expectations.v1.json"
            expectations = json.loads(expectations_path.read_text(encoding="utf-8"))
            dropped = expectations["fixtures"].pop()["path"]
            expectations_path.write_text(json.dumps(expectations, indent=2) + "\n", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(copy / "validate_contract.py"),
                 "--contract", str(copy / "portal-contract.v1.json")],
                capture_output=True, text=True,
            )
            self.assertEqual(1, result.returncode)
            self.assertIn("not in expectations", result.stderr)
            self.assertIn(Path(dropped).name, result.stderr)


class PrivilegeTests(unittest.TestCase):
    def test_proposals_contain_no_privilege_or_destructive_statement(self):
        self.assertEqual([], dossier.privilege_findings(ROOT))
        for path in sorted((ROOT / dossier.PROPOSAL_DIR).glob("*.sql")):
            sql = dossier.strip_sql_comments(path.read_text(encoding="utf-8"))
            self.assertIsNone(dossier.SQL_PRIVILEGE_PATTERN.search(sql), path.name)
            self.assertIsNone(dossier.SQL_DESTRUCTIVE_PATTERN.search(sql), path.name)

    def test_proposals_are_marked_unapplied(self):
        proposals = sorted((ROOT / dossier.PROPOSAL_DIR).glob("*.sql"))
        self.assertEqual(3, len(proposals))
        for path in proposals:
            raw = path.read_text(encoding="utf-8")
            with self.subTest(proposal=path.name):
                self.assertTrue(raw.startswith("-- PROPOSAL ONLY"))
                self.assertIn("Not applied", raw)

    def test_every_api_function_is_security_definer_with_a_fixed_path(self):
        for path in sorted((ROOT / dossier.PROPOSAL_DIR).glob("*.sql")):
            raw = path.read_text(encoding="utf-8")
            declared = dossier.created_function_headers(raw)
            if not declared:
                # A read-only proposal must stay a SELECT-only surface.
                self.assertIn("SELECT-only", raw, path.name)
                continue
            for name, header in declared:
                with self.subTest(function=name):
                    self.assertIn("SET search_path TO 'pg_catalog', 'pg_temp'", header)
                    if name.startswith("oms."):
                        self.assertIn("SECURITY DEFINER", header)

    def test_rollback_names_every_created_function(self):
        self.assertEqual([], dossier.rollback_findings(ROOT))

    def test_no_index_is_proposed_without_plan_evidence(self):
        for path in sorted((ROOT / dossier.PROPOSAL_DIR).glob("*.sql")):
            sql = dossier.strip_sql_comments(path.read_text(encoding="utf-8"))
            self.assertIsNone(re.search(r"(?i)\bCREATE\s+(?:UNIQUE\s+)?INDEX\b", sql), path.name)

    def test_modules_stay_offline(self):
        self.assertEqual([], dossier.isolation_findings(ROOT))
        source = (ADAPTER / "validation_dossier.py").read_text(encoding="utf-8")
        imports = re.findall(r"(?m)^\s*(?:import|from)\s+([A-Za-z0-9_.]+)", source)
        for name in imports:
            self.assertNotIn(name.split(".")[0], dossier.FORBIDDEN_IMPORTS)

    def test_no_administrator_login_is_referenced(self):
        self.assertEqual([], dossier.isolation_findings(ROOT))
        for marker in dossier.ADMIN_MARKERS:
            with self.subTest(marker=marker):
                for path in (ADAPTER / "scoped_reads.py", ADAPTER / "task_writes.py",
                             ROOT / dossier.SNAPSHOT_SQL):
                    self.assertNotIn(marker, path.read_text(encoding="utf-8"))

    def test_snapshot_surface_remains_one_read_only_select(self):
        raw = (ROOT / dossier.SNAPSHOT_SQL).read_text(encoding="utf-8")
        sql = dossier.strip_sql_comments(raw)
        # The boundary sentence itself contains a semicolon, so remove literals.
        sql = re.sub(r"'(?:''|[^'])*'", "''", sql)
        self.assertEqual(1, sql.count(";"))
        self.assertIsNone(dossier.SQL_PRIVILEGE_PATTERN.search(sql))
        self.assertIsNone(dossier.SQL_DESTRUCTIVE_PATTERN.search(sql))
        self.assertIsNone(re.search(r"(?i)\b(INSERT|UPDATE|DELETE|MERGE|COPY|CALL)\b", sql))


class FixtureTests(unittest.TestCase):
    def test_fixtures_use_only_the_synthetic_uuid_namespace(self):
        self.assertEqual([], dossier.fixture_findings(ROOT))

    def test_fixtures_are_scanned_for_secrets_and_addresses(self):
        fixtures = ROOT / "contracts" / "portal" / "v1" / "fixtures"
        files = sorted(fixtures.rglob("*.json"))
        self.assertGreaterEqual(len(files), 20)
        for path in files:
            self.assertEqual([], dossier.secret_findings(path.read_text(encoding="utf-8")), path.name)


class IntegrationTests(unittest.TestCase):
    def test_replay_operations_match_the_sql_allowlist(self):
        self.assertEqual([], dossier.operation_findings(ROOT))
        allowed = dossier.sql_operation_allowlist(ROOT)
        module = dossier.module_operations(ROOT)
        self.assertEqual(
            {"create_project", "update_project", "create_task", "update_task",
             "publish_criteria", "assign_task"},
            module,
        )
        self.assertTrue(module <= allowed)

    def test_modules_speak_the_contract_version(self):
        self.assertEqual([], dossier.contract_version_findings(ROOT))

    def test_every_returned_resource_exists_in_the_contract(self):
        self.assertEqual([], dossier.resource_findings(ROOT))

    def test_module_and_contract_bounds_are_identical(self):
        self.assertEqual([], dossier.limit_findings(ROOT))
        arrays = dossier.contract_array_limits(ROOT)
        self.assertEqual(200, arrays["project"])
        self.assertEqual(200, arrays["task"])
        self.assertEqual(100, arrays["settingsEnvironment"])
        self.assertEqual(50, arrays["attentionItem"])
        self.assertEqual(200, arrays["usageObservation"])


class PerformanceTests(unittest.TestCase):
    def test_project_page_of_two_hundred_rows(self):
        reader = ScopedReader(scope(), PROJECTS, TASKS)
        query = {"workspace_id": W1, "limit": 200, "cursor": None}
        millis = best_ms(lambda: reader.projects_page(query))
        document = reader.projects_page(query)
        print(f"projects page 200: {millis:.2f} ms")
        self.assertEqual(200, document["pagination"]["returned"])
        self.assertEqual(200, document["counts"]["total"])
        self.assertFalse(document["truncated"])
        self.assertLess(millis, LEDGER["performance_ceiling_ms"])

    def test_task_page_of_two_hundred_rows_from_five_hundred(self):
        reader = ScopedReader(scope(), PROJECTS, TASKS)
        query = {"workspace_id": W1, "limit": 200, "cursor": None}
        millis = best_ms(lambda: reader.tasks_page(query))
        document = reader.tasks_page(query)
        print(f"tasks page 200 of 500: {millis:.2f} ms")
        self.assertEqual(200, document["pagination"]["returned"])
        self.assertEqual(500, document["counts"]["total"])
        self.assertTrue(document["truncated"])
        self.assertLess(millis, LEDGER["performance_ceiling_ms"])

    def test_supervision_settings_and_usage_documents(self):
        approvals = [{
            "id": synthetic_id(2000 + index), "workspace_id": W1,
            "project_id": PROJECTS[index % len(PROJECTS)]["id"], "status": "pending",
            "requested_at": "2026-11-20T09:00:00Z", "due_at": None,
            "requested_action": f"Synthetic approval {index}",
        } for index in range(200)]
        blockers = [{
            "id": synthetic_id(3000 + index), "work_item_id": TASKS[index]["id"],
            "status": "open", "opened_at": "2026-11-20T09:00:00Z",
            "title": f"Synthetic blocker {index}",
        } for index in range(200)]
        rows = {"projects": PROJECTS, "tasks": TASKS, "approvals": approvals, "blockers": blockers}
        supervision_ms = best_ms(lambda: supervision_document(scope(), rows))

        catalog = {
            "environments": [{
                "code": f"env-{index}", "name": f"Synthetic environment {index}",
                "environment_type": "vps", "status": "active", "observed_at": None,
            } for index in range(100)],
            "platforms": [{
                "code": f"plat-{index}", "name": f"Synthetic platform {index}",
                "platform_type": "other", "status": "active",
            } for index in range(100)],
            "tools": [{"operation_class": "read"} for _ in range(50)],
            "mcp_servers": [{"status": "configured"} for _ in range(50)],
            "integrations": [{
                "scope_type": "workspace", "scope_id": W1, "status": "verified",
            } for _ in range(100)],
            "memberships": [{
                "role_code": "sponsor", "role_status": "active",
                "valid_from": "2026-11-01T00:00:00Z", "valid_until": None,
            }],
        }
        settings_ms = best_ms(lambda: catalog_document(scope(), catalog))

        usage_rows = [{
            "id": synthetic_id(4000 + index), "observed_at": "2026-11-26T10:00:00Z",
            "input_tokens": 10, "output_tokens": None, "cached_tokens": None,
            "reported_cost": None, "currency": None, "cost_basis": None,
            "provider_id": None, "model_catalog_id": None,
        } for index in range(200)]
        window = {"start": "2026-11-26T00:00:00Z", "end": "2026-11-26T12:00:00Z", "label": "day"}
        usage_ms = best_ms(lambda: usage_document(scope(), usage_rows, window=window))
        print(f"supervision 500 rows: {supervision_ms:.2f} ms; "
              f"settings 400 rows: {settings_ms:.2f} ms; usage 200 rows: {usage_ms:.2f} ms")

        supervision = supervision_document(scope(), rows)
        self.assertEqual(200, supervision["summary"]["project_count"])
        self.assertLessEqual(len(supervision["items"]), 50)
        document = catalog_document(scope(), catalog)
        self.assertEqual("unknown", document["health"]["status"])
        self.assertEqual(100, document["environments_total"])
        usage = usage_document(scope(), usage_rows, window=window)
        self.assertEqual("same_unit_window", usage["aggregate"]["basis"])
        self.assertEqual("input_tokens", usage["aggregate"]["unit"])
        self.assertEqual("unknown", usage["quota"]["status"])
        mixed = usage_document(scope(), [dict(usage_rows[0], output_tokens=5)], window=window)
        self.assertEqual("mixed_units_windows", mixed["aggregate"]["basis"])
        self.assertIsNone(mixed["aggregate"]["quantity"])
        for millis in (supervision_ms, settings_ms, usage_ms):
            self.assertLess(millis, LEDGER["performance_ceiling_ms"])

    def test_projection_is_deterministic(self):
        reader = ScopedReader(scope(), PROJECTS, TASKS)
        query = {"workspace_id": W1, "limit": 50, "cursor": None}
        first = json.dumps(reader.tasks_page(query), sort_keys=True)
        second = json.dumps(reader.tasks_page(query), sort_keys=True)
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
