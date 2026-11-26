"""Project write commands for portal.v1, without I/O or database access.

The service layer resolves the human, the workspace and the membership facts,
passes the stored rows it already read, and later executes the proposed
``oms.create_project`` / ``oms.update_project`` functions. This module only
decides whether a command is admissible and how it must be echoed, so an
ordinary project edit can never cross the human authority boundary.
"""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from datetime import date, datetime, timezone
from typing import Any, Mapping, Sequence

from scoped_reads import PRIORITIES, PROJECT_STATUSES, ScopeError, project_projection

CONTRACT_VERSION = "portal.v1"
CREATE_FIELDS = (
    "workspace_id", "code", "name", "objective", "priority",
    "owner_principal_id", "sponsor_principal_id", "target_date",
)
UPDATE_FIELDS = (
    "project_id", "expected_updated_at", "name", "objective", "status",
    "priority", "owner_principal_id", "sponsor_principal_id", "target_date",
)
CHANGE_FIELDS = tuple(field for field in UPDATE_FIELDS if field not in ("project_id", "expected_updated_at"))

# The client may never supply these; the service resolves them.
SERVER_DERIVED_FIELDS = frozenset({
    "actor_id", "assigned_by", "requested_by", "approved_by", "authority_ref",
    "session_user", "db_login", "role", "capacity", "human_id", "principal_id",
    "recorded_db_role", "status_history",
})

# States only the reviewed human decision boundary may set.
AUTHORITY_STATUSES = ("approved", "active", "completed", "cancelled", "archived")
EDITABLE_STATUSES = ("proposed", "discovery", "awaiting_approval", "blocked", "on_hold")

# oms.api_request stores the operation name the SQL function passes to
# oms_private.idempotency_begin, which is not the contract action identifier.
# Replay rows are read from that table, so lookups must use these names.
STORED_OPERATIONS = {
    "project.create": "create_project",
    "project.update": "update_project",
}

IDEMPOTENCY_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:~-]{15,127}$")
IDEMPOTENCY_MAX = 128
SECRET_MARKERS = ("secret", "password", "token", "api_key", "private_key", "dsn", "connection_string")


class WriteError(Exception):
    """A refusal carrying only an error code, a field and a short message."""

    def __init__(self, code: str, message: str, field: str | None = None, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.field = field
        self.retryable = retryable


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


def _optional_uuid(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    if not _is_uuid(value):
        raise WriteError("invalid_request", f"{field_name} must be a canonical UUID or null.", field_name)
    return value


def _optional_date(value: Any, field_name: str) -> str | None:
    if value is None:
        return None
    if type(value) is not str or len(value) != 10:
        raise WriteError("invalid_request", f"{field_name} must be a calendar date, YYYY-MM-DD.", field_name)
    try:
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError(value)
    except ValueError:
        raise WriteError("invalid_request", f"{field_name} must be a calendar date, YYYY-MM-DD.", field_name) from None
    return value


def _closed(payload: Any, allowed: Sequence[str], resource: str) -> dict:
    if type(payload) is not dict:
        raise WriteError("invalid_request", f"The {resource} command must be an object.")
    unexpected = set(payload) - set(allowed)
    if unexpected & SERVER_DERIVED_FIELDS:
        raise WriteError("forbidden_actor_field", "Identity and authority are derived server-side.",
                         sorted(unexpected & SERVER_DERIVED_FIELDS)[0])
    if unexpected:
        raise WriteError("unknown_field", f"Unsupported field: {sorted(unexpected)[0]}", sorted(unexpected)[0])
    return payload


def _jsonb_text(payload: Mapping[str, Any]) -> str:
    """Render a payload the way PostgreSQL renders jsonb as text.

    ``oms_private.payload_hash`` hashes ``operation || chr(31) || payload::text``,
    and jsonb text puts a space after each colon and comma. A stored payload hash
    can only be recognised if this module reproduces that rendering.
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


def _replay(operation: str, key: str, payload_hash: str, seen_requests: Sequence[Mapping[str, Any]]) -> dict | None:
    for row in seen_requests:
        if row.get("operation") != operation or row.get("idempotency_key") != key:
            continue
        if row.get("payload_hash") != payload_hash:
            raise WriteError("conflict", "That idempotency key was already used with a different payload.",
                             "idempotency_key", retryable=False)
        return {"operation": operation, "replayed": True, "result": row.get("result")}
    return None


def normalize_create(scope, payload: Any) -> dict:
    """Validate a projectCreate document; the workspace must be the selected scope."""
    command = _closed(payload, CREATE_FIELDS, "project.create")
    missing = [field for field in CREATE_FIELDS if field not in command]
    if missing:
        raise WriteError("invalid_request", f"Missing field: {missing[0]}", missing[0])
    try:
        scope.require(command["workspace_id"])
    except ScopeError as refusal:
        raise WriteError("out_of_scope", str(refusal), "workspace_id") from None
    return {
        "workspace_id": command["workspace_id"],
        "code": _text(command["code"], "code", 1, 120),
        "name": _text(command["name"], "name", 1, 160),
        "objective": _text(command["objective"], "objective", 0, 2000),
        "priority": _priority(command["priority"], "priority"),
        "owner_principal_id": _optional_uuid(command["owner_principal_id"], "owner_principal_id"),
        "sponsor_principal_id": _optional_uuid(command["sponsor_principal_id"], "sponsor_principal_id"),
        "target_date": _optional_date(command["target_date"], "target_date"),
    }


def _priority(value: Any, field_name: str) -> str:
    if value not in PRIORITIES:
        raise WriteError("invalid_request", f"{field_name} is not a supported priority.", field_name)
    return value


def plan_create(scope, payload: Any, existing_projects: Sequence[Mapping[str, Any]], *,
                idempotency_key: Any, seen_requests: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Return the create plan, or the stored result when the key replays."""
    command = normalize_create(scope, payload)
    key = _idempotency_key(idempotency_key)
    operation = STORED_OPERATIONS["project.create"]
    payload_hash = _canonical_hash(operation, command)
    replayed = _replay(operation, key, payload_hash, seen_requests)
    if replayed is not None:
        return replayed
    for row in existing_projects:
        if row.get("workspace_id") != command["workspace_id"]:
            continue
        if row.get("code") == command["code"]:
            raise WriteError("conflict", "A project with that code already exists in this workspace.", "code")
    return {
        "operation": operation,
        "replayed": False,
        "workspace_id": command["workspace_id"],
        "payload": command,
        "payload_hash": payload_hash,
        "idempotency_key": key,
        "sql_function": "oms.create_project",
        "initial_status": "proposed",
    }


def normalize_update(scope, payload: Any, project: Mapping[str, Any] | None) -> dict:
    """Validate a projectUpdate document against the stored project row."""
    command = _closed(payload, UPDATE_FIELDS, "project.update")
    missing = [field for field in ("project_id", "expected_updated_at") if field not in command]
    if missing:
        raise WriteError("invalid_request", f"Missing field: {missing[0]}", missing[0])
    if len(command) < 3:
        raise WriteError("invalid_request", "A project update must change at least one field.", "project_id")
    if not _is_uuid(command["project_id"]):
        raise WriteError("invalid_request", "project_id must be a canonical UUID.", "project_id")
    expected = _instant(command["expected_updated_at"], "expected_updated_at")
    if project is None:
        raise WriteError("not_found", "The project is not available.", "project_id")
    # A project outside the selected scope is reported as absent, never as forbidden.
    if project.get("workspace_id") != scope.workspace_id:
        raise WriteError("not_found", "The project is not available.", "project_id")
    try:
        scope.require(project["workspace_id"])
    except ScopeError as refusal:
        raise WriteError("out_of_scope", str(refusal), "project_id") from None
    if _instant(project.get("updated_at"), "updated_at") != expected:
        raise WriteError("version_mismatch",
                         "The project changed since it was read; reload before editing.",
                         "expected_updated_at")

    changes: dict[str, Any] = {}
    if "name" in command:
        changes["name"] = _text(command["name"], "name", 1, 160)
    if "objective" in command:
        changes["objective"] = _text(command["objective"], "objective", 0, 2000)
    if "status" in command:
        status = command["status"]
        if status not in PROJECT_STATUSES:
            raise WriteError("invalid_request", "status is not a supported project status.", "status")
        if status in AUTHORITY_STATUSES:
            raise WriteError(
                "invalid_request",
                "Ordinary project edits cannot set approved, active, completed, cancelled or archived; "
                "that transition belongs to the human decision boundary.",
                "status",
            )
        changes["status"] = status
    if "priority" in command:
        changes["priority"] = _priority(command["priority"], "priority")
    if "owner_principal_id" in command:
        changes["owner_principal_id"] = _optional_uuid(command["owner_principal_id"], "owner_principal_id")
    if "sponsor_principal_id" in command:
        changes["sponsor_principal_id"] = _optional_uuid(command["sponsor_principal_id"], "sponsor_principal_id")
    if "target_date" in command:
        changes["target_date"] = _optional_date(command["target_date"], "target_date")
    if not changes:
        raise WriteError("invalid_request", "A project update must change at least one field.", "project_id")
    return {
        "project_id": command["project_id"],
        "expected_updated_at": command["expected_updated_at"],
        "changes": changes,
    }


def plan_update(scope, payload: Any, project: Mapping[str, Any] | None, *,
                idempotency_key: Any, seen_requests: Sequence[Mapping[str, Any]] = ()) -> dict:
    """Return the update plan, or the stored result when the key replays."""
    command = normalize_update(scope, payload, project)
    key = _idempotency_key(idempotency_key)
    operation = STORED_OPERATIONS["project.update"]
    # oms.update_project hashes every change parameter, passing NULL for the ones
    # the caller omitted, so the equivalent payload carries explicit nulls.
    stored_payload = {
        "project_id": command["project_id"],
        "expected_updated_at": command["expected_updated_at"],
        **{field: command["changes"].get(field) for field in CHANGE_FIELDS},
    }
    payload_hash = _canonical_hash(operation, stored_payload)
    replayed = _replay(operation, key, payload_hash, seen_requests)
    if replayed is not None:
        return replayed
    return {
        "operation": operation,
        "replayed": False,
        "workspace_id": project["workspace_id"],
        "payload": command,
        "payload_hash": payload_hash,
        "idempotency_key": key,
        "sql_function": "oms.update_project",
    }


def mutation_document(scope, applied: str, project: Mapping[str, Any]) -> dict:
    """Shape a stored project row as a projectMutation response, never a client echo."""
    if applied not in ("created", "updated"):
        raise WriteError("invalid_request", "applied must be 'created' or 'updated'.", "applied")
    if project.get("workspace_id") != scope.workspace_id:
        raise WriteError("not_found", "The project is not available.", "project_id")
    scope.require(project["workspace_id"])
    return {
        "contract_version": CONTRACT_VERSION,
        "resource": "project_mutation",
        "applied": applied,
        "project": project_projection(project),
    }


def audit_entry(plan: Mapping[str, Any], project_id: str) -> dict:
    """The single audit record for an applied write; field names only, no values."""
    operation = plan["operation"]
    if operation == STORED_OPERATIONS["project.create"]:
        event_type, changed = "project_created", sorted(plan["payload"])
    elif operation == STORED_OPERATIONS["project.update"]:
        event_type, changed = "project_updated", sorted(plan["payload"]["changes"])
    else:
        raise WriteError("invalid_request", "Unknown project operation.", "operation")
    return {
        "event_type": event_type,
        "object_type": "project",
        "object_id": project_id,
        "reason": "",
        "payload": {"operation": operation, "fields": changed},
    }


def check_mutation_document(document: Mapping[str, Any]) -> list[str]:
    """Cross-field rules the JSON Schema cannot express."""
    violations = []
    if document.get("resource") != "project_mutation":
        violations.append("resource: expected project_mutation")
    if document.get("applied") not in ("created", "updated"):
        violations.append("applied: expected created or updated")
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
    "AUTHORITY_STATUSES", "CREATE_FIELDS", "EDITABLE_STATUSES", "STORED_OPERATIONS",
    "UPDATE_FIELDS", "WriteError",
    "audit_entry", "check_mutation_document", "mutation_document", "normalize_create",
    "normalize_update", "plan_create", "plan_update",
]
