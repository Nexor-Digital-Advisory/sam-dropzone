"""Configuration from the environment. No secrets live here.

The only secret, SAM_PORTAL_DB_PASSWORD, is read once by take_db_password()
and removed from os.environ so child processes and crash dumps never see it.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from datetime import timedelta
from typing import Mapping, MutableMapping

from .http_server import check_loopback
from .pg import Timeouts

_LOGIN_RE = re.compile(r"^sam_login_[a-z0-9_]{1,48}$")
_DBNAME_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
PASSWORD_ENV = "SAM_PORTAL_DB_PASSWORD"


class ConfigError(ValueError):
    pass


@dataclass(frozen=True)
class Config:
    db_host: str
    db_port: int
    db_name: str
    db_user: str
    session_db: str
    session_ttl: timedelta
    timeouts: Timeouts
    bind: str | None
    port: int | None
    unix_socket: str | None
    max_concurrent: int


def _int(env: Mapping[str, str], key: str, default: int, lo: int, hi: int) -> int:
    raw = env.get(key, str(default))
    if not raw.isdigit() or not lo <= int(raw) <= hi:
        raise ConfigError(f"{key} must be an integer in [{lo}, {hi}]")
    return int(raw)


def load_config(env: Mapping[str, str]) -> Config:
    user = env.get("SAM_PORTAL_DB_USER", "")
    if not _LOGIN_RE.match(user):
        raise ConfigError("SAM_PORTAL_DB_USER must be a sam_login_* role")
    name = env.get("SAM_PORTAL_DB_NAME", "sam_operational")
    if not _DBNAME_RE.match(name):
        raise ConfigError("SAM_PORTAL_DB_NAME is invalid")
    host = env.get("SAM_PORTAL_DB_HOST", "")
    if not host or len(host) > 253 or any(c.isspace() for c in host):
        raise ConfigError("SAM_PORTAL_DB_HOST is required")
    session_db = env.get("SAM_PORTAL_SESSION_DB", "")
    if not session_db.startswith("/"):
        raise ConfigError("SAM_PORTAL_SESSION_DB must be an absolute path")

    unix_socket = env.get("SAM_PORTAL_SOCKET") or None
    bind = env.get("SAM_PORTAL_BIND") or None
    port = None
    if unix_socket and bind:
        raise ConfigError("set SAM_PORTAL_SOCKET or SAM_PORTAL_BIND, not both")
    if unix_socket:
        if "SAM_PORTAL_PORT" in env:
            raise ConfigError("SAM_PORTAL_PORT must not be set with SAM_PORTAL_SOCKET")
        if not unix_socket.startswith("/"):
            raise ConfigError("SAM_PORTAL_SOCKET must be an absolute path")
    else:
        bind = bind or "127.0.0.1"
        try:
            check_loopback(bind)
        except ValueError as exc:
            raise ConfigError("SAM_PORTAL_BIND must be a loopback address") from exc
        port = _int(env, "SAM_PORTAL_PORT", 0, 1, 65535) if "SAM_PORTAL_PORT" in env else None
        if port is None:
            raise ConfigError("SAM_PORTAL_PORT is required with a TCP bind")

    try:
        timeouts = Timeouts(
            connect_s=_int(env, "SAM_PORTAL_CONNECT_TIMEOUT_S", 3, 1, 30),
            statement_ms=_int(env, "SAM_PORTAL_STATEMENT_TIMEOUT_MS", 3000, 100, 30000),
            lock_ms=_int(env, "SAM_PORTAL_LOCK_TIMEOUT_MS", 1000, 50, 30000),
            idle_in_transaction_ms=_int(env, "SAM_PORTAL_IDLE_TIMEOUT_MS", 5000, 100, 60000))
    except ValueError as exc:
        raise ConfigError(str(exc)) from exc

    return Config(
        db_host=host, db_port=_int(env, "SAM_PORTAL_DB_PORT", 5432, 1, 65535), db_name=name, db_user=user,
        session_db=session_db,
        session_ttl=timedelta(seconds=_int(env, "SAM_PORTAL_SESSION_TTL_S", 28800, 300, 86400)),
        timeouts=timeouts, bind=bind, port=port, unix_socket=unix_socket,
        max_concurrent=_int(env, "SAM_PORTAL_MAX_CONCURRENT", 16, 1, 64))


def take_db_password(env: MutableMapping[str, str] = os.environ) -> str:
    """Read the password once and remove it from the environment."""
    value = env.pop(PASSWORD_ENV, None)
    if not value:
        raise ConfigError(f"{PASSWORD_ENV} was not injected by the launcher")
    return value
