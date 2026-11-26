"""Server-authorized scoped reads for portal.v1, without I/O.

The caller supplies rows already read through an approved route plus the
membership facts resolved server-side by the service layer. This module never
accepts an actor, role or scope from a browser payload, and it is not database
RLS, authentication or audit. Its output validates against portal-contract v1.
"""

from __future__ import annotations

import base64
import binascii
import json
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Mapping, Sequence
import uuid

CONTRACT_VERSION = "portal.v1"
MAX_LIMIT = 200
DEFAULT_LIMIT = 50
CURSOR_MAX_LENGTH = 512
BOUNDARY = "server-authorized read scope; not database RLS, authentication or audit"

PROJECT_STATUSES = (
    "proposed", "discovery", "awaiting_approval", "approved", "active",
    "blocked", "on_hold", "completed", "cancelled", "archived",
)
TASK_STATUSES = (
    "intake", "triage", "planned", "awaiting_approval", "ready", "assigned",
    "in_progress", "blocked", "in_review", "partially_accepted",
    "awaiting_final_approval", "done", "cancelled", "archived",
)
PRIORITIES = ("critical", "high", "normal", "low")
WORK_TYPES = ("epic", "feature", "story", "task", "incident", "research", "decision", "change")

# Fields that only the server may derive. Their presence in a query is refused.
FORBIDDEN_QUERY_FIELDS = frozenset({
    "actor_id", "assigned_by", "requested_by", "approved_by", "authority_ref",
    "session_user", "db_login", "role", "capacity", "human_id", "principal_id",
})

QUERY_FIELDS = {
    "projects": ("workspace_id", "status", "priority", "limit", "cursor"),
    "tasks": ("workspace_id", "project_id", "status", "priority", "limit", "cursor"),
}


class ScopeError(Exception):
    """A refusal that never carries row content or identifiers."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Membership:
    principal_id: str
    workspace_id: str
    role_code: str
    valid_from: datetime
    valid_until: datetime | None = None
    principal_type: str = "human"
    principal_active: bool = True
    role_status: str = "active"


@dataclass(frozen=True)
class ReadScope:
    """Identity and membership facts resolved by the service layer."""

    human_id: str
    workspace_id: str
    role_codes: tuple[str, ...]
    memberships: tuple[Membership, ...]
    as_of: datetime
    label: str = "Server-authorized workspace scope"

    def authorized_workspaces(self) -> frozenset[str]:
        """Mirror the operator projection: active human, active role, live membership."""
        if self.as_of.tzinfo is None:
            raise ValueError("ReadScope.as_of must be timezone-aware")
        authorized = set()
        for member in self.memberships:
            if member.principal_id != self.human_id:
                continue
            if member.principal_type != "human" or not member.principal_active:
                continue
            if member.role_status != "active":
                continue
            if member.role_code not in self.role_codes:
                continue
            if member.valid_from > self.as_of:
                continue
            if member.valid_until is not None and member.valid_until <= self.as_of:
                continue
            authorized.add(member.workspace_id)
        return frozenset(authorized)

    def require(self, workspace_id: str) -> None:
        """Refuse any workspace other than the selected, currently authorized one."""
        if not _is_uuid(workspace_id) or workspace_id != self.workspace_id:
            raise ScopeError("out_of_scope", "The requested workspace is outside the authorized scope.")
        if workspace_id not in self.authorized_workspaces():
            raise ScopeError("out_of_scope", "The requested workspace is outside the authorized scope.")


def _is_uuid(value: Any) -> bool:
    if type(value) is not str:
        return False
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _timestamp(value: Any, field_name: str) -> datetime:
    if type(value) is not str:
        raise ValueError(f"{field_name} must be an RFC 3339 string")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError(f"{field_name} must include an offset")
    return parsed.astimezone(timezone.utc)


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _text(value: Any, limit: int) -> str:
    return str(value)[:limit]


def _optional_text(value: Any, limit: int) -> str | None:
    if value is None:
        return None
    text = str(value)
    return text[:limit] if text else None


def _owner_label(value: Any) -> str | None:
    """Mirror the projection: a display name containing '@' is suppressed."""
    if value is None:
        return None
    text = str(value)
    return None if "@" in text else text[:120]


def project_projection(row: Mapping[str, Any]) -> dict:
    """The single project projection shared by reads and mutation results."""
    return {
        "id": row["id"],
        "workspace_id": row["workspace_id"],
        "portfolio_id": row.get("portfolio_id"),
        "code": _text(row["code"], 120),
        "name": _text(row["name"], 160),
        "objective": _text(row.get("objective") or "", 2000),
        "status": row["status"],
        "priority": row["priority"],
        "owner_principal_id": row.get("owner_principal_id"),
        "owner_label": _owner_label(row.get("owner_label")),
        "target_date": row.get("target_date"),
        "updated_at": row["updated_at"],
    }


def task_projection(row: Mapping[str, Any]) -> dict:
    """The single task projection shared by reads and mutation results."""
    return {
        "id": row["id"],
        "workspace_id": row["workspace_id"],
        "project_id": row.get("project_id"),
        "code": _optional_text(row.get("code"), 120),
        "title": _text(row["title"], 240),
        "status": row["status"],
        "priority": row["priority"],
        "work_type": row["work_type"],
        "owner_id": row.get("owner_id"),
        "owner_label": _owner_label(row.get("owner_label")),
        "target_at": row.get("target_at"),
        "updated_at": row["updated_at"],
    }


def _encode_cursor(row: Mapping[str, Any]) -> str:
    payload = json.dumps({"u": row["updated_at"], "i": row["id"]}, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(payload).decode().rstrip("=")


def _decode_cursor(token: str) -> tuple[datetime, str]:
    if type(token) is not str or not token or len(token) > CURSOR_MAX_LENGTH:
        raise ScopeError("invalid_request", "The page cursor is not valid.")
    try:
        padded = token + "=" * (-len(token) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode()))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        raise ScopeError("invalid_request", "The page cursor is not valid.") from None
    if type(payload) is not dict or set(payload) != {"u", "i"} or not _is_uuid(payload["i"]):
        raise ScopeError("invalid_request", "The page cursor is not valid.")
    try:
        return _timestamp(payload["u"], "cursor"), payload["i"]
    except (ValueError, TypeError):
        raise ScopeError("invalid_request", "The page cursor is not valid.") from None


def build_query(kind: str, payload: Any) -> dict:
    """Validate and normalize a read query; identity and unknown fields are refused."""
    if kind not in QUERY_FIELDS:
        raise ScopeError("invalid_request", "Unknown read resource.")
    if type(payload) is not dict:
        raise ScopeError("invalid_request", "The query must be an object.")
    unexpected = set(payload) - set(QUERY_FIELDS[kind])
    if unexpected & FORBIDDEN_QUERY_FIELDS:
        raise ScopeError("forbidden_actor_field", "Identity and authority are derived server-side.")
    if unexpected:
        raise ScopeError("unknown_field", f"Unsupported query field: {sorted(unexpected)[0]}")
    missing = {"workspace_id", "limit", "cursor"} - set(payload)
    if missing:
        raise ScopeError("invalid_request", f"Missing query field: {sorted(missing)[0]}")
    limit = payload["limit"]
    if type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
        raise ScopeError("invalid_request", "The page limit must be an integer between 1 and 200.")
    if not _is_uuid(payload["workspace_id"]):
        raise ScopeError("invalid_request", "workspace_id must be a canonical UUID.")
    query = {
        "workspace_id": payload["workspace_id"],
        "limit": limit,
        "cursor": payload["cursor"],
    }
    if query["cursor"] is not None:
        _decode_cursor(query["cursor"])
    status = payload.get("status")
    statuses = PROJECT_STATUSES if kind == "projects" else TASK_STATUSES
    if status is not None and status not in statuses:
        raise ScopeError("invalid_request", "Unsupported status filter.")
    query["status"] = status
    priority = payload.get("priority")
    if priority is not None and priority not in PRIORITIES:
        raise ScopeError("invalid_request", "Unsupported priority filter.")
    query["priority"] = priority
    if kind == "tasks":
        project_id = payload.get("project_id")
        if project_id is not None and not _is_uuid(project_id):
            raise ScopeError("invalid_request", "project_id must be a canonical UUID or null.")
        query["project_id"] = project_id
    return query


class ScopedReader:
    """Filter, bound and shape rows for one authorized workspace."""

    def __init__(
        self,
        scope: ReadScope,
        projects: Sequence[Mapping[str, Any]],
        tasks: Sequence[Mapping[str, Any]],
        mode: str = "snapshot",
    ):
        if mode not in ("snapshot", "live"):
            raise ValueError("mode must be 'snapshot' or 'live'")
        scope.require(scope.workspace_id)
        self.scope = scope
        self.mode = mode
        self._projects = tuple(projects)
        self._tasks = tuple(tasks)

    def projects_page(self, payload: Any) -> dict:
        query = build_query("projects", payload)
        self.scope.require(query["workspace_id"])
        rows = [self._project_row(row) for row in self._projects if row.get("workspace_id") == query["workspace_id"]]
        rows = [row for row in rows if query["status"] is None or row["status"] == query["status"]]
        rows = [row for row in rows if query["priority"] is None or row["priority"] == query["priority"]]
        return self._document("projects", rows, query)

    def tasks_page(self, payload: Any) -> dict:
        query = build_query("tasks", payload)
        self.scope.require(query["workspace_id"])
        scoped_project_ids = {
            row["id"] for row in self._projects
            if row.get("workspace_id") == query["workspace_id"]
        }
        rows = []
        for row in self._tasks:
            if row.get("workspace_id") != query["workspace_id"]:
                continue
            project_id = row.get("project_id")
            # A task may stand alone, but a project reference must resolve inside the same scope.
            if project_id is not None and project_id not in scoped_project_ids:
                continue
            if query["status"] is not None and row.get("status") != query["status"]:
                continue
            if query["priority"] is not None and row.get("priority") != query["priority"]:
                continue
            if query["project_id"] is not None and project_id != query["project_id"]:
                continue
            rows.append(self._task_row(row))
        return self._document("tasks", rows, query)

    @staticmethod
    def _project_row(row: Mapping[str, Any]) -> dict:
        return project_projection(row)

    @staticmethod
    def _task_row(row: Mapping[str, Any]) -> dict:
        return task_projection(row)

    def _document(self, resource: str, rows: list[dict], query: dict) -> dict:
        ordered = sorted(rows, key=lambda row: (-_timestamp(row["updated_at"], "updated_at").timestamp(), row["id"]))
        total = len(ordered)
        candidates = ordered
        if query["cursor"] is not None:
            cursor_time, cursor_id = _decode_cursor(query["cursor"])
            cursor_key = (-cursor_time.timestamp(), cursor_id)
            candidates = [
                row for row in ordered
                if (-_timestamp(row["updated_at"], "updated_at").timestamp(), row["id"]) > cursor_key
            ]
        page = candidates[:query["limit"]]
        has_more = len(candidates) > query["limit"]
        return {
            "contract_version": CONTRACT_VERSION,
            "resource": resource,
            "generated_at": _iso(self.scope.as_of),
            "provenance": {
                "source": "postgresql:oms",
                "contract_version": CONTRACT_VERSION,
                "mode": self.mode,
                "authorization": "server_authorized_scope",
                "scope": {"label": self.scope.label, "workspace_id": query["workspace_id"]},
                "observed_at": _iso(self.scope.as_of),
                "read_only": True,
            },
            "pagination": {
                "limit": query["limit"],
                "returned": len(page),
                "has_more": has_more,
                "next_cursor": _encode_cursor(page[-1]) if has_more else None,
                "order": "updated_at_desc_id_asc",
            },
            "counts": {"total": total, "basis": "scoped_rows"},
            "truncated": has_more,
            "items": page,
        }
