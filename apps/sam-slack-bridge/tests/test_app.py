"""Tests that build_app() (the real one, from app.py) actually wires a
working slack_bolt App: an app_mention listener is registered, and calling
it delegates to process_app_mention() the same way the already-tested
chain in test_bridge.py expects.

token_verification_enabled=False is passed to build_app() ONLY in this
test, together with an obviously fake token
(FAKE_BOT_TOKEN = "xoxb-test-fake-token", never a real credential), so
constructing the real `slack_bolt.App` doesn't make a live `auth_test` API
call against Slack (see slack_bolt's App._init_middleware_list(), which
only calls `self._client.auth_test(...)` when token_verification_enabled is
True). build_app()'s default (used by production code in main()) is
unchanged and still True - see app.py.

As a second, independent safeguard in case that ever regresses, this test
also monkeypatches socket.socket.connect to raise, so any attempt to
actually reach the network - by slack_sdk's WebClient (which uses
urllib.request.urlopen, ultimately socket.socket().connect()) or anything
else - fails the test loudly and immediately instead of hanging or making
a real call.
"""

from __future__ import annotations

import json
import socket

import pytest

from sam_slack_bridge import app as app_module
from sam_slack_bridge.bridge import IntakePersistenceError
from sam_slack_bridge.outbox import IntakeOutbox

# Obviously fake: not a real Slack bot token, never used against a real
# workspace. Only usable because token_verification_enabled=False below.
FAKE_BOT_TOKEN = "xoxb-test-fake-token"


def _block_network(monkeypatch):
    def _blocked_connect(*args, **kwargs):
        raise AssertionError(
            "network access attempted during build_app() wiring test; "
            "token_verification_enabled=False should have made this impossible"
        )

    monkeypatch.setattr(socket.socket, "connect", _blocked_connect)


def _find_app_mention_listener(app):
    event_callback_body = {"type": "event_callback", "event": {"type": "app_mention"}}
    matches = [
        listener
        for listener in app._listeners
        if any(matcher.func(body=event_callback_body) for matcher in listener.matchers)
    ]
    assert len(matches) == 1, "expected exactly one app_mention listener registered on the real App"
    return matches[0]


def test_build_app_registers_real_app_mention_listener_and_delegates_to_bridge(monkeypatch, tmp_path):
    _block_network(monkeypatch)

    allowlist_path = tmp_path / "allowlist.json"
    allowlist_path.write_text(
        json.dumps([{"team_id": "T111", "channel_id": "C111"}]),
        encoding="utf-8",
    )

    monkeypatch.setenv("SLACK_BOT_TOKEN", FAKE_BOT_TOKEN)
    monkeypatch.setenv("SAM_SLACK_BRIDGE_ALLOWLIST_PATH", str(allowlist_path))
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")

    def on_enqueued():
        pass

    spy_calls = []

    def fake_process_app_mention(**kwargs):
        spy_calls.append(kwargs)

    # app.py's on_app_mention looks up process_app_mention by name in this
    # module's globals at call time, so patching it here (regardless of
    # whether build_app() already ran) is enough to intercept the real
    # wiring without touching bridge.py's already-tested logic.
    monkeypatch.setattr(app_module, "process_app_mention", fake_process_app_mention)

    app = app_module.build_app(outbox=outbox, on_enqueued=on_enqueued, token_verification_enabled=False)

    # Without this Bolt auto-acks Events API envelopes before the listener
    # runs, and a failed persist would still look acknowledged to Slack.
    assert app.process_before_response is True

    listener = _find_app_mention_listener(app)

    event = {"type": "app_mention", "user": "U123", "channel": "C111", "text": "<@BOT> hi"}
    body = {"event": event, "event_id": "Ev123", "team_id": "T111"}

    def fake_ack():
        pass

    # Call the real registered listener function directly, exactly as
    # Bolt would, instead of reimplementing the wiring.
    listener.ack_function(event=event, body=body, ack=fake_ack)

    assert len(spy_calls) == 1
    call = spy_calls[0]
    assert call["event"] is event
    assert call["event_id"] == "Ev123"
    assert call["team_id"] == "T111"
    assert call["ack"] is fake_ack
    assert call["allowlist"].is_allowed(team_id="T111", channel_id="C111")
    assert call["outbox"] is outbox
    assert call["on_enqueued"] is on_enqueued


def test_persist_failure_inside_real_listener_propagates_without_ack(monkeypatch, tmp_path):
    _block_network(monkeypatch)
    allowlist_path = tmp_path / "allowlist.json"
    allowlist_path.write_text(json.dumps([{"team_id": "T111", "channel_id": "C111"}]), encoding="utf-8")
    monkeypatch.setenv("SLACK_BOT_TOKEN", FAKE_BOT_TOKEN)
    monkeypatch.setenv("SAM_SLACK_BRIDGE_ALLOWLIST_PATH", str(allowlist_path))

    class BrokenOutbox:
        def enqueue(self, request, *, now):
            raise OSError("disk full")

    app = app_module.build_app(outbox=BrokenOutbox(), token_verification_enabled=False)
    listener = _find_app_mention_listener(app)

    event = {
        "type": "app_mention",
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": "<@BOT> hi",
    }
    acks = []
    # With process_before_response=True, Bolt turns this exception into a
    # non-200 result and does not acknowledge the Socket Mode envelope.
    with pytest.raises(IntakePersistenceError):
        listener.ack_function(
            event=event, body={"event": event, "event_id": "Ev123", "team_id": "T111"}, ack=lambda: acks.append(1)
        )
    assert acks == []
