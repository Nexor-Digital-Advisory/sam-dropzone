"""Pure request handler for the read-only portal API.

handle(method, path, query, cookie_header) -> (status, body_dict)

Security properties enforced here:
- Identity comes only from the server-side session (cookie -> SessionStore).
  Anonymous, forged and expired sessions never open a database transaction.
- Workspace scope is computed inside OMS from memberships of the session's
  human principal; the browser cannot send workspace, human, role or approval
  parameters (400 if it tries).
- Query parameters are a closed allowlist per endpoint.
- Objects outside scope answer exactly like non-existent ones (404).
- "OMS unavailable" (503, retryable) is distinct from "no rows" (200, items: []).
- One read-only transaction per authenticated request (repo_factory).
- Error bodies use portal.v1 errorResponse with fixed text; request data and
  driver errors are never echoed.

Envelope alignment with portal.v1: provenance, pagination and errorResponse
follow the pinned contract (d5492fd). counts, truncated, resource,
generated_at and the item schemas are NOT yet aligned (see README, increment 3).
"""
from __future__ import annotations

import base64
import binascii
import json
import re
from datetime import date, datetime, timezone
from typing import Any, Callable

from .repository import Cursor, OmsRepository, RepositoryFactory, RepositoryUnavailable
from .session_store import SessionStore, token_from_cookie

CONTRACT_VERSION = "portal.v1"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
FORBIDDEN_PARAMS = frozenset({"workspace_id", "workspace", "human_id", "principal_id", "role",
                              "role_codes", "approval", "approved", "as_user"})
DEFAULT_LIMIT, MAX_LIMIT, MAX_CURSOR = 50, 200, 512
ORDER = "updated_at_desc_id_asc"

PROJECT_FIELDS = ("id", "workspace_id", "code", "name", "status", "priority", "target_date", "updated_at")
TASK_FIELDS = ("id", "workspace_id", "project_id", "code", "title", "status", "priority",
               "work_type", "target_at", "updated_at")

# status -> (portal.v1 error code, fixed message, retryable)
ERRORS = {
    400: ("invalid_request", "The request is not valid for this endpoint.", False),
    401: ("unauthenticated", "A valid session is required.", False),
    404: ("not_found", "Resource not found.", False),
    405: ("invalid_request", "Only GET is supported.", False),
    413: ("invalid_request", "Request bodies are not accepted.", False),
    503: ("unavailable", "Operational state is temporarily unavailable.", True),
}


def error_body(status: int) -> dict:
    code, message, retryable = ERRORS[status]
    return {"contract_version": CONTRACT_VERSION,
            "error": {"code": code, "message": message, "field": None,
                      "retryable": retryable, "request_id": None}}


def _error(status: int) -> tuple[int, dict]:
    return status, error_body(status)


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
    if len(value) > MAX_CURSOR:
        raise ValueError("cursor too long")
    try:
        pad = "=" * (-len(value) % 4)
        ts, ident = json.loads(base64.urlsafe_b64decode(value + pad))
        parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except (binascii.Error, ValueError, TypeError, AttributeError) as exc:
        raise ValueError("bad cursor") from exc
    if not isinstance(ident, str) or not UUID_RE.match(ident) or parsed.tzinfo is None:
        raise ValueError("bad cursor")
    return parsed, ident


class PortalApi:
    def __init__(self, sessions: SessionStore, repo_factory: RepositoryFactory,
                 clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)):
        self.sessions, self.repo_factory, self.clock = sessions, repo_factory, clock

    def handle(self, method: str, path: str, query: dict[str, list[str]],
               cookie_header: str | None) -> tuple[int, dict]:
        routes = {"/api/v1/session": ((), self._session),
                  "/api/v1/projects": (("cursor", "limit"), self._projects),
                  "/api/v1/tasks": (("cursor", "limit", "project_id"), self._tasks)}
        if path not in routes:
            return _error(404)
        if method != "GET":
            return _error(405)
        session = self.sessions.resolve(token_from_cookie(cookie_header), self.clock())
        if session is None:
            return _error(401)
        allowed, fn = routes[path]
        if FORBIDDEN_PARAMS & query.keys() or set(query) - set(allowed) \
                or any(len(v) != 1 for v in query.values()):
            return _error(400)
        params = {k: v[0] for k, v in query.items()}
        try:
            page_args = self._page_args(params) if path != "/api/v1/session" else None
            project_id = params.get("project_id")
            if project_id is not None and not UUID_RE.match(project_id):
                raise ValueError("project_id")
        except ValueError:
            return _error(400)
        try:
            with self.repo_factory() as repo:
                return fn(repo, session.human_principal_id, params, page_args)
        except RepositoryUnavailable:
            return _error(503)

    @staticmethod
    def _provenance(observed_at: datetime) -> dict:
        return {"source": "postgresql:oms", "contract_version": CONTRACT_VERSION, "mode": "live",
                "authorization": "server_authorized_scope",
                "scope": {"label": "Authorized workspaces of the session principal", "workspace_id": None},
                "observed_at": _iso(observed_at), "read_only": True}

    def _session(self, repo: OmsRepository, human, params, page_args):
        workspace_ids = repo.authorized_workspace_ids(human)
        return 200, {"contract_version": CONTRACT_VERSION, "authenticated": True,
                     "authorized_workspace_count": len(workspace_ids),
                     "provenance": self._provenance(repo.observed_at())}

    @staticmethod
    def _page_args(params) -> tuple[Cursor | None, int]:
        raw = params.get("limit", str(DEFAULT_LIMIT))
        if not raw.isdigit():
            raise ValueError("limit")
        limit = int(raw)
        if not 1 <= limit <= MAX_LIMIT:
            raise ValueError("limit")
        cursor = decode_cursor(params["cursor"]) if "cursor" in params else None
        return cursor, limit

    def _page(self, repo: OmsRepository, rows: list[dict], limit: int, fields) -> tuple[int, dict]:
        has_more = len(rows) > limit
        rows = rows[:limit]
        return 200, {
            "contract_version": CONTRACT_VERSION,
            "provenance": self._provenance(repo.observed_at()),
            "pagination": {"limit": limit, "returned": len(rows), "has_more": has_more,
                           "next_cursor": encode_cursor(rows[-1]) if has_more and rows else None,
                           "order": ORDER},
            "items": [_closed(r, fields) for r in rows],
        }

    def _projects(self, repo, human, params, page_args):
        after, limit = page_args
        return self._page(repo, repo.list_projects(human, after, limit + 1), limit, PROJECT_FIELDS)

    def _tasks(self, repo, human, params, page_args):
        after, limit = page_args
        project_id = params.get("project_id")
        if project_id is not None and not repo.project_in_scope(human, project_id):
            return _error(404)  # same answer as a project that does not exist
        return self._page(repo, repo.list_tasks(human, project_id, after, limit + 1), limit, TASK_FIELDS)
