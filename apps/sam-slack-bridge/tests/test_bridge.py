import logging

import pytest

from sam_slack_bridge.allowlist import Allowlist
from sam_slack_bridge.bridge import (
    DUPLICATE,
    ENQUEUED,
    REJECTED_INVALID,
    SKIPPED_NOT_ALLOWLISTED,
    IntakePersistenceError,
    process_app_mention,
)
from sam_slack_bridge.intake import derive_request_id
from sam_slack_bridge.outbox import IntakeOutbox

SECRET_TEXT = "ship it, marker-q9z4"


def make_event(user="U123", channel="C111", text=SECRET_TEXT):
    return {
        "type": "app_mention",
        "user": user,
        "channel": channel,
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": text,
    }


class Harness:
    def __init__(self, tmp_path, outbox=None):
        self.allowlist = Allowlist.from_pairs([("T111", "C111")])
        self.outbox = outbox or IntakeOutbox(tmp_path / "outbox.sqlite3")
        self.acks = 0
        self.wakeups = 0
        self.rows_at_ack = []

    def ack(self):
        self.acks += 1
        self.rows_at_ack.append(self.outbox.count())

    def wake(self):
        self.wakeups += 1

    def run(self, event=None, event_id="Ev001", team_id="T111"):
        return process_app_mention(
            event=event or make_event(),
            event_id=event_id,
            team_id=team_id,
            ack=self.ack,
            allowlist=self.allowlist,
            outbox=self.outbox,
            on_enqueued=self.wake,
        )


def test_allowed_event_is_persisted_before_ack(tmp_path):
    h = Harness(tmp_path)

    assert h.run() == ENQUEUED

    assert h.acks == 1
    assert h.rows_at_ack == [1]
    assert h.wakeups == 1
    row = h.outbox.get(derive_request_id("T111", "Ev001"))
    assert row["status"] == "pending"


def test_redelivered_event_id_is_acked_but_not_stored_twice(tmp_path):
    h = Harness(tmp_path)

    assert h.run() == ENQUEUED
    assert h.run() == DUPLICATE

    assert h.acks == 2
    assert h.outbox.count() == 1
    assert h.wakeups == 1


def test_unlisted_channel_is_acked_logged_and_stores_nothing(tmp_path, caplog):
    h = Harness(tmp_path)
    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.bridge"):
        assert h.run(event=make_event(channel="C999")) == SKIPPED_NOT_ALLOWLISTED

    assert h.acks == 1
    assert h.outbox.count() == 0
    assert h.wakeups == 0
    assert any("not on the allowlist" in r.getMessage() for r in caplog.records)


def test_unlisted_team_stores_nothing(tmp_path):
    h = Harness(tmp_path)
    assert h.run(team_id="T999") == SKIPPED_NOT_ALLOWLISTED
    assert h.outbox.count() == 0


def test_invalid_event_is_acked_rejected_and_stores_nothing(tmp_path, caplog):
    h = Harness(tmp_path)
    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.bridge"):
        assert h.run(event=make_event(text=SECRET_TEXT * 1000)) == REJECTED_INVALID

    assert h.acks == 1
    assert h.outbox.count() == 0
    messages = [r.getMessage() for r in caplog.records]
    assert any("invalid text" in m for m in messages)
    assert not any("marker-q9z4" in m for m in messages)


class BrokenOutbox:
    def enqueue(self, request, *, now):
        raise OSError("disk full")

    def count(self):
        return 0


def test_persistence_failure_is_logged_not_acked_and_raised(tmp_path, caplog):
    h = Harness(tmp_path, outbox=BrokenOutbox())
    with caplog.at_level(logging.ERROR, logger="sam_slack_bridge.bridge"):
        with pytest.raises(IntakePersistenceError):
            h.run()

    assert h.acks == 0
    assert h.wakeups == 0
    errors = [r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR]
    assert len(errors) == 1
    assert "FAILED to persist" in errors[0]
    assert "marker-q9z4" not in errors[0]
