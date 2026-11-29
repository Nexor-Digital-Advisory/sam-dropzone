import logging

from sam_slack_bridge.allowlist import Allowlist
from sam_slack_bridge.bridge import process_app_mention
from sam_slack_bridge.dedup import EventDedupStore


class FakeIntake:
    """Records calls instead of touching the real WorkItemIntake stub, so
    these tests assert on "was the validated/deduplicated event handed
    off" without depending on intake's own logging behavior (covered
    separately in test_intake.py)."""

    def __init__(self):
        self.calls = []

    def handle(self, event):
        self.calls.append(event)


def make_ack_counter():
    calls = {"count": 0}

    def ack():
        calls["count"] += 1

    return ack, calls


def make_event(user="U123", channel="C111"):
    return {"type": "app_mention", "user": user, "channel": channel, "text": "<@BOT> hi"}


def test_allowed_event_is_acked_and_handled_once(tmp_path):
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    dedup = EventDedupStore(tmp_path / "dedup.sqlite3")
    intake = FakeIntake()
    ack, ack_calls = make_ack_counter()

    process_app_mention(
        event=make_event(),
        event_id="Ev001",
        team_id="T111",
        ack=ack,
        allowlist=allowlist,
        dedup=dedup,
        intake=intake,
    )

    assert ack_calls["count"] == 1
    assert len(intake.calls) == 1
    assert intake.calls[0]["user"] == "U123"


def test_redelivered_event_id_is_handled_only_once(tmp_path):
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    dedup = EventDedupStore(tmp_path / "dedup.sqlite3")
    intake = FakeIntake()
    ack, ack_calls = make_ack_counter()

    for _ in range(2):
        process_app_mention(
            event=make_event(),
            event_id="Ev002",
            team_id="T111",
            ack=ack,
            allowlist=allowlist,
            dedup=dedup,
            intake=intake,
        )

    # Slack's own at-least-once redelivery: Bolt still acks every delivery
    # attempt, but our handoff to intake must only happen once.
    assert ack_calls["count"] == 2
    assert len(intake.calls) == 1


def test_event_from_unlisted_channel_is_skipped_logged_and_does_not_crash(tmp_path, caplog):
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    dedup = EventDedupStore(tmp_path / "dedup.sqlite3")
    intake = FakeIntake()
    ack, ack_calls = make_ack_counter()

    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.bridge"):
        process_app_mention(
            event=make_event(channel="C999"),
            event_id="Ev003",
            team_id="T111",
            ack=ack,
            allowlist=allowlist,
            dedup=dedup,
            intake=intake,
        )

    assert ack_calls["count"] == 1
    assert len(intake.calls) == 0
    assert any("not on the allowlist" in record.getMessage() for record in caplog.records)


def test_event_from_unlisted_team_is_skipped(tmp_path):
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    dedup = EventDedupStore(tmp_path / "dedup.sqlite3")
    intake = FakeIntake()
    ack, _ = make_ack_counter()

    process_app_mention(
        event=make_event(channel="C111"),
        event_id="Ev004",
        team_id="T999",
        ack=ack,
        allowlist=allowlist,
        dedup=dedup,
        intake=intake,
    )

    assert len(intake.calls) == 0
