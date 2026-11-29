import os
import stat

from sam_slack_bridge.controller_client import ControllerResult
from sam_slack_bridge.intake import build_intake_request
from sam_slack_bridge.outbox import BACKOFF_MAX_SECONDS, IntakeOutbox, backoff_seconds

NOW = 1_700_000_000.0
WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111"
ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222"


def make_request(event_id="Ev001", team_id="T111", text="do the thing"):
    event = {
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": text,
    }
    return build_intake_request(event=event, event_id=event_id, team_id=team_id)


def created(request):
    return ControllerResult(
        status="created",
        request_id=request.request_id,
        work_item_id=WORK_ITEM_ID,
        assignment_id=ASSIGNMENT_ID,
    )


def test_enqueue_stores_pending_and_redelivery_is_a_noop(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    request = make_request()

    assert outbox.enqueue(request, now=NOW) is True
    assert outbox.enqueue(request, now=NOW + 1) is False

    assert outbox.count() == 1
    row = outbox.get(request.request_id)
    assert row["status"] == "pending"
    assert row["attempts"] == 0
    assert outbox.due(now=NOW, limit=10) == [request]


def test_pending_survives_restart(tmp_path):
    db_path = tmp_path / "outbox.sqlite3"
    request = make_request()
    IntakeOutbox(db_path).enqueue(request, now=NOW)

    restarted = IntakeOutbox(db_path)
    assert restarted.due(now=NOW, limit=10) == [request]
    assert restarted.enqueue(request, now=NOW) is False


def test_db_file_is_private(tmp_path):
    db_path = tmp_path / "outbox.sqlite3"
    IntakeOutbox(db_path)
    assert stat.S_IMODE(os.stat(db_path).st_mode) == 0o600


def test_failure_keeps_pending_with_bounded_backoff(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    request = make_request()
    outbox.enqueue(request, now=NOW)

    outbox.mark_failed(request.request_id, "ControllerUnavailable", now=NOW)

    row = outbox.get(request.request_id)
    assert row["status"] == "pending"
    assert row["attempts"] == 1
    assert row["last_error"] == "ControllerUnavailable"
    assert outbox.due(now=NOW + backoff_seconds(1) - 0.01, limit=10) == []
    assert outbox.due(now=NOW + backoff_seconds(1), limit=10) == [request]

    assert backoff_seconds(1) < backoff_seconds(2) < backoff_seconds(3)
    assert backoff_seconds(50) == BACKOFF_MAX_SECONDS


def test_recorded_result_is_terminal_and_drops_text(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    request = make_request(text="secret words")
    outbox.enqueue(request, now=NOW)

    assert outbox.record_result(created(request), now=NOW + 1) is True
    assert outbox.record_result(created(request), now=NOW + 2) is False

    row = outbox.get(request.request_id)
    assert row["status"] == "created"
    assert row["work_item_id"] == WORK_ITEM_ID
    assert row["assignment_id"] == ASSIGNMENT_ID
    assert row["payload"] is None
    assert outbox.due(now=NOW + 10_000, limit=10) == []
    # Redelivery of the same Slack event after it was answered is still a no-op.
    assert outbox.enqueue(request, now=NOW + 3) is False


def test_retention_deletes_old_terminal_rows_but_never_pending(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3", retention_days=7)
    old_pending = make_request(event_id="Ev001")
    old_done = make_request(event_id="Ev002")
    outbox.enqueue(old_pending, now=NOW)
    outbox.enqueue(old_done, now=NOW)
    outbox.record_result(created(old_done), now=NOW)

    deleted = outbox.cleanup(now=NOW + 30 * 86400)

    assert deleted == 1
    assert outbox.get(old_done.request_id) is None
    assert outbox.get(old_pending.request_id)["status"] == "pending"
