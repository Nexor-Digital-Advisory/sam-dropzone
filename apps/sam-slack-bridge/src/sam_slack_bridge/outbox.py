"""Durable local outbox between the Slack listener and the SAM controller.

This SQLite file is a temporary transport queue, NOT a source of truth for
tasks: the controller/OMS owns that. A row exists so an accepted Slack
event survives a crash or a controller outage until the controller has
answered for its request_id.

The row's primary key is the deterministic request_id, so inserting it IS
the dedup check: one INSERT OR IGNORE transaction both stores the valid
event and marks it as seen. There is no "seen but not stored" state.

Pending rows are never removed by retention. Terminal rows keep only ids
and the controller's answer; the Slack text is dropped once delivered.
"""

from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import List, Optional, Union

from .intake import IntakeRequest

PENDING = "pending"
TERMINAL_STATUSES = ("created", "needs_clarification", "rejected")

DEFAULT_RETENTION_DAYS = 7
BACKOFF_BASE_SECONDS = 5.0
BACKOFF_MAX_SECONDS = 300.0


def backoff_seconds(attempts: int) -> float:
    return min(BACKOFF_BASE_SECONDS * (2 ** max(attempts - 1, 0)), BACKOFF_MAX_SECONDS)


class IntakeOutbox:
    """Each call opens its own short-lived connection, so this is safe to use
    from Bolt's listener threads and the delivery thread at the same time.
    """

    def __init__(self, db_path: Union[str, Path], retention_days: int = DEFAULT_RETENTION_DAYS):
        self._db_path = str(db_path)
        self._retention_days = retention_days
        _create_private_file(self._db_path)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._db_path, timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _init_db(self) -> None:
        conn = self._connect()
        try:
            with conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS intake_outbox (
                        request_id TEXT PRIMARY KEY,
                        team_id TEXT NOT NULL,
                        event_id TEXT NOT NULL,
                        status TEXT NOT NULL CHECK (status IN
                            ('pending', 'created', 'needs_clarification', 'rejected')),
                        payload TEXT,
                        attempts INTEGER NOT NULL DEFAULT 0,
                        next_attempt_at REAL NOT NULL,
                        last_error TEXT,
                        work_item_id TEXT,
                        assignment_id TEXT,
                        controller_message TEXT,
                        created_at REAL NOT NULL,
                        updated_at REAL NOT NULL
                    )
                    """
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS intake_outbox_due "
                    "ON intake_outbox (status, next_attempt_at)"
                )
        finally:
            conn.close()

    def enqueue(self, request: IntakeRequest, *, now: float) -> bool:
        """Store a validated request. Returns False if its request_id was
        already stored (a redelivered event). Raises on any storage error."""
        conn = self._connect()
        try:
            with conn:
                cursor = conn.execute(
                    """
                    INSERT OR IGNORE INTO intake_outbox
                        (request_id, team_id, event_id, status, payload,
                         next_attempt_at, created_at, updated_at)
                    VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
                    """,
                    (
                        request.request_id,
                        request.team_id,
                        request.event_id,
                        json.dumps(request.to_dict(), ensure_ascii=False),
                        now,
                        now,
                        now,
                    ),
                )
            return cursor.rowcount == 1
        finally:
            conn.close()

    def due(self, *, now: float, limit: int) -> List[IntakeRequest]:
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT payload FROM intake_outbox WHERE status = 'pending' AND next_attempt_at <= ? "
                "ORDER BY next_attempt_at, created_at LIMIT ?",
                (now, limit),
            ).fetchall()
        finally:
            conn.close()
        return [IntakeRequest.from_dict(json.loads(row["payload"])) for row in rows]

    def next_due_at(self) -> Optional[float]:
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT MIN(next_attempt_at) AS t FROM intake_outbox WHERE status = 'pending'"
            ).fetchone()
        finally:
            conn.close()
        return row["t"]

    def mark_failed(self, request_id: str, error_code: str, *, now: float) -> None:
        """Keep the row pending and push its next attempt out by a bounded
        exponential backoff."""
        conn = self._connect()
        try:
            with conn:
                row = conn.execute(
                    "SELECT attempts FROM intake_outbox WHERE request_id = ? AND status = 'pending'",
                    (request_id,),
                ).fetchone()
                if row is None:
                    return
                attempts = row["attempts"] + 1
                conn.execute(
                    "UPDATE intake_outbox SET attempts = ?, next_attempt_at = ?, last_error = ?, "
                    "updated_at = ? WHERE request_id = ? AND status = 'pending'",
                    (attempts, now + backoff_seconds(attempts), error_code, now, request_id),
                )
        finally:
            conn.close()

    def record_result(self, result, *, now: float) -> bool:
        """Store the controller's confirmed answer and drop the Slack text.
        Only a pending row can transition; returns False otherwise."""
        message = result.question if result.status == "needs_clarification" else result.reason
        conn = self._connect()
        try:
            with conn:
                cursor = conn.execute(
                    """
                    UPDATE intake_outbox
                    SET status = ?, work_item_id = ?, assignment_id = ?, controller_message = ?,
                        payload = NULL, last_error = NULL, updated_at = ?
                    WHERE request_id = ? AND status = 'pending'
                    """,
                    (
                        result.status,
                        result.work_item_id,
                        result.assignment_id,
                        message,
                        now,
                        result.request_id,
                    ),
                )
            return cursor.rowcount == 1
        finally:
            conn.close()

    def cleanup(self, *, now: float) -> int:
        """Delete terminal rows past retention. Never touches pending rows."""
        cutoff = now - self._retention_days * 86400
        conn = self._connect()
        try:
            with conn:
                cursor = conn.execute(
                    "DELETE FROM intake_outbox WHERE status != 'pending' AND updated_at < ?",
                    (cutoff,),
                )
            return cursor.rowcount
        finally:
            conn.close()

    def get(self, request_id: str) -> Optional[dict]:
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT * FROM intake_outbox WHERE request_id = ?", (request_id,)
            ).fetchone()
        finally:
            conn.close()
        return dict(row) if row is not None else None

    def count(self) -> int:
        conn = self._connect()
        try:
            return conn.execute("SELECT COUNT(*) FROM intake_outbox").fetchone()[0]
        finally:
            conn.close()


def _create_private_file(path: str) -> None:
    # SQLite creates its -wal/-shm files with the main file's permissions.
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    os.close(fd)
    os.chmod(path, 0o600)
