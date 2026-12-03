import logging
import threading
import time

from sam_slack_bridge.allowlist import Allowlist
from sam_slack_bridge.bridge import process_app_mention
from sam_slack_bridge.controller_client import (
    RESULT_SCHEMA,
    ControllerProtocolError,
    ControllerResult,
    ControllerUnavailable,
    parse_controller_response,
)
from sam_slack_bridge.delivery import IntakeDeliverer
from sam_slack_bridge.intake import derive_request_id
from sam_slack_bridge.outbox import IntakeOutbox, backoff_seconds

SECRET_TEXT = "rotate creds, marker-k2v8"
FAKE_TOKEN = "xoxb-test-fake-token"  # obviously fake; never a real credential
WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111"
ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222"
RID = derive_request_id("T111", "Ev001")


class Clock:
    # accept() enqueues with the real time.time(); start a bit after it.
    def __init__(self):
        self.t = time.time() + 60

    def __call__(self):
        return self.t


class FakeController:
    """Stands in for the controller: idempotent on request_id, like the real
    one must be. `down` simulates an outage; `malformed` returns a reply
    that the real client parser must refuse."""

    def __init__(self):
        self.down = False
        self.malformed = False
        self.submissions = []
        self.created = {}

    def submit(self, request):
        self.submissions.append(request.request_id)
        if self.down:
            raise ControllerUnavailable("ConnectionRefusedError")
        if self.malformed:
            return parse_controller_response(b'{"status": "created"}', expected_request_id=request.request_id)
        self.created.setdefault(request.request_id, (WORK_ITEM_ID, ASSIGNMENT_ID))
        work_item_id, assignment_id = self.created[request.request_id]
        return ControllerResult(
            status="created",
            request_id=request.request_id,
            work_item_id=work_item_id,
            assignment_id=assignment_id,
        )


def accept(outbox, event_id="Ev001", text=SECRET_TEXT):
    event = {
        "type": "app_mention",
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": text,
    }
    return process_app_mention(
        event=event,
        event_id=event_id,
        team_id="T111",
        ack=lambda: None,
        allowlist=Allowlist.from_pairs([("T111", "C111")]),
        outbox=outbox,
    )


def test_accepted_event_is_persisted_and_delivered(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController()
    accept(outbox)

    assert IntakeDeliverer(outbox, controller, clock=Clock()).run_once() == 1

    assert controller.submissions == [RID]
    row = outbox.get(RID)
    assert (row["status"], row["work_item_id"], row["assignment_id"]) == ("created", WORK_ITEM_ID, ASSIGNMENT_ID)


def test_controller_down_leaves_pending(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController()
    controller.down = True
    accept(outbox)

    assert IntakeDeliverer(outbox, controller, clock=Clock()).run_once() == 0

    row = outbox.get(RID)
    assert row["status"] == "pending"
    assert row["attempts"] == 1
    assert row["work_item_id"] is None


def test_malformed_reply_is_not_accepted_and_stays_pending(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController()
    controller.malformed = True
    accept(outbox)

    IntakeDeliverer(outbox, controller, clock=Clock()).run_once()

    row = outbox.get(RID)
    assert row["status"] == "pending"
    assert row["last_error"] == ControllerProtocolError.__name__


def test_restart_and_retry_deliver_exactly_once_per_request_id(tmp_path):
    db_path = tmp_path / "outbox.sqlite3"
    clock = Clock()
    controller = FakeController()
    controller.down = True

    first_process = IntakeOutbox(db_path)
    accept(first_process)
    IntakeDeliverer(first_process, controller, clock=clock).run_once()
    assert first_process.get(RID)["status"] == "pending"

    # Restart: new instances, only the SQLite file survives. Slack also
    # redelivers the same event_id meanwhile.
    controller.down = False
    second_process = IntakeOutbox(db_path)
    assert accept(second_process) == "duplicate"
    deliverer = IntakeDeliverer(second_process, controller, clock=clock)

    assert deliverer.run_once() == 0  # still inside backoff, no busy retry
    clock.t += backoff_seconds(1)
    assert deliverer.run_once() == 1
    clock.t += 10_000
    assert deliverer.run_once() == 0

    assert second_process.count() == 1
    assert controller.submissions == [RID, RID]  # one failed attempt, one success
    assert list(controller.created) == [RID]
    assert second_process.get(RID)["status"] == "created"


def test_distinct_events_become_distinct_requests(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController()
    accept(outbox, event_id="Ev001")
    accept(outbox, event_id="Ev002")

    assert IntakeDeliverer(outbox, controller, clock=Clock()).run_once() == 2
    assert sorted(controller.created) == sorted([RID, derive_request_id("T111", "Ev002")])


def test_run_forever_stops_and_does_not_spin_when_controller_is_down(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController()
    controller.down = True
    accept(outbox)
    stop, wake = threading.Event(), threading.Event()
    deliverer = IntakeDeliverer(outbox, controller)

    worker = threading.Thread(target=deliverer.run_forever, args=(stop, wake), kwargs={"idle_seconds": 0.5})
    worker.start()
    stop.wait(0.3)
    stop.set()
    wake.set()
    worker.join(timeout=5)

    assert not worker.is_alive()
    # Backoff (>= 5 s) means one attempt in 0.3 s, not a tight retry loop.
    assert controller.submissions == [RID]


def test_logs_never_contain_text_or_tokens(tmp_path, caplog, monkeypatch):
    monkeypatch.setenv("SLACK_BOT_TOKEN", FAKE_TOKEN)
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController()
    clock = Clock()

    with caplog.at_level(logging.DEBUG):
        accept(outbox)
        accept(outbox)
        accept(outbox, event_id="Ev002", text=SECRET_TEXT * 1000)
        controller.down = True
        IntakeDeliverer(outbox, controller, clock=clock).run_once()
        controller.down = False
        clock.t += 10_000
        IntakeDeliverer(outbox, controller, clock=clock).run_once()

    assert caplog.records
    assert "marker-k2v8" not in caplog.text
    assert FAKE_TOKEN not in caplog.text
    assert RID in caplog.text
