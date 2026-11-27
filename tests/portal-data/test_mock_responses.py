"""Check the shared portal.v1 mock-response bundle consumed by SVC mocks.

The bundle points at generated response fixtures and pins their bytes. No
database, HTTP transport or session is touched; passing proves structure and
truthful synthetic provenance, not live authorization.
"""

import hashlib
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sys.path.insert(0, str(CONTRACT_DIR))
from validate_contract import load_contract, load_json, resolve_def, validate_fixture  # noqa: E402

CONTRACT = load_contract()
BUNDLE = load_json(CONTRACT_DIR / "mock-responses.v1.json")
SYNTHETIC_DIR = CONTRACT_DIR / "fixtures" / "synthetic"
EXPECTED = {
    "projects": "projectsResponse",
    "tasks": "tasksResponse",
    "settings": "settingsResponse",
    "supervision": "supervisionResponse",
    "usage": "usageResponse",
}


def verify_entry(test, name, entry, resource, def_name):
    path = CONTRACT_DIR / entry["path"]
    data = path.read_bytes()
    test.assertEqual(len(data), entry["bytes"])
    test.assertEqual(hashlib.sha256(data).hexdigest(), entry["sha256"])

    wrapper = load_json(path)
    test.assertEqual(resource, wrapper["fixture"]["resource"])
    test.assertEqual(resource, wrapper["document"]["resource"])
    test.assertEqual(def_name, resolve_def(wrapper["fixture"], CONTRACT))
    test.assertEqual(BUNDLE["provenance"], wrapper["document"]["provenance"])
    test.assertEqual([], validate_fixture(path, CONTRACT)[1])
    return wrapper["document"]


class MockResponseBundleTests(unittest.TestCase):
    def test_bundle_names_one_synthetic_response_per_read_resource(self):
        self.assertEqual("portal_v1_mock_responses", BUNDLE["kind"])
        self.assertEqual("1.0", BUNDLE["bundle_version"])
        self.assertEqual("portal.v1", BUNDLE["contract_version"])
        self.assertEqual(set(EXPECTED), set(BUNDLE["resources"]))
        self.assertEqual(EXPECTED, {name: entry["def"] for name, entry in BUNDLE["resources"].items()})

        provenance = BUNDLE["provenance"]
        self.assertEqual("synthetic:fixture", provenance["source"])
        self.assertEqual("synthetic", provenance["mode"])
        self.assertEqual("none", provenance["authorization"])
        self.assertIsNone(provenance["observed_at"])
        self.assertIs(True, provenance["read_only"])

    def test_bundle_covers_every_committed_synthetic_response(self):
        committed = {
            path.relative_to(CONTRACT_DIR).as_posix()
            for path in SYNTHETIC_DIR.glob("*.response.json")
        }
        listed = {entry["path"] for entry in BUNDLE["resources"].values()}
        listed |= {entry["path"] for entry in BUNDLE.get("variants", {}).values()}
        self.assertEqual(committed, listed)

    def test_every_entry_matches_the_fixture_bytes_and_contract(self):
        for resource, entry in BUNDLE["resources"].items():
            with self.subTest(resource=resource):
                verify_entry(self, resource, entry, resource, entry["def"])

    def test_the_unavailable_total_variant_is_a_truthful_d4_representation(self):
        variants = BUNDLE.get("variants") or {}
        self.assertEqual({"projects-unavailable-total"}, set(variants))
        entry = variants["projects-unavailable-total"]
        self.assertEqual("projects", entry["resource"])

        document = verify_entry(self, "projects-unavailable-total", entry, "projects", "projectsResponse")
        self.assertEqual({"total": None, "basis": "unavailable"}, document["counts"])
        self.assertEqual(len(document["items"]), document["pagination"]["returned"])
        self.assertIs(False, document["pagination"]["has_more"])
        self.assertIs(False, document["truncated"])

    def test_bundle_never_points_at_a_real_source_fixture(self):
        entries = list(BUNDLE["resources"].values()) + list((BUNDLE.get("variants") or {}).values())
        for entry in entries:
            with self.subTest(path=entry["path"]):
                self.assertIn("/synthetic/", entry["path"])
                provenance = load_json(CONTRACT_DIR / entry["path"])["document"]["provenance"]
                self.assertEqual("synthetic:fixture", provenance["source"])
                self.assertNotIn("postgresql:oms", str(provenance))


if __name__ == "__main__":
    unittest.main()
