"""Offline tests for the Slack thread reply. The Slack Web API is a fake
object; the controller is a fake client. No network, no real token."""

import logging
import threading
import time

import pytest

from sam_slack_bridge.allowlist import Allowlist
from sam_slack_bridge.bridge import process_app_mention
from sam_slack_bridge.controller_client import ControllerResult
from sam_slack_bridge.delivery import IntakeDeliverer
from sam_slack_bridge.intake import derive_request_id
from sam_slack_bridge.outbox import IntakeOutbox, backoff_seconds
from sam_slack_bridge.slack_reply import REJECTED_TEXT, SlackReplier

SECRET_TEXT = "Create task\nTitle: rotate keys marker-r6t2\nAcceptance: done"
FAKE_TOKEN = "xoxb-test-fake-token"  # obviously fake; never a real credential
WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111"
ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222"
CHANNEL = "C111"
THREAD_TS = "1700000000.000100"
RID = derive_request_id("T111", "Ev001")


class Clock:
    def __init__(self):
        self.t = time.time() + 60  # after the real-time enqueue

    def __call__(self):
        return self.t


class FakeController:
    def __init__(self, result_for):
        self.result_for = result_for
        self.submissions = []

    def submit(self, request):
        self.submissions.append(request.request_id)
        return self.result_for(request)


def created(request):
    return ControllerResult(
        status="created", request_id=request.request_id, work_item_id=WORK_ITEM_ID, assignment_id=ASSIGNMENT_ID
    )


class FakeSlack:
    """Stands in for slack_sdk.WebClient.chat_postMessage."""

    def __init__(self, *responses):
        self.responses = list(responses) or ["ok"]
        self.posts = []

    def chat_postMessage(self, **kwargs):
        self.posts.append(kwargs)
        response = self.responses[min(len(self.posts), len(self.responses)) - 1]
        if isinstance(response, Exception):
            raise response
        if response == "ok":
            return {"ok": True, "channel": kwargs["channel"], "ts": "1700000099.000200"}
        return response


def accept(outbox, event_id="Ev001", text=SECRET_TEXT, thread_ts=None):
    event = {
        "type": "app_mention",
        "user": "U123",
        "channel": CHANNEL,
        "ts": THREAD_TS,
        "event_ts": THREAD_TS,
        "text": text,
    }
    if thread_ts:
        event["thread_ts"] = thread_ts
    return process_app_mention(
        event=event,
        event_id=event_id,
        team_id="T111",
        ack=lambda: None,
        allowlist=Allowlist.from_pairs([("T111", CHANNEL)]),
        outbox=outbox,
    )


def deliver_and_reply(tmp_path, result_for, slack=None, **accept_kwargs):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    clock = Clock()
    controller = FakeController(result_for)
    slack = slack or FakeSlack()
    accept(outbox, **accept_kwargs)
    IntakeDeliverer(outbox, controller, clock=clock).run_once()
    replier = SlackReplier(outbox, slack, clock=clock)
    replier.run_once()
    return outbox, controller, slack, replier, clock


EXPECTED_FLAGS = {
    "mrkdwn": False,
    "unfurl_links": False,
    "unfurl_media": False,
    "reply_broadcast": False,
    "link_names": False,
}


def test_created_reply_goes_to_the_original_thread(tmp_path):
    outbox, _, slack, _, _ = deliver_and_reply(tmp_path, created)

    assert len(slack.posts) == 1
    post = slack.posts[0]
    assert post == {
        "channel": CHANNEL,
        "thread_ts": THREAD_TS,
        "text": f"Task recorded: {WORK_ITEM_ID}. No work has started.",
        **EXPECTED_FLAGS,
    }
    row = outbox.get(RID)
    assert (row["reply_status"], row["reply_ts"]) == ("sent", "1700000099.000200")


def test_reply_in_existing_thread_uses_that_thread(tmp_path):
    _, _, slack, _, _ = deliver_and_reply(tmp_path, created, thread_ts="1699999999.000001")
    assert slack.posts[0]["thread_ts"] == "1699999999.000001"


def test_needs_clarification_posts_the_question_escaped(tmp_path):
    def ask(request):
        return ControllerResult(
            status="needs_clarification", request_id=request.request_id, question="Which repo? <!channel> & co"
        )

    _, _, slack, _, _ = deliver_and_reply(tmp_path, ask)

    assert slack.posts[0]["text"] == "Which repo? &lt;!channel&gt; &amp; co"
    assert slack.posts[0]["channel"] == CHANNEL
    assert slack.posts[0]["thread_ts"] == THREAD_TS


def test_rejected_posts_generic_text_not_the_controller_reason(tmp_path):
    def reject(request):
        return ControllerResult(
            status="rejected", request_id=request.request_id, reason="policy allows only U999 in project F4-x"
        )

    _, _, slack, _, _ = deliver_and_reply(tmp_path, reject)

    assert slack.posts[0]["text"] == REJECTED_TEXT
    assert "U999" not in slack.posts[0]["text"] and "F4" not in slack.posts[0]["text"]


@pytest.mark.parametrize(
    "failure",
    [
        RuntimeError("network down"),
        {"ok": False, "error": "not_in_channel"},
        {"ok": True, "channel": "C999", "ts": "1700000099.000200"},
        {"ok": True, "channel": CHANNEL},
        {"ok": True, "channel": CHANNEL, "ts": "not-a-ts"},
    ],
)
def test_failed_post_stays_pending_and_retries_without_calling_controller_again(tmp_path, failure):
    outbox, controller, slack, replier, clock = deliver_and_reply(tmp_path, created, slack=FakeSlack(failure, "ok"))

    row = outbox.get(RID)
    assert (row["status"], row["reply_status"], row["reply_attempts"]) == ("created", "pending", 1)

    assert replier.run_once() == 0  # still inside backoff
    clock.t += backoff_seconds(1)
    deliverer = IntakeDeliverer(outbox, controller, clock=clock)
    assert deliverer.run_once() == 0  # nothing left to deliver
    assert replier.run_once() == 1

    assert outbox.get(RID)["reply_status"] == "sent"
    assert controller.submissions == [RID]
    assert len(slack.posts) == 2
    assert slack.posts[0] == slack.posts[1]


def test_sent_reply_is_not_posted_again(tmp_path):
    outbox, _, slack, replier, clock = deliver_and_reply(tmp_path, created)
    clock.t += 10_000
    assert replier.run_once() == 0
    assert len(slack.posts) == 1


def test_duplicate_event_does_not_create_a_second_reply(tmp_path):
    outbox, controller, slack, replier, clock = deliver_and_reply(tmp_path, created)

    assert accept(outbox) == "duplicate"  # Slack redelivers the same event
    clock.t += 10_000
    IntakeDeliverer(outbox, controller, clock=clock).run_once()
    replier.run_once()

    assert controller.submissions == [RID]
    assert len(slack.posts) == 1


def test_reply_never_contains_original_text_and_logs_stay_clean(tmp_path, caplog, monkeypatch):
    monkeypatch.setenv("SLACK_BOT_TOKEN", FAKE_TOKEN)
    with caplog.at_level(logging.DEBUG):
        outbox, _, slack, replier, clock = deliver_and_reply(
            tmp_path, created, slack=FakeSlack(RuntimeError(FAKE_TOKEN), "ok")
        )
        clock.t += backoff_seconds(1)
        replier.run_once()

    assert len(slack.posts) == 2
    assert outbox.get(RID)["reply_status"] == "sent"
    assert all("marker-r6t2" not in post["text"] for post in slack.posts)
    assert "marker-r6t2" not in caplog.text
    assert FAKE_TOKEN not in caplog.text
    assert RID in caplog.text


def test_run_forever_posts_reply_after_delivery(tmp_path):
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    controller = FakeController(created)
    slack = FakeSlack()
    accept(outbox)
    stop, wake = threading.Event(), threading.Event()
    deliverer = IntakeDeliverer(outbox, controller, replier=SlackReplier(outbox, slack))

    worker = threading.Thread(target=deliverer.run_forever, args=(stop, wake), kwargs={"idle_seconds": 0.2})
    worker.start()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and outbox.get(RID)["reply_status"] != "sent":
        time.sleep(0.05)
    stop.set()
    wake.set()
    worker.join(timeout=5)

    assert outbox.get(RID)["reply_status"] == "sent"
    assert len(slack.posts) == 1
    assert controller.submissions == [RID]
