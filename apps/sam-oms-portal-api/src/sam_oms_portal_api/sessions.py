"""Server-side sessions.

The browser only ever holds an opaque random token. The store keeps the SHA-256
of the token, never the token itself, and resolves it to the human principal.
Workspace, role and identity are never accepted from the browser.
"""
from __future__ import annotations

import hashlib
import secrets
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

COOKIE_NAME = "sam_portal_session"


@dataclass(frozen=True)
class Session:
    human_principal_id: str
    expires_at: datetime


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class SessionStore:
    def __init__(self, ttl: timedelta = timedelta(hours=8)):
        self._ttl = ttl
        self._lock = threading.Lock()
        self._by_digest: dict[str, Session] = {}

    def create(self, human_principal_id: str, now: datetime | None = None) -> str:
        now = now or datetime.now(timezone.utc)
        token = secrets.token_urlsafe(32)
        with self._lock:
            self._by_digest[_digest(token)] = Session(human_principal_id, now + self._ttl)
        return token

    def resolve(self, token: str | None, now: datetime | None = None) -> Session | None:
        if not token or len(token) > 256:
            return None
        now = now or datetime.now(timezone.utc)
        key = _digest(token)
        with self._lock:
            session = self._by_digest.get(key)
            if session is None:
                return None
            if session.expires_at <= now:
                del self._by_digest[key]
                return None
            return session

    def revoke(self, token: str) -> None:
        with self._lock:
            self._by_digest.pop(_digest(token), None)


def token_from_cookie(cookie_header: str | None) -> str | None:
    if not cookie_header:
        return None
    for part in cookie_header.split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE_NAME and value:
            return value
    return None
