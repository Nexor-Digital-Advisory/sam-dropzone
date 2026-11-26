"""Task, criteria and assignment write commands for portal.v1, without I/O.

The service layer resolves the human, the workspace, the stored rows and the
agent eligibility facts, then executes the proposed functions in
``infra/vps/migrations/proposals/portal-v1/0003_portal_v1_task_writes.sql``.
This module only decides whether a command is admissible and how its result is
shaped, so an ordinary edit can never close, approve or self-assign work.
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

from project_writes import SERVER_DERIVED_FIELDS, WriteError
from scoped_reads import PRIORITIES, TASK_STATUSES, WORK_TYPES, ScopeError, task_projection

CONTRACT_VERSION = "portal.v1"

TASK_CREATE_FIELDS = (
    "workspace_id", "project_id", "code", "title", "work_type", "priority", "owner_id", "target_at",
)
TASK_UPDATE_FIELDS = (
    "task_id", "expected_updated_at", "code", "title", "status", "priority", "owner_id", "target_at",
)
TASK_CHANGE_FIELDS = ("code", "title", "status", "priority", "owner_id", "target_at")

CRITERIA_FIELDS = ("task_id", "expected_updated_at", "criteria")
CRITERION_FIELDS = ("ordinal", "criterion_text", "required", "verification_method")
ASSIGN_FIELDS = ("task_id", "agent_profile_id", "due_at", "expected_updated_at")

# States that only the assignment, execution, review or human decision boundary
# may produce. An ordinary edit cannot reach them.
AUTHORITY_TASK_STATUSES = (
    "assigned", "in_progress", "in_review", "partially_accepted",
    "awaiting_final_approval", "done", "cancelled", "archived",
)
EDITABLE_TASK_STATUSES = ("intake", "triage", "planned", "awaiting_approval", "ready", "blocked")
# Criteria are frozen once execution or review starts, so a reviewer can never be
# pointed at a different version of the criteria than the one that was worked.
CRITERIA_EDITABLE_STATUSES = ("intake", "triage", "planned", "awaiting_approval", "ready", "blocked")
ASSIGNABLE_STATUSES = ("intake", "triage", "planned", "ready")

VERIFICATION_METHODS = ("review", "automated", "demonstration", "measurement", "other")
MAX_CRITERIA = 50
MAX_CRITERION_TEXT = 2000
MAX_ACTIVE_ASSIGNMENTS = 1

IDEMPOTENCY_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:~-]{15,127}$")
IDEMPOTENCY_MAX = 128
SECRET_MARKERS = ("secret", "password", "token", "api_key", "private_key", "dsn", "connection_string")


def _is_uuid(value: Any) -> bool:
    if type(value) is not str:
        return False
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _instant(value: Any, field_name: str) -> datetime:
    if type(value) is not str:
        raise WriteError("invalid_request", f"{field_name} must be an RFC 3339 string.", field_name)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise WriteError("invalid_request", f"{field_name} must be an RFC 3339 string.", field_name) from None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise WriteError("invalid_request", f"{field_name} must include an explicit offset.", field_name)
    return parsed.astimezone(timezone.utc)


def _text(value: Any, field_name: str, minimum: int, maximum: int) -> str:
    if type(value) is not str:
        raise WriteError("invalid_request", f"{field_name} must be a string.", field_name)
    if len(value) < minimum or len(value) > maximum:
        raise WriteError("invalid_request", f"{field_name} must be {minimum} to {maximum} characters.", field_name)
    if minimum > 0 and not value.strip():
        raise WriteError("invalid_request", f"{field_name} must not be blank.", field_name)
    return value


def _optional_text(value: Any, field_name: str, maximum: int) -> str | None:
    if value is None:
        return None
    return _text(value, field_name, 1, maximum)


def _optional_uuid(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    if not _is_uuid(value):
        raise WriteError("invalid_request", f"{field_name} must be a canonical UUID or null.", field_name)
    return value


def _required_uuid(value: Any, field_name: str) -> str:
    if not _is_uuid(value):
        raise WriteError("invalid_request", f"{field_name} must be a canonical UUID.", field_name)
    return value


def _optional_instant(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    _instant(value, field_name)
    return value


def _closed(payload: Any, allowed: Sequence[str], resource: str) -> dict:
    if type(payload) is not dict:
        raise WriteError("invalid_request", f"The {resource} command must be an object.")
    unexpected = set(payload) - set(allowed)
    derived = unexpected & SERVER_DERIVED_FIELDS
    if derived:
        raise WriteError("forbidden_actor_field", "Identity and authority are derived server-side.",
                         sorted(derived)[0])
    if unexpected:
        raise WriteError("unknown_field", f"Unsupported field: {sorted(unexpected)[0]}", sorted(unexpected)[0])
    return payload


def _jsonb_text(payload: Mapping[str, Any]) -> str:
    """Render a payload the way PostgreSQL renders jsonb as text.

    ``oms_private.payload_hash`` hashes ``operation || chr(31) || payload::text``,
    and jsonb text separates keys and values with ``, `` and ``: ``. A stored
    payload hash is only recognised if this module produces the same rendering.
    """
    return json.dumps(payload, sort_keys=True, separators=(", ", ": "), ensure_ascii=False)


def _canonical_hash(operation: str, payload: Mapping[str, Any]) -> str:
    material = operation + "\x1f" + _jsonb_text(payload)
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def _idempotency_key(value: Any) -> str:
    if type(value) is not str or not IDEMPOTENCY_PATTERN.match(value) or len(value) > IDEMPOTENCY_MAX:
        raise WriteError("invalid_request",
                         "The idempotency key must be 16 to 128 characters of A-Z a-z 0-9 . _ : ~ -.",
                         "idempotency_key")
    return value


def _replay(operation: str, key: str, payload_hash: str,
            seen_requests: Sequence[Mapping[str, Any]]) -> dict | None:
    for row in seen_requests:
        if row.get("operation") != operation or row.get("idempotency_key") != key:
            continue
        if row.get("payload_hash") != payload_hash:
            raise WriteError("conflict", "That idempotency key was already used with a different payload.",
                             "idempotency_key", retryable=False)
        return {"operation": operation, "replayed": True, "result": row.get("result")}
    return None


def _priority(value: Any, field_name: str = "priority") -> str:
    if value not in PRIORITIES:
        raise WriteError("invalid_request", f"{field_name} is not a supported priority.", field_name)
    return value


def _task_in_scope(scope, task: Mapping[str, Any] | None) -> Mapping[str, Any]:
    """Resolve a stored task, reporting a foreign or missing row as absent."""
    if task is None:
        raise WriteError("not_found", "The task is not available.", "task_id")
    if task.get("workspace_id") != scope.workspace_id:
        raise WriteError("not_found", "The task is not available.", "task_id")
    try:
        scope.require(task["workspace_id"])
    except ScopeError as refusal:
        raise WriteError("out_of_scope", str(refusal), "task_id") from None
    return task


def _check_version(task: Mapping[str, Any], expected_updated_at: str) -> None:
    if _instant(task.get("updated_at"), "updated_at") != _instant(expected_updated_at, "expected_updated_at"):
        raise WriteError("version_mismatch",
                         "The task changed since it was read; reload before editing.",
                         "expected_updated_at")


def normalize_task_create(scope, payload: Any, project: Mapping[str, Any] | None) -> dict:
    """Validate a taskCreate document; the workspace always comes from the scope."""
    command = _closed(payload, TASK_CREATE_FIELDS, "task.create")
    missing = [field for field in TASK_CREATE_FIELDS if field not in command]
    if missing:
        raise WriteError("invalid_request", f"Missing field: {missing[0]}", missing[0])
    try:
        scope.require(command["workspace_id"])
    except ScopeError as refusal:
        raise WriteError("out_of_scope", str(refusal), "workspace_id") from None

    project_id = _optional_uuid(command["project_id"], "project_id")
    code = _optional_text(command["code"], "code", 120)
    work_type = command["work_type"]
    if work_type not in WORK_TYPES:
        raise WriteError("invalid_request", "work_type is not a supported work type.", "work_type")
    if project_id is None and (code is None or work_type == "task"):
        # Mirrors oms.work_item_check: a task without a project needs a code.
        raise WriteError("invalid_request",
                         "A task without a project needs a code and a non-task work type.",
                         "project_id")
    if project_id is not None:
        if project is None or project.get("workspace_id") != scope.workspace_id:
            raise WriteError("not_found", "The project is not available.", "project_id")
        if project.get("status") in ("archived", "cancelled"):
            raise WriteError("conflict", "That project does not accept new tasks.", "project_id")

    return {
        "workspace_id": command["workspace_id"],
        "project_id": project_id,
        "code": code,
        "title": _text(command["title"], "title", 1, 240),
        "work_type": work_type,
        "priority": _priority(command["priority"]),
        "owner_id": _optional_uuid(command["owner_id"], "owner_id"),
        "target_at": _optional_instant(command["target_at"], "target_at"),
    }


def plan_task_create(scope, payload: Any, project: Mapping[str, Any] | None,
                     existing_tasks: Sequence[Mapping[str, Any]], *,
                     idempotency_key: Any,
                     seen_requests: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Return the create plan, or the stored result when the key replays."""
    command = normalize_task_create(scope, payload, project)
    key = _idempotency_key(idempotency_key)
    payload_hash = _canonical_hash("create_task", command)
    replayed = _replay("create_task", key, payload_hash, seen_requests)
    if replayed is not None:
        return replayed
    if command["code"] is not None:
        for row in existing_tasks:
            if row.get("workspace_id") != command["workspace_id"]:
                continue
            if row.get("code") == command["code"]:
                raise WriteError("conflict", "A task with that code already exists in this workspace.", "code")
    return {
        "operation": "create_task",
        "replayed": False,
        "workspace_id": command["workspace_id"],
        "payload": command,
        "payload_hash": payload_hash,
        "idempotency_key": key,
        "sql_function": "oms.create_work_item",
        "initial_status": "intake",
    }


def normalize_task_update(scope, payload: Any, task: Mapping[str, Any] | None,
                          criteria_versions: Sequence[int] = ()) -> dict:
    """Validate a taskUpdate document against the stored task row."""
    command = _closed(payload, TASK_UPDATE_FIELDS, "task.update")
    missing = [field for field in ("task_id", "expected_updated_at") if field not in command]
    if missing:
        raise WriteError("invalid_request", f"Missing field: {missing[0]}", missing[0])
    if len(command) < 3:
        raise WriteError("invalid_request", "A task update must change at least one field.", "task_id")
    task = _task_in_scope(scope, task)
    if _required_uuid(command["task_id"], "task_id") != task["id"]:
        raise WriteError("not_found", "The task is not available.", "task_id")
    _check_version(task, command["expected_updated_at"])

    changes: dict[str, Any] = {}
    # NULL means "leave unchanged" in the proposed SQL, so an explicit null would
    # silently do nothing. Refuse it instead of pretending the field was cleared.
    for field in ("code", "owner_id", "target_at"):
        if field in command and command[field] is None:
            raise WriteError("invalid_request",
                             f"{field} cannot be cleared; omit it to leave it unchanged.", field)
    if "code" in command:
        changes["code"] = _text(command["code"], "code", 1, 120)
    if "title" in command:
        changes["title"] = _text(command["title"], "title", 1, 240)
    if "status" in command:
        status = command["status"]
        if status not in TASK_STATUSES:
            raise WriteError("invalid_request", "status is not a supported task status.", "status")
        if status in AUTHORITY_TASK_STATUSES:
            raise WriteError(
                "invalid_request",
                "Ordinary task edits cannot set assigned, in_progress, in_review, partially_accepted, "
                "awaiting_final_approval, done, cancelled or archived; that transition belongs to the "
                "assignment, execution, review or human decision boundary.",
                "status",
            )
        if status == "ready" and not criteria_versions:
            raise WriteError("invalid_request",
                             "Publish acceptance criteria before moving a task to ready.", "status")
        changes["status"] = status
    if "priority" in command:
        changes["priority"] = _priority(command["priority"])
    if "owner_id" in command:
        changes["owner_id"] = _required_uuid(command["owner_id"], "owner_id")
    if "target_at" in command:
        _instant(command["target_at"], "target_at")
        changes["target_at"] = command["target_at"]
    if not changes:
        raise WriteError("invalid_request", "A task update must change at least one field.", "task_id")
    return {
        "task_id": command["task_id"],
        "expected_updated_at": command["expected_updated_at"],
        "changes": changes,
    }


def plan_task_update(scope, payload: Any, task: Mapping[str, Any] | None, *,
                     idempotency_key: Any,
                     criteria_versions: Sequence[int] = (),
                     seen_requests: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Return the update plan, or the stored result when the key replays."""
    command = normalize_task_update(scope, payload, task, criteria_versions)
    key = _idempotency_key(idempotency_key)
    # oms.update_work_item hashes the change parameters with NULL for the ones the
    # caller omitted, so the equivalent payload carries explicit nulls.
    stored_payload = {
        "task_id": command["task_id"],
        "expected_updated_at": command["expected_updated_at"],
        **{field: command["changes"].get(field) for field in TASK_CHANGE_FIELDS},
    }
    payload_hash = _canonical_hash("update_task", stored_payload)
    replayed = _replay("update_task", key, payload_hash, seen_requests)
    if replayed is not None:
        return replayed
    return {
        "operation": "update_task",
        "replayed": False,
        "workspace_id": task["workspace_id"],
        "payload": command,
        "payload_hash": payload_hash,
        "idempotency_key": key,
        "sql_function": "oms.update_work_item",
    }


def _criterion(item: Any, index: int) -> dict:
    if type(item) is not dict:
        raise WriteError("invalid_request", "Every criterion must be an object.", "criteria")
    unexpected = set(item) - set(CRITERION_FIELDS)
    if unexpected:
        raise WriteError("unknown_field", f"Unsupported criterion field: {sorted(unexpected)[0]}",
                         sorted(unexpected)[0])
    missing = [field for field in CRITERION_FIELDS if field not in item]
    if missing:
        raise WriteError("invalid_request", f"Missing criterion field: {missing[0]}", missing[0])
    ordinal = item["ordinal"]
    if type(ordinal) is not int or ordinal != index + 1:
        raise WriteError("invalid_request", "Criterion ordinals must be 1..n in order.", "ordinal")
    if type(item["required"]) is not bool:
        raise WriteError("invalid_request", "required must be a boolean.", "required")
    method = item["verification_method"]
    if method not in VERIFICATION_METHODS:
        raise WriteError("invalid_request", "verification_method is not supported.", "verification_method")
    return {
        "ordinal": ordinal,
        "criterion_text": _text(item["criterion_text"], "criterion_text", 1, MAX_CRITERION_TEXT),
        "required": item["required"],
        "verification_method": method,
    }


def normalize_criteria(scope, payload: Any, task: Mapping[str, Any] | None,
                       existing_criteria: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Validate a criteria publication; the version number is always server-side."""
    command = _closed(payload, CRITERIA_FIELDS, "task.criteria.publish")
    missing = [field for field in CRITERIA_FIELDS if field not in command]
    if missing:
        raise WriteError("invalid_request", f"Missing field: {missing[0]}", missing[0])
    task = _task_in_scope(scope, task)
    if _required_uuid(command["task_id"], "task_id") != task["id"]:
        raise WriteError("not_found", "The task is not available.", "task_id")
    _check_version(task, command["expected_updated_at"])
    if task.get("status") not in CRITERIA_EDITABLE_STATUSES:
        raise WriteError(
            "invalid_request",
            "Acceptance criteria are frozen once a task is assigned, in progress or in review.",
            "task_id",
        )
    criteria = command["criteria"]
    if type(criteria) is not list:
        raise WriteError("invalid_request", "criteria must be an array.", "criteria")
    if not 1 <= len(criteria) <= MAX_CRITERIA:
        raise WriteError("invalid_request", f"criteria must contain 1 to {MAX_CRITERIA} entries.", "criteria")
    normalized = [_criterion(item, index) for index, item in enumerate(criteria)]
    current = max((row.get("criteria_version") or 0) for row in existing_criteria) if existing_criteria else 0
    return {
        "task_id": command["task_id"],
        "expected_updated_at": command["expected_updated_at"],
        "criteria": normalized,
        "criteria_version": current + 1,
    }


def plan_criteria_publish(scope, payload: Any, task: Mapping[str, Any] | None, *,
                          idempotency_key: Any,
                          existing_criteria: Sequence[Mapping[str, Any]] = (),
                          seen_requests: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Return the criteria publication plan, or the stored result when the key replays."""
    command = normalize_criteria(scope, payload, task, existing_criteria)
    key = _idempotency_key(idempotency_key)
    # The version is assigned inside the function, so it is not part of the hash.
    payload_hash = _canonical_hash("publish_criteria", {
        "task_id": command["task_id"],
        "expected_updated_at": command["expected_updated_at"],
        "criteria": command["criteria"],
    })
    replayed = _replay("publish_criteria", key, payload_hash, seen_requests)
    if replayed is not None:
        return replayed
    return {
        "operation": "publish_criteria",
        "replayed": False,
        "workspace_id": task["workspace_id"],
        "payload": command,
        "payload_hash": payload_hash,
        "idempotency_key": key,
        "sql_function": "oms.publish_acceptance_criteria",
    }


def normalize_assignment(scope, payload: Any, task: Mapping[str, Any] | None, *,
                         profile: Mapping[str, Any] | None,
                         deployment: Mapping[str, Any] | None,
                         admissions: Sequence[Mapping[str, Any]] = (),
                         existing_assignments: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Validate a taskAssign document against stored task, agent and admission facts."""
    command = _closed(payload, ASSIGN_FIELDS, "task.assign")
    missing = [field for field in ASSIGN_FIELDS if field not in command]
    if missing:
        raise WriteError("invalid_request", f"Missing field: {missing[0]}", missing[0])
    task = _task_in_scope(scope, task)
    if _required_uuid(command["task_id"], "task_id") != task["id"]:
        raise WriteError("not_found", "The task is not available.", "task_id")
    _check_version(task, command["expected_updated_at"])
    if task.get("status") not in ASSIGNABLE_STATUSES:
        raise WriteError("conflict", "The task cannot be assigned in its current status.", "task_id")
    if not task.get("criteria_version"):
        raise WriteError("invalid_request",
                         "Publish acceptance criteria before assigning this task.", "task_id")

    active = [row for row in existing_assignments
              if row.get("assignment_status") == "active" and row.get("released_at") is None]
    if len(active) >= MAX_ACTIVE_ASSIGNMENTS:
        raise WriteError("conflict", "This task already has an active assignment.", "task_id")

    profile_id = _required_uuid(command["agent_profile_id"], "agent_profile_id")
    if profile is None or profile.get("id") != profile_id:
        raise WriteError("not_found", "The agent profile is not available.", "agent_profile_id")
    if profile.get("status") != "active" or not profile.get("principal_active"):
        # An inactive profile or principal is not an eligible executor, even if the
        # client knows its identifier.
        raise WriteError("invalid_request",
                         "The agent profile is not active and admitted for execution.",
                         "agent_profile_id")
    if deployment is None or deployment.get("agent_profile_id") != profile_id \
            or deployment.get("status") != "active":
        raise WriteError("invalid_request",
                         "The agent deployment is not active for this profile.",
                         "agent_profile_id")

    now = scope.as_of
    live = [
        row for row in admissions
        if row.get("agent_profile_id") == profile_id
        and row.get("agent_deployment_id") == deployment.get("id")
        and row.get("can_execute") is True
        and row.get("admitted_at") is not None
        and row.get("revoked_at") is None
        and _instant(row.get("valid_from"), "valid_from") <= now
        and (row.get("expires_at") is None or _instant(row.get("expires_at"), "expires_at") > now)
    ]
    if not live:
        raise WriteError("invalid_request",
                         "No live execution admission covers this profile and deployment.",
                         "agent_profile_id")

    due_at = _optional_instant(command["due_at"], "due_at")
    if due_at is not None and _instant(due_at, "due_at") <= now:
        raise WriteError("invalid_request", "due_at must be in the future.", "due_at")
    return {
        "task_id": command["task_id"],
        "agent_profile_id": profile_id,
        "agent_deployment_id": deployment["id"],
        "due_at": due_at,
        "expected_updated_at": command["expected_updated_at"],
    }


def plan_assignment(scope, payload: Any, task: Mapping[str, Any] | None, *,
                    profile: Mapping[str, Any] | None,
                    deployment: Mapping[str, Any] | None,
                    admissions: Sequence[Mapping[str, Any]] = (),
                    existing_assignments: Sequence[Mapping[str, Any]] = (),
                    idempotency_key: Any,
                    seen_requests: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Return the assignment plan, or the stored result when the key replays."""
    command = normalize_assignment(
        scope, payload, task, profile=profile, deployment=deployment,
        admissions=admissions, existing_assignments=existing_assignments,
    )
    key = _idempotency_key(idempotency_key)
    # The deployment is resolved server-side and is not a request parameter.
    payload_hash = _canonical_hash("assign_task", {
        "task_id": command["task_id"],
        "agent_profile_id": command["agent_profile_id"],
        "due_at": command["due_at"],
        "expected_updated_at": command["expected_updated_at"],
    })
    replayed = _replay("assign_task", key, payload_hash, seen_requests)
    if replayed is not None:
        return replayed
    return {
        "operation": "assign_task",
        "replayed": False,
        "workspace_id": task["workspace_id"],
        "payload": command,
        "payload_hash": payload_hash,
        "idempotency_key": key,
        "sql_function": "oms.create_assignment",
        "authority": "server_derived_human_membership",
    }


def assignment_projection(row: Mapping[str, Any]) -> dict:
    """Shape a stored assignment row as the contract's assignment object."""
    return {
        "id": row["id"],
        "work_item_id": row["work_item_id"],
        "agent_profile_id": row["agent_profile_id"],
        "assignment_status": row["assignment_status"],
        "assigned_at": row["assigned_at"],
        "due_at": row.get("due_at"),
        "released_at": row.get("released_at"),
        "updated_at": row["updated_at"],
    }


def task_mutation_document(scope, applied: str, task: Mapping[str, Any]) -> dict:
    """Shape a stored task row as a taskMutation response, never a client echo."""
    if applied not in ("created", "updated"):
        raise WriteError("invalid_request", "applied must be 'created' or 'updated'.", "applied")
    if task.get("workspace_id") != scope.workspace_id:
        raise WriteError("not_found", "The task is not available.", "task_id")
    scope.require(task["workspace_id"])
    return {
        "contract_version": CONTRACT_VERSION,
        "resource": "task_mutation",
        "applied": applied,
        "task": task_projection(task),
    }


def assignment_document(scope, task: Mapping[str, Any], assignment: Mapping[str, Any]) -> dict:
    """Shape a stored assignment as a task_assignment response."""
    if task.get("workspace_id") != scope.workspace_id:
        raise WriteError("not_found", "The task is not available.", "task_id")
    if assignment.get("work_item_id") != task.get("id"):
        raise WriteError("not_found", "The assignment is not available.", "task_id")
    scope.require(task["workspace_id"])
    return {
        "contract_version": CONTRACT_VERSION,
        "resource": "task_assignment",
        "applied": "assigned",
        "task": task_projection(task),
        "assignment": assignment_projection(assignment),
    }


def audit_entry(plan: Mapping[str, Any], task_id: str) -> dict:
    """The single audit record for an applied write; field names only, no values."""
    operation = plan["operation"]
    if operation == "create_task":
        event_type, changed = "task_created", sorted(plan["payload"])
    elif operation == "update_task":
        event_type, changed = "task_updated", sorted(plan["payload"]["changes"])
    elif operation == "publish_criteria":
        event_type, changed = "criteria_published", ["criteria", "criteria_version"]
    elif operation == "assign_task":
        event_type, changed = "task_assigned", ["agent_profile_id", "agent_deployment_id", "due_at"]
    else:
        raise WriteError("invalid_request", "Unknown task operation.", "operation")
    return {
        "event_type": event_type,
        "object_type": "work_item",
        "object_id": task_id,
        "reason": "",
        "payload": {"operation": operation, "fields": changed},
    }


def check_mutation_document(document: Mapping[str, Any]) -> list[str]:
    """Cross-field rules the JSON Schema cannot express."""
    violations = []
    if document.get("resource") not in ("task_mutation", "task_assignment"):
        violations.append("resource: expected task_mutation or task_assignment")
    if document.get("applied") not in ("created", "updated", "assigned"):
        violations.append("applied: expected created, updated or assigned")
    stack = [document]
    while stack:
        node = stack.pop()
        if type(node) is dict:
            for key, value in node.items():
                lowered = key.lower()
                if any(marker in lowered for marker in SECRET_MARKERS):
                    violations.append(f"{key}: secret-bearing fields must not be presented")
                stack.append(value)
        elif type(node) is list:
            stack.extend(node)
    return violations


__all__ = [
    "ASSIGNABLE_STATUSES", "AUTHORITY_TASK_STATUSES", "CRITERIA_EDITABLE_STATUSES",
    "EDITABLE_TASK_STATUSES", "TASK_CREATE_FIELDS", "TASK_UPDATE_FIELDS", "VERIFICATION_METHODS",
    "assignment_document", "assignment_projection", "audit_entry", "check_mutation_document",
    "normalize_assignment", "normalize_criteria", "normalize_task_create", "normalize_task_update",
    "plan_assignment", "plan_criteria_publish", "plan_task_create", "plan_task_update",
    "task_mutation_document",
]
