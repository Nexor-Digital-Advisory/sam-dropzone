from datetime import datetime, timedelta, timezone

import pytest

from sam_oms_portal_api.api import PROJECT_FIELDS, TASK_FIELDS, PortalApi
from sam_oms_portal_api.repository import RepositoryUnavailable
from sam_oms_portal_api.sessions import COOKIE_NAME, SessionStore

NOW = datetime(2026, 12, 3, 12, 0, tzinfo=timezone.utc)
HUMAN_A, HUMAN_B = "a0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000001"
WS_A, WS_B = "a0000000-0000-4000-8000-0000000000aa", "b0000000-0000-4000-8000-0000000000bb"
PRJ_A, PRJ_B = "a0000000-0000-4000-8000-00000000a001", "b0000000-0000-4000-8000-00000000b001"


def ts(minutes):
    return NOW - timedelta(minutes=minutes)


class FakeRepo:
    def __init__(self):
        self.down = False
        self.members = {HUMAN_A: [WS_A], HUMAN_B: [WS_B]}
        self.projects = [
            {"id": PRJ_A, "workspace_id": WS_A, "code": "A", "name": "Proj A", "status": "active",
             "priority": "p2", "target_date": None, "updated_at": ts(1), "secret_col": "x"},
            {"id": PRJ_B, "workspace_id": WS_B, "code": "B", "name": "Proj B", "status": "active",
             "priority": "p2", "target_date": None, "updated_at": ts(2)},
        ]
        self.tasks = [
            {"id": f"a0000000-0000-4000-8000-0000000{i:05d}", "workspace_id": WS_A, "project_id": PRJ_A,
             "code": f"T{i}", "title": f"Task {i}", "status": "open", "priority": "p2",
             "work_type": "build", "target_at": None, "updated_at": ts(10 + i)} for i in range(5)
        ] + [{"id": "b0000000-0000-4000-8000-00000000b999", "workspace_id": WS_B, "project_id": PRJ_B,
              "code": "TB", "title": "Other", "status": "open", "priority": "p2", "work_type": "build",
              "target_at": None, "updated_at": ts(3)}]
        self.calls = []

    def _check(self):
        if self.down:
            raise RepositoryUnavailable("down")

    def authorized_workspace_ids(self, human, at):
        self._check(); self.calls.append(("ws", human))
        return list(self.members.get(human, []))

    @staticmethod
    def _keyset(rows, ws, after, limit):
        rows = sorted((r for r in rows if r["workspace_id"] in ws),
                      key=lambda r: (r["updated_at"], r["id"]), reverse=True)
        if after:
            rows = [r for r in rows if (r["updated_at"], r["id"]) < after]
        return rows[:limit]

    def list_projects(self, ws, after, limit):
        self._check(); return self._keyset(self.projects, ws, after, limit)

    def project_in_scope(self, project_id, ws):
        self._check(); return any(p["id"] == project_id and p["workspace_id"] in ws for p in self.projects)

    def list_tasks(self, ws, project_id, after, limit):
        self._check()
        rows = [t for t in self.tasks if project_id is None or t["project_id"] == project_id]
        return self._keyset(rows, ws, after, limit)


@pytest.fixture
def env():
    store, repo = SessionStore(ttl=timedelta(hours=1)), FakeRepo()
    api = PortalApi(store, repo, clock=lambda: NOW)
    token = store.create(HUMAN_A, now=NOW)
    return api, repo, store, f"{COOKIE_NAME}={token}"


def get(api, path, cookie, **query):
    return api.handle("GET", path, {k: [v] for k, v in query.items()}, cookie)


def test_anonymous_denied(env):
    api, *_ = env
    assert get(api, "/api/v1/projects", None)[0] == 401
    assert get(api, "/api/v1/projects", f"{COOKIE_NAME}=forged")[0] == 401


def test_expired_session_denied(env):
    api, repo, store, _ = env
    token = store.create(HUMAN_A, now=NOW - timedelta(hours=2))
    assert get(api, "/api/v1/projects", f"{COOKIE_NAME}={token}")[0] == 401
    assert repo.calls == []  # OMS is not touched for unauthenticated requests


def test_scoped_projects_closed_schema(env):
    api, _, _, cookie = env
    status, body = get(api, "/api/v1/projects", cookie)
    assert status == 200
    assert [p["id"] for p in body["items"]] == [PRJ_A]
    assert set(body["items"][0]) == set(PROJECT_FIELDS)  # secret_col dropped
    assert body["provenance"]["source"] == "oms" and body["provenance"]["read_only"] is True


@pytest.mark.parametrize("param", ["workspace_id", "human_id", "role", "approval"])
def test_browser_cannot_send_authority(env, param):
    api, repo, _, cookie = env
    status, body = get(api, "/api/v1/projects", cookie, **{param: WS_B})
    assert status == 400 and body["error"]["code"] == "bad_request"


def test_unknown_param_rejected(env):
    api, _, _, cookie = env
    assert get(api, "/api/v1/tasks", cookie, foo="1")[0] == 400


def test_cross_workspace_project_looks_like_missing(env):
    api, _, _, cookie = env
    other = get(api, "/api/v1/tasks", cookie, project_id=PRJ_B)
    missing = get(api, "/api/v1/tasks", cookie, project_id="c0000000-0000-4000-8000-000000000000")
    assert other == missing and other[0] == 404


def test_tasks_never_include_other_workspace(env):
    api, _, _, cookie = env
    status, body = get(api, "/api/v1/tasks", cookie, limit="200")
    assert status == 200 and {t["workspace_id"] for t in body["items"]} == {WS_A}
    assert set(body["items"][0]) == set(TASK_FIELDS)


def test_pagination_keyset(env):
    api, _, _, cookie = env
    s1, p1 = get(api, "/api/v1/tasks", cookie, limit="2")
    s2, p2 = get(api, "/api/v1/tasks", cookie, limit="2", cursor=p1["next_cursor"])
    s3, p3 = get(api, "/api/v1/tasks", cookie, limit="2", cursor=p2["next_cursor"])
    ids = [t["id"] for p in (p1, p2, p3) for t in p["items"]]
    assert len(ids) == 5 == len(set(ids)) and p3["next_cursor"] is None


def test_bad_cursor_and_limit(env):
    api, _, _, cookie = env
    assert get(api, "/api/v1/tasks", cookie, cursor="!!notbase64")[0] == 400
    assert get(api, "/api/v1/tasks", cookie, limit="0")[0] == 400
    assert get(api, "/api/v1/tasks", cookie, limit="999")[0] == 400


def test_empty_vs_unavailable(env):
    api, repo, store, _ = env
    loner = f"{COOKIE_NAME}={store.create('c0000000-0000-4000-8000-000000000001', now=NOW)}"
    status, body = get(api, "/api/v1/projects", loner)
    assert status == 200 and body["items"] == []
    repo.down = True
    status, body = get(api, "/api/v1/projects", loner)
    assert status == 503 and body == {"error": {"code": "oms_unavailable",
                                               "message": "Operational state is temporarily unavailable."}}


def test_mutation_methods_denied(env):
    api, repo, _, cookie = env
    assert api.handle("POST", "/api/v1/tasks", {}, cookie)[0] == 405
    assert repo.calls == []


def test_session_store_keeps_only_digest():
    store = SessionStore()
    token = store.create(HUMAN_A)
    assert token not in repr(store._by_digest)
