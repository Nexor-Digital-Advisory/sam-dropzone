"""Isolated supervision, attention and usage semantics tests.

All rows are synthetic. No PostgreSQL, HTTP client or provider API is used;
passing here proves reconciliation, deduplication and honest unknowns only.
"""

import copy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
ADAPTER = ROOT / "apps" / "sam-oms-portal-adapter"
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
sys.path.insert(0, str(ADAPTER))
sys.path.insert(0, str(CONTRACT_DIR))
from scoped_reads import Membership, ReadScope, ScopeError  # noqa: E402
from supervision import (  # noqa: E402
    SupervisionError, check_usage_document, supervision_document, usage_document,
)
from validate_contract import load_contract, validate  # noqa: E402

CONTRACT = load_contract()
AS_OF = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
W1 = "90000000-0000-4000-8000-000000000010"
W2 = "90000000-0000-4000-8000-000000000011"
HUMAN = "90000000-0000-4000-8000-000000000020"
P1 = "90000000-0000-4000-8000-000000000101"
P2 = "90000000-0000-4000-8000-000000000102"
P3 = "90000000-0000-4000-8000-000000000103"
P9 = "90000000-0000-4000-8000-000000000109"
T1 = "90000000-0000-4000-8000-000000000201"
T2 = "90000000-0000-4000-8000-000000000202"
T3 = "90000000-0000-4000-8000-000000000203"
T4 = "90000000-0000-4000-8000-000000000204"
T5 = "90000000-0000-4000-8000-000000000205"
T6 = "90000000-0000-4000-8000-000000000206"
T7 = "90000000-0000-4000-8000-000000000207"
A1 = "90000000-0000-4000-8000-000000000301"
A2 = "90000000-0000-4000-8000-000000000302"
A3 = "90000000-0000-4000-8000-000000000303"
A4 = "90000000-0000-4000-8000-000000000304"
B1 = "90000000-0000-4000-8000-000000000401"
B2 = "90000000-0000-4000-8000-000000000402"
B3 = "90000000-0000-4000-8000-000000000403"
B4 = "90000000-0000-4000-8000-000000000404"


def project(pid, status, priority, workspace=W1, name="Fictional project"):
    return {"id": pid, "workspace_id": workspace, "name": name, "status": status,
            "priority": priority, "updated_at": "2026-11-20T00:00:00Z"}


def task(tid, status, priority, project_id=P1, workspace=W1, target_at=None):
    return {"id": tid, "workspace_id": workspace, "project_id": project_id,
            "title": f"Fictional task {tid[-3:]}", "status": status, "priority": priority,
            "target_at": target_at, "updated_at": "2026-11-20T00:00:00Z"}


def approval(aid, status, project_id=P1, requested_at="2026-11-24T12:00:00Z"):
    return {"id": aid, "workspace_id": W1, "project_id": project_id,
            "requested_action": f"Fictional action {aid[-3:]}", "status": status,
            "requested_at": requested_at, "due_at": None}


def blocker(bid, status, work_item_id=T1, opened_at="2026-11-23T12:00:00Z"):
    return {"id": bid, "work_item_id": work_item_id, "title": f"Fictional blocker {bid[-3:]}",
            "status": status, "opened_at": opened_at}


ROWS = {
    "projects": [project(P1, "active", "high"), project(P2, "blocked", "critical"),
                 project(P3, "blocked", "normal"),
                 project(P9, "active", "high", workspace=W2)],
    "tasks": [
        task(T1, "in_progress", "high", target_at="2026-12-01T00:00:00Z"),
        task(T2, "blocked", "high", target_at="2026-11-01T00:00:00Z"),
        task(T3, "ready", "normal", target_at="2026-11-01T00:00:00Z"),
        task(T4, "done", "high", target_at="2026-11-01T00:00:00Z"),
        task(T5, "in_progress", "normal", project_id=P3),
        task(T6, "in_progress", "high", workspace=W2),
        task(T7, "in_progress", "high", project_id=P9),
    ],
    "approvals": [approval(A1, "pending"), approval(A2, "approved"),
                  approval(A3, "pending", project_id=None),
                  approval(A4, "pending", project_id=P9)],
    "blockers": [blocker(B1, "open", T1), blocker(B2, "working", T3),
                 blocker(B3, "resolved", T1), blocker(B4, "open", T6)],
}

WINDOW = {"start": "2026-11-19T00:00:00Z", "end": "2026-11-26T00:00:00Z", "label": "Week of 2026-11-19"}


def scope(*, selected=W1, end=None):
    membership = Membership(
        principal_id=HUMAN, workspace_id=W1, role_code="sponsor",
        valid_from=AS_OF - timedelta(days=30), valid_until=end,
    )
    return ReadScope(human_id=HUMAN, workspace_id=selected, role_codes=("sponsor",),
                     memberships=(membership,), as_of=AS_OF)


def usage_row(uid, tokens, observed_at="2026-11-25T10:00:00Z", **extra):
    row = {"id": uid, "provider_id": None, "model_catalog_id": None,
           "input_tokens": tokens, "output_tokens": None, "cached_tokens": None,
           "reported_cost": None, "currency": "USD", "cost_basis": None,
           "observed_at": observed_at}
    row.update(extra)
    return row


class SupervisionTests(unittest.TestCase):
    def test_document_matches_the_contract(self):
        document = supervision_document(scope(), ROWS)
        self.assertEqual([], validate(document, "supervisionResponse", CONTRACT))

    def test_counts_reconcile_with_scoped_rows(self):
        document = supervision_document(scope(), ROWS)
        self.assertEqual(
            {"project_count": 3, "active_project_count": 1, "task_in_progress_count": 2,
             "blocked_task_count": 1, "pending_decision_count": 2, "basis": "scoped_rows"},
            document["summary"],
        )
        self.assertEqual(8, len(document["items"]))
        self.assertFalse(document["truncated"])

    def test_categories_and_subjects_are_the_expected_ones(self):
        items = supervision_document(scope(), ROWS)["items"]
        pairs = {(item["category"], item["subject_id"]) for item in items}
        self.assertEqual(
            {("blocked_project", P2), ("blocked_project", P3), ("blocked_task", T2),
             ("pending_approval", A1), ("pending_approval", A3), ("open_blocker", B1),
             ("open_blocker", B2), ("overdue_task", T3)},
            pairs,
        )

    def test_duplicate_rows_do_not_duplicate_attention(self):
        rows = copy.deepcopy(ROWS)
        rows["blockers"].append(copy.deepcopy(rows["blockers"][0]))
        rows["approvals"].append(copy.deepcopy(rows["approvals"][0]))
        items = supervision_document(scope(), rows)["items"]
        keys = [(item["category"], item["subject_id"]) for item in items]
        self.assertEqual(len(keys), len(set(keys)))

    def test_blocked_task_suppresses_its_overdue_item_and_terminal_tasks_are_ignored(self):
        items = supervision_document(scope(), ROWS)["items"]
        overdue = [item["subject_id"] for item in items if item["category"] == "overdue_task"]
        self.assertEqual([T3], overdue)
        self.assertNotIn(T4, [item["subject_id"] for item in items])

    def test_only_pending_approvals_and_open_blockers_are_attention(self):
        items = supervision_document(scope(), ROWS)["items"]
        self.assertNotIn(A2, [item["subject_id"] for item in items])
        self.assertNotIn(B3, [item["subject_id"] for item in items])

    def test_cross_scope_rows_never_leak(self):
        document = supervision_document(scope(), ROWS)
        dumped = json.dumps(document)
        for forbidden in (P9, T6, T7, A4, B4):
            self.assertNotIn(forbidden, dumped)
        self.assertEqual(3, document["summary"]["project_count"])

    def test_approval_without_project_has_unknown_priority_not_invented(self):
        items = supervision_document(scope(), ROWS)["items"]
        without_project = [item for item in items if item["subject_id"] == A3]
        self.assertEqual(1, len(without_project))
        self.assertIsNone(without_project[0]["priority"])
        self.assertIsNone(without_project[0]["project_id"])

    def test_attention_order_is_priority_then_due_then_id(self):
        items = supervision_document(scope(), ROWS)["items"]
        self.assertEqual("blocked_project", items[0]["category"])
        self.assertEqual("critical", items[0]["priority"])
        ranks = [{"critical": 0, "high": 1, "normal": 2, "low": 3}.get(item["priority"], 4) for item in items]
        self.assertEqual(sorted(ranks), ranks)

    def test_item_limit_and_truncation(self):
        rows = copy.deepcopy(ROWS)
        rows["projects"] = [project(f"90000000-0000-4000-8000-00000000{index:04d}", "blocked", "normal")
                            for index in range(60)]
        document = supervision_document(scope(), rows)
        self.assertEqual(50, len(document["items"]))
        self.assertTrue(document["truncated"])
        self.assertEqual([], validate(document, "supervisionResponse", CONTRACT))

    def test_attention_is_read_only(self):
        document = supervision_document(scope(), ROWS)
        stack = [document]
        while stack:
            node = stack.pop()
            if type(node) is dict:
                for key, value in node.items():
                    for forbidden in ("approve", "action", "decide", "authority"):
                        self.assertNotIn(forbidden, key.lower())
                    stack.append(value)
            elif type(node) is list:
                stack.extend(node)

    def test_unknown_status_is_refused(self):
        rows = copy.deepcopy(ROWS)
        rows["tasks"][0]["status"] = "started"
        with self.assertRaises(SupervisionError) as raised:
            supervision_document(scope(), rows)
        self.assertEqual("invalid_supervision_row", raised.exception.code)

    def test_scope_is_required(self):
        with self.assertRaises(ScopeError):
            supervision_document(scope(end=AS_OF - timedelta(seconds=1)), ROWS)
        with self.assertRaises(ScopeError):
            supervision_document(scope(selected=W2), ROWS)

    def test_mode_is_validated(self):
        with self.assertRaises(ValueError):
            supervision_document(scope(), ROWS, mode="mock")
        self.assertEqual("live", supervision_document(scope(), ROWS, mode="live")["provenance"]["mode"])

    def test_empty_scope_is_an_honest_zero(self):
        document = supervision_document(scope(), {"projects": [], "tasks": [], "approvals": [], "blockers": []})
        self.assertEqual(0, document["summary"]["project_count"])
        self.assertEqual([], document["items"])
        self.assertFalse(document["truncated"])
        self.assertEqual([], validate(document, "supervisionResponse", CONTRACT))

    def test_deferred_metrics_do_not_exist(self):
        document = supervision_document(scope(), ROWS)
        for absent in ("forecast", "compliance", "acknowledgment", "unread", "baseline_variance"):
            self.assertNotIn(absent, document["summary"])


class UsageTests(unittest.TestCase):
    def document(self, rows, **kwargs):
        return usage_document(scope(), rows, window=WINDOW, **kwargs)

    def test_document_matches_the_contract(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 1000),
                                  usage_row("90000000-0000-4000-8000-000000000602", 500)])
        self.assertEqual([], validate(document, "usageResponse", CONTRACT))
        self.assertEqual([], check_usage_document(document))

    def test_same_unit_and_window_is_summed_with_its_count(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 1000),
                                  usage_row("90000000-0000-4000-8000-000000000602", 500)])
        self.assertEqual({"count": 2, "basis": "same_unit_window", "unit": "input_tokens",
                          "window_name": WINDOW["label"], "quantity": 1500,
                          "cost_aggregation": "not_aggregated"}, document["aggregate"])

    def test_different_units_are_never_combined(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 1000),
                                  usage_row("90000000-0000-4000-8000-000000000602", 7, output_tokens=7, input_tokens=None)])
        self.assertEqual("mixed_units_windows", document["aggregate"]["basis"])
        self.assertIsNone(document["aggregate"]["quantity"])
        self.assertIsNone(document["aggregate"]["unit"])
        self.assertIsNone(document["aggregate"]["count"])
        self.assertEqual([], check_usage_document(document))

    def test_cost_is_per_observation_and_never_summed(self):
        rows = [usage_row("90000000-0000-4000-8000-000000000601", 1000, reported_cost="0.01000000",
                          cost_basis="measured", currency="USD"),
                usage_row("90000000-0000-4000-8000-000000000602", 1000, reported_cost="0.90000000",
                          cost_basis="estimated", currency="EUR")]
        document = self.document(rows)
        self.assertEqual(2000, document["aggregate"]["quantity"])
        dumped = json.dumps(document["aggregate"])
        self.assertNotIn("0.01000000", dumped)
        self.assertNotIn("EUR", dumped)
        currencies = {item["cost"]["currency"] for item in document["observations"]}
        self.assertEqual({"USD", "EUR"}, currencies)

    def test_row_without_token_quantity_is_unknown_not_zero(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", None, input_tokens=None)])
        self.assertEqual(1, document["unknown_rows"])
        self.assertEqual("unavailable", document["aggregate"]["basis"])
        self.assertEqual([], document["observations"])

    def test_quota_is_always_unknown(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 10)])
        self.assertEqual({"status": "unknown", "basis": "no entitlement or quota source in OMS"}, document["quota"])
        self.assertNotIn("remaining", json.dumps(document).lower())

    def test_stale_observation_is_marked(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 10,
                                            observed_at="2026-11-20T00:00:00Z")])
        self.assertEqual("stale", document["observations"][0]["state"])

    def test_rows_outside_the_window_are_excluded_and_counted(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 10),
                                  usage_row("90000000-0000-4000-8000-000000000602", 10,
                                            observed_at="2026-11-26T00:00:00Z")])
        self.assertEqual(1, document["excluded_count"])
        self.assertEqual(1, len(document["observations"]))

    def test_observation_limit_and_truncation(self):
        rows = [usage_row(f"90000000-0000-4000-8000-000000{index:06d}", 1) for index in range(201)]
        document = self.document(rows)
        self.assertEqual(200, len(document["observations"]))
        self.assertTrue(document["truncated"])

    def test_invalid_window_or_threshold_is_refused(self):
        with self.assertRaises(SupervisionError) as inverted:
            usage_document(scope(), [], window={"start": WINDOW["end"], "end": WINDOW["start"], "label": "x"})
        self.assertEqual("invalid_request", inverted.exception.code)
        with self.assertRaises(SupervisionError):
            self.document([], stale_after_seconds=-1)
        with self.assertRaises(ValueError):
            self.document([], mode="mock")

    def test_rule_checker_rejects_a_combined_unknown(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 10)])
        document["aggregate"]["quantity"] = 10
        document["aggregate"]["basis"] = "mixed_units_windows"
        self.assertTrue(check_usage_document(document))

    def test_rule_checker_rejects_a_fabricated_quota(self):
        document = self.document([usage_row("90000000-0000-4000-8000-000000000601", 10)])
        document["quota"] = {"status": "unknown", "basis": "no entitlement or quota source in OMS",
                             "remaining_quota": 0}
        self.assertTrue(check_usage_document(document))

    def test_scope_is_required(self):
        with self.assertRaises(ScopeError):
            usage_document(scope(selected=W2), [], window=WINDOW)


class SupervisionContractTests(unittest.TestCase):
    def test_attention_priority_may_be_unknown(self):
        self.assertIn(None, CONTRACT["$defs"]["attentionItem"]["properties"]["priority"]["enum"])

    def test_usage_definitions_are_closed_and_required(self):
        for name in ("usageObservation", "usageAggregate", "usageResponse"):
            definition = CONTRACT["$defs"][name]
            with self.subTest(name=name):
                self.assertIs(definition["additionalProperties"], False)
                self.assertEqual(set(definition["properties"]), set(definition["required"]))

    def test_units_and_quota_are_fixed(self):
        self.assertEqual(["input_tokens", "output_tokens", "cached_tokens"],
                         CONTRACT["$defs"]["usageObservation"]["properties"]["unit"]["enum"])
        self.assertEqual("unknown", CONTRACT["$defs"]["usageResponse"]["properties"]["quota"]["properties"]["status"]["const"])
        self.assertEqual(["usage_summary.input_tokens", "usage_summary.output_tokens", "usage_summary.cached_tokens"],
                         [CONTRACT["x-sam"]["usage_units"][unit] for unit in
                          ("input_tokens", "output_tokens", "cached_tokens")])

    def test_usage_columns_exist_in_the_reference(self):
        ddl = (ROOT / "reference" / "oms" / "baseline_schema.sql").read_text(encoding="utf-8")
        block = ddl.split("CREATE TABLE oms.usage_summary (", 1)[1].split("\n);", 1)[0]
        columns = {line.strip().split()[0] for line in block.splitlines()
                   if line.strip() and not line.strip().startswith("CONSTRAINT")}
        for source in CONTRACT["x-sam"]["usage_units"].values():
            self.assertIn(source.split(".", 1)[1], columns)

    def test_additions_are_declared_pending_consumer_review(self):
        pending = CONTRACT["x-sam"]["pre_release_changes_pending_review"]["additive_optional"]
        self.assertTrue(any("usage" in item for item in pending))
        widenings = CONTRACT["x-sam"]["pre_release_changes_pending_review"]["consumer_visible_widenings"]
        self.assertTrue(any("priority" in item for item in widenings))

    def test_module_performs_no_io(self):
        source = (ADAPTER / "supervision.py").read_text(encoding="utf-8")
        for forbidden in ("psycopg", "sqlalchemy", "requests", "urllib", "socket", "http.client", "subprocess"):
            self.assertNotIn(forbidden, source)


if __name__ == "__main__":
    unittest.main()
