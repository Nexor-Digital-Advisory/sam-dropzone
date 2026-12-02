"""Offline authority, mapping and fixture checks for the portal v1 contract.

No PostgreSQL, HTTP transport or external service is contacted. Every fixture is
synthetic; passing here proves structure, not live authorization or data.
"""

import copy
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sys.path.insert(0, str(CONTRACT_DIR))
from validate_contract import load_contract, load_json, resolve_def, validate, validate_fixture  # noqa: E402

CONTRACT = load_contract()
DEFS = CONTRACT["$defs"]
META = CONTRACT["x-sam"]
DDL = (ROOT / "reference" / "oms" / "baseline_schema.sql").read_text(encoding="utf-8")
SNAPSHOT_SQL = (ROOT / "apps" / "sam-oms-portal-adapter" / "snapshot.sql").read_text(encoding="utf-8")
SNAPSHOT_SCHEMA = json.loads(
    (ROOT / "apps" / "sam-oms-portal-adapter" / "snapshot.schema.json").read_text(encoding="utf-8")
)
EXPECTATIONS = load_json(CONTRACT_DIR / "fixtures" / "expectations.v1.json")

UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SYNTHETIC_PREFIX = "90000000-"
ENGLISH_LABEL = re.compile(r"[A-Za-z0-9 ,.()/&'-]+")
ACTOR_FIELDS = {
    "actor_id", "assigned_by", "requested_by", "approved_by", "authority_ref",
    "session_user", "db_login", "role", "capacity", "human_id",
}

# Contract mapping key -> (table, check constraint) in the schema-only reference.
STATUS_CONSTRAINTS = {
    "project_status": ("project", "project_status_check"),
    "task_status": ("work_item", "work_item_status_check"),
    "priority": ("work_item", "work_item_priority_check"),
    "work_type": ("work_item", "work_item_work_type_check"),
    "assignment_status": ("assignment", "assignment_assignment_status_check"),
    "environment_type": ("environment", "environment_environment_type_check"),
    "environment_status": ("environment", "environment_status_check"),
    "mcp_status": ("mcp_server", "mcp_server_status_check"),
    "integration_status": ("integration_binding", "integration_binding_status_check"),
    "integration_scope_type": ("integration_binding", "integration_binding_scope_type_check"),
    "tool_operation_class": ("tool_definition", "tool_definition_operation_class_check"),
}


def ddl_columns(table):
    definition = re.search(r"CREATE TABLE oms\." + re.escape(table) + r" \((.*?)\n\);", DDL, re.S)
    assert definition is not None, f"oms.{table} not found in reference"
    columns = set()
    for line in definition.group(1).splitlines():
        line = line.strip()
        if not line or line.startswith("CONSTRAINT"):
            continue
        columns.add(line.split()[0])
    return columns


def ddl_check_values(constraint):
    pattern = (
        r"CONSTRAINT " + re.escape(constraint) + r" CHECK \(\([a-z_]+ = ANY \(ARRAY\[(.*?)\]\)\)\)"
    )
    match = re.search(pattern, DDL)
    assert match is not None, f"{constraint} not found in reference"
    return re.findall(r"'([a-z_]+)'::text", match.group(1))


def object_defs(node, name=None):
    """Yield (definition name, node) for every named $defs entry."""
    for key, value in (node or {}).items():
        yield key, value


def iter_properties(rule, path="document"):
    """Yield (path, property name) for every declared property below a rule."""
    if type(rule) is dict:
        for name in (rule.get("properties") or {}):
            yield path, name
        for key, child in rule.items():
            if key in ("properties", "items"):
                yield from iter_properties(child, f"{path}.{key}")
    elif type(rule) is list:
        for child in rule:
            yield from iter_properties(child, path)


def valid_tasks_document():
    wrapper = load_json(CONTRACT_DIR / "fixtures" / "valid" / "tasks.response.json")
    return copy.deepcopy(wrapper["document"])


class ContractIdentityTests(unittest.TestCase):
    def test_contract_has_one_identifier_and_version(self):
        self.assertEqual("urn:sam:portal:contract:1", CONTRACT["$id"])
        self.assertEqual("portal.v1", META["contract_version"])
        self.assertIn("READY FOR REVIEW", META["status"])
        self.assertIn("only authority", META["authority"])
        self.assertEqual(
            "b1d593441bab3e30b5b8197bee5268fb51a0ae042c3a7ffe43d23adcabacddec",
            META["source_reference"]["sha256"],
        )

    def test_every_consumer_declares_the_same_version(self):
        names = {consumer["name"] for consumer in META["consumers"]}
        self.assertEqual({"portal-ui", "portal-adapter", "portal-service"}, names)
        for consumer in META["consumers"]:
            self.assertEqual("portal.v1", consumer["required_version"])

    def test_responses_are_closed_and_declare_nullable_fields_explicitly(self):
        for name, definition in object_defs(DEFS):
            if definition.get("type") != "object":
                continue
            self.assertIs(definition.get("additionalProperties"), False, name)
            if name not in ("projectUpdate", "taskUpdate"):
                self.assertEqual(set(definition["properties"]), set(definition["required"]), name)
            else:
                self.assertTrue(set(definition["required"]) <= set(definition["properties"]), name)
                self.assertEqual(3, definition["minProperties"], name)
                self.assertLess(len(definition["required"]), len(definition["properties"]), name)
            for path, prop in iter_properties(definition, name):
                rule = definition["properties"][prop]
                if "type" not in rule or not isinstance(rule["type"], list):
                    continue
                self.assertIn("null", rule["type"], f"{path}.{prop}")

    def test_no_secret_or_payload_property_is_declared(self):
        forbidden = set(META["forbidden_property_names"])
        for name, definition in object_defs(DEFS):
            for path, prop in iter_properties(definition, name):
                self.assertNotIn(prop, forbidden, path)

    def test_requests_cannot_supply_identity_or_authority(self):
        for name in ("projectCreate", "projectUpdate", "taskCreate", "taskUpdate", "taskAssign"):
            props = set(DEFS[name]["properties"])
            self.assertEqual(set(), props & ACTOR_FIELDS, name)
            for field in ACTOR_FIELDS:
                self.assertIn(field, META["server_derived_fields"])
            self.assertIs(DEFS[name]["additionalProperties"], False, name)

    def test_task_payload_and_evidence_are_excluded_with_a_reason(self):
        self.assertNotIn("description", DEFS["task"]["properties"])
        excluded = {item["field"]: item["reason"] for item in META["excluded_fields"]}
        self.assertIn("description", excluded)
        self.assertIn("PV1-DATA-03", excluded["description"])
        for reason in excluded.values():
            self.assertTrue(reason.strip())


class DdlMappingTests(unittest.TestCase):
    def test_every_enum_equals_the_reference_check_constraint(self):
        for key, (table, constraint) in STATUS_CONSTRAINTS.items():
            with self.subTest(mapping=key):
                self.assertEqual(ddl_check_values(constraint), META["mappings"][key]["values"])

    def test_contract_enums_match_the_documented_mapping(self):
        pairs = [
            ("project", "status", "project_status"),
            ("task", "status", "task_status"),
            ("project", "priority", "priority"),
            ("task", "priority", "priority"),
            ("task", "work_type", "work_type"),
            ("assignment", "assignment_status", "assignment_status"),
            ("settingsEnvironment", "environment_type", "environment_type"),
            ("settingsEnvironment", "status", "environment_status"),
        ]
        for definition, prop, mapping in pairs:
            with self.subTest(field=f"{definition}.{prop}"):
                self.assertEqual(META["mappings"][mapping]["values"], DEFS[definition]["properties"][prop]["enum"])

    def test_settings_count_keys_cover_each_enum(self):
        classes = set(META["mappings"]["tool_operation_class"]["values"])
        self.assertEqual(classes, set(DEFS["toolCounts"]["properties"]["by_operation_class"]["properties"]))
        self.assertEqual(
            set(META["mappings"]["mcp_status"]["values"]),
            set(DEFS["mcpCounts"]["properties"]["by_status"]["properties"]),
        )
        self.assertEqual(
            set(META["mappings"]["integration_status"]["values"]),
            set(DEFS["integrationCounts"]["properties"]["by_status"]["properties"]),
        )

    def test_priority_ranking_covers_every_value(self):
        rank = META["mappings"]["priority"]["rank"]
        self.assertEqual(set(META["mappings"]["priority"]["values"]), set(rank))
        self.assertEqual(list(range(len(rank))), sorted(rank.values()))

    def test_task_tabs_cover_every_status_and_keep_blocked_discoverable(self):
        tabs = META["mappings"]["task_status"]["tabs"]
        self.assertEqual(set(META["mappings"]["task_status"]["values"]), set(tabs))
        allowed = {"backlog", "in_progress", "in_review", "completed", None}
        for status, entry in tabs.items():
            self.assertIn(entry["tab"], allowed, status)
            self.assertIs(entry["discoverable"], bool(entry["discoverable"]), status)
            if entry["tab"] is None:
                self.assertTrue(entry.get("discoverable_by") or not entry["discoverable"], status)
        self.assertIsNone(tabs["blocked"]["tab"])
        self.assertTrue(tabs["blocked"]["discoverable"])
        self.assertEqual("blocked_filter", tabs["blocked"]["discoverable_by"])
        self.assertFalse(tabs["archived"]["discoverable"])

    def test_labels_are_english_and_complete(self):
        for key, mapping in META["mappings"].items():
            with self.subTest(mapping=key):
                self.assertEqual(set(mapping["values"]), set(mapping["labels"]))
                for label in mapping["labels"].values():
                    self.assertRegex(label, ENGLISH_LABEL)

    def test_every_projected_field_has_reference_provenance(self):
        entities = {
            "project": "project",
            "task": "task",
            "assignment": "assignment",
            "attentionItem": "attention_item",
            "settingsEnvironment": "settings_environment",
            "settingsPlatform": "settings_platform",
            "toolCounts": "settings_tool",
            "mcpCounts": "settings_mcp_server",
            "integrationCounts": "settings_integration",
            "permissionCounts": "settings_permissions",
            "usageObservation": "usage_observation",
            "usageAggregate": "usage_aggregate",
        }
        provenance = META["field_provenance"]
        for definition, key in entities.items():
            with self.subTest(entity=definition):
                self.assertEqual(set(provenance[key]), set(DEFS[definition]["properties"]))
        for entity, fields in provenance.items():
            for field, source in fields.items():
                with self.subTest(field=f"{entity}.{field}"):
                    if source == "server_derived":
                        continue
                    table, column = source.split(".", 1)
                    self.assertIn(column, ddl_columns(table))

    def test_display_labels_are_derived_not_stored(self):
        self.assertEqual("server_derived", META["field_provenance"]["project"]["owner_label"])
        self.assertEqual("server_derived", META["field_provenance"]["task"]["owner_label"])
        self.assertEqual("server_derived", META["field_provenance"]["settings_permissions"]["role_code_count"])


class OperationAndPaginationTests(unittest.TestCase):
    def test_write_operations_are_explicitly_proposed(self):
        operations = {item["id"]: item for item in META["operations"]}
        self.assertEqual(
            {"projects.list", "tasks.list", "supervision.overview", "settings.catalog",
             "project.create", "project.update", "task.create", "task.update", "task.assign",
             "task.criteria.publish"},
            set(operations),
        )
        for operation in META["operations"]:
            self.assertIn(operation["availability"], {"snapshot_available", "proposed"})
            if operation["kind"] == "write":
                self.assertEqual("proposed", operation["availability"], operation["id"])
            if operation["availability"] == "proposed":
                self.assertRegex(operation["blocked_by"] or "", r"^PV1-DATA-0[3-8]$")
            else:
                self.assertTrue(operation["backed_by"])
        for operation_id in ("projects.list", "tasks.list", "supervision.overview"):
            self.assertEqual("snapshot_available", operations[operation_id]["availability"])

    def test_snapshot_backed_operations_reference_real_tables(self):
        for operation in META["operations"]:
            if operation["availability"] != "snapshot_available":
                continue
            with self.subTest(operation=operation["id"]):
                self.assertTrue((ROOT / operation["backed_by"]).exists())
        self.assertIn("oms.project", SNAPSHOT_SQL)
        self.assertIn("oms.work_item", SNAPSHOT_SQL)

    def test_page_limits_are_consistent_with_the_export_projection(self):
        page_max = META["pagination"]["page_limit_max"]
        self.assertEqual(200, page_max)
        self.assertEqual(page_max, DEFS["projectsResponse"]["properties"]["items"]["maxItems"])
        self.assertEqual(page_max, DEFS["tasksResponse"]["properties"]["items"]["maxItems"])
        supervision = DEFS["supervisionResponse"]["properties"]
        self.assertEqual(50, supervision["items"]["maxItems"])
        self.assertEqual(50, supervision["items_limit"]["maximum"])
        self.assertGreaterEqual(SNAPSHOT_SCHEMA["properties"]["tasks"]["maxItems"], page_max)

    def test_pagination_shape_accepts_an_honest_empty_cursor(self):
        document = valid_tasks_document()
        document["pagination"] = {
            "limit": 50, "returned": 0, "has_more": False, "next_cursor": None, "order": "updated_at_desc_id_asc",
        }
        document["items"] = []
        self.assertEqual([], validate(document, "tasksResponse", CONTRACT))

    def test_unknown_counts_are_representable_without_becoming_zero(self):
        document = valid_tasks_document()
        document["counts"] = {"total": None, "basis": "unavailable"}
        self.assertEqual([], validate(document, "tasksResponse", CONTRACT))


class FixtureTests(unittest.TestCase):
    def test_every_valid_fixture_passes(self):
        for item in EXPECTATIONS["fixtures"]:
            if item["expect"] != "valid":
                continue
            with self.subTest(fixture=item["path"]):
                name, errors = validate_fixture(CONTRACT_DIR / item["path"], CONTRACT)
                self.assertEqual([], errors, name)

    def test_every_invalid_fixture_fails_for_the_documented_reason(self):
        for item in EXPECTATIONS["fixtures"]:
            if item["expect"] != "invalid":
                continue
            with self.subTest(fixture=item["path"]):
                _, errors = validate_fixture(CONTRACT_DIR / item["path"], CONTRACT)
                self.assertTrue(errors, "expected a rejection")
                for expected in item["contains"]:
                    self.assertTrue(any(expected in error for error in errors), f"{expected} not in {errors}")
                for error in errors:
                    self.assertTrue(error.startswith("document"), error)

    def test_expectations_cover_every_committed_fixture(self):
        committed = {path.relative_to(CONTRACT_DIR).as_posix() for path in CONTRACT_DIR.glob("fixtures/*/*.json")}
        listed = {item["path"] for item in EXPECTATIONS["fixtures"]}
        self.assertEqual(committed, listed)

    def test_fixtures_use_synthetic_identifiers_only(self):
        for path in CONTRACT_DIR.glob("fixtures/*/*.json"):
            text = path.read_text(encoding="utf-8")
            with self.subTest(fixture=path.name):
                identifiers = UUID_RE.findall(text)
                for identifier in identifiers:
                    self.assertTrue(identifier.startswith(SYNTHETIC_PREFIX), f"{path.name}: {identifier}")
                wrapper = load_json(path)
                self.assertTrue(wrapper["fixture"]["note"].strip(), path.name)
                self.assertNotIn("@", text)
                self.assertNotIn("postgres://", text)
                self.assertNotIn("postgresql://", text)

    def test_fixture_documents_declare_their_own_resource(self):
        for path in CONTRACT_DIR.glob("fixtures/*/*.json"):
            wrapper = load_json(path)
            meta = wrapper["fixture"]
            document = wrapper["document"]
            with self.subTest(fixture=path.name):
                def_name = resolve_def(meta, CONTRACT)
                self.assertIn(def_name, DEFS)
                if meta["kind"] == "response":
                    self.assertEqual(meta["resource"], document["resource"])

    def test_error_fixture_leaks_no_internal_detail(self):
        wrapper = load_json(CONTRACT_DIR / "fixtures" / "valid" / "error.response.json")
        message = wrapper["document"]["error"]["message"]
        for forbidden in ("Traceback", "psql", "SELECT", "postgres", "/home/", "password"):
            self.assertNotIn(forbidden.lower(), message.lower())

    def test_manifest_publishes_the_version_and_hashes(self):
        manifest = load_json(CONTRACT_DIR / "contract-manifest.v1.json")
        self.assertEqual("portal.v1", manifest["contract_version"])
        self.assertIn("READY FOR REVIEW", manifest["status"])
        contract_entry = manifest["contract"]
        self.assertEqual("contracts/portal/v1/portal-contract.v1.json", contract_entry["path"])
        for entry in [contract_entry, manifest["expectations"], manifest["mock_responses"], *manifest["fixtures"]]:
            path = ROOT / entry["path"]
            with self.subTest(path=entry["path"]):
                self.assertTrue(path.exists())
                self.assertEqual(path.stat().st_size, entry["bytes"])
                self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), entry["sha256"])
        committed = sorted(path.relative_to(ROOT).as_posix()
                           for path in CONTRACT_DIR.glob("fixtures/*/*.json"))
        self.assertEqual(committed, [entry["path"] for entry in manifest["fixtures"]])

    def test_manifest_lists_every_consumer(self):
        manifest = load_json(CONTRACT_DIR / "contract-manifest.v1.json")
        self.assertEqual(
            {consumer["path"] for consumer in META["consumers"]},
            set(manifest["consumers"]),
        )


class ValidatorTests(unittest.TestCase):
    def test_unknown_field_at_depth_is_rejected(self):
        document = valid_tasks_document()
        document["items"][0]["extra"] = "synthetic"
        self.assertTrue(validate(document, "tasksResponse", CONTRACT))

    def test_row_limit_is_enforced(self):
        document = valid_tasks_document()
        document["items"] = [copy.deepcopy(document["items"][0]) for _ in range(201)]
        errors = validate(document, "tasksResponse", CONTRACT)
        self.assertTrue(any("row limit exceeded" in error for error in errors), errors)

    def test_invalid_calendar_date_is_rejected(self):
        document = valid_tasks_document()
        document["provenance"]["observed_at"] = "2026-02-30T00:00:00Z"
        errors = validate(document, "tasksResponse", CONTRACT)
        self.assertTrue(any("invalid date-time" in error for error in errors), errors)

    def test_date_time_without_offset_is_rejected(self):
        document = valid_tasks_document()
        document["generated_at"] = "2026-11-26T09:00:00"
        errors = validate(document, "tasksResponse", CONTRACT)
        self.assertTrue(any("invalid date-time" in error for error in errors), errors)

    def test_boolean_is_not_an_integer(self):
        document = valid_tasks_document()
        document["pagination"]["limit"] = True
        self.assertTrue(validate(document, "tasksResponse", CONTRACT))

    def test_update_needs_a_mutable_field(self):
        errors = validate(
            {"task_id": "90000000-0000-4000-8000-000000000201",
             "expected_updated_at": "2026-11-26T08:45:00Z"},
            "taskUpdate",
            CONTRACT,
        )
        self.assertTrue(any("fewer than 3 fields" in error for error in errors), errors)

    def test_validator_never_echoes_field_values(self):
        document = valid_tasks_document()
        document["items"][0]["title"] = "synthetic-marker-value"
        document["items"][0]["status"] = "todo"
        errors = validate(document, "tasksResponse", CONTRACT)
        self.assertTrue(errors)
        self.assertFalse(any("synthetic-marker-value" in error for error in errors))

    def test_duplicate_keys_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "duplicate.json"
            path.write_text('{"a":1,"a":2}', encoding="utf-8")
            with self.assertRaises(ValueError):
                load_json(path)

    def test_unknown_resource_or_definition_is_an_error(self):
        with self.assertRaises(ValueError):
            resolve_def({"resource": "unknown", "kind": "response"}, CONTRACT)
        with self.assertRaises(KeyError):
            validate({}, "doesNotExist", CONTRACT)


class SingleAuthorityTests(unittest.TestCase):
    def test_browser_mirror_equals_the_adapter_projection(self):
        text = (ROOT / "apps" / "sam-oms-portal" / "src" / "snapshot-schema.mjs").read_text(encoding="utf-8")
        body = text.split("export default ", 1)[1].strip()
        if body.endswith(";"):
            body = body[:-1]
        self.assertEqual(SNAPSHOT_SCHEMA, json.loads(body))

    def test_projection_is_a_subset_of_the_contract(self):
        for entity in ("project", "task"):
            with self.subTest(entity=entity):
                snapshot = SNAPSHOT_SCHEMA["$defs"][entity]["properties"]
                contract = DEFS[entity]["properties"]
                self.assertTrue(set(snapshot) <= set(contract), set(snapshot) - set(contract))
                priority = SNAPSHOT_SCHEMA["$defs"]["priority"]["enum"]
                self.assertEqual(set(priority), set(contract["priority"]["enum"]))
                self.assertEqual(set(snapshot["status"]["enum"]), set(contract["status"]["enum"]))
                if entity == "task":
                    self.assertEqual(set(snapshot["work_type"]["enum"]), set(contract["work_type"]["enum"]))

    def test_projection_paths_are_declared_and_change_policy_exists(self):
        paths = {item["path"] for item in META["derived_projections"]}
        self.assertEqual(
            {"apps/sam-oms-portal-adapter/snapshot.schema.json", "apps/sam-oms-portal/src/snapshot-schema.mjs"},
            paths,
        )
        self.assertTrue(META["change_policy"]["breaking"])
        self.assertIn("portal.v2", META["change_policy"]["breaking"])


if __name__ == "__main__":
    unittest.main()
