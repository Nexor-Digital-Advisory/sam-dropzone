"""PV1-DATA-01 checks for the OMS capability inventory.

Offline only: these tests read repository files. They never open a database
connection, never execute SQL and never claim deployment.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
ADAPTER = ROOT / "apps" / "sam-oms-portal-adapter"
INVENTORY = ADAPTER / "inventory" / "oms-capabilities.v1.json"
SNAPSHOT_SQL = ADAPTER / "snapshot.sql"
SCHEMA = ROOT / "reference" / "oms" / "baseline_schema.sql"
MANIFEST = ROOT / "portal-baseline-manifest.json"

FUNCTION_RE = re.compile(
    r"^CREATE FUNCTION (oms(?:_private)?\.[a-z_]+)\((.*)\) RETURNS (.*)$", re.M
)
SECRET_PATTERNS = (
    r"postgres(?:ql)?://",
    r"password\s*=",
    r"PRIVATE KEY",
    r"\bghp_[A-Za-z0-9]{20,}",
    r"\bAKIA[0-9A-Z]{16}\b",
    r"\bBEGIN [A-Z ]*PRIVATE",
)


def parse_functions(sql: str) -> dict:
    """Return name -> parsed declaration for every CREATE FUNCTION in the dump."""
    parsed = {}
    for match in FUNCTION_RE.finditer(sql):
        name, args, returns = match.groups()
        header = []
        for line in sql[match.end():].split("\n")[1:]:
            if line.strip().startswith("AS"):
                break
            header.append(line.strip())
        header_text = " ".join(header)
        parsed[name] = {
            "args": args,
            "returns": returns,
            "security_definer": "SECURITY DEFINER" in header_text,
            "volatility": "STABLE" if "STABLE" in header_text else "VOLATILE",
            "line": sql.count("\n", 0, match.start()) + 1,
        }
    return parsed


class CapabilityInventoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.inventory = json.loads(INVENTORY.read_text(encoding="utf-8"))
        cls.sql = SCHEMA.read_text(encoding="utf-8")
        cls.snapshot = SNAPSHOT_SQL.read_text(encoding="utf-8")
        cls.manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        cls.functions = parse_functions(cls.sql)
        cls.api = {entry["name"]: entry for entry in cls.inventory["existing_api"]}
        cls.gaps = cls.inventory["gaps"]

    def test_inventory_is_pinned_to_the_published_baseline(self):
        pinned = {item["path"]: item["sha256"] for item in self.manifest["files"]}
        self.assertEqual(
            pinned["reference/oms/baseline_schema.sql"],
            self.inventory["baseline"]["schema_sha256"],
        )
        self.assertRegex(self.inventory["baseline"]["commit"], r"^[0-9a-f]{40}$")
        self.assertTrue(self.inventory["baseline"]["schema_only_reference"])
        self.assertFalse(self.inventory["baseline"]["contains_live_rows"])

    def test_every_declared_api_function_matches_the_schema_verbatim(self):
        for name, entry in self.api.items():
            with self.subTest(function=name):
                self.assertIn(name, self.functions)
                actual = self.functions[name]
                self.assertEqual(entry["args"], actual["args"])
                self.assertEqual(entry["returns"], actual["returns"])
                self.assertEqual(entry["security_definer"], actual["security_definer"])
                self.assertEqual(entry["volatility"], actual["volatility"])
                self.assertEqual(entry["source_line"], actual["line"])

    def test_no_security_definer_api_function_is_missing(self):
        declared = set(self.api)
        observed = {
            name for name, facts in self.functions.items() if facts["security_definer"]
        }
        self.assertEqual(8, len(observed))
        self.assertEqual(observed, declared)

    def test_function_inventory_is_complete_and_classified(self):
        documented = set(self.api) | {
            entry["name"] for entry in self.inventory["non_api_functions"]
        }
        self.assertEqual(set(self.functions), documented)
        counts = self.inventory["observed_counts"]
        self.assertEqual(counts["functions_total"], len(self.functions))
        self.assertEqual(counts["api_functions_security_definer"], len(self.api))
        self.assertEqual(
            counts["private_functions"],
            sum(1 for name in self.functions if name.startswith("oms_private.")),
        )

    def test_schema_scope_counts_are_accurate(self):
        counts = self.inventory["observed_counts"]
        self.assertEqual(
            counts["tables"], len(re.findall(r"^CREATE TABLE oms\.", self.sql, re.M))
        )
        self.assertEqual(
            counts["triggers"], len(re.findall(r"^CREATE TRIGGER ", self.sql, re.M))
        )
        self.assertEqual(
            counts["row_level_security_enabled_tables"],
            len(re.findall(r"ROW LEVEL SECURITY", self.sql)),
        )

    def test_gap_proposals_do_not_collide_with_existing_functions(self):
        for gap in self.gaps:
            proposed = gap["proposed_function"]
            if proposed is not None:
                with self.subTest(action=gap["action"]):
                    self.assertNotIn(proposed, self.functions)

    def test_v1_action_coverage_is_declared_exactly_once(self):
        mapped = [action for entry in self.api.values() for action in entry["portal_actions"]]
        self.assertTrue(all(entry["portal_actions"] for entry in self.api.values()))
        v1_gap_actions = [gap["action"] for gap in self.gaps if gap["v1_selected"]]
        declared = mapped + v1_gap_actions
        self.assertEqual(len(declared), len(set(declared)), "action declared twice")
        self.assertEqual(set(self.inventory["v1_selected_actions"]), set(declared))
        for gap in self.gaps:
            self.assertRegex(gap["owner_story"], r"^(PV1-DATA-\d{2}|out of v1 scope)$")
            self.assertTrue(gap["evidence"].strip())

    def test_read_filtering_is_not_advertised_as_authorization(self):
        model = self.inventory["authorization_model"]
        self.assertFalse(model["row_level_security"])
        self.assertFalse(model["read_filtering_is_rls"])
        self.assertRegex(self.snapshot, r"not RLS or multiuser authentication")
        self.assertNotRegex(self.sql, r"CREATE POLICY")

    def test_grants_stay_unknown_instead_of_guessed(self):
        model = self.inventory["authorization_model"]
        self.assertFalse(model["grants_observed"])
        self.assertTrue(model["grants_evidence"].strip())
        self.assertIsNone(
            re.search(r"^\s*(GRANT|REVOKE|CREATE ROLE)", self.sql, re.M)
        )

    def test_oms_008_is_not_labelled_deployed(self):
        oms = self.inventory["oms_008"]
        self.assertFalse(oms["deployed"])
        self.assertIn("proposal", oms["migration_status"])
        self.assertNotIn("deployed", oms["isolated_suite_result"].lower())

    def test_operator_snapshot_tables_are_real_and_declared(self):
        surface = self.inventory["read_surfaces"][0]
        for table in surface["tables"]:
            with self.subTest(table=table):
                bare = table.rsplit(".", 1)[-1]
                self.assertTrue(
                    "CREATE TABLE oms." + bare in self.sql, f"oms.{bare} missing from schema"
                )
                self.assertTrue(
                    "oms." + bare in self.snapshot, f"oms.{bare} not read by snapshot.sql"
                )
        self.assertTrue(surface["reports_truncation"])
        self.assertIn("trusted operator", surface["authorization_boundary"])

    def test_inventory_contains_no_secret_material(self):
        raw = INVENTORY.read_text(encoding="utf-8")
        for pattern in SECRET_PATTERNS:
            with self.subTest(pattern=pattern):
                self.assertIsNone(re.search(pattern, raw))

    def test_inventory_does_not_claim_execution(self):
        provenance = self.inventory["provenance"]
        self.assertFalse(provenance["database_connection_used"])
        self.assertFalse(provenance["sql_executed"])
        self.assertTrue(self.inventory["not_observed"])


if __name__ == "__main__":
    unittest.main()
