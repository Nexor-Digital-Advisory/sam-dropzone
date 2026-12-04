"""Read-only PostgreSQL transactions for the portal API.

Every request gets exactly one connection and one transaction:

    BEGIN
    SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY
    SELECT set_config('statement_timeout', ..., true),
           set_config('lock_timeout', ..., true),
           set_config('idle_in_transaction_session_timeout', ..., true)
    <queries>
    ROLLBACK            -- always; this module never commits
    close

Guarantees:
- The connection user must equal the expected login (no shared credentials).
- Errors surface only as RepositoryUnavailable(sqlstate); driver messages,
  parameters, hosts and passwords are never chained or logged.
- The DB-API driver is injected. The default is psycopg 3, imported lazily and
  only from the project virtualenv (never a global install).
"""
from __future__ import annotations

import re
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Callable, Iterator

from .repository import RepositoryUnavailable

_SQLSTATE_RE = re.compile(r"^[0-9A-Z]{5}$")
_LOGIN_RE = re.compile(r"^sam_login_[a-z0-9_]{1,48}$")

BEGIN_SQL = "BEGIN"
SET_TXN_SQL = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"
SET_TIMEOUTS_SQL = (
    "SELECT pg_catalog.set_config('statement_timeout', %(statement)s, true),"
    " pg_catalog.set_config('lock_timeout', %(lock)s, true),"
    " pg_catalog.set_config('idle_in_transaction_session_timeout', %(idle)s, true)"
)
ROLLBACK_SQL = "ROLLBACK"


@dataclass(frozen=True)
class ConnectionSecret:
    """Connection parameters. Never logged; repr hides host, db and password."""
    host: str
    port: int
    dbname: str
    user: str
    password: str = ""

    def __repr__(self) -> str:
        return f"ConnectionSecret(host=<set>, port={self.port}, dbname=<set>, user={self.user}, password=<hidden>)"

    __str__ = __repr__


@dataclass(frozen=True)
class Timeouts:
    connect_s: int = 3
    statement_ms: int = 3000
    lock_ms: int = 1000
    idle_in_transaction_ms: int = 5000

    def __post_init__(self):
        if not (1 <= self.connect_s <= 30):
            raise ValueError("connect timeout out of range")
        if not (100 <= self.statement_ms <= 30000):
            raise ValueError("statement timeout out of range")
        if not (50 <= self.lock_ms <= self.statement_ms):
            raise ValueError("lock timeout out of range")
        if not (self.statement_ms <= self.idle_in_transaction_ms <= 60000):
            raise ValueError("idle timeout out of range")


SecretSource = Callable[[], ConnectionSecret]
ConnectFactory = Callable[[ConnectionSecret, int], Any]  # (secret, connect_timeout_s) -> DB-API connection


def psycopg_connect(secret: ConnectionSecret, connect_timeout: int) -> Any:  # pragma: no cover - needs driver
    import psycopg  # lazy: installed only in the project .venv

    conn = psycopg.connect(host=secret.host, port=secret.port, dbname=secret.dbname, user=secret.user,
                           password=secret.password or None, connect_timeout=connect_timeout,
                           application_name="sam-portal-api", autocommit=True)
    return conn


def sqlstate_of(exc: BaseException) -> str:
    for attr in ("sqlstate", "pgcode"):
        value = getattr(exc, attr, None)
        if isinstance(value, str) and _SQLSTATE_RE.match(value):
            return value
    return "08000" if exc.__class__.__name__ == "OperationalError" else "XX000"


class ReadOnlyTransactionFactory:
    """Callable returning a context manager that yields run(sql, params)."""

    def __init__(self, secret_source: SecretSource, expected_login: str,
                 connect: ConnectFactory = psycopg_connect, timeouts: Timeouts = Timeouts()):
        if not _LOGIN_RE.match(expected_login or ""):
            raise ValueError("expected login must be a sam_login_* role")
        self._secret_source = secret_source
        self._login = expected_login
        self._connect = connect
        self._t = timeouts

    @contextmanager
    def __call__(self) -> Iterator[Callable[[str, dict], list[dict]]]:
        secret = self._secret_source()
        if not isinstance(secret, ConnectionSecret) or secret.user != self._login:
            raise RepositoryUnavailable("28000")
        try:
            conn = self._connect(secret, self._t.connect_s)
        except Exception as exc:  # never chain: driver text may contain host/user
            raise RepositoryUnavailable(sqlstate_of(exc)) from None
        try:
            cur = conn.cursor()

            def run(sql: str, params: dict) -> list[dict]:
                try:
                    cur.execute(sql, params)
                    cols = [c[0] for c in (cur.description or ())]
                    return [dict(zip(cols, row)) for row in cur.fetchall()]
                except Exception as exc:
                    raise RepositoryUnavailable(sqlstate_of(exc)) from None

            try:
                cur.execute(BEGIN_SQL)
                cur.execute(SET_TXN_SQL)
                cur.execute(SET_TIMEOUTS_SQL, {
                    "statement": f"{self._t.statement_ms}ms",
                    "lock": f"{self._t.lock_ms}ms",
                    "idle": f"{self._t.idle_in_transaction_ms}ms",
                })
            except Exception as exc:
                raise RepositoryUnavailable(sqlstate_of(exc)) from None
            yield run
        finally:
            try:
                conn.cursor().execute(ROLLBACK_SQL)
            except Exception:
                pass
            try:
                conn.close()
            except Exception:
                pass
