"""SQLite-backed store for Slack event_id deduplication.

Slack's Events API delivers events "at least once" - the same event_id can
arrive more than once (e.g. on redelivery after a slow ack, or a dropped
response). This store lets the bridge recognize "already handled" even
across process restarts, by persisting seen event_ids to a small local
SQLite file (stdlib sqlite3 - no new external dependency).
"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path
from typing import Union

DEFAULT_RETENTION_DAYS = 7


class EventDedupStore:
    """Tracks which Slack event_ids have already been processed.

    Backed by a local SQLite file so dedup state survives process restarts.
    Each call opens its own short-lived connection, so this is safe to call
    from multiple threads (e.g. Bolt's Socket Mode worker threads) without
    sharing a single sqlite3.Connection across them.
    """

    def __init__(self, db_path: Union[str, Path], retention_days: int = DEFAULT_RETENTION_DAYS):
        self._db_path = str(db_path)
        self._retention_days = retention_days
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path)
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _init_db(self) -> None:
        conn = self._connect()
        try:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS seen_events (
                    event_id TEXT PRIMARY KEY,
                    seen_at REAL NOT NULL
                )
                """
            )
            conn.commit()
        finally:
            conn.close()

    def is_duplicate(self, event_id: str) -> bool:
        """Return True if event_id was already seen; otherwise record it as seen
        and return False.

        The check-and-record happens as a single INSERT OR IGNORE so two
        concurrent callers can't both be told "this is new" for the same
        event_id.
        """
        conn = self._connect()
        try:
            cursor = conn.execute(
                "INSERT OR IGNORE INTO seen_events (event_id, seen_at) VALUES (?, ?)",
                (event_id, time.time()),
            )
            conn.commit()
            already_seen = cursor.rowcount == 0
            if not already_seen:
                self._cleanup(conn)
            return already_seen
        finally:
            conn.close()

    def _cleanup(self, conn: sqlite3.Connection) -> None:
        """Delete entries older than the retention window so the file doesn't
        grow forever."""
        cutoff = time.time() - (self._retention_days * 86400)
        conn.execute("DELETE FROM seen_events WHERE seen_at < ?", (cutoff,))
        conn.commit()
