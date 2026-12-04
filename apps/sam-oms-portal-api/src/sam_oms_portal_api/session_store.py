"""Server-side sessions.

The browser only ever holds an opaque random token in the session cookie.
Stores keep the SHA-256 of the token, never the token, and resolve it to the
human principal. Workspace, role and identity are never accepted from the
browser.

Two implementations share one protocol:
- MemorySessionStore: process-local (tests, development).
- SqliteSessionStore: persistent across restarts, stdlib sqlite3, file 0600.
  It never writes to the operational OMS database.
"""
from __future__ import annotations

import hashlib
import os
import re
import secrets
import sqlite3
import stat
import threading
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterator, Protocol

COOKIE_NAME = "sam_portal_session"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MAX_TOKEN_LEN = 256

Clock = Callable[[], datetime]


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@dataclass(frozen=True)
class Session:
    human_principal_id: str
    expires_at: datetime


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def token_from_cookie(cookie_header: str | None) -> str | None:
    if not cookie_header:
        return None
    for part in cookie_header.split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE_NAME and value:
            return value
    return None


def _check_principal(human_principal_id: str) -> None:
    if not isinstance(human_principal_id, str) or not UUID_RE.match(human_principal_id):
        raise ValueError("human_principal_id must be a lowercase UUID")


class SessionStore(Protocol):
    def create(self, human_principal_id: str, now: datetime | None = None) -> str: ...
    def resolve(self, token: str | None, now: datetime | None = None) -> Session | None: ...
    def revoke(self, token: str, now: datetime | None = None) -> bool: ...
    def purge_expired(self, now: datetime | None = None) -> int: ...


class MemorySessionStore:
    def __init__(self, ttl: timedelta = timedelta(hours=8), clock: Clock = _utcnow):
        self._ttl, self._clock = ttl, clock
        self._lock = threading.Lock()
        self._by_digest: dict[str, Session] = {}
        self._activations: dict[str, tuple[str, datetime]] = {}

    def create(self, human_principal_id, now=None):
        _check_principal(human_principal_id)
        now = now or self._clock()
        token = secrets.token_urlsafe(32)
        with self._lock:
            self._by_digest[token_digest(token)] = Session(human_principal_id, now + self._ttl)
        return token

    def resolve(self, token, now=None):
        if not token or len(token) > MAX_TOKEN_LEN:
            return None
        now = now or self._clock()
        key = token_digest(token)
        with self._lock:
            session = self._by_digest.get(key)
            if session is None:
                return None
            if session.expires_at <= now:
                del self._by_digest[key]
                return None
            return session

    def revoke(self, token, now=None):
        with self._lock:
            return self._by_digest.pop(token_digest(token), None) is not None

    def purge_expired(self, now=None):
        now = now or self._clock()
        with self._lock:
            dead = [k for k, s in self._by_digest.items() if s.expires_at <= now]
            for k in dead:
                del self._by_digest[k]
            dead_codes = [k for k, (_, exp) in self._activations.items() if exp <= now]
            for k in dead_codes:
                del self._activations[k]
        return len(dead) + len(dead_codes)

    def create_activation(self, human_principal_id, now=None):
        _check_principal(human_principal_id)
        now = now or self._clock()
        code = secrets.token_urlsafe(24)
        with self._lock:
            self._activations[token_digest(code)] = (human_principal_id, now + ACTIVATION_TTL)
        return code

    def redeem_activation(self, code, now=None):
        if not code or len(code) > MAX_TOKEN_LEN:
            return None
        now = now or self._clock()
        with self._lock:
            entry = self._activations.pop(token_digest(code), None)
        if entry is None or entry[1] <= now:
            return None
        return self.create(entry[0], now)


_SCHEMA = """
CREATE TABLE IF NOT EXISTS portal_session (
    token_sha256       TEXT PRIMARY KEY CHECK (length(token_sha256) = 64),
    human_principal_id TEXT NOT NULL,
    created_at         TEXT NOT NULL,
    expires_at         TEXT NOT NULL,
    revoked_at         TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS portal_session_expires_idx ON portal_session (expires_at);
CREATE TABLE IF NOT EXISTS portal_activation (
    code_sha256        TEXT PRIMARY KEY CHECK (length(code_sha256) = 64),
    human_principal_id TEXT NOT NULL,
    created_at         TEXT NOT NULL,
    expires_at         TEXT NOT NULL,
    used_at            TEXT
) WITHOUT ROWID;
"""

ACTIVATION_TTL = timedelta(minutes=5)


def _ts(value: datetime) -> str:
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


class SqliteSessionStore:
    """Persistent store. Only digests are stored; the file is created 0600.

    A connection is opened per operation (sqlite3 objects are not shared across
    the listener's threads); writes are serialized with a process lock.
    """

    def __init__(self, path: str | os.PathLike, ttl: timedelta = timedelta(hours=8), clock: Clock = _utcnow):
        self._path = Path(path)
        self._ttl, self._clock = ttl, clock
        self._lock = threading.Lock()
        self._init_file()

    def _init_file(self) -> None:
        parent = self._path.parent
        if not parent.is_dir():
            raise FileNotFoundError("session store directory does not exist")
        if not self._path.exists():
            fd = os.open(self._path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
        mode = stat.S_IMODE(self._path.stat().st_mode)
        if mode & 0o077:
            raise PermissionError("session store file must not be accessible by group or others")
        with self._conn() as conn:
            conn.executescript(_SCHEMA)

    @contextmanager
    def _conn(self) -> Iterator[sqlite3.Connection]:
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=5, isolation_level=None)
        conn.execute("PRAGMA journal_mode=DELETE")
        conn.execute("PRAGMA secure_delete=ON")
        return conn

    def create(self, human_principal_id, now=None):
        _check_principal(human_principal_id)
        now = now or self._clock()
        token = secrets.token_urlsafe(32)
        with self._lock, self._conn() as conn:
            conn.execute(
                "INSERT INTO portal_session (token_sha256, human_principal_id, created_at, expires_at)"
                " VALUES (?, ?, ?, ?)",
                (token_digest(token), human_principal_id, _ts(now), _ts(now + self._ttl)))
        return token

    def resolve(self, token, now=None):
        if not token or len(token) > MAX_TOKEN_LEN:
            return None
        now = now or self._clock()
        with self._conn() as conn:
            row = conn.execute(
                "SELECT human_principal_id, expires_at FROM portal_session"
                " WHERE token_sha256 = ? AND revoked_at IS NULL AND expires_at > ?",
                (token_digest(token), _ts(now))).fetchone()
        if row is None:
            return None
        expires = datetime.strptime(row[1], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
        return Session(row[0], expires)

    def revoke(self, token, now=None):
        now = now or self._clock()
        with self._lock, self._conn() as conn:
            cur = conn.execute(
                "UPDATE portal_session SET revoked_at = ? WHERE token_sha256 = ? AND revoked_at IS NULL",
                (_ts(now), token_digest(token)))
            return cur.rowcount == 1

    def revoke_principal(self, human_principal_id: str, now: datetime | None = None) -> int:
        _check_principal(human_principal_id)
        now = now or self._clock()
        with self._lock, self._conn() as conn:
            cur = conn.execute(
                "UPDATE portal_session SET revoked_at = ? WHERE human_principal_id = ? AND revoked_at IS NULL",
                (_ts(now), human_principal_id))
            return cur.rowcount

    def purge_expired(self, now=None):
        now = now or self._clock()
        with self._lock, self._conn() as conn:
            cur = conn.execute(
                "DELETE FROM portal_session WHERE expires_at <= ? OR revoked_at IS NOT NULL", (_ts(now),))
            removed = cur.rowcount
            cur = conn.execute(
                "DELETE FROM portal_activation WHERE expires_at <= ? OR used_at IS NOT NULL", (_ts(now),))
            return removed + cur.rowcount

    # One-time activation codes (operator-issued) ------------------------------
    def create_activation(self, human_principal_id: str, now: datetime | None = None) -> str:
        """Operator command only. Returns a single-use code valid ACTIVATION_TTL."""
        _check_principal(human_principal_id)
        now = now or self._clock()
        code = secrets.token_urlsafe(24)
        with self._lock, self._conn() as conn:
            conn.execute(
                "INSERT INTO portal_activation (code_sha256, human_principal_id, created_at, expires_at)"
                " VALUES (?, ?, ?, ?)",
                (token_digest(code), human_principal_id, _ts(now), _ts(now + ACTIVATION_TTL)))
        return code

    def redeem_activation(self, code: str | None, now: datetime | None = None) -> str | None:
        """Consume a code once and create a session. Returns the session token or None."""
        if not code or len(code) > MAX_TOKEN_LEN:
            return None
        now = now or self._clock()
        token = secrets.token_urlsafe(32)
        with self._lock, self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT human_principal_id FROM portal_activation"
                " WHERE code_sha256 = ? AND used_at IS NULL AND expires_at > ?",
                (token_digest(code), _ts(now))).fetchone()
            if row is None:
                conn.execute("ROLLBACK")
                return None
            conn.execute("UPDATE portal_activation SET used_at = ? WHERE code_sha256 = ?",
                         (_ts(now), token_digest(code)))
            conn.execute(
                "INSERT INTO portal_session (token_sha256, human_principal_id, created_at, expires_at)"
                " VALUES (?, ?, ?, ?)",
                (token_digest(token), row[0], _ts(now), _ts(now + self._ttl)))
            conn.execute("COMMIT")
        return token
