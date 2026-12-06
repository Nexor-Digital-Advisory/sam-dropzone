"""Private, GET-only HTTP listener for the portal API (stdlib only).

- Binds to loopback TCP (127.0.0.1 / ::1) or a Unix socket; never 0.0.0.0.
  Exposure to people is only through the existing tailnet-only proxy.
- GET only; any request carrying a body (Content-Length > 0 or
  Transfer-Encoding) is refused with 413 before routing.
- Paths outside /api/v1/ are 404.
- Session cookie: sam_portal_session=<token>; Path=/api; HttpOnly; Secure;
  SameSite=Strict; Max-Age=<ttl>. It is only ever set by the single-use
  activation exchange (GET /api/v1/session/activate?code=...); codes are issued
  by the private operator command and are never logged.
- Security headers on every response; JSON only.
- Access log: method, path without query, status, duration. Never query
  strings, cookies, headers or bodies.
- Concurrency is bounded; excess requests get 503 (retryable).
"""
from __future__ import annotations

import ipaddress
import json
import os
import socket
import socketserver
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, TextIO
from urllib.parse import parse_qs, urlsplit

from .api import PortalApi, error_body
from .session_store import COOKIE_NAME

API_PREFIX = "/api/v1/"
ACTIVATE_PATH = "/api/v1/session/activate"
MAX_QUERY_FIELDS = 8
SECURITY_HEADERS = (
    ("Content-Type", "application/json; charset=utf-8"),
    ("Cache-Control", "no-store"),
    ("Pragma", "no-cache"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'"),
    ("X-Frame-Options", "DENY"),
)


def session_cookie(token: str, max_age_s: int) -> str:
    return (f"{COOKIE_NAME}={token}; Path=/api; Max-Age={int(max_age_s)}; "
            "HttpOnly; Secure; SameSite=Strict")


def check_loopback(host: str) -> None:
    try:
        addr = ipaddress.ip_address(host)
    except ValueError as exc:
        raise ValueError("bind address must be a literal loopback IP") from exc
    if not addr.is_loopback:
        raise ValueError("bind address must be loopback")


class _Limiter:
    def __init__(self, max_concurrent: int):
        self._sem = threading.BoundedSemaphore(max_concurrent)

    def try_acquire(self) -> bool:
        return self._sem.acquire(blocking=False)

    def release(self):
        self._sem.release()


def make_handler(api: PortalApi, session_ttl_s: int, redeem: Callable[[str], str | None],
                 limiter: _Limiter, log: TextIO, request_timeout_s: float):

    class Handler(BaseHTTPRequestHandler):
        server_version = "sam-portal-api"
        sys_version = ""
        protocol_version = "HTTP/1.1"
        timeout = request_timeout_s

        def version_string(self):  # no version disclosure
            return self.server_version

        def address_string(self):  # Unix sockets have no peer address
            return "local"

        def log_message(self, format, *args):  # default log would include the full request line
            pass

        def log_request(self, code="-", size="-"):
            pass

        def _send(self, status: int, body: dict, extra_headers=()):
            data = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            for k, v in SECURITY_HEADERS:
                self.send_header(k, v)
            for k, v in extra_headers:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
            self.close_connection = True

        def _access(self, path: str, status: int, started: float):
            ms = (time.monotonic() - started) * 1000
            log.write(f"{self.command} {path} {status} {ms:.1f}ms\n")
            log.flush()

        def _has_body(self) -> bool:
            if self.headers.get("Transfer-Encoding"):
                return True
            raw = self.headers.get("Content-Length")
            if raw is None:
                return False
            return not (raw.isdigit() and int(raw) == 0)

        def _dispatch(self):
            started = time.monotonic()
            parts = urlsplit(self.path)
            path = parts.path if parts.path.startswith("/") else "/"
            if not limiter.try_acquire():
                self._send(503, error_body(503), (("Retry-After", "1"),))
                self._access(path, 503, started)
                return
            try:
                status = self._route(path, parts.query)
            finally:
                limiter.release()
            self._access(path, status, started)

        def _route(self, path: str, query_string: str) -> int:
            if self._has_body():
                self._send(413, error_body(413))
                return 413
            if not path.startswith(API_PREFIX):
                self._send(404, error_body(404))
                return 404
            if self.command != "GET":
                self._send(405, error_body(405), (("Allow", "GET"),))
                return 405
            try:
                query = parse_qs(query_string, keep_blank_values=True, strict_parsing=bool(query_string),
                                 max_num_fields=MAX_QUERY_FIELDS)
            except ValueError:
                self._send(400, error_body(400))
                return 400
            if path == ACTIVATE_PATH:
                return self._activate(query)
            status, body = api.handle("GET", path, query, self.headers.get("Cookie"))
            self._send(status, body)
            return status

        def _activate(self, query) -> int:
            codes = query.get("code", [])
            if set(query) != {"code"} or len(codes) != 1:
                self._send(400, error_body(400))
                return 400
            token = redeem(codes[0])
            if token is None:
                self._send(401, error_body(401))
                return 401
            self._send(200, {"contract_version": "portal.v1", "activated": True},
                       (("Set-Cookie", session_cookie(token, session_ttl_s)),))
            return 200

        do_GET = _dispatch
        do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _dispatch

    return Handler


class _UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = False

    def server_bind(self):
        path = self.server_address
        if os.path.exists(path):
            raise FileExistsError("socket path already exists")
        old = os.umask(0o117)  # socket 0660: owner and group (the proxy) only
        try:
            super().server_bind()
        finally:
            os.umask(old)

    def server_close(self):
        super().server_close()
        try:
            os.unlink(self.server_address)
        except FileNotFoundError:
            pass


class _LoopbackHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, handler):
        if ":" in address[0]:
            self.address_family = socket.AF_INET6
        super().__init__(address, handler)


def make_server(api: PortalApi, *, redeem: Callable[[str], str | None], session_ttl_s: int,
                bind: str | None = None, port: int | None = None, unix_socket: str | None = None,
                max_concurrent: int = 16, request_timeout_s: float = 10.0, log: TextIO = sys.stderr):
    if (unix_socket is None) == (bind is None):
        raise ValueError("configure exactly one of unix_socket or bind/port")
    handler = make_handler(api, session_ttl_s, redeem, _Limiter(max_concurrent), log, request_timeout_s)
    if unix_socket is not None:
        return _UnixHTTPServer(unix_socket, handler)
    check_loopback(bind)
    if port is None or not (0 <= port <= 65535):  # 0 = ephemeral (tests)
        raise ValueError("port out of range")
    return _LoopbackHTTPServer((bind, port), handler)
