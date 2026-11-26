"""Truthful supervision, attention and usage semantics for portal.v1.

The caller supplies rows already read through an approved route and the scope
resolved server-side. Counts are derived only from those scoped rows; nothing
is inferred from container activity, forecasts, compliance percentages, read
acknowledgments or missing baselines. Quota remains unknown because OMS records
consumption, not entitlement.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

from scoped_reads import PRIORITIES, PROJECT_STATUSES, TASK_STATUSES, ReadScope

CONTRACT_VERSION = "portal.v1"
ATTENTION_LIMIT = 50
USAGE_LIMIT = 200

APPROVAL_STATUSES = ("pending", "approved", "rejected", "cancelled", "expired")
BLOCKER_STATUSES = ("open", "working", "resolved", "accepted", "closed")
OPEN_BLOCKER_STATUSES = ("open", "working")
TERMINAL_TASK_STATUSES = ("done", "cancelled", "archived")
IN_PROGRESS_TASK_STATUSES = ("assigned", "in_progress")
ACTIVE_PROJECT_STATUSES = ("active",)
PRIORITY_RANK = {"critical": 0, "high": 1, "normal": 2, "low": 3}

USAGE_UNITS = {
    "input_tokens": "input_tokens",
    "output_tokens": "output_tokens",
    "cached_tokens": "cached_tokens",
}
USAGE_COLUMNS = ("input_tokens", "output_tokens", "cached_tokens")
QUOTA = {"status": "unknown", "basis": "no entitlement or quota source in OMS"}


class SupervisionError(Exception):
    """A refusal that carries no row content."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _timestamp(value: Any, field_name: str) -> datetime:
    if type(value) is not str:
        raise SupervisionError("invalid_supervision_row", f"{field_name} is not an RFC 3339 string.")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise SupervisionError("invalid_supervision_row", f"{field_name} has no offset.")
    return parsed.astimezone(timezone.utc)


def _enum(value: Any, allowed: Sequence[str], field_name: str) -> str:
    if value not in allowed:
        raise SupervisionError("invalid_supervision_row", f"{field_name} is not a known value.")
    return value


def _rows(rows: Mapping[str, Any], key: str) -> list[Mapping[str, Any]]:
    value = rows.get(key, [])
    if type(value) is not list or any(type(row) is not dict for row in value):
        raise SupervisionError("invalid_supervision_row", "Supervision rows must be a list of objects.")
    return value


def _title(value: Any) -> str:
    text = str(value) if value is not None else ""
    if not text.strip():
        raise SupervisionError("invalid_supervision_row", "An attention subject has no title.")
    return text[:240]


def _priority(value: Any) -> str | None:
    if value is None:
        return None
    return _enum(value, PRIORITIES, "priority")


def _scoped(scope: ReadScope, rows: Mapping[str, Any]) -> dict:
    projects = []
    for row in _rows(rows, "projects"):
        if row.get("workspace_id") != scope.workspace_id:
            continue
        _enum(row.get("status"), PROJECT_STATUSES, "project status")
        _enum(row.get("priority"), PRIORITIES, "project priority")
        projects.append(row)

    project_ids = {row["id"] for row in projects}
    tasks = []
    for row in _rows(rows, "tasks"):
        if row.get("workspace_id") != scope.workspace_id:
            continue
        project_id = row.get("project_id")
        if project_id is not None and project_id not in project_ids:
            continue
        _enum(row.get("status"), TASK_STATUSES, "task status")
        _enum(row.get("priority"), PRIORITIES, "task priority")
        tasks.append(row)

    task_ids = {row["id"] for row in tasks}
    approvals = []
    for row in _rows(rows, "approvals"):
        if row.get("workspace_id") != scope.workspace_id:
            continue
        project_id = row.get("project_id")
        if project_id is not None and project_id not in project_ids:
            continue
        _enum(row.get("status"), APPROVAL_STATUSES, "approval status")
        approvals.append(row)

    blockers = []
    for row in _rows(rows, "blockers"):
        if row.get("work_item_id") not in task_ids:
            continue
        _enum(row.get("status"), BLOCKER_STATUSES, "blocker status")
        blockers.append(row)

    return {"projects": projects, "tasks": tasks, "approvals": approvals, "blockers": blockers}


def _attention(scoped: Mapping[str, Any], as_of: datetime) -> list[dict]:
    tasks_by_id = {row["id"]: row for row in scoped["tasks"]}
    projects_by_id = {row["id"]: row for row in scoped["projects"]}
    items: dict[tuple[str, str], dict] = {}

    def add(category: str, subject_type: str, subject_id: str, project_id: str | None,
            title: Any, priority: str | None, due_at: str | None, age_days: int | None) -> None:
        key = (category, subject_id)
        if key in items:
            return
        items[key] = {
            "id": subject_id,
            "category": category,
            "subject_type": subject_type,
            "subject_id": subject_id,
            "project_id": project_id,
            "title": _title(title),
            "priority": priority,
            "due_at": due_at,
            "age_days": age_days,
        }

    blocked_tasks: set[str] = set()
    for task in scoped["tasks"]:
        if task["status"] != "blocked":
            continue
        blocked_tasks.add(task["id"])
        add("blocked_task", "task", task["id"], task.get("project_id"), task.get("title"),
            _priority(task.get("priority")), None, None)

    for task in scoped["tasks"]:
        if task["id"] in blocked_tasks or task["status"] in TERMINAL_TASK_STATUSES:
            continue
        target_at = task.get("target_at")
        if target_at is None:
            continue
        if _timestamp(target_at, "target_at") < as_of:
            add("overdue_task", "task", task["id"], task.get("project_id"), task.get("title"),
                _priority(task.get("priority")), target_at, None)

    for project in scoped["projects"]:
        if project["status"] != "blocked":
            continue
        add("blocked_project", "project", project["id"], project["id"], project.get("name"),
            _priority(project.get("priority")), None, None)

    for approval in scoped["approvals"]:
        if approval["status"] != "pending":
            continue
        project = projects_by_id.get(approval.get("project_id"))
        requested_at = approval.get("requested_at")
        age = None
        if requested_at is not None:
            age = max(0, (as_of - _timestamp(requested_at, "requested_at")).days)
        add("pending_approval", "approval_request", approval["id"], approval.get("project_id"),
            approval.get("requested_action"), _priority(project.get("priority")) if project else None,
            approval.get("due_at"), age)

    for blocker in scoped["blockers"]:
        if blocker["status"] not in OPEN_BLOCKER_STATUSES:
            continue
        task = tasks_by_id[blocker["work_item_id"]]
        opened_at = blocker.get("opened_at")
        age = max(0, (as_of - _timestamp(opened_at, "opened_at")).days) if opened_at is not None else None
        add("open_blocker", "blocker", blocker["id"], task.get("project_id"), blocker.get("title"),
            _priority(task.get("priority")), None, age)

    def sort_key(item: Mapping[str, Any]):
        rank = PRIORITY_RANK.get(item["priority"], len(PRIORITY_RANK))
        due = _timestamp(item["due_at"], "due_at").timestamp() if item["due_at"] else float("inf")
        return (rank, due, item["subject_id"])

    return sorted(items.values(), key=sort_key)


def supervision_document(scope: ReadScope, rows: Mapping[str, Any], *, mode: str = "snapshot") -> dict:
    """Return a contract-valid supervision document for one authorized workspace."""
    if mode not in ("snapshot", "live"):
        raise ValueError("mode must be 'snapshot' or 'live'")
    scope.require(scope.workspace_id)
    scoped = _scoped(scope, rows)

    summary = {
        "project_count": len(scoped["projects"]),
        "active_project_count": sum(1 for row in scoped["projects"] if row["status"] in ACTIVE_PROJECT_STATUSES),
        "task_in_progress_count": sum(1 for row in scoped["tasks"] if row["status"] in IN_PROGRESS_TASK_STATUSES),
        "blocked_task_count": sum(1 for row in scoped["tasks"] if row["status"] == "blocked"),
        "pending_decision_count": sum(1 for row in scoped["approvals"] if row["status"] == "pending"),
        "basis": "scoped_rows",
    }
    items = _attention(scoped, scope.as_of)

    return {
        "contract_version": CONTRACT_VERSION,
        "resource": "supervision",
        "generated_at": _iso(scope.as_of),
        "provenance": {
            "source": "postgresql:oms",
            "contract_version": CONTRACT_VERSION,
            "mode": mode,
            "authorization": "server_authorized_scope",
            "scope": {"label": scope.label, "workspace_id": scope.workspace_id},
            "observed_at": _iso(scope.as_of),
            "read_only": True,
        },
        "summary": summary,
        "items": items[:ATTENTION_LIMIT],
        "items_limit": ATTENTION_LIMIT,
        "truncated": len(items) > ATTENTION_LIMIT,
    }


def _usage_observations(rows: Sequence[Mapping[str, Any]], scope: ReadScope, window: Mapping[str, Any],
                        stale_after_seconds: int) -> tuple[list[dict], int, int]:
    start = _timestamp(window["start"], "window.start")
    end = _timestamp(window["end"], "window.end")
    if start >= end:
        raise SupervisionError("invalid_request", "The usage window is empty or inverted.")

    observations: list[dict] = []
    excluded = 0
    unknown_rows = 0
    for row in rows:
        observed_at = _timestamp(row.get("observed_at"), "observed_at")
        if not start <= observed_at < end:
            excluded += 1
            continue
        amounts = {unit: row.get(column) for unit, column in USAGE_UNITS.items()}
        if all(value is None for value in amounts.values()):
            unknown_rows += 1
            continue
        cost_amount = row.get("reported_cost")
        cost = {
            "amount": None if cost_amount is None else str(cost_amount),
            "currency": row.get("currency") if cost_amount is not None else None,
            "basis": row.get("cost_basis") if cost_amount is not None else None,
        }
        for unit, value in amounts.items():
            if value is None:
                continue
            if type(value) is not int or value < 0:
                raise SupervisionError("invalid_supervision_row", "A token quantity is not a non-negative integer.")
            state = "stale" if (scope.as_of - observed_at).total_seconds() > stale_after_seconds else "observed"
            observations.append({
                "id": row["id"],
                "provider_id": row.get("provider_id"),
                "model_id": row.get("model_catalog_id"),
                "unit": unit,
                "quantity": value,
                "state": state,
                "observed_at": _iso(observed_at),
                "cost": cost,
            })
        if amounts["input_tokens"] is None and amounts["output_tokens"] is None and amounts["cached_tokens"] is None:
            unknown_rows += 1
    observations.sort(key=lambda item: (item["observed_at"], item["id"], item["unit"]))
    return observations, excluded, unknown_rows


def usage_document(scope: ReadScope, rows: Sequence[Mapping[str, Any]], *, window: Mapping[str, Any],
                   stale_after_seconds: int = 86400, mode: str = "snapshot") -> dict:
    """Return a contract-valid usage document that never mixes units or windows."""
    if mode not in ("snapshot", "live"):
        raise ValueError("mode must be 'snapshot' or 'live'")
    if type(stale_after_seconds) is not int or stale_after_seconds < 0:
        raise SupervisionError("invalid_request", "stale_after_seconds must be a non-negative integer.")
    scope.require(scope.workspace_id)
    observations, excluded, unknown_rows = _usage_observations(rows, scope, window, stale_after_seconds)

    units = {item["unit"] for item in observations}
    if not observations:
        aggregate = {"count": None, "basis": "unavailable", "unit": None,
                     "window_name": None, "quantity": None, "cost_aggregation": "not_aggregated"}
    elif len(units) > 1:
        aggregate = {"count": None, "basis": "mixed_units_windows", "unit": None,
                     "window_name": None, "quantity": None, "cost_aggregation": "not_aggregated"}
    elif any(item["quantity"] is None for item in observations):
        aggregate = {"count": None, "basis": "incomplete", "unit": None,
                     "window_name": None, "quantity": None, "cost_aggregation": "not_aggregated"}
    else:
        aggregate = {
            "count": len(observations),
            "basis": "same_unit_window",
            "unit": next(iter(units)),
            "window_name": window["label"],
            "quantity": sum(item["quantity"] for item in observations),
            "cost_aggregation": "not_aggregated",
        }

    return {
        "contract_version": CONTRACT_VERSION,
        "resource": "usage",
        "generated_at": _iso(scope.as_of),
        "provenance": {
            "source": "postgresql:oms",
            "contract_version": CONTRACT_VERSION,
            "mode": mode,
            "authorization": "server_authorized_scope",
            "scope": {"label": scope.label, "workspace_id": scope.workspace_id},
            "observed_at": _iso(scope.as_of),
            "read_only": True,
        },
        "window": {"start": _iso(_timestamp(window["start"], "window.start")),
                   "end": _iso(_timestamp(window["end"], "window.end")),
                   "label": str(window["label"])[:40]},
        "stale_after_seconds": stale_after_seconds,
        "observations": observations[:USAGE_LIMIT],
        "aggregate": aggregate,
        "quota": dict(QUOTA),
        "excluded_count": excluded,
        "unknown_rows": unknown_rows,
        "truncated": len(observations) > USAGE_LIMIT,
    }


def check_usage_document(document: Mapping[str, Any]) -> list[str]:
    """Cross-field rules that JSON Schema cannot express."""
    violations = []
    aggregate = document.get("aggregate", {})
    if aggregate.get("quantity") is not None and aggregate.get("basis") != "same_unit_window":
        violations.append("aggregate.quantity: a combined quantity requires one unit and one window")
    if aggregate.get("basis") == "same_unit_window" and aggregate.get("count") is None:
        violations.append("aggregate.count: a combined quantity requires a count")
    if any(item.get("state") == "unknown" for item in document.get("observations", [])):
        if aggregate.get("basis") == "same_unit_window":
            violations.append("aggregate.basis: unknown observations cannot be summed")
    quota = document.get("quota", {})
    if quota.get("status") != "unknown":
        violations.append("quota.status: remaining quota is unknown, not a measured value")
    stack = [document]
    while stack:
        node = stack.pop()
        if type(node) is dict:
            for key, value in node.items():
                if "remaining" in key or key.startswith("quota_"):
                    violations.append(f"{key}: quota values must not be presented")
                stack.append(value)
        elif type(node) is list:
            stack.extend(node)
    return violations


__all__ = [
    "ATTENTION_LIMIT", "USAGE_LIMIT", "SupervisionError", "check_usage_document",
    "supervision_document", "usage_document",
]
