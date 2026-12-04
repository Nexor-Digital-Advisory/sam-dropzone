"""Service entry point: python -m sam_oms_portal_api

Expected to be started by sam-secrets-launch.py with the separate BSM policy
`portal-api`, which injects SAM_PORTAL_DB_PASSWORD only into this process.
Not deployed; see deploy/*.example and README.
"""
from __future__ import annotations

import os
import signal
import sys
import threading

from .api import PortalApi
from .config import ConfigError, load_config, take_db_password
from .http_server import make_server
from .pg import ConnectionSecret, ReadOnlyTransactionFactory
from .repository import PgRepositoryFactory
from .session_store import SqliteSessionStore

PURGE_INTERVAL_S = 600


def build(env=os.environ):
    cfg = load_config(env)
    password = take_db_password(env)
    secret = ConnectionSecret(cfg.db_host, cfg.db_port, cfg.db_name, cfg.db_user, password)
    txn = ReadOnlyTransactionFactory(lambda: secret, cfg.db_user, timeouts=cfg.timeouts)
    sessions = SqliteSessionStore(cfg.session_db, ttl=cfg.session_ttl)
    api = PortalApi(sessions, PgRepositoryFactory(txn))
    server = make_server(api, redeem=sessions.redeem_activation,
                         session_ttl_s=int(cfg.session_ttl.total_seconds()),
                         bind=cfg.bind, port=cfg.port, unix_socket=cfg.unix_socket,
                         max_concurrent=cfg.max_concurrent)
    return server, sessions


def main() -> int:  # pragma: no cover - process wiring
    try:
        server, sessions = build()
    except (ConfigError, OSError) as exc:
        sys.stderr.write(f"sam-portal-api: configuration error: {type(exc).__name__}: {exc}\n")
        return 2
    stop = threading.Event()

    def purge_loop():
        while not stop.wait(PURGE_INTERVAL_S):
            try:
                sessions.purge_expired()
            except Exception:
                sys.stderr.write("sam-portal-api: session purge failed\n")

    sessions.purge_expired()
    threading.Thread(target=purge_loop, daemon=True).start()
    signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        stop.set()
        server.server_close()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
