"""Real listener on an ephemeral loopback port and on a Unix socket; fake OMS."""
import http.client
import io
import json
import os
import socket
import stat
import threading
from contextlib import contextmanager
from datetime import timedelta

import pytest

from sam_oms_portal_api.api import PortalApi
from sam_oms_portal_api.http_server import make_server, session_cookie
from sam_oms_portal_api.session_store import COOKIE_NAME, MemorySessionStore

HUMAN = "a0000000-0000-4000-8000-000000000001"


class EmptyRepo:
    def authorized_workspace_ids(self, human): return []
    def observed_at(self):
        from datetime import datetime, timezone
        return datetime(2026, 12, 4, tzinfo=timezone.utc)
    def list_projects(self, human, after, limit): return []
    def project_in_scope(self, human, pid): return False
    def list_tasks(self, human, pid, after, limit): return []


@contextmanager
def _factory():
    yield EmptyRepo()


@contextmanager
def running(server):
    t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        t.join(5)


@pytest.fixture
def tcp():
    store = MemorySessionStore(ttl=timedelta(hours=1))
    log = io.StringIO()
    server = make_server(PortalApi(store, _factory), redeem=store.redeem_activation, session_ttl_s=3600,
                         bind="127.0.0.1", port=0, log=log)
    with running(server):
        yield server.server_address[1], store, log


def request(port, method, path, headers=None, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request(method, path, body=body, headers=headers or {})
    resp = conn.getresponse()
    data = resp.read()
    conn.close()
    return resp, (json.loads(data) if data else None)


def test_security_headers_and_json(tcp):
    port, store, _ = tcp
    resp, body = request(port, "GET", "/api/v1/projects")
    assert resp.status == 401 and body["error"]["code"] == "unauthenticated"
    h = {k.lower(): v for k, v in resp.getheaders()}
    assert h["content-type"] == "application/json; charset=utf-8"
    assert h["cache-control"] == "no-store"
    assert h["x-content-type-options"] == "nosniff"
    assert h["referrer-policy"] == "no-referrer"
    assert h["content-security-policy"] == "default-src 'none'; frame-ancestors 'none'"
    assert h["server"] == "sam-portal-api"
    assert "set-cookie" not in h


def test_authenticated_get(tcp):
    port, store, _ = tcp
    token = store.create(HUMAN)
    resp, body = request(port, "GET", "/api/v1/projects?limit=5", {"Cookie": f"{COOKIE_NAME}={token}"})
    assert resp.status == 200 and body["items"] == [] and body["pagination"]["limit"] == 5


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
def test_only_get(tcp, method):
    port, *_ = tcp
    resp, _ = request(port, method, "/api/v1/projects")
    assert resp.status == 405 and resp.getheader("Allow") == "GET"


def test_request_body_refused(tcp):
    port, *_ = tcp
    resp, body = request(port, "GET", "/api/v1/projects", {"Content-Length": "3"}, body=b"abc")
    assert resp.status == 413 and body["error"]["code"] == "invalid_request"


def test_outside_api_prefix_is_404(tcp):
    port, *_ = tcp
    assert request(port, "GET", "/")[0].status == 404
    assert request(port, "GET", "/etc/passwd")[0].status == 404


def test_activation_sets_secure_cookie_once(tcp):
    port, store, _ = tcp
    code = store.create_activation(HUMAN)
    resp, body = request(port, "GET", f"/api/v1/session/activate?code={code}")
    assert resp.status == 200 and body["activated"] is True
    cookie = resp.getheader("Set-Cookie")
    assert cookie.startswith(f"{COOKIE_NAME}=")
    for attr in ("Path=/api", "Max-Age=3600", "HttpOnly", "Secure", "SameSite=Strict"):
        assert attr in cookie
    token = cookie.split(";")[0].split("=", 1)[1]
    assert store.resolve(token).human_principal_id == HUMAN
    again, _ = request(port, "GET", f"/api/v1/session/activate?code={code}")
    assert again.status == 401 and again.getheader("Set-Cookie") is None


def test_activation_rejects_extra_params(tcp):
    port, store, _ = tcp
    code = store.create_activation(HUMAN)
    assert request(port, "GET", f"/api/v1/session/activate?code={code}&human_id=x")[0].status == 400


def test_access_log_has_no_query_or_cookie(tcp):
    port, store, log = tcp
    code = store.create_activation(HUMAN)
    token = store.create(HUMAN)
    request(port, "GET", f"/api/v1/session/activate?code={code}")
    request(port, "GET", "/api/v1/tasks?limit=2", {"Cookie": f"{COOKIE_NAME}={token}"})
    # The access line is written after the response is sent (it records the duration): wait for both lines.
    import time
    deadline = time.monotonic() + 5
    while log.getvalue().count("\n") < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    text = log.getvalue()
    assert "GET /api/v1/session/activate 200" in text and "GET /api/v1/tasks 200" in text
    assert code not in text and token not in text and "?" not in text and "limit" not in text


def test_bad_query_string_is_400(tcp):
    port, store, _ = tcp
    token = store.create(HUMAN)
    resp, _ = request(port, "GET", "/api/v1/tasks?limit", {"Cookie": f"{COOKIE_NAME}={token}"})
    assert resp.status == 400


def test_concurrency_limit_returns_503():
    store = MemorySessionStore()
    started, release = threading.Event(), threading.Event()

    @contextmanager
    def slow_factory():
        started.set()
        release.wait(5)
        yield EmptyRepo()

    server = make_server(PortalApi(store, slow_factory), redeem=store.redeem_activation, session_ttl_s=60,
                         bind="127.0.0.1", port=0, max_concurrent=1, log=io.StringIO())
    with running(server):
        port = server.server_address[1]
        token = store.create(HUMAN)
        t = threading.Thread(target=request, args=(port, "GET", "/api/v1/projects",
                                                   {"Cookie": f"{COOKIE_NAME}={token}"}))
        t.start()
        assert started.wait(5)
        resp, body = request(port, "GET", "/api/v1/projects", {"Cookie": f"{COOKIE_NAME}={token}"})
        assert resp.status == 503 and body["error"]["retryable"] is True
        release.set()
        t.join(5)


@pytest.mark.parametrize("bind", ["0.0.0.0", "100.73.243.107", "::", "localhost", "example.com"])
def test_non_loopback_bind_refused(bind):
    store = MemorySessionStore()
    with pytest.raises(ValueError):
        make_server(PortalApi(store, _factory), redeem=store.redeem_activation, session_ttl_s=60,
                    bind=bind, port=8080)


def test_unix_socket_0660_and_removed_on_close(tmp_path):
    store = MemorySessionStore()
    path = str(tmp_path / "portal.sock")
    server = make_server(PortalApi(store, _factory), redeem=store.redeem_activation, session_ttl_s=60,
                         unix_socket=path, log=io.StringIO())
    with running(server):
        assert stat.S_IMODE(os.stat(path).st_mode) == 0o660
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(path)
        s.sendall(b"GET /api/v1/session HTTP/1.1\r\nHost: portal\r\n\r\n")
        data = b""
        while chunk := s.recv(4096):
            data += chunk
        s.close()
        assert data.startswith(b"HTTP/1.1 401")
    assert not os.path.exists(path)


def test_session_cookie_attributes():
    assert session_cookie("tok", 60) == f"{COOKIE_NAME}=tok; Path=/api; Max-Age=60; HttpOnly; Secure; SameSite=Strict"
