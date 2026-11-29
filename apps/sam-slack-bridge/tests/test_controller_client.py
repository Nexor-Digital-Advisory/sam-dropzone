"""Offline tests for the controller client. The round-trip tests use a local
AF_UNIX socket inside tmp_path - no TCP/IP, no real controller."""

import json
import socket
import threading

import pytest

from sam_slack_bridge.controller_client import (
    MAX_RESPONSE_BYTES,
    RESULT_SCHEMA,
    ControllerProtocolError,
    ControllerUnavailable,
    UnixSocketControllerClient,
    parse_controller_response,
)
from sam_slack_bridge.intake import build_intake_request

WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111"
ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222"


def make_request():
    event = {
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": "do the thing",
    }
    return build_intake_request(event=event, event_id="Ev001", team_id="T111")


REQUEST = make_request()
RID = REQUEST.request_id


def encode(obj):
    return json.dumps(obj).encode("utf-8")


def created_body(**overrides):
    body = {
        "schema": RESULT_SCHEMA,
        "status": "created",
        "request_id": RID,
        "work_item_id": WORK_ITEM_ID,
        "assignment_id": ASSIGNMENT_ID,
    }
    body.update(overrides)
    return body


def test_parses_created():
    result = parse_controller_response(encode(created_body()), expected_request_id=RID)
    assert (result.status, result.request_id, result.work_item_id, result.assignment_id) == (
        "created", RID, WORK_ITEM_ID, ASSIGNMENT_ID,
    )


def test_parses_needs_clarification_and_rejected():
    q = parse_controller_response(
        encode({"schema": RESULT_SCHEMA, "status": "needs_clarification", "request_id": RID, "question": "Which repo?"}),
        expected_request_id=RID,
    )
    assert (q.status, q.question, q.work_item_id) == ("needs_clarification", "Which repo?", None)

    r = parse_controller_response(
        encode({"schema": RESULT_SCHEMA, "status": "rejected", "request_id": RID, "reason": "out of scope"}),
        expected_request_id=RID,
    )
    assert (r.status, r.reason, r.work_item_id) == ("rejected", "out of scope", None)


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"not json",
        b"\xff\xfe",
        b"[]",
        b'"created"',
        encode(created_body(schema="sam.slack_intake_result.v0")),
        encode(created_body(status="done")),
        encode(created_body(request_id="33333333-3333-4333-8333-333333333333")),
        encode(created_body(work_item_id="not-a-uuid")),
        encode(created_body(assignment_id="AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA")),
        encode(created_body(assignment_id=None)),
        encode(created_body(project_id=WORK_ITEM_ID)),
        encode({k: v for k, v in created_body().items() if k != "assignment_id"}),
        encode({"schema": RESULT_SCHEMA, "status": "created", "request_id": RID}),
        encode({"schema": RESULT_SCHEMA, "status": "needs_clarification", "request_id": RID, "question": ""}),
        encode({"schema": RESULT_SCHEMA, "status": "rejected", "request_id": RID, "reason": "x" * 2001}),
        encode({"schema": RESULT_SCHEMA, "status": "rejected", "request_id": RID, "reason": "no",
                "work_item_id": WORK_ITEM_ID}),
        b'{"schema": "%s", "status": "rejected", "status": "created", "request_id": "%s", "reason": "x"}'
        % (RESULT_SCHEMA.encode(), RID.encode()),
        b'{"schema": "%s", "status": "rejected", "request_id": "%s", "reason": NaN}'
        % (RESULT_SCHEMA.encode(), RID.encode()),
        b" " * (MAX_RESPONSE_BYTES + 1),
    ],
)
def test_malformed_responses_are_not_accepted(raw):
    with pytest.raises(ControllerProtocolError):
        parse_controller_response(raw, expected_request_id=RID)


def test_requires_absolute_socket_path():
    with pytest.raises(ValueError):
        UnixSocketControllerClient("relative/controller.sock")


class FakeControllerServer:
    def __init__(self, path, respond):
        self.path = str(path)
        self.respond = respond
        self.received = []
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.bind(self.path)
        self._sock.listen(1)
        self._thread = threading.Thread(target=self._serve_one, daemon=True)
        self._thread.start()

    def _serve_one(self):
        conn, _ = self._sock.accept()
        with conn:
            data = b""
            while True:
                chunk = conn.recv(8192)
                if not chunk:
                    break
                data += chunk
            self.received.append(data)
            reply = self.respond(data)
            if reply is not None:
                conn.sendall(reply)

    def close(self):
        self._thread.join(timeout=5)
        self._sock.close()


def test_submit_round_trips_over_unix_socket(tmp_path):
    server = FakeControllerServer(tmp_path / "ctl.sock", lambda data: encode(created_body()))
    try:
        result = UnixSocketControllerClient(server.path, timeout=2).submit(REQUEST)
    finally:
        server.close()

    assert result.status == "created"
    assert len(server.received) == 1
    sent = server.received[0]
    assert sent.endswith(b"\n")
    assert json.loads(sent) == REQUEST.to_dict()


def test_submit_rejects_malformed_reply_over_socket(tmp_path):
    server = FakeControllerServer(tmp_path / "ctl.sock", lambda data: b'{"status": "created"}')
    try:
        with pytest.raises(ControllerProtocolError):
            UnixSocketControllerClient(server.path, timeout=2).submit(REQUEST)
    finally:
        server.close()


def test_missing_socket_is_unavailable(tmp_path):
    with pytest.raises(ControllerUnavailable):
        UnixSocketControllerClient(str(tmp_path / "absent.sock"), timeout=1).submit(REQUEST)


def test_silent_controller_times_out(tmp_path):
    path = str(tmp_path / "ctl.sock")
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(path)
    listener.listen(1)
    try:
        # Accepted by the kernel backlog but never answered.
        with pytest.raises(ControllerUnavailable):
            UnixSocketControllerClient(path, timeout=0.2).submit(REQUEST)
    finally:
        listener.close()
