"""Isolated tests for the nonsecret Settings catalog and its contract shape.

Row content is synthetic. No PostgreSQL, HTTP client or runtime probe is used;
passing here proves the projection allowlist, scope and honest unknowns.
"""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
ADAPTER = ROOT / "apps" / "sam-oms-portal-adapter"
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sys.path.insert(0, str(ADAPTER))
sys.path.insert(0, str(CONTRACT_DIR))
from scoped_reads import Membership, ReadScope, ScopeError  # noqa: E402
from settings_catalog import (  # noqa: E402
    ALLOWED_FIELDS, BOUNDARY, CATALOG_SCOPE, CatalogError, HEALTH, catalog_document, theme_preference,
)
from validate_contract import load_contract, validate  # noqa: E402

CONTRACT = load_contract()
DDL = (ROOT / "reference" / "oms" / "baseline_schema.sql").read_text(encoding="utf-8")

AS_OF = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
W1 = "90000000-0000-4000-8000-000000000010"
W2 = "90000000-0000-4000-8000-000000000011"
HUMAN = "90000000-0000-4000-8000-000000000020"
SECRET_KEYS = {
    "secret", "secret_ref", "secret_reference", "secret_ref_id", "password", "token",
    "api_key", "private_key", "dsn", "connection_string", "endpoint_url", "documentation_url",
    "architecture", "resource_limits", "allowed_resources", "attributes", "transport",
}

ROWS = {
    "environments": [
        {"code": "prod-vps", "name": "Fictional production VPS", "environment_type": "vps",
         "status": "active", "observed_at": "2026-11-26T08:00:00Z",
         "endpoint_url": "postgres://synthetic", "resource_limits": {"cpu": 2}},
        {"code": "dev-local", "name": "Fictional local environment", "environment_type": "local",
         "status": "planned", "observed_at": None,
         "architecture": {"note": "synthetic"}, "secret_reference": "synthetic-forbidden"},
    ],
    "platforms": [
        {"code": "router-a", "name": "Fictional model router", "platform_type": "model_router",
         "status": "active", "documentation_url": "https://example.invalid/docs"},
        {"code": "runtime-b", "name": "Fictional agent runtime", "platform_type": "agent_runtime",
         "status": "planned", "vendor": "Fictional vendor"},
    ],
    "tools": [
        {"operation_class": "read", "description": "synthetic"},
        {"operation_class": "read"},
        {"operation_class": "write", "endpoint_url": "https://example.invalid"},
    ],
    "mcp_servers": [
        {"status": "proposed", "endpoint_url": "https://example.invalid/mcp"},
        {"status": "verified", "transport": "stdio"},
    ],
    "integrations": [
        {"scope_type": "workspace", "scope_id": W1, "status": "proposed",
         "secret_reference": "synthetic-forbidden"},
        {"scope_type": "workspace", "scope_id": W2, "status": "verified"},
        {"scope_type": "environment", "scope_id": W1, "status": "authorized"},
    ],
    "memberships": [
        {"role_code": "sponsor", "role_status": "active",
         "valid_from": "2026-01-01T00:00:00Z", "valid_until": None},
        {"role_code": "reviewer", "role_status": "active",
         "valid_from": "2025-01-01T00:00:00Z", "valid_until": "2026-01-01T00:00:00Z"},
        {"role_code": "admin", "role_status": "retired",
         "valid_from": "2026-01-01T00:00:00Z", "valid_until": None},
        {"role_code": "sponsor", "role_status": "active",
         "valid_from": "2027-01-01T00:00:00Z", "valid_until": None},
    ],
}


def scope(*, selected=W1, workspace=W1, end=None):
    membership = Membership(
        principal_id=HUMAN, workspace_id=workspace, role_code="sponsor",
        valid_from=AS_OF - timedelta(days=30), valid_until=end,
    )
    return ReadScope(human_id=HUMAN, workspace_id=selected, role_codes=("sponsor",),
                     memberships=(membership,), as_of=AS_OF)


def ddl_columns(table):
    definition = re.search(r"CREATE TABLE oms\." + re.escape(table) + r" \((.*?)\n\);", DDL, re.S)
    return {line.strip().split()[0] for line in definition.group(1).splitlines()
            if line.strip() and not line.strip().startswith("CONSTRAINT")}


def ddl_check_values(constraint):
    match = re.search(r"CONSTRAINT " + re.escape(constraint) + r" CHECK \(\([a-z_]+ = ANY \(ARRAY\[(.*?)\]\)\)\)", DDL)
    return re.findall(r"'([a-z_]+)'::text", match.group(1))


class SettingsCatalogTests(unittest.TestCase):
    def document(self, rows=None, **kwargs):
        return catalog_document(scope(), ROWS if rows is None else rows, **kwargs)

    def test_document_matches_the_contract(self):
        self.assertEqual([], validate(self.document(), "settingsResponse", CONTRACT))

    def test_catalog_scope_and_unknown_health_are_explicit(self):
        document = self.document()
        self.assertEqual(CATALOG_SCOPE, document["catalog_scope"])
        self.assertEqual({"status": "unknown", "basis": "declared catalog status only; no runtime probe"},
                         document["health"])
        self.assertEqual("unknown", HEALTH["status"])

    def test_environment_and_platform_fields_are_allowlisted(self):
        document = self.document()
        self.assertEqual(set(ALLOWED_FIELDS["environments"]), set(document["environments"][0]))
        self.assertEqual(set(ALLOWED_FIELDS["platforms"]), set(document["platforms"][0]))
        dumped = json.dumps(document)
        for forbidden in ("secret_reference", "endpoint_url", "documentation_url",
                          "resource_limits", "architecture", "transport", "vendor"):
            self.assertNotIn(forbidden, dumped)

    def test_no_secret_key_survives_anywhere(self):
        stack = [self.document()]
        while stack:
            node = stack.pop()
            if type(node) is dict:
                for key, value in node.items():
                    self.assertNotIn(key, SECRET_KEYS)
                    stack.append(value)
            elif type(node) is list:
                stack.extend(node)

    def test_counts_reconcile_with_catalog_rows(self):
        document = self.document()
        self.assertEqual(2, document["environments_total"])
        self.assertEqual(2, document["platforms_total"])
        self.assertEqual(3, document["tools"]["count"])
        self.assertEqual(2, document["tools"]["by_operation_class"]["read"])
        self.assertEqual(1, document["tools"]["by_operation_class"]["write"])
        self.assertEqual(3, sum(document["tools"]["by_operation_class"].values()))
        self.assertEqual(2, document["mcp_servers"]["count"])
        self.assertEqual(1, document["mcp_servers"]["by_status"]["verified"])
        self.assertEqual(2, sum(document["mcp_servers"]["by_status"].values()))

    def test_integrations_count_only_the_authorized_workspace(self):
        document = self.document()["integrations"]
        self.assertEqual(1, document["count"])
        self.assertEqual(1, document["by_status"]["proposed"])
        self.assertEqual(2, document["other_scope_count"])
        self.assertEqual("catalog_rows", document["basis"])

    def test_permissions_count_only_live_active_memberships(self):
        permissions = self.document()["permissions"]
        self.assertEqual({"role_code_count": 1, "membership_count": 1, "basis": "scoped_rows"}, permissions)

    def test_missing_inventory_is_unknown_not_zero(self):
        document = self.document(available=False)
        self.assertEqual([], validate(document, "settingsResponse", CONTRACT))
        self.assertIsNone(document["environments_total"])
        self.assertIsNone(document["platforms_total"])
        self.assertEqual([], document["environments"])
        self.assertEqual([], document["platforms"])
        for section in ("tools", "mcp_servers", "integrations"):
            self.assertIsNone(document[section]["count"], section)
            self.assertEqual("unavailable", document[section]["basis"], section)
            for value in document[section]["by_status" if section != "tools" else "by_operation_class"].values():
                self.assertIsNone(value, section)
        self.assertIsNone(document["integrations"]["other_scope_count"])
        self.assertEqual({"role_code_count": None, "membership_count": None, "basis": "unavailable"},
                         document["permissions"])

    def test_environment_and_platform_lists_are_bounded_and_counted(self):
        rows = dict(ROWS)
        rows["environments"] = [
            {"code": f"env-{index:03d}", "name": "Fictional environment",
             "environment_type": "local", "status": "planned", "observed_at": None}
            for index in range(101)
        ]
        document = self.document(rows)
        self.assertEqual(101, document["environments_total"])
        self.assertEqual(100, len(document["environments"]))
        self.assertTrue(document["environments_truncated"])
        self.assertEqual([], validate(document, "settingsResponse", CONTRACT))

    def test_unknown_catalog_values_are_refused_not_silently_dropped(self):
        cases = []
        rows = json.loads(json.dumps(ROWS))
        rows["environments"][0]["status"] = "healthy"
        cases.append(rows)
        rows = json.loads(json.dumps(ROWS))
        rows["platforms"][0]["platform_type"] = "mainframe"
        cases.append(rows)
        rows = json.loads(json.dumps(ROWS))
        rows["tools"][0]["operation_class"] = "execute"
        cases.append(rows)
        rows = json.loads(json.dumps(ROWS))
        rows["integrations"][0]["scope_type"] = "tenant"
        cases.append(rows)
        rows = json.loads(json.dumps(ROWS))
        rows["memberships"][0]["role_code"] = None
        cases.append(rows)
        for index, candidate in enumerate(cases):
            with self.subTest(index=index):
                with self.assertRaises(CatalogError) as raised:
                    self.document(candidate)
                self.assertEqual("invalid_catalog_row", raised.exception.code)

    def test_untrusted_scope_is_refused(self):
        with self.assertRaises(ScopeError) as raised:
            catalog_document(scope(selected=W2, workspace=W1), ROWS)
        self.assertEqual("out_of_scope", raised.exception.code)

    def test_expired_membership_is_refused(self):
        with self.assertRaises(ScopeError):
            catalog_document(scope(end=AS_OF - timedelta(seconds=1)), ROWS)

    def test_mode_is_validated_and_reflected(self):
        with self.assertRaises(ValueError):
            self.document(mode="mock")
        self.assertEqual("live", self.document(mode="live")["provenance"]["mode"])

    def test_closed_schema_rejects_an_extra_field(self):
        document = self.document()
        document["platforms"][0]["documentation_url"] = "https://example.invalid"
        self.assertTrue(validate(document, "settingsResponse", CONTRACT))

    def test_module_performs_no_io(self):
        source = (ADAPTER / "settings_catalog.py").read_text(encoding="utf-8")
        for forbidden in ("psycopg", "sqlalchemy", "requests", "urllib", "socket", "http.client", "subprocess"):
            self.assertNotIn(forbidden, source)

    def test_boundary_statement_is_explicit(self):
        self.assertIn("nonsecret", BOUNDARY)
        self.assertIn("no runtime probe", BOUNDARY)


class ThemePreferenceTests(unittest.TestCase):
    def test_theme_only_payload_is_accepted(self):
        for theme in ("light", "dark", "system"):
            self.assertEqual({"theme": theme}, theme_preference({"theme": theme}))

    def test_theme_cannot_carry_infrastructure_fields(self):
        for payload in (
            {"theme": "dark", "environment_status": "active"},
            {"theme": "dark", "secret_reference": "synthetic"},
            {"theme": "dark", "actor_id": HUMAN},
        ):
            with self.subTest(payload=payload):
                with self.assertRaises(CatalogError) as raised:
                    theme_preference(payload)
                self.assertEqual("forbidden_settings_field", raised.exception.code)

    def test_unknown_or_invalid_preferences_are_refused(self):
        with self.assertRaises(CatalogError) as unknown:
            theme_preference({"theme": "dark", "density": "compact"})
        self.assertEqual("unknown_field", unknown.exception.code)
        with self.assertRaises(CatalogError) as invalid:
            theme_preference({"theme": "midnight"})
        self.assertEqual("invalid_request", invalid.exception.code)
        with self.assertRaises(CatalogError):
            theme_preference(["dark"])

    def test_preference_does_not_mutate_the_catalog(self):
        before = catalog_document(scope(), ROWS)
        theme_preference({"theme": "dark"})
        after = catalog_document(scope(), ROWS)
        self.assertEqual(before, after)


class CatalogContractTests(unittest.TestCase):
    def test_platform_enums_match_the_reference(self):
        self.assertEqual(ddl_check_values("platform_platform_type_check"),
                         CONTRACT["x-sam"]["mappings"]["platform_type"]["values"])
        self.assertEqual(ddl_check_values("platform_status_check"),
                         CONTRACT["x-sam"]["mappings"]["platform_status"]["values"])
        platform = CONTRACT["$defs"]["settingsPlatform"]["properties"]
        self.assertEqual(CONTRACT["x-sam"]["mappings"]["platform_type"]["values"], platform["platform_type"]["enum"])
        self.assertEqual(CONTRACT["x-sam"]["mappings"]["platform_status"]["values"], platform["status"]["enum"])

    def test_platform_fields_exist_in_the_reference(self):
        provenance = CONTRACT["x-sam"]["field_provenance"]["settings_platform"]
        self.assertEqual(set(CONTRACT["$defs"]["settingsPlatform"]["properties"]), set(provenance))
        for field, source in provenance.items():
            with self.subTest(field=field):
                table, column = source.split(".", 1)
                self.assertIn(column, ddl_columns(table))

    def test_catalog_response_is_closed_and_fully_required(self):
        definition = CONTRACT["$defs"]["settingsResponse"]
        self.assertIs(definition["additionalProperties"], False)
        self.assertEqual(set(definition["properties"]), set(definition["required"]))
        self.assertEqual("installation_catalog", definition["properties"]["catalog_scope"]["const"])
        self.assertEqual("unknown", definition["properties"]["health"]["properties"]["status"]["const"])

    def test_counts_can_be_unknown_and_carry_a_basis(self):
        for name in ("toolCounts", "mcpCounts", "integrationCounts"):
            definition = CONTRACT["$defs"][name]
            with self.subTest(counts=name):
                self.assertIn("basis", definition["required"])
                self.assertIn("null", definition["properties"]["count"]["type"])
                self.assertEqual(["catalog_rows", "unavailable"], definition["properties"]["basis"]["enum"])

    def test_additions_are_declared_pending_consumer_review(self):
        required = CONTRACT["x-sam"]["pre_release_changes_pending_review"]["required_field_additions"]
        self.assertTrue(any("settingsResponse" in item for item in required))


if __name__ == "__main__":
    unittest.main()
