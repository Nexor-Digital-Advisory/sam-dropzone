"""Isolated project write command tests for PV1-DATA-04.

Every row and identifier is synthetic. No database, HTTP client or OMS function
is called: these tests prove what the service layer accepts, refuses and echoes.
"""

import copy
from datetime import datetime, timedelta, timezone
import hashlib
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
from project_writes import (  # noqa: E402
    AUTHORITY_STATUSES, EDITABLE_STATUSES, WriteError, audit_entry, check_mutation_document,
    mutation_document, normalize_create, normalize_update, plan_create, plan_update,
)
from validate_contract import load_contract, validate  # noqa: E402

CONTRACT = load_contract()
AS_OF = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
W1 = "90000000-0000-4000-8000-000000000010"
W2 = "90000000-0000-4000-8000-000000000011"
HUMAN = "90000000-0000-4000-8000-000000000020"
P1 = "90000000-0000-4000-8000-000000000101"
P2 = "90000000-0000-4000-8000-000000000102"
KEY = "portal-project-create-0001"

PROJECT = {
    "id": P1,
    "workspace_id": W1,
    "portfolio_id": None,
    "code": "PRJ-A",
    "name": "Fictional portal project",
    "objective": "Synthetic fixture text.",
    "status": "active",
    "priority": "high",
    "owner_principal_id": None,
    "owner_label": "Fictional owner label",
    "target_date": "2026-12-31",
    "updated_at": "2026-11-26T09:00:00Z",
}

CREATE = {
    "workspace_id": W1,
    "code": "PRJ-NEW",
    "name": "Fictional new project",
    "objective": "",
    "priority": "normal",
    "owner_principal_id": None,
    "sponsor_principal_id": None,
    "target_date": None,
}

UPDATE = {
    "project_id": P1,
    "expected_updated_at": "2026-11-26T09:00:00Z",
    "name": "Renamed fictional project",
}


def scope(*, selected=W1, end=None):
    membership = Membership(
        principal_id=HUMAN, workspace_id=W1, role_code="sponsor",
        valid_from=AS_OF - timedelta(days=30), valid_until=end,
    )
    return ReadScope(human_id=HUMAN, workspace_id=selected, role_codes=("sponsor",),
                     memberships=(membership,), as_of=AS_OF)


class CreateCommandTests(unittest.TestCase):
    def test_valid_create_normalizes_to_the_contract_fields(self):
        command = normalize_create(scope(), CREATE)
        self.assertEqual(set(CREATE), set(command))
        self.assertEqual("PRJ-NEW", command["code"])

    def test_identity_and_authority_fields_are_refused(self):
        for field in ("actor_id", "approved_by", "authority_ref", "principal_id"):
            payload = dict(CREATE, **{field: HUMAN})
            with self.subTest(field=field), self.assertRaises(WriteError) as raised:
                normalize_create(scope(), payload)
            self.assertEqual("forbidden_actor_field", raised.exception.code)

    def test_unknown_field_and_missing_field_are_refused(self):
        with self.assertRaises(WriteError) as unknown:
            normalize_create(scope(), dict(CREATE, template="x"))
        self.assertEqual("unknown_field", unknown.exception.code)
        payload = dict(CREATE)
        del payload["objective"]
        with self.assertRaises(WriteError) as missing:
            normalize_create(scope(), payload)
        self.assertEqual("invalid_request", missing.exception.code)
        self.assertEqual("objective", missing.exception.field)

    def test_status_is_not_a_create_field(self):
        with self.assertRaises(WriteError) as raised:
            normalize_create(scope(), dict(CREATE, status="active"))
        self.assertEqual("unknown_field", raised.exception.code)

    def test_workspace_outside_scope_is_refused(self):
        with self.assertRaises(WriteError) as raised:
            normalize_create(scope(), dict(CREATE, workspace_id=W2))
        self.assertEqual("out_of_scope", raised.exception.code)
        with self.assertRaises(WriteError) as expired:
            normalize_create(scope(end=AS_OF - timedelta(seconds=1)), CREATE)
        self.assertEqual("out_of_scope", expired.exception.code)

    def test_text_and_priority_bounds(self):
        cases = [
            ("code", "", 120),
            ("code", "X" * 121, 120),
            ("name", "   ", 160),
            ("name", "X" * 161, 160),
            ("objective", "X" * 2001, 2000),
        ]
        for field, value, _limit in cases:
            with self.subTest(field=field, value=value[:12]), self.assertRaises(WriteError) as raised:
                normalize_create(scope(), dict(CREATE, **{field: value}))
            self.assertEqual("invalid_request", raised.exception.code)
        with self.assertRaises(WriteError):
            normalize_create(scope(), dict(CREATE, priority="urgent"))

    def test_identifier_and_date_formats(self):
        with self.assertRaises(WriteError):
            normalize_create(scope(), dict(CREATE, owner_principal_id="not-a-uuid"))
        for value in ("2026-02-30", "31-12-2026", "2026-12-31T00:00:00Z"):
            with self.subTest(value=value), self.assertRaises(WriteError):
                normalize_create(scope(), dict(CREATE, target_date=value))

    def test_idempotency_key_shape(self):
        for key in ("short", "has space in the key 123", "!" * 20, "A" * 129):
            with self.subTest(key=key[:10]), self.assertRaises(WriteError) as raised:
                plan_create(scope(), CREATE, [], idempotency_key=key)
            self.assertEqual("invalid_request", raised.exception.code)
            self.assertEqual("idempotency_key", raised.exception.field)

    def test_plan_is_a_create_in_proposed_state(self):
        plan = plan_create(scope(), CREATE, [], idempotency_key=KEY)
        self.assertEqual("create_project", plan["operation"])
        self.assertEqual("oms.create_project", plan["sql_function"])
        self.assertEqual("proposed", plan["initial_status"])
        self.assertFalse(plan["replayed"])
        self.assertEqual(64, len(plan["payload_hash"]))

    def test_duplicate_code_conflicts_only_inside_the_same_workspace(self):
        with self.assertRaises(WriteError) as raised:
            plan_create(scope(), dict(CREATE, code="PRJ-A"), [PROJECT], idempotency_key=KEY)
        self.assertEqual("conflict", raised.exception.code)
        other = dict(PROJECT, workspace_id=W2)
        plan = plan_create(scope(), dict(CREATE, code="PRJ-A"), [other], idempotency_key=KEY)
        self.assertEqual("PRJ-A", plan["payload"]["code"])

    def test_same_key_and_payload_replays_without_a_second_plan(self):
        plan = plan_create(scope(), CREATE, [], idempotency_key=KEY)
        seen = [{"operation": "create_project", "idempotency_key": KEY,
                 "payload_hash": plan["payload_hash"], "result": {"project_id": P2}}]
        replay = plan_create(scope(), CREATE, [], idempotency_key=KEY, seen_requests=seen)
        self.assertTrue(replay["replayed"])
        self.assertEqual({"project_id": P2}, replay["result"])
        self.assertNotIn("payload_hash", replay)

    def test_replay_ignores_rows_keyed_by_the_contract_action_name(self):
        # api_request stores the SQL operation name, so a row keyed by
        # "project.create" cannot be the request that this plan replays.
        plan = plan_create(scope(), CREATE, [], idempotency_key=KEY)
        seen = [{"operation": "project.create", "idempotency_key": KEY,
                 "payload_hash": plan["payload_hash"], "result": {"project_id": P2}}]
        fresh = plan_create(scope(), CREATE, [], idempotency_key=KEY, seen_requests=seen)
        self.assertFalse(fresh["replayed"])
        self.assertEqual("create_project", fresh["operation"])

    def test_payload_hash_matches_the_postgres_payload_rendering(self):
        plan = plan_create(scope(), CREATE, [], idempotency_key=KEY)
        rendered = json.dumps(plan["payload"], sort_keys=True, separators=(", ", ": "), ensure_ascii=False)
        expected = hashlib.sha256(("create_project\x1f" + rendered).encode("utf-8")).hexdigest()
        self.assertEqual(expected, plan["payload_hash"])

    def test_signature_secrets_are_never_accepted_as_fields(self):
        with self.assertRaises(WriteError) as raised:
            normalize_create(scope(), dict(CREATE, api_key="x"))
        self.assertEqual("unknown_field", raised.exception.code)

    def test_same_key_with_a_different_payload_is_a_conflict(self):
        plan = plan_create(scope(), CREATE, [], idempotency_key=KEY)
        seen = [{"operation": "create_project", "idempotency_key": KEY,
                 "payload_hash": plan["payload_hash"], "result": {}}]
        with self.assertRaises(WriteError) as raised:
            plan_create(scope(), dict(CREATE, name="Other name"), [], idempotency_key=KEY, seen_requests=seen)
        self.assertEqual("conflict", raised.exception.code)


class UpdateCommandTests(unittest.TestCase):
    def test_valid_update_carries_only_changed_fields(self):
        command = normalize_update(scope(), UPDATE, PROJECT)
        self.assertEqual({"name": "Renamed fictional project"}, command["changes"])
        self.assertEqual(P1, command["project_id"])

    def test_update_requires_an_identifiable_version_and_a_change(self):
        with self.assertRaises(WriteError) as raised:
            normalize_update(scope(), {"project_id": P1}, PROJECT)
        self.assertEqual("invalid_request", raised.exception.code)
        with self.assertRaises(WriteError) as empty:
            normalize_update(scope(), {"project_id": P1, "expected_updated_at": PROJECT["updated_at"]}, PROJECT)
        self.assertEqual("invalid_request", empty.exception.code)

    def test_stale_version_is_refused_without_touching_the_row(self):
        payload = dict(UPDATE, expected_updated_at="2026-11-26T08:00:00Z")
        with self.assertRaises(WriteError) as raised:
            normalize_update(scope(), payload, PROJECT)
        self.assertEqual("version_mismatch", raised.exception.code)
        self.assertEqual("expected_updated_at", raised.exception.field)

    def test_missing_or_foreign_project_is_reported_as_not_found(self):
        with self.assertRaises(WriteError) as absent:
            normalize_update(scope(), UPDATE, None)
        self.assertEqual("not_found", absent.exception.code)
        foreign = dict(PROJECT, workspace_id=W2)
        with self.assertRaises(WriteError) as hidden:
            normalize_update(scope(), UPDATE, foreign)
        self.assertEqual("not_found", hidden.exception.code)

    def test_authority_states_cannot_be_set_through_an_ordinary_edit(self):
        for status in AUTHORITY_STATUSES:
            with self.subTest(status=status), self.assertRaises(WriteError) as raised:
                normalize_update(scope(), dict(UPDATE, status=status), PROJECT)
            self.assertEqual("invalid_request", raised.exception.code)
            self.assertEqual("status", raised.exception.field)
            self.assertIn("human decision boundary", raised.exception.message)
        for status in EDITABLE_STATUSES:
            with self.subTest(status=status):
                command = normalize_update(scope(), dict(UPDATE, status=status), PROJECT)
                self.assertEqual(status, command["changes"]["status"])

    def test_identity_fields_are_refused_on_update(self):
        with self.assertRaises(WriteError) as raised:
            normalize_update(scope(), dict(UPDATE, assigned_by=HUMAN), PROJECT)
        self.assertEqual("forbidden_actor_field", raised.exception.code)

    def test_plan_update_is_deterministic(self):
        first = plan_update(scope(), UPDATE, PROJECT, idempotency_key="portal-project-update-01")
        second = plan_update(scope(), UPDATE, PROJECT, idempotency_key="portal-project-update-02")
        self.assertEqual(first["payload_hash"], second["payload_hash"])
        self.assertEqual("oms.update_project", first["sql_function"])

    def test_update_replay_returns_the_stored_result(self):
        plan = plan_update(scope(), UPDATE, PROJECT, idempotency_key="portal-project-update-01")
        seen = [{"operation": "update_project", "idempotency_key": "portal-project-update-01",
                 "payload_hash": plan["payload_hash"], "result": {"project_id": P1}}]
        replay = plan_update(scope(), UPDATE, PROJECT, idempotency_key="portal-project-update-01",
                             seen_requests=seen)
        self.assertTrue(replay["replayed"])
        self.assertEqual({"project_id": P1}, replay["result"])


class MutationDocumentTests(unittest.TestCase):
    def test_mutation_document_matches_the_contract(self):
        document = mutation_document(scope(), "updated", PROJECT)
        self.assertEqual([], validate(document, "projectMutation", CONTRACT))
        self.assertEqual([], check_mutation_document(document))

    def test_mutation_returns_the_stored_projection_not_the_client_echo(self):
        document = mutation_document(scope(), "created", dict(PROJECT, name="Stored name"))
        self.assertEqual("Stored name", document["project"]["name"])
        self.assertEqual("active", document["project"]["status"])

    def test_mutation_refuses_a_project_outside_the_scope(self):
        with self.assertRaises(WriteError):
            mutation_document(scope(), "created", dict(PROJECT, workspace_id=W2))

    def test_owner_label_with_an_address_is_suppressed(self):
        document = mutation_document(scope(), "updated", dict(PROJECT, owner_label="owner@example.test"))
        self.assertIsNone(document["project"]["owner_label"])

    def test_rule_checker_rejects_secret_bearing_fields(self):
        document = mutation_document(scope(), "updated", PROJECT)
        document["project"]["secret_reference"] = "x"
        self.assertTrue(check_mutation_document(document))

    def test_audit_entry_names_fields_only(self):
        create_plan = plan_create(scope(), CREATE, [], idempotency_key=KEY)
        entry = audit_entry(create_plan, P2)
        self.assertEqual("project_created", entry["event_type"])
        self.assertEqual("project", entry["object_type"])
        self.assertIn("code", entry["payload"]["fields"])
        dumped = json.dumps(entry)
        self.assertNotIn(CREATE["name"], dumped)
        self.assertNotIn(CREATE["code"], dumped)

    def test_audit_entry_for_update_lists_the_changed_fields(self):
        plan = plan_update(scope(), UPDATE, PROJECT, idempotency_key="portal-project-update-01")
        entry = audit_entry(plan, P1)
        self.assertEqual("project_updated", entry["event_type"])
        self.assertEqual(["name"], entry["payload"]["fields"])


class ProposalTests(unittest.TestCase):
    def setUp(self):
        self.sql = (ROOT / "infra" / "vps" / "migrations" / "proposals" / "portal-v1"
                    / "0002_portal_v1_project_writes.sql").read_text(encoding="utf-8")

    def test_proposal_is_declared_unapplied(self):
        self.assertIn("PROPOSAL ONLY", self.sql)
        self.assertIn("Not applied", self.sql)
        self.assertIn("PV1-DATA-04", self.sql)

    def test_proposal_contains_no_grant_or_revoke_statement(self):
        self.assertEqual([], re.findall(r"(?m)^\s*(GRANT|REVOKE)\b", self.sql))

    def test_proposal_admits_the_new_idempotency_operations(self):
        self.assertIn("'create_project'", self.sql)
        self.assertIn("'update_project'", self.sql)
        self.assertIn("idempotency_begin", self.sql)
        self.assertIn("api_request_operation_check", self.sql)

    def test_proposal_resolves_identity_and_scope_server_side(self):
        self.assertIn("resolve_actor(n, 'human')", self.sql)
        self.assertIn("workspace_membership", self.sql)
        self.assertIn("role_definition", self.sql)
        # The new functions take no actor argument; only the recreated baseline
        # helper in section 1 keeps its existing principal parameter.
        new_functions = self.sql.split("SECTION 2", 1)[1]
        self.assertNotIn("p_actor", new_functions)
        self.assertNotIn("p_principal_id", new_functions)

    def test_proposal_writes_audit_and_refuses_authority_states(self):
        self.assertIn("oms_private.append_audit", self.sql)
        self.assertIn("'project_created'", self.sql)
        self.assertIn("'project_updated'", self.sql)
        self.assertIn("('approved', 'active', 'completed', 'cancelled', 'archived')", self.sql)
        self.assertIn("human decision boundary", self.sql)

    def test_proposal_creates_only_proposed_projects_and_checks_duplicates(self):
        self.assertIn("'proposed'", self.sql)
        self.assertIn("project code already exists in this workspace", self.sql)
        self.assertIn("pg_advisory_xact_lock", self.sql)

    def test_proposal_never_grants_direct_table_access(self):
        self.assertNotIn("GRANT SELECT ON oms.project", self.sql)
        self.assertNotIn("GRANT INSERT ON oms.project", self.sql)
        self.assertIn("no table permission is given to the web runtime", self.sql)


class ContractTests(unittest.TestCase):
    def test_project_create_is_closed_and_complete(self):
        definition = CONTRACT["$defs"]["projectCreate"]
        self.assertIs(definition["additionalProperties"], False)
        self.assertEqual(set(definition["properties"]), set(definition["required"]))
        self.assertEqual(8, len(definition["required"]))

    def test_project_update_requires_a_version_and_a_change(self):
        definition = CONTRACT["$defs"]["projectUpdate"]
        self.assertIs(definition["additionalProperties"], False)
        self.assertEqual(3, definition["minProperties"])
        self.assertEqual({"project_id", "expected_updated_at"}, set(definition["required"]))

    def test_write_rules_are_documented_in_metadata(self):
        rules = CONTRACT["x-sam"]["write_rules"]
        self.assertEqual("oms.create_project (proposed, not applied)", rules["functions"]["project.create"])
        self.assertEqual("oms.update_project (proposed, not applied)", rules["functions"]["project.update"])
        self.assertIn("unknown", rules["grants"])
        self.assertIn("version_mismatch", rules["concurrency"])
        pending = CONTRACT["x-sam"]["pre_release_changes_pending_review"]["additive_optional"]
        self.assertTrue(any("write_rules" in item for item in pending))

    def test_module_performs_no_io(self):
        source = (ADAPTER / "project_writes.py").read_text(encoding="utf-8")
        imports = re.findall(r"(?m)^\s*(?:import|from)\s+([A-Za-z0-9_.]+)", source)
        for forbidden in ("psycopg", "sqlalchemy", "requests", "urllib", "socket", "http", "subprocess"):
            self.assertFalse([name for name in imports if name.split(".")[0] == forbidden],
                            f"{forbidden} must not be imported")


if __name__ == "__main__":
    unittest.main()
