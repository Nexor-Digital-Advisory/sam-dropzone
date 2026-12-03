"""Pure request handler for the read-only portal API.

handle(method, path, query, cookie_header) -> (status, body_dict)

Security properties enforced here:
- Identity comes only from the server-side session (cookie -> SessionStore).
- Workspace scope is computed server-side from OMS memberships; the browser
  cannot send workspace, human, role or approval parameters (400 if it tries).
- Query parameters are a closed allowlist per endpoint.
- Objects outside scope answer exactly like non-existent ones (404).
- "OMS unavailable" (503) is distinct from "no rows" (200, items: []).
- Error bodies are fixed strings; request data and driver errors are not echoed.
"""
from __future__ import annotations

import base64
import json
import re
from datetime import date, datetime, timezone
from typing import Any, Callable

from .repository import Cursor, OmsRepository, RepositoryUnavailable
from .sessions import SessionStore, token_from_cookie

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
FORBIDDEN_PARAMS = frozenset({"workspace_id", "workspace", "human_id", "principal_id", "role",
                              "role_codes", "approval", "approved", "as_user"})
DEFAULT_LIMIT, MAX_LIMIT = 50, 200

PROJECT_FIELDS = ("id", "workspace_id", "code", "name", "status", "priority", "target_date", "updated_at")
TASK_FIELDS = ("id", "workspace_id", "project_id", "code", "title", "status", "priority",
               "work_type", "target_at", "updated_at")

ERRORS = {
    400: ("bad_request", "The request is not valid for this endpoint."),
    401: ("unauthenticated", "A valid session is required."),
    404: ("not_found", "Resource not found."),
    405: ("method_not_allowed", "Only GET is supported."),
    503: ("oms_unavailable", "Operational state is temporarily unavailable."),
}


def _error(status: int) -> tuple[int, dict]:
    code, message = ERRORS[status]
    return status, {"error": {"code": code, "message": message}}


def _iso(v: Any) -> Any:
    if isinstance(v, datetime):
        return v.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(v, date):
        return v.isoformat()
    return None if v is None else str(v) if not isinstance(v, (int, float, str, bool)) else v


def _closed(row: dict, fields: tuple[str, ...]) -> dict:
    return {f: _iso(row.get(f)) for f in fields}


def encode_cursor(row: dict) -> str:
    raw = json.dumps([_iso(row["updated_at"]), str(row["id"])], separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def decode_cursor(value: str) -> Cursor:
    pad = "=" * (-len(value) % 4)
    ts, ident = json.loads(base64.urlsafe_b64decode(value + pad))
    if not UUID_RE.match(ident):
        raise ValueError("bad cursor id")
    return datetime.fromisoformat(ts.replace("Z", "+00:00")), ident


class PortalApi:
    def __init__(self, sessions: SessionStore, repo: OmsRepository,
                 clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)):
        self.sessions, self.repo, self.clock = sessions, repo, clock

    def handle(self, method: str, path: str, query: dict[str, list[str]],
               cookie_header: str | None) -> tuple[int, dict]:
        routes = {"/api/v1/session": ((), self._session),
                  "/api/v1/projects": (("cursor", "limit"), self._projects),
                  "/api/v1/tasks": (("cursor", "limit", "project_id"), self._tasks)}
        if path not in routes:
            return _error(404)
        if method != "GET":
            return _error(405)
        now = self.clock()
        session = self.sessions.resolve(token_from_cookie(cookie_header), now)
        if session is None:
            return _error(401)
        allowed, fn = routes[path]
        if FORBIDDEN_PARAMS & query.keys() or set(query) - set(allowed) \
                or any(len(v) != 1 for v in query.values()):
            return _error(400)
        params = {k: v[0] for k, v in query.items()}
        try:
            workspace_ids = self.repo.authorized_workspace_ids(session.human_principal_id, now)
            return fn(params, workspace_ids, now)
        except RepositoryUnavailable:
            return _error(503)
        except ValueError:
            return _error(400)

    def _provenance(self, now: datetime) -> dict:
        return {"source": "oms", "read_only": True, "captured_at": _iso(now),
                "scope_basis": "server-side session and OMS workspace membership"}

    def _session(self, params, workspace_ids, now):
        return 200, {"authenticated": True, "authorized_workspace_count": len(workspace_ids),
                     "provenance": self._provenance(now)}

    def _page_args(self, params) -> tuple[Cursor | None, int]:
        limit = int(params.get("limit", DEFAULT_LIMIT))
        if not 1 <= limit <= MAX_LIMIT:
            raise ValueError("limit")
        cursor = decode_cursor(params["cursor"]) if "cursor" in params else None
        return cursor, limit

    def _page(self, rows: list[dict], limit: int, fields, now) -> tuple[int, dict]:
        has_more = len(rows) > limit
        rows = rows[:limit]
        return 200, {"items": [_closed(r, fields) for r in rows],
                     "next_cursor": encode_cursor(rows[-1]) if has_more and rows else None,
                     "provenance": self._provenance(now)}

    def _projects(self, params, workspace_ids, now):
        after, limit = self._page_args(params)
        if not workspace_ids:
            return self._page([], limit, PROJECT_FIELDS, now)
        return self._page(self.repo.list_projects(workspace_ids, after, limit + 1), limit, PROJECT_FIELDS, now)

    def _tasks(self, params, workspace_ids, now):
        after, limit = self._page_args(params)
        project_id = params.get("project_id")
        if project_id is not None and not UUID_RE.match(project_id):
            raise ValueError("project_id")
        if project_id is not None and (not workspace_ids
                                       or not self.repo.project_in_scope(project_id, workspace_ids)):
            return _error(404)  # same answer as a project that does not exist
        if not workspace_ids:
            return self._page([], limit, TASK_FIELDS, now)
        rows = self.repo.list_tasks(workspace_ids, project_id, after, limit + 1)
        return self._page(rows, limit, TASK_FIELDS, now)
