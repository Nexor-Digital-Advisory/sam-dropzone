"""DATA-FIX-01: truthful synthetic provenance for SVC mock responses.

The contract describes real reads as ``postgresql:oms``. A generated response
must not copy that value, because no observation happened. These checks exercise
the synthetic branch and the contradictions the validator rejects.

No database, HTTP transport or session is touched; every identifier is synthetic.
"""

import copy
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sys.path.insert(0, str(CONTRACT_DIR))
from validate_contract import load_contract, load_json, validate, validate_fixture  # noqa: E402

CONTRACT = load_contract()
SYNTHETIC_DIR = CONTRACT_DIR / "fixtures" / "synthetic"
INVALID_DIR = CONTRACT_DIR / "fixtures" / "invalid"
VALID_DIR = CONTRACT_DIR / "fixtures" / "valid"
RESOURCES = ("projects", "tasks", "settings", "supervision", "usage")


def synthetic(resource):
    return load_json(SYNTHETIC_DIR / f"{resource}.response.json")


def document(resource):
    return copy.deepcopy(synthetic(resource)["document"])


class SyntheticProvenanceTests(unittest.TestCase):
    def assert_rejected(self, value, expected, def_name="tasksResponse"):
        errors = validate(value, def_name, CONTRACT)
        self.assertTrue(any(expected in error for error in errors), errors)

    def test_synthetic_responses_validate_and_do_not_claim_an_observation(self):
        for resource in RESOURCES:
            with self.subTest(resource=resource):
                _, errors = validate_fixture(SYNTHETIC_DIR / f"{resource}.response.json", CONTRACT)
                self.assertEqual([], errors)
                provenance = synthetic(resource)["document"]["provenance"]
                self.assertEqual("synthetic:fixture", provenance["source"])
                self.assertEqual("synthetic", provenance["mode"])
                self.assertEqual("none", provenance["authorization"])
                self.assertIsNone(provenance["observed_at"])
                self.assertIs(True, provenance["read_only"])
                self.assertEqual("portal.v1", provenance["contract_version"])

    def test_synthetic_rows_are_a_drop_in_copy_of_the_pinned_sample(self):
        for resource in RESOURCES:
            with self.subTest(resource=resource):
                pinned = load_json(VALID_DIR / f"{resource}.response.json")["document"]
                generated = synthetic(resource)["document"]
                pinned_provenance = pinned.pop("provenance")
                generated_provenance = generated.pop("provenance")
                self.assertEqual(pinned, generated)
                self.assertNotEqual(pinned_provenance, generated_provenance)
                self.assertEqual("postgresql:oms", pinned_provenance["source"])
                self.assertEqual("synthetic:fixture", generated_provenance["source"])

    def test_contract_documents_the_synthetic_representation(self):
        declared = CONTRACT["x-sam"]["mock_provenance"]
        self.assertEqual(["postgresql:oms", "synthetic:fixture"], declared["source_values"])
        self.assertEqual(["snapshot", "live", "synthetic"], declared["mode_values"])
        self.assertEqual(
            ["server_authorized_scope", "trusted_operator_projection", "none"],
            declared["authorization_values"],
        )
        for relative in declared["fixtures"]:
            self.assertTrue((ROOT / relative).exists(), relative)
        self.assertIn("f1bc37e", declared["compatibility"])

    def test_synthetic_source_cannot_keep_a_snapshot_mode(self):
        value = document("tasks")
        value["provenance"]["mode"] = "snapshot"
        self.assert_rejected(value, "document.provenance.mode: unexpected constant")

    def test_synthetic_source_cannot_claim_an_observation_time(self):
        value = document("tasks")
        value["provenance"]["observed_at"] = "2026-11-26T08:59:00Z"
        self.assert_rejected(value, "document.provenance.observed_at: unexpected constant")

    def test_synthetic_source_cannot_claim_operator_authorization(self):
        value = document("tasks")
        value["provenance"]["authorization"] = "trusted_operator_projection"
        self.assert_rejected(value, "document.provenance.authorization: unexpected constant")

    def test_each_synthetic_response_has_a_rejected_contradiction_fixture(self):
        cases = {
            "settings": (
                "settings-synthetic-with-observed-at.response.json",
                "document.provenance.observed_at: unexpected constant",
            ),
            "supervision": (
                "supervision-synthetic-as-snapshot.response.json",
                "document.provenance.mode: unexpected constant",
            ),
            "usage": (
                "usage-synthetic-with-operator-authorization.response.json",
                "document.provenance.authorization: unexpected constant",
            ),
        }
        for resource, (name, expected) in cases.items():
            with self.subTest(resource=resource):
                _, errors = validate_fixture(INVALID_DIR / name, CONTRACT)
                self.assertTrue(errors, "expected a rejection")
                self.assertTrue(any(expected in error for error in errors), errors)

    def test_unavailable_total_is_representable_and_cannot_carry_a_count(self):
        declared = CONTRACT["x-sam"]["mock_provenance"]
        self.assertIn("counts.total=null", declared["counts_rule"])
        for relative in declared["counts_fixtures"]:
            self.assertTrue((ROOT / relative).exists(), relative)

        path = SYNTHETIC_DIR / "projects-unavailable-total.response.json"
        _, errors = validate_fixture(path, CONTRACT)
        self.assertEqual([], errors)
        generated = load_json(path)["document"]
        self.assertEqual({"total": None, "basis": "unavailable"}, generated["counts"])

        _, errors = validate_fixture(
            INVALID_DIR / "projects-unavailable-total-with-count.response.json", CONTRACT,
        )
        self.assertTrue(any("document.counts.total: unexpected constant" in error for error in errors), errors)

        value = document("projects")
        value["counts"] = {"total": None, "basis": "scoped_rows"}
        self.assert_rejected(value, "document.counts.basis: unexpected constant", "projectsResponse")

    def test_real_source_cannot_be_declared_synthetic_or_undated(self):
        value = document("tasks")
        value["provenance"] = {
            "source": "postgresql:oms",
            "contract_version": "portal.v1",
            "mode": "synthetic",
            "authorization": "server_authorized_scope",
            "scope": value["provenance"]["scope"],
            "observed_at": None,
            "read_only": True,
        }
        errors = validate(value, "tasksResponse", CONTRACT)
        self.assertTrue(any("document.provenance.source: unexpected constant" in error for error in errors), errors)
        self.assertTrue(any("document.provenance.observed_at: invalid type" in error for error in errors), errors)

    def test_unknown_provenance_values_are_rejected(self):
        for source in ("postgres:oms", "fixture", "synthetic"):
            with self.subTest(source=source):
                value = document("projects")
                value["provenance"]["source"] = source
                self.assert_rejected(value, "document.provenance.source: unsupported value", "projectsResponse")


if __name__ == "__main__":
    unittest.main()
