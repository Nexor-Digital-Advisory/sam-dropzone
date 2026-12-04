from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest

from sam_oms_portal_api.api import ORDER, PROJECT_FIELDS, TASK_FIELDS, PortalApi
from sam_oms_portal_api.repository import RepositoryUnavailable
from sam_oms_portal_api.session_store import COOKIE_NAME, MemorySessionStore

NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
HUMAN_A, HUMAN_B = "a0000000-0000-4000-8000-000000000001", "b0000000-0000-4000-8000-000000000001"
LONER = "c0000000-0000-4000-8000-000000000001"
WS_A, WS_B = "a0000000-0000-4000-8000-0000000000aa", "b0000000-0000-4000-8000-0000000000bb"
PRJ_A, PRJ_B = "a0000000-0000-4000-8000-00000000a001", "b0000000-0000-4000-8000-00000000b001"


def ts(minutes):
    return NOW - timedelta(minutes=minutes)


class FakeOms:
    """Stands in for the proposed SECURITY DEFINER functions: scope is computed
    here from the human id, exactly as the functions would."""

    def __init__(self):
        self.down = False
        self.members = {HUMAN_A: [WS_A], HUMAN_B: [WS_B]}
        self.projects = [
            {"id": PRJ_A, "workspace_id": WS_A, "code": "A", "name": "Proj A", "status": "active",
             "priority": "normal", "target_date": None, "updated_at": ts(1), "secret_col": "x"},
            {"id": PRJ_B, "workspace_id": WS_B, "code": "B", "name": "Proj B", "status": "active",
             "priority": "normal", "target_date": None, "updated_at": ts(2)},
        ]
        same = ts(10)  # identical updated_at exercises the id ASC tiebreak
        self.tasks = [
            {"id": f"a0000000-0000-4000-8000-0000000{i:05d}", "workspace_id": WS_A, "project_id": PRJ_A,
             "code": f"T{i}", "title": f"Task {i}", "status": "ready", "priority": "normal",
             "work_type": "task", "target_at": None, "updated_at": same if i < 3 else ts(10 + i)}
            for i in range(5)
        ] + [{"id": "b0000000-0000-4000-8000-00000000b999", "workspace_id": WS_B, "project_id": PRJ_B,
              "code": "TB", "title": "Other", "status": "ready", "priority": "normal", "work_type": "task",
              "target_at": None, "updated_at": ts(3)}]
        self.transactions = 0
        self.calls = []


class FakeRepo:
    def __init__(self, oms):
        self.oms = oms

    def _check(self):
        if self.oms.down:
            raise RepositoryUnavailable("08006")

    def _scope(self, human):
        return self.oms.members.get(human, [])

    def authorized_workspace_ids(self, human):
        self._check(); self.oms.calls.append(("ws", human))
        return list(self._scope(human))

    def observed_at(self):
        return NOW

    def _keyset(self, rows, human, after, limit):
        ws = self._scope(human)
        rows = sorted((r for r in rows if r["workspace_id"] in ws), key=lambda r: r["id"])
        rows = sorted(rows, key=lambda r: r["updated_at"], reverse=True)  # updated_at desc, id asc
        if after:
            rows = [r for r in rows if r["updated_at"] < after[0]
                    or (r["updated_at"] == after[0] and r["id"] > after[1])]
        return rows[:limit]

    def list_projects(self, human, after, limit):
        self._check(); return self._keyset(self.oms.projects, human, after, limit)

    def project_in_scope(self, human, project_id):
        self._check()
        return any(p["id"] == project_id and p["workspace_id"] in self._scope(human) for p in self.oms.projects)

    def list_tasks(self, human, project_id, after, limit):
        self._check()
        rows = [t for t in self.oms.tasks if project_id is None or t["project_id"] == project_id]
        return self._keyset(rows, human, after, limit)


@pytest.fixture
def env():
    store, oms = MemorySessionStore(ttl=timedelta(hours=1)), FakeOms()

    @contextmanager
    def factory():
        oms.transactions += 1
        if oms.down:
            raise RepositoryUnavailable("08006")
        yield FakeRepo(oms)

    api = PortalApi(store, factory, clock=lambda: NOW)
    token = store.create(HUMAN_A, now=NOW)
    return api, oms, store, f"{COOKIE_NAME}={token}"


def get(api, path, cookie, **query):
    return api.handle("GET", path, {k: [v] for k, v in query.items()}, cookie)


def test_anonymous_and_forged_denied_without_touching_oms(env):
    api, oms, *_ = env
    assert get(api, "/api/v1/projects", None)[0] == 401
    assert get(api, "/api/v1/projects", f"{COOKIE_NAME}=forged")[0] == 401
    assert oms.transactions == 0


def test_expired_session_denied(env):
    api, oms, store, _ = env
    token = store.create(HUMAN_A, now=NOW - timedelta(hours=2))
    status, body = get(api, "/api/v1/projects", f"{COOKIE_NAME}={token}")
    assert status == 401 and body["error"]["code"] == "unauthenticated"
    assert oms.transactions == 0


def test_one_transaction_per_request(env):
    api, oms, _, cookie = env
    get(api, "/api/v1/tasks", cookie, project_id=PRJ_A)
    assert oms.transactions == 1


def test_scoped_projects_closed_schema_and_contract_provenance(env):
    api, _, _, cookie = env
    status, body = get(api, "/api/v1/projects", cookie)
    assert status == 200
    assert [p["id"] for p in body["items"]] == [PRJ_A]
    assert set(body["items"][0]) == set(PROJECT_FIELDS)  # secret_col dropped
    prov = body["provenance"]
    assert prov == {"source": "postgresql:oms", "contract_version": "portal.v1", "mode": "live",
                    "authorization": "server_authorized_scope",
                    "scope": {"label": "Authorized workspaces of the session principal", "workspace_id": None},
                    "observed_at": "2026-12-04T12:00:00Z", "read_only": True}
    assert body["pagination"] == {"limit": 50, "returned": 1, "has_more": False,
                                  "next_cursor": None, "order": ORDER}


@pytest.mark.parametrize("param", ["workspace_id", "human_id", "role", "approval", "principal_id"])
def test_browser_cannot_send_authority(env, param):
    api, oms, _, cookie = env
    status, body = get(api, "/api/v1/projects", cookie, **{param: WS_B})
    assert status == 400 and body["error"]["code"] == "invalid_request"
    assert oms.transactions == 0


def test_unknown_and_repeated_params_rejected(env):
    api, _, _, cookie = env
    assert get(api, "/api/v1/tasks", cookie, foo="1")[0] == 400
    assert api.handle("GET", "/api/v1/tasks", {"limit": ["1", "2"]}, cookie)[0] == 400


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


def test_pagination_keyset_updated_desc_id_asc(env):
    api, _, _, cookie = env
    pages, cursor = [], None
    while True:
        q = {"limit": "2"} | ({"cursor": cursor} if cursor else {})
        status, body = get(api, "/api/v1/tasks", cookie, **q)
        assert status == 200
        pages.append(body)
        cursor = body["pagination"]["next_cursor"]
        if not body["pagination"]["has_more"]:
            break
    ids = [t["id"] for p in pages for t in p["items"]]
    assert len(ids) == 5 == len(set(ids))
    assert ids[:3] == sorted(ids[:3])  # same updated_at -> id ascending
    assert pages[-1]["pagination"]["next_cursor"] is None


@pytest.mark.parametrize("query", [{"cursor": "!!notbase64"}, {"cursor": "x" * 600}, {"limit": "0"},
                                   {"limit": "999"}, {"limit": "-1"}, {"limit": "1e2"},
                                   {"project_id": "not-a-uuid"}])
def test_bad_inputs_rejected_before_oms(env, query):
    api, oms, _, cookie = env
    assert get(api, "/api/v1/tasks", cookie, **query)[0] == 400
    assert oms.transactions == 0


def test_empty_vs_unavailable(env):
    api, oms, store, _ = env
    loner = f"{COOKIE_NAME}={store.create(LONER, now=NOW)}"
    status, body = get(api, "/api/v1/projects", loner)
    assert status == 200 and body["items"] == []
    oms.down = True
    status, body = get(api, "/api/v1/projects", loner)
    assert status == 503
    assert body == {"contract_version": "portal.v1",
                    "error": {"code": "unavailable", "message": "Operational state is temporarily unavailable.",
                              "field": None, "retryable": True, "request_id": None}}


def test_session_endpoint_counts_scope(env):
    api, _, _, cookie = env
    status, body = get(api, "/api/v1/session", cookie)
    assert status == 200 and body["authorized_workspace_count"] == 1 and body["authenticated"] is True


def test_mutation_methods_denied(env):
    api, oms, _, cookie = env
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        status, body = api.handle(method, "/api/v1/tasks", {}, cookie)
        assert status == 405 and body["error"]["code"] == "invalid_request"
    assert oms.transactions == 0
