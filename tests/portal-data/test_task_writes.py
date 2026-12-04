"""Isolated task, criteria and assignment write tests for PV1-DATA-05.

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
SQL_PROPOSAL = ROOT / "infra" / "vps" / "migrations" / "proposals" / "portal-v1" / "0003_portal_v1_task_writes.sql"
sys.path.insert(0, str(ADAPTER))
sys.path.insert(0, str(CONTRACT_DIR))
from scoped_reads import Membership, ReadScope, task_projection  # noqa: E402
from project_writes import WriteError  # noqa: E402
from task_writes import (  # noqa: E402
    ASSIGNABLE_STATUSES, AUTHORITY_TASK_STATUSES, CRITERIA_EDITABLE_STATUSES,
    assignment_document, audit_entry, check_mutation_document, normalize_assignment,
    normalize_criteria, normalize_task_create, normalize_task_update, plan_assignment,
    plan_criteria_publish, plan_task_create, plan_task_update, task_mutation_document,
)
from validate_contract import load_contract, validate  # noqa: E402

CONTRACT = load_contract()
AS_OF = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
W1 = "90000000-0000-4000-8000-000000000010"
W2 = "90000000-0000-4000-8000-000000000011"
HUMAN = "90000000-0000-4000-8000-000000000020"
P1 = "90000000-0000-4000-8000-000000000101"
T1 = "90000000-0000-4000-8000-000000000201"
A1 = "90000000-0000-4000-8000-000000000301"
D1 = "90000000-0000-4000-8000-000000000401"
KEY = "portal-task-create-0001"


def scope(*, selected=W1, end=None):
    membership = Membership(
        principal_id=HUMAN, workspace_id=W1, role_code="sponsor",
        valid_from=AS_OF - timedelta(days=30), valid_until=end,
    )
    return ReadScope(human_id=HUMAN, workspace_id=selected, role_codes=("sponsor",),
                     memberships=(membership,), as_of=AS_OF)


PROJECT = {
    "id": P1, "workspace_id": W1, "status": "active", "code": "PRJ-A",
    "name": "Fictional portal project", "objective": "", "priority": "high",
    "owner_principal_id": None, "owner_label": None, "target_date": None,
    "updated_at": "2026-11-26T09:00:00Z", "portfolio_id": None,
}

TASK = {
    "id": T1, "workspace_id": W1, "project_id": P1, "code": None,
    "title": "Draft the fictional review checklist", "status": "ready",
    "priority": "high", "work_type": "task", "owner_id": None, "owner_label": None,
    "target_at": None, "updated_at": "2026-11-26T09:00:00Z", "criteria_version": 1,
}

CREATE = {
    "workspace_id": W1, "project_id": P1, "code": None,
    "title": "Draft the fictional intake checklist", "work_type": "task",
    "priority": "normal", "owner_id": None, "target_at": None,
}

UPDATE = {"task_id": T1, "expected_updated_at": "2026-11-26T09:00:00Z", "priority": "critical"}

CRITERIA = {
    "task_id": T1,
    "expected_updated_at": "2026-11-26T09:00:00Z",
    "criteria": [
        {"ordinal": 1, "criterion_text": "Every required review step is named.",
         "required": True, "verification_method": "review"},
        {"ordinal": 2, "criterion_text": "A synthetic render check reports no missing rows.",
         "required": False, "verification_method": "automated"},
    ],
}

ASSIGN = {"task_id": T1, "agent_profile_id": A1, "due_at": None,
          "expected_updated_at": "2026-11-26T09:00:00Z"}

PROFILE = {"id": A1, "status": "active", "principal_active": True}
DEPLOYMENT = {"id": D1, "agent_profile_id": A1, "status": "active"}
ADMISSION = {
    "agent_profile_id": A1, "agent_deployment_id": D1, "can_execute": True,
    "admitted_at": "2026-11-01T00:00:00Z", "valid_from": "2026-11-01T00:00:00Z",
    "expires_at": None, "revoked_at": None,
}
ASSIGNMENT = {
    "id": "90000000-0000-4000-8000-000000000501", "work_item_id": T1,
    "agent_profile_id": A1, "assignment_status": "active",
    "assigned_at": "2026-11-26T09:10:00Z", "due_at": None, "released_at": None,
    "updated_at": "2026-11-26T09:10:00Z",
}


def assign(scope_value=None, *, task=None, profile=PROFILE, deployment=DEPLOYMENT,
           admissions=(ADMISSION,), assignments=(), payload=None, key=KEY):
    return plan_assignment(
        scope_value or scope(), payload or ASSIGN, TASK if task is None else task,
        profile=profile, deployment=deployment, admissions=list(admissions),
        existing_assignments=list(assignments), idempotency_key=key,
    )


class CreateCommandTests(unittest.TestCase):
    def test_valid_create_normalizes_to_the_contract_fields(self):
        command = normalize_task_create(scope(), CREATE, PROJECT)
        self.assertEqual(set(CREATE), set(command))
        self.assertEqual("task", command["work_type"])
        self.assertIsNone(command["code"])

    def test_identity_and_authority_fields_are_refused(self):
        for field in ("assigned_by", "authority_ref", "actor_id"):
            with self.subTest(field=field):
                payload = dict(CREATE, **{field: HUMAN})
                with self.assertRaises(WriteError) as caught:
                    normalize_task_create(scope(), payload, PROJECT)
                self.assertEqual("forbidden_actor_field", caught.exception.code)

    def test_unknown_field_and_missing_field_are_refused(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), dict(CREATE, template="x"), PROJECT)
        self.assertEqual("unknown_field", caught.exception.code)
        payload = dict(CREATE)
        del payload["title"]
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), payload, PROJECT)
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual("title", caught.exception.field)

    def test_status_cannot_be_supplied_at_create(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), dict(CREATE, status="done"), PROJECT)
        self.assertEqual("unknown_field", caught.exception.code)
        self.assertEqual("status", caught.exception.field)

    def test_workspace_outside_scope_is_refused(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), dict(CREATE, workspace_id=W2), PROJECT)
        self.assertEqual("out_of_scope", caught.exception.code)

    def test_standalone_task_needs_a_code_and_a_non_task_type(self):
        standalone = dict(CREATE, project_id=None, code=None)
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), standalone, None)
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual("project_id", caught.exception.field)
        research = dict(standalone, work_type="research", code="TSK-1")
        self.assertIsNone(normalize_task_create(scope(), research, None)["project_id"])

    def test_project_must_resolve_inside_the_scope_and_stay_open(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), CREATE, dict(PROJECT, workspace_id=W2))
        self.assertEqual("not_found", caught.exception.code)
        with self.assertRaises(WriteError) as caught:
            normalize_task_create(scope(), CREATE, dict(PROJECT, status="archived"))
        self.assertEqual("conflict", caught.exception.code)

    def test_title_priority_and_work_type_bounds(self):
        with self.assertRaises(WriteError):
            normalize_task_create(scope(), dict(CREATE, title="   "), PROJECT)
        with self.assertRaises(WriteError):
            normalize_task_create(scope(), dict(CREATE, priority="urgent"), PROJECT)
        with self.assertRaises(WriteError):
            normalize_task_create(scope(), dict(CREATE, work_type="chore"), PROJECT)

    def test_plan_creates_only_intake_tasks(self):
        plan = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY)
        self.assertEqual("intake", plan["initial_status"])
        self.assertEqual("oms.create_work_item", plan["sql_function"])
        self.assertFalse(plan["replayed"])

    def test_duplicate_code_conflicts_only_inside_the_same_workspace(self):
        other = dict(CREATE, code="TSK-DUP", project_id=None, work_type="story")
        self.assertIsNotNone(plan_task_create(scope(), other, None, [], idempotency_key=KEY))
        existing = [{"workspace_id": W1, "code": "TSK-DUP"}]
        with self.assertRaises(WriteError) as caught:
            plan_task_create(scope(), other, None, existing, idempotency_key=KEY)
        self.assertEqual("conflict", caught.exception.code)
        foreign = [{"workspace_id": W2, "code": "TSK-DUP"}]
        self.assertIsNotNone(plan_task_create(scope(), other, None, foreign, idempotency_key=KEY))

    def test_same_key_and_payload_replays_without_a_second_plan(self):
        plan = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY)
        stored = [{"operation": "create_task", "idempotency_key": KEY,
                   "payload_hash": plan["payload_hash"], "result": {"task_id": T1}}]
        replayed = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY,
                                    seen_requests=stored)
        self.assertTrue(replayed["replayed"])
        self.assertEqual({"task_id": T1}, replayed["result"])

    def test_same_key_with_a_different_payload_is_a_conflict(self):
        plan = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY)
        stored = [{"operation": "create_task", "idempotency_key": KEY,
                   "payload_hash": plan["payload_hash"], "result": {}}]
        with self.assertRaises(WriteError) as caught:
            plan_task_create(scope(), dict(CREATE, title="Other title"), PROJECT, [],
                             idempotency_key=KEY, seen_requests=stored)
        self.assertEqual("conflict", caught.exception.code)

    def test_idempotency_key_shape(self):
        with self.assertRaises(WriteError) as caught:
            plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key="short")
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual("idempotency_key", caught.exception.field)


class UpdateCommandTests(unittest.TestCase):
    def test_valid_update_carries_only_changed_fields(self):
        command = normalize_task_update(scope(), UPDATE, TASK, [1])
        self.assertEqual({"priority": "critical"}, command["changes"])

    def test_update_requires_an_identifiable_version_and_a_change(self):
        payload = {"task_id": T1, "expected_updated_at": "2026-11-26T09:00:00Z"}
        with self.assertRaises(WriteError) as caught:
            normalize_task_update(scope(), payload, TASK, [1])
        self.assertEqual("invalid_request", caught.exception.code)

    def test_stale_version_is_refused_without_touching_the_row(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_update(
                scope(), dict(UPDATE, expected_updated_at="2026-11-26T08:00:00Z"), TASK, [1])
        self.assertEqual("version_mismatch", caught.exception.code)

    def test_missing_or_foreign_task_is_reported_as_not_found(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_update(scope(), UPDATE, None, [1])
        self.assertEqual("not_found", caught.exception.code)
        with self.assertRaises(WriteError) as caught:
            normalize_task_update(scope(), UPDATE, dict(TASK, workspace_id=W2), [1])
        self.assertEqual("not_found", caught.exception.code)

    def test_every_authority_status_is_refused(self):
        for status in AUTHORITY_TASK_STATUSES:
            with self.subTest(status=status):
                with self.assertRaises(WriteError) as caught:
                    normalize_task_update(scope(), dict(UPDATE, status=status), TASK, [1])
                self.assertEqual("invalid_request", caught.exception.code)
                self.assertIn("boundary", caught.exception.message)

    def test_ready_requires_published_criteria(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_update(scope(), dict(UPDATE, status="ready"), TASK, [])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual({"priority": "critical", "status": "ready"},
                         normalize_task_update(scope(), dict(UPDATE, status="ready"), TASK, [1])["changes"])

    def test_identity_fields_are_refused_on_update(self):
        with self.assertRaises(WriteError) as caught:
            normalize_task_update(scope(), dict(UPDATE, assigned_by=HUMAN), TASK, [1])
        self.assertEqual("forbidden_actor_field", caught.exception.code)

    def test_clearing_a_field_is_refused_instead_of_silently_ignored(self):
        for field in ("code", "owner_id", "target_at"):
            with self.subTest(field=field):
                with self.assertRaises(WriteError) as caught:
                    normalize_task_update(scope(), dict(UPDATE, **{field: None}), TASK, [1])
                self.assertEqual("invalid_request", caught.exception.code)
                self.assertIn("cannot be cleared", caught.exception.message)

    def test_plan_and_replay_are_deterministic(self):
        plan = plan_task_update(scope(), UPDATE, TASK, idempotency_key=KEY, criteria_versions=[1])
        self.assertEqual("oms.update_work_item", plan["sql_function"])
        stored = [{"operation": "update_task", "idempotency_key": KEY,
                   "payload_hash": plan["payload_hash"], "result": {"task_id": T1}}]
        replayed = plan_task_update(scope(), UPDATE, TASK, idempotency_key=KEY,
                                    criteria_versions=[1], seen_requests=stored)
        self.assertTrue(replayed["replayed"])


class CriteriaTests(unittest.TestCase):
    def test_criteria_version_is_assigned_by_the_server(self):
        command = normalize_criteria(scope(), CRITERIA, TASK, [{"criteria_version": 1}])
        self.assertEqual(2, command["criteria_version"])
        self.assertEqual([1, 2], [item["ordinal"] for item in command["criteria"]])

    def test_client_cannot_supply_the_criteria_version(self):
        with self.assertRaises(WriteError) as caught:
            normalize_criteria(scope(), dict(CRITERIA, criteria_version=9), TASK, [])
        self.assertEqual("unknown_field", caught.exception.code)

    def test_criteria_are_frozen_after_assignment_or_review(self):
        for status in ("assigned", "in_progress", "in_review", "partially_accepted",
                       "awaiting_final_approval", "done", "cancelled", "archived"):
            with self.subTest(status=status):
                with self.assertRaises(WriteError) as caught:
                    normalize_criteria(scope(), CRITERIA, dict(TASK, status=status), [])
                self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual({"intake", "triage", "planned", "awaiting_approval", "ready", "blocked"},
                         set(CRITERIA_EDITABLE_STATUSES))

    def test_ordinals_must_be_one_to_n_in_order(self):
        payload = copy.deepcopy(CRITERIA)
        payload["criteria"][1]["ordinal"] = 3
        with self.assertRaises(WriteError) as caught:
            normalize_criteria(scope(), payload, TASK, [])
        self.assertEqual("ordinal", caught.exception.field)

    def test_duplicate_or_unknown_criterion_fields_are_refused(self):
        payload = copy.deepcopy(CRITERIA)
        payload["criteria"][0]["weight"] = 2
        with self.assertRaises(WriteError) as caught:
            normalize_criteria(scope(), payload, TASK, [])
        self.assertEqual("unknown_field", caught.exception.code)
        payload = copy.deepcopy(CRITERIA)
        del payload["criteria"][0]["required"]
        with self.assertRaises(WriteError) as caught:
            normalize_criteria(scope(), payload, TASK, [])
        self.assertEqual("invalid_request", caught.exception.code)

    def test_blank_text_and_unknown_verification_method_are_refused(self):
        payload = copy.deepcopy(CRITERIA)
        payload["criteria"][0]["criterion_text"] = "   "
        with self.assertRaises(WriteError):
            normalize_criteria(scope(), payload, TASK, [])
        payload = copy.deepcopy(CRITERIA)
        payload["criteria"][0]["verification_method"] = "guess"
        with self.assertRaises(WriteError):
            normalize_criteria(scope(), payload, TASK, [])

    def test_criteria_count_is_bounded(self):
        payload = copy.deepcopy(CRITERIA)
        payload["criteria"] = []
        with self.assertRaises(WriteError):
            normalize_criteria(scope(), payload, TASK, [])
        payload["criteria"] = [
            {"ordinal": index + 1, "criterion_text": f"Synthetic criterion {index}.",
             "required": True, "verification_method": "review"} for index in range(51)
        ]
        with self.assertRaises(WriteError):
            normalize_criteria(scope(), payload, TASK, [])

    def test_publication_plan_and_replay(self):
        plan = plan_criteria_publish(scope(), CRITERIA, TASK, idempotency_key=KEY,
                                     existing_criteria=[{"criteria_version": 2}])
        self.assertEqual(3, plan["payload"]["criteria_version"])
        self.assertEqual("oms.publish_acceptance_criteria", plan["sql_function"])
        stored = [{"operation": "publish_criteria", "idempotency_key": KEY,
                   "payload_hash": plan["payload_hash"], "result": {"criteria_version": 3}}]
        replayed = plan_criteria_publish(scope(), CRITERIA, TASK, idempotency_key=KEY,
                                         existing_criteria=[{"criteria_version": 2}],
                                         seen_requests=stored)
        self.assertTrue(replayed["replayed"])
        self.assertEqual({"criteria_version": 3}, replayed["result"])


class AssignmentTests(unittest.TestCase):
    def test_valid_assignment_resolves_the_deployment_server_side(self):
        plan = assign()
        payload = plan["payload"]
        self.assertEqual(D1, payload["agent_deployment_id"])
        self.assertEqual("oms.create_assignment", plan["sql_function"])
        self.assertEqual("server_derived_human_membership", plan["authority"])

    def test_inactive_profile_or_principal_is_rejected(self):
        with self.assertRaises(WriteError) as caught:
            assign(profile=dict(PROFILE, status="paused"))
        self.assertEqual("invalid_request", caught.exception.code)
        with self.assertRaises(WriteError) as caught:
            assign(profile=dict(PROFILE, principal_active=False))
        self.assertEqual("invalid_request", caught.exception.code)

    def test_unknown_profile_is_not_found(self):
        with self.assertRaises(WriteError) as caught:
            assign(profile=None)
        self.assertEqual("not_found", caught.exception.code)

    def test_deployment_must_be_active_and_belong_to_the_profile(self):
        with self.assertRaises(WriteError):
            assign(deployment=dict(DEPLOYMENT, status="retired"))
        with self.assertRaises(WriteError):
            assign(deployment=dict(DEPLOYMENT, agent_profile_id="90000000-0000-4000-8000-000000000999"))

    def test_admission_must_be_live_and_allow_execution(self):
        cases = {
            "revoked": dict(ADMISSION, revoked_at="2026-11-20T00:00:00Z"),
            "expired": dict(ADMISSION, expires_at="2026-11-20T00:00:00Z"),
            "not admitted": dict(ADMISSION, admitted_at=None),
            "cannot execute": dict(ADMISSION, can_execute=False),
            "future": dict(ADMISSION, valid_from="2027-01-01T00:00:00Z"),
            "other deployment": dict(ADMISSION, agent_deployment_id="90000000-0000-4000-8000-000000000999"),
        }
        for name, admission in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(WriteError) as caught:
                    assign(admissions=[admission])
                self.assertEqual("invalid_request", caught.exception.code)
                self.assertEqual("agent_profile_id", caught.exception.field)

    def test_only_one_active_assignment_is_allowed(self):
        with self.assertRaises(WriteError) as caught:
            assign(assignments=[ASSIGNMENT])
        self.assertEqual("conflict", caught.exception.code)
        released = dict(ASSIGNMENT, assignment_status="released", released_at="2026-11-25T00:00:00Z")
        self.assertIsNotNone(assign(assignments=[released]))

    def test_task_must_be_assignable_and_have_criteria(self):
        with self.assertRaises(WriteError) as caught:
            assign(task=dict(TASK, status="in_progress"))
        self.assertEqual("conflict", caught.exception.code)
        with self.assertRaises(WriteError) as caught:
            assign(task=dict(TASK, criteria_version=0))
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual(
            {"intake", "triage", "planned", "ready"},
            set(ASSIGNABLE_STATUSES),
        )

    def test_past_due_date_and_foreign_task_are_refused(self):
        with self.assertRaises(WriteError) as caught:
            assign(payload=dict(ASSIGN, due_at="2026-11-25T00:00:00Z"))
        self.assertEqual("invalid_request", caught.exception.code)
        with self.assertRaises(WriteError) as caught:
            assign(task=dict(TASK, workspace_id=W2))
        self.assertEqual("not_found", caught.exception.code)

    def test_client_cannot_supply_the_assigner(self):
        with self.assertRaises(WriteError) as caught:
            assign(payload=dict(ASSIGN, assigned_by=HUMAN))
        self.assertEqual("forbidden_actor_field", caught.exception.code)

    def test_assignment_replay_returns_the_stored_result(self):
        plan = assign()
        stored = [{"operation": "assign_task", "idempotency_key": KEY,
                   "payload_hash": plan["payload_hash"],
                   "result": {"assignment_id": ASSIGNMENT["id"]}}]
        replayed = assign()
        self.assertFalse(replayed["replayed"])
        replayed = plan_assignment(
            scope(), ASSIGN, TASK, profile=PROFILE, deployment=DEPLOYMENT,
            admissions=[ADMISSION], existing_assignments=[], idempotency_key=KEY,
            seen_requests=stored,
        )
        self.assertTrue(replayed["replayed"])


def postgres_hash(operation, payload):
    """Independently reproduce oms_private.payload_hash over jsonb text."""
    rendered = json.dumps(payload, sort_keys=True, separators=(", ", ": "), ensure_ascii=False)
    return hashlib.sha256((operation + "\x1f" + rendered).encode("utf-8")).hexdigest()


class HashCompatibilityTests(unittest.TestCase):
    """A stored api_request payload hash can only replay if the render matches."""

    def test_every_plan_hashes_the_payload_the_function_hashes(self):
        create = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY)
        self.assertEqual(postgres_hash("create_task", create["payload"]), create["payload_hash"])

        update = plan_task_update(scope(), UPDATE, TASK, idempotency_key=KEY, criteria_versions=[1])
        self.assertEqual(postgres_hash("update_task", {
            "task_id": T1, "expected_updated_at": UPDATE["expected_updated_at"],
            "code": None, "title": None, "status": None, "priority": "critical",
            "owner_id": None, "target_at": None,
        }), update["payload_hash"])

        publish = plan_criteria_publish(scope(), CRITERIA, TASK, idempotency_key=KEY)
        self.assertEqual(postgres_hash("publish_criteria", {
            "task_id": T1, "expected_updated_at": CRITERIA["expected_updated_at"],
            "criteria": publish["payload"]["criteria"],
        }), publish["payload_hash"])
        # The version is assigned inside the function, so it must not move the hash.
        later = plan_criteria_publish(scope(), CRITERIA, TASK, idempotency_key=KEY,
                                      existing_criteria=[{"criteria_version": 7}])
        self.assertEqual(publish["payload_hash"], later["payload_hash"])

        assignment = assign()
        self.assertEqual(D1, assignment["payload"]["agent_deployment_id"])
        self.assertEqual(postgres_hash("assign_task", {
            "task_id": T1, "agent_profile_id": A1, "due_at": None,
            "expected_updated_at": ASSIGN["expected_updated_at"],
        }), assignment["payload_hash"])

    def test_a_stored_jsonb_payload_hash_replays(self):
        stored = [{
            "operation": "update_task", "idempotency_key": KEY,
            "payload_hash": postgres_hash("update_task", {
                "task_id": T1, "expected_updated_at": UPDATE["expected_updated_at"],
                "code": None, "title": None, "status": None, "priority": "critical",
                "owner_id": None, "target_at": None,
            }),
            "result": {"task_id": T1},
        }]
        replayed = plan_task_update(scope(), UPDATE, TASK, idempotency_key=KEY,
                                    criteria_versions=[1], seen_requests=stored)
        self.assertTrue(replayed["replayed"])
        self.assertEqual({"task_id": T1}, replayed["result"])

    def test_compact_json_is_not_a_stored_payload_hash(self):
        plan = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY)
        compact = hashlib.sha256(
            ("create_task\x1f" + json.dumps(plan["payload"], sort_keys=True, separators=(",", ":")))
            .encode("utf-8")
        ).hexdigest()
        self.assertNotEqual(compact, plan["payload_hash"])


class MutationDocumentTests(unittest.TestCase):
    def test_task_mutation_matches_the_contract(self):
        document = task_mutation_document(scope(), "created", dict(TASK, status="intake"))
        self.assertEqual([], validate(document, "taskMutation", CONTRACT))
        self.assertEqual([], check_mutation_document(document))

    def test_assignment_document_matches_the_contract(self):
        document = assignment_document(scope(), dict(TASK, status="assigned"), ASSIGNMENT)
        self.assertEqual([], validate(document, "taskAssignment", CONTRACT))
        self.assertEqual([], check_mutation_document(document))

    def test_mutation_returns_the_stored_projection_not_the_client_echo(self):
        document = task_mutation_document(scope(), "updated", TASK)
        self.assertEqual(task_projection(TASK), document["task"])
        self.assertNotIn("criteria_version", document["task"])

    def test_foreign_rows_are_refused(self):
        with self.assertRaises(WriteError) as caught:
            task_mutation_document(scope(), "updated", dict(TASK, workspace_id=W2))
        self.assertEqual("not_found", caught.exception.code)
        with self.assertRaises(WriteError) as caught:
            assignment_document(scope(), TASK, dict(ASSIGNMENT, work_item_id=W2))
        self.assertEqual("not_found", caught.exception.code)

    def test_rule_checker_rejects_secret_bearing_fields(self):
        document = task_mutation_document(scope(), "updated", TASK)
        document["task"]["owner_label"] = "Fictional"
        document["task"]["token_reference"] = "synthetic"
        violations = check_mutation_document(document)
        self.assertTrue(any("token_reference" in item for item in violations), violations)

    def test_audit_entry_names_fields_only(self):
        plan = plan_task_create(scope(), CREATE, PROJECT, [], idempotency_key=KEY)
        entry = audit_entry(plan, T1)
        self.assertEqual("task_created", entry["event_type"])
        self.assertEqual("work_item", entry["object_type"])
        self.assertEqual(sorted(CREATE), entry["payload"]["fields"])
        criteria_plan = plan_criteria_publish(scope(), CRITERIA, TASK, idempotency_key=KEY)
        criteria_entry = audit_entry(criteria_plan, T1)
        self.assertEqual("criteria_published", criteria_entry["event_type"])
        self.assertNotIn("criterion_text", json.dumps(criteria_entry))


class ProposalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sql = SQL_PROPOSAL.read_text(encoding="utf-8")
        # Comments explain the boundary and must not be read as statements.
        cls.statements = "\n".join(
            line for line in cls.sql.splitlines() if not line.strip().startswith("--"))

    def test_proposal_is_declared_unapplied(self):
        self.assertTrue(self.sql.startswith("-- PROPOSAL ONLY"))
        self.assertIn("Not applied", self.sql)

    def test_proposal_contains_no_grant_or_revoke_statement(self):
        # A privilege statement starts a statement; REVOKED_AT is a column.
        self.assertIsNone(re.search(r"(?mi)^\s*(GRANT|REVOKE)\b", self.statements))

    def test_proposal_admits_the_new_idempotency_operations(self):
        for operation in ("create_task", "update_task", "publish_criteria", "assign_task"):
            self.assertIn(operation, self.sql)
        self.assertIn("api_request_operation_check", self.sql)

    def test_new_functions_take_no_actor_argument(self):
        new_functions = self.sql.split("SECTION 2", 1)[1]
        self.assertNotIn("p_actor", new_functions)
        self.assertNotIn("p_principal_id", new_functions)
        self.assertEqual(4, new_functions.count("resolve_actor(n, 'human')"))

    def test_proposal_audits_and_refuses_authority_transitions(self):
        self.assertIn("append_audit", self.sql)
        for status in AUTHORITY_TASK_STATUSES:
            self.assertIn(f"'{status}'", self.sql)

    def test_criteria_are_append_only_and_assignment_is_single(self):
        self.assertIn("coalesce(max(c.criteria_version), 0) + 1", self.sql)
        self.assertIn("task already has an active assignment", self.sql)
        self.assertIn("acceptance criteria are frozen", self.sql)

    def test_assignment_requires_live_admission_and_one_deployment(self):
        self.assertIn("no live execution admission covers this profile", self.sql)
        self.assertIn("agent deployment is ambiguous or unavailable", self.sql)
        self.assertIn("b.can_execute", self.sql)

    def test_proposal_never_grants_direct_table_access(self):
        self.assertIsNone(re.search(r"(?mi)^\s*(GRANT|REVOKE)\b", self.statements))
        self.assertIn("SECURITY DEFINER", self.statements)


class ContractTests(unittest.TestCase):
    def test_task_create_is_closed_and_complete(self):
        definition = CONTRACT["$defs"]["taskCreate"]
        self.assertEqual(8, len(definition["required"]))
        self.assertEqual(set(definition["required"]), set(definition["properties"]))
        self.assertNotIn("status", definition["properties"])

    def test_criteria_publication_is_closed_and_bounded(self):
        definition = CONTRACT["$defs"]["taskCriteriaPublish"]
        self.assertIs(definition["additionalProperties"], False)
        self.assertEqual({"task_id", "expected_updated_at", "criteria"},
                         set(definition["properties"]))
        self.assertEqual(50, definition["properties"]["criteria"]["maxItems"])
        self.assertEqual(1, definition["properties"]["criteria"]["minItems"])
        self.assertEqual({"ordinal", "criterion_text", "required", "verification_method"},
                         set(CONTRACT["$defs"]["criterionInput"]["properties"]))

    def test_assignment_response_is_closed(self):
        definition = CONTRACT["$defs"]["taskAssignment"]
        self.assertEqual({"contract_version", "resource", "applied", "task", "assignment"},
                         set(definition["properties"]))
        self.assertEqual("assigned", definition["properties"]["applied"]["const"])

    def test_write_rules_are_documented_in_metadata(self):
        rules = CONTRACT["x-sam"]["task_write_rules"]
        self.assertIn("append-only", rules["criteria"])
        self.assertIn("one active assignment", rules["assignment"])
        self.assertIn("proposed, not applied", rules["functions"]["task.assign"])
        pending = CONTRACT["x-sam"]["pre_release_changes_pending_review"]["additive_optional"]
        self.assertTrue(any("task_write_rules" in item for item in pending))

    def test_module_performs_no_io(self):
        source = (ADAPTER / "task_writes.py").read_text(encoding="utf-8")
        imports = re.findall(r"(?m)^\s*(?:import|from)\s+([A-Za-z0-9_.]+)", source)
        for forbidden in ("psycopg", "sqlalchemy", "requests", "urllib", "socket", "http", "subprocess"):
            self.assertFalse([name for name in imports if name.split(".")[0] == forbidden],
                             f"{forbidden} must not be imported")


if __name__ == "__main__":
    unittest.main()
