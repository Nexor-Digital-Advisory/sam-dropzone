"""Offline tests for the controller-side transport. Every test uses a real
AF_UNIX socket inside pytest's tmp_path and real SO_PEERCRED; no TCP/IP,
no Slack, no OMS. The processor is a test double - there is no real one yet.
"""

import json
import logging
import os
import socket
import stat
import time

import pytest

from sam_slack_bridge.controller_client import (
    ControllerError,
    ControllerProtocolError,
    ControllerResult,
    UnixSocketControllerClient,
)
from sam_slack_bridge.controller_server import (
    MAX_REQUEST_BYTES,
    POLICY_SCHEMA,
    IntakeControllerServer,
    PeerPolicy,
    RequestRejected,
    load_peer_policy,
    parse_intake_request,
    parse_peer_policy,
)
from sam_slack_bridge.intake import build_intake_request

SECRET_TEXT = "migrate prod, marker-h5w1"
WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111"
ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222"


def make_request(text=SECRET_TEXT):
    event = {
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": text,
    }
    return build_intake_request(event=event, event_id="Ev001", team_id="T111")


REQUEST = make_request()


def line(obj):
    return json.dumps(obj).encode("utf-8") + b"\n"


class Processor:
    def __init__(self, respond=None):
        self.calls = []
        self.respond = respond or (
            lambda r: ControllerResult(
                status="created", request_id=r.request_id, work_item_id=WORK_ITEM_ID, assignment_id=ASSIGNMENT_ID
            )
        )

    def __call__(self, request):
        self.calls.append(request)
        return self.respond(request)


# SO_PEERCRED reports the effective uid/gid of the connecting process.
LOCAL_UID = os.geteuid()
LOCAL_GID = os.getegid()


@pytest.fixture
def run_dir(tmp_path):
    """Socket directory shaped like production: owned by the server user,
    group = admitted bridge gid, mode 0750."""
    if LOCAL_UID == 0 or LOCAL_GID == 0:
        pytest.skip("PeerPolicy never admits uid/gid 0; run these tests as a non-root user")
    d = tmp_path / "run"
    d.mkdir()
    os.chown(d, -1, LOCAL_GID)
    os.chmod(d, 0o750)
    return d


def start_server(run_dir, processor, uid=None, gid=None, **kwargs):
    """Returns an UNSTARTED server; use it as a context manager or call start()."""
    return IntakeControllerServer(
        str(run_dir / "intake.sock"),
        policy=PeerPolicy(
            bridge_uid=LOCAL_UID if uid is None else uid,
            bridge_gid=LOCAL_GID if gid is None else gid,
        ),
        processor=processor,
        **kwargs,
    )


def send_raw(path, *chunks, timeout=3.0, pause=0.0, half_close=True):
    """Send chunks (optionally pausing between them) and return whatever the
    server replied. A connection reset counts as "no reply" - it is what a
    server closing with unread data can look like - never as a response."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(path)
        out = b""
        try:
            for i, chunk in enumerate(chunks):
                if i and pause:
                    time.sleep(pause)
                s.sendall(chunk)
            if half_close:
                s.shutdown(socket.SHUT_WR)
        except (BrokenPipeError, ConnectionResetError):
            return out
        try:
            while True:
                chunk = s.recv(8192)
                if not chunk:
                    return out
                out += chunk
        except ConnectionResetError:
            return out


# ---------------------------------------------------------------- protocol


def test_valid_request_round_trips_with_real_bridge_client(run_dir):
    processor = Processor()
    with start_server(run_dir, processor) as server:
        result = UnixSocketControllerClient(server.path, timeout=3).submit(REQUEST)

    assert result == ControllerResult(
        status="created", request_id=REQUEST.request_id, work_item_id=WORK_ITEM_ID, assignment_id=ASSIGNMENT_ID
    )
    assert processor.calls == [REQUEST]


@pytest.mark.parametrize(
    "result_kwargs",
    [
        {"status": "needs_clarification", "question": "Which repository?"},
        {"status": "rejected", "reason": "Not an engineering request."},
    ],
)
def test_non_created_results_round_trip(run_dir, result_kwargs):
    processor = Processor(lambda r: ControllerResult(request_id=r.request_id, **result_kwargs))
    with start_server(run_dir, processor) as server:
        result = UnixSocketControllerClient(server.path, timeout=3).submit(REQUEST)
    assert result == ControllerResult(request_id=REQUEST.request_id, **result_kwargs)


VALID = REQUEST.to_dict()


@pytest.mark.parametrize(
    "raw",
    [
        b"not json\n",
        b"[]\n",
        b"\xff\xfe\n",
        line({**VALID, "project_id": "p1"}),
        line({k: v for k, v in VALID.items() if k != "thread_ts"}),
        line({**VALID, "request_id": "33333333-3333-4333-8333-333333333333"}),
        line({**VALID, "schema": "sam.slack_intake.v2"}),
        line({**VALID, "text": "x" * 4001}),
        json.dumps(VALID).encode("utf-8"),  # no newline, then EOF
        line(VALID) + line(VALID),
        b'{"schema": "sam.slack_intake.v1", "schema": "sam.slack_intake.v1"}\n',
        json.dumps(VALID).replace('"text": ', '"text": NaN, "x": ', 1).encode("utf-8") + b"\n",
        b" " * MAX_REQUEST_BYTES + b"\n",
    ],
)
def test_malformed_requests_get_no_reply_and_never_reach_processor(run_dir, raw):
    processor = Processor()
    with start_server(run_dir, processor) as server:
        assert send_raw(server.path, raw) == b""
    assert processor.calls == []


def test_parse_intake_request_accepts_exact_client_encoding():
    assert parse_intake_request(line(VALID)) == REQUEST
    with pytest.raises(RequestRejected):
        parse_intake_request(b" " * (MAX_REQUEST_BYTES + 1))


@pytest.mark.parametrize("extra", [b"x", line(VALID), b"\n"])
def test_bytes_after_the_line_in_a_later_chunk_are_rejected(run_dir, extra):
    processor = Processor()
    with start_server(run_dir, processor) as server:
        assert send_raw(server.path, line(VALID), extra, pause=0.3) == b""
    assert processor.calls == []


def test_valid_line_without_eof_times_out_without_processing(run_dir):
    processor = Processor()
    with start_server(run_dir, processor, timeout=0.3) as server:
        assert send_raw(server.path, line(VALID), half_close=False) == b""
    assert processor.calls == []


# ---------------------------------------------------------------- peer auth


def test_local_uid_and_gid_are_admitted_and_socket_group_is_bridge_gid(run_dir):
    with start_server(run_dir, Processor(), uid=LOCAL_UID, gid=LOCAL_GID) as server:
        st = os.lstat(server.path)
        assert (st.st_uid, st.st_gid) == (LOCAL_UID, LOCAL_GID)
        assert send_raw(server.path, line(VALID)) != b""


def test_other_uid_is_denied_without_reply_even_with_valid_json(run_dir, caplog):
    processor = Processor()
    denied_policy_uid = LOCAL_UID + 1
    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.controller_server"):
        with start_server(run_dir, processor, uid=denied_policy_uid) as server:
            # Protocol error (empty reply) or unavailable (EPIPE/reset if the
            # server closed first) - either way, never a result.
            with pytest.raises(ControllerError):
                UnixSocketControllerClient(server.path, timeout=3).submit(REQUEST)
            # user_id in the JSON plays no part in authenticating the process.
            assert send_raw(server.path, line({**VALID, "user_id": str(denied_policy_uid)})) == b""

    assert processor.calls == []
    assert any(
        f"Denied intake connection from uid={LOCAL_UID} gid={LOCAL_GID}" in r.getMessage() for r in caplog.records
    )


def test_peer_policy_requires_both_uid_and_gid():
    policy = PeerPolicy(bridge_uid=1001, bridge_gid=2001)
    assert policy.admits(1001, 2001)
    assert not policy.admits(1001, 2002)
    assert not policy.admits(1002, 2001)


def _other_group():
    for gid in os.getgroups():
        if gid not in (0, LOCAL_GID):
            return gid
    return None


@pytest.mark.skipif(_other_group() is None, reason="needs a supplementary group to exercise a real gid mismatch")
def test_other_gid_is_denied_with_real_peer_credentials(tmp_path, caplog):
    """Admit our uid but a different group we belong to. The server can
    chown its socket/dir to that group, but our process connects with its
    own egid, so the kernel-reported gid doesn't match and it is denied."""
    if LOCAL_UID == 0:
        pytest.skip("non-root only")
    other_gid = _other_group()
    d = tmp_path / "run"
    d.mkdir()
    os.chown(d, -1, other_gid)
    os.chmod(d, 0o750)
    processor = Processor()
    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.controller_server"):
        with start_server(d, processor, uid=LOCAL_UID, gid=other_gid) as server:
            assert os.lstat(server.path).st_gid == other_gid
            assert send_raw(server.path, line(VALID)) == b""

    assert processor.calls == []
    assert any(f"gid={LOCAL_GID}" in r.getMessage() and "Denied" in r.getMessage() for r in caplog.records)


# ---------------------------------------------------------------- processor failures


def test_processor_exception_returns_no_success(run_dir, caplog):
    def boom(request):
        raise RuntimeError(f"OMS exploded on {request.text}")

    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.controller_server"):
        with start_server(run_dir, Processor(boom)) as server:
            with pytest.raises(ControllerProtocolError):
                UnixSocketControllerClient(server.path, timeout=3).submit(REQUEST)

    assert "RuntimeError" in caplog.text
    assert "marker-h5w1" not in caplog.text


@pytest.mark.parametrize(
    "bad_result",
    [
        lambda r: ControllerResult(status="created", request_id=r.request_id, work_item_id=WORK_ITEM_ID),
        lambda r: ControllerResult(
            status="created", request_id="33333333-3333-4333-8333-333333333333",
            work_item_id=WORK_ITEM_ID, assignment_id=ASSIGNMENT_ID,
        ),
        lambda r: ControllerResult(
            status="created", request_id=r.request_id, work_item_id="wi-1", assignment_id=ASSIGNMENT_ID
        ),
        lambda r: ControllerResult(status="rejected", request_id=r.request_id, reason="no", question="also?"),
        lambda r: ControllerResult(status="done", request_id=r.request_id),
        lambda r: {"status": "created"},
        lambda r: None,
    ],
)
def test_invalid_processor_result_is_never_sent(run_dir, bad_result):
    with start_server(run_dir, Processor(bad_result)) as server:
        assert send_raw(server.path, line(VALID)) == b""


# ---------------------------------------------------------------- limits


def test_idle_client_is_timed_out(run_dir):
    processor = Processor()
    with start_server(run_dir, processor, timeout=0.2) as server:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(3)
            s.connect(server.path)
            started = time.monotonic()
            assert s.recv(1) == b""
            assert time.monotonic() - started < 2.5
    assert processor.calls == []


def test_connections_beyond_limit_are_closed(run_dir):
    with start_server(run_dir, Processor(), max_connections=1, timeout=3) as server:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as first:
            first.settimeout(3)
            first.connect(server.path)
            time.sleep(0.3)  # let the server accept and hold the only slot
            assert send_raw(server.path, line(VALID)) == b""
            first.sendall(line(VALID))
            first.shutdown(socket.SHUT_WR)
            assert first.recv(65536) != b""


def test_logs_never_contain_request_text(run_dir, caplog):
    with caplog.at_level(logging.DEBUG):
        with start_server(run_dir, Processor()) as server:
            UnixSocketControllerClient(server.path, timeout=3).submit(REQUEST)
            send_raw(server.path, line({**VALID, "extra": SECRET_TEXT}))
    assert REQUEST.request_id in caplog.text
    assert "marker-h5w1" not in caplog.text


# ---------------------------------------------------------------- socket lifecycle


def test_socket_permissions_and_cleanup(run_dir):
    server = start_server(run_dir, Processor())
    server.start()
    path = server.path
    st = os.lstat(path)
    assert stat.S_ISSOCK(st.st_mode)
    assert stat.S_IMODE(st.st_mode) == 0o660
    assert (st.st_uid, st.st_gid) == (LOCAL_UID, LOCAL_GID)
    server.close()
    assert not os.path.exists(path)


def test_refuses_non_socket_at_path_and_leaves_it(run_dir):
    path = run_dir / "intake.sock"
    path.write_text("not a socket")
    with pytest.raises(FileExistsError):
        start_server(run_dir, Processor()).start()
    assert path.read_text() == "not a socket"


def test_refuses_path_while_another_server_listens(run_dir):
    with start_server(run_dir, Processor()) as first:
        with pytest.raises(FileExistsError):
            start_server(run_dir, Processor()).start()
        assert send_raw(first.path, line(VALID)) != b""


def test_replaces_stale_socket_of_its_own(run_dir):
    path = str(run_dir / "intake.sock")
    stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stale.bind(path)
    stale.close()  # file remains, nobody listening
    with start_server(run_dir, Processor()) as server:
        assert send_raw(server.path, line(VALID)) != b""


def test_close_does_not_remove_a_socket_it_did_not_create(run_dir):
    server = start_server(run_dir, Processor())
    server.start()
    # Bind elsewhere first so the replacement can't reuse the original inode.
    other = str(run_dir / "other.sock")
    replacement = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    replacement.bind(other)
    os.rename(other, server.path)
    try:
        server.close()
        assert os.path.exists(server.path)
    finally:
        replacement.close()


@pytest.mark.parametrize(
    "mode",
    [
        0o770,  # group-writable
        0o757,  # world-writable
        0o777,
        0o755,  # others may traverse
        0o751,
        0o700,  # bridge group could not traverse to the socket
    ],
)
def test_refuses_unsuitable_socket_directory_mode(run_dir, mode):
    os.chmod(run_dir, mode)
    with pytest.raises(PermissionError):
        start_server(run_dir, Processor()).start()
    assert not os.path.exists(run_dir / "intake.sock")


def test_accepts_setgid_socket_directory(run_dir):
    os.chmod(run_dir, 0o2750)
    with start_server(run_dir, Processor()) as server:
        assert send_raw(server.path, line(VALID)) != b""


@pytest.mark.parametrize(
    "kwargs",
    [{"socket_mode": 0o666}, {"socket_mode": 0o664}, {"timeout": 0}, {"max_connections": 0}],
)
def test_refuses_unsafe_settings(run_dir, kwargs):
    with pytest.raises(ValueError):
        IntakeControllerServer(
            str(run_dir / "intake.sock"),
            policy=PeerPolicy(bridge_uid=LOCAL_UID, bridge_gid=LOCAL_GID),
            processor=Processor(),
            **kwargs,
        )


def test_refuses_relative_path():
    with pytest.raises(ValueError):
        IntakeControllerServer(
            "run/intake.sock", policy=PeerPolicy(bridge_uid=1000, bridge_gid=1000), processor=Processor()
        )


# ---------------------------------------------------------------- policy file


def policy_bytes(**overrides):
    data = {"schema": POLICY_SCHEMA, "bridge_uid": 1001, "bridge_gid": 2001}
    data.update(overrides)
    return json.dumps(data).encode("utf-8")


def test_parse_peer_policy_valid():
    assert parse_peer_policy(policy_bytes()) == PeerPolicy(bridge_uid=1001, bridge_gid=2001)


@pytest.mark.parametrize(
    "raw",
    [
        policy_bytes(bridge_uid=0),
        policy_bytes(bridge_gid=0),
        policy_bytes(bridge_uid=-5),
        policy_bytes(bridge_gid=-5),
        policy_bytes(bridge_uid=True),
        policy_bytes(bridge_gid=True),
        policy_bytes(bridge_uid="1001"),
        policy_bytes(bridge_gid=1.5),
        policy_bytes(schema="other"),
        policy_bytes(extra_uid=1002),
        json.dumps({"schema": POLICY_SCHEMA, "bridge_uid": 1001}).encode(),
        b'{"schema": "%s", "bridge_uid": 1, "bridge_uid": 2, "bridge_gid": 3}' % POLICY_SCHEMA.encode(),
        b"not json",
        b" " * 5000,
    ],
)
def test_parse_peer_policy_rejects(raw):
    with pytest.raises(ValueError):
        parse_peer_policy(raw)


@pytest.mark.parametrize("uid, gid", [(0, 1000), (1000, 0), (0, 0), (True, 1000), (1000, "1000")])
def test_peer_policy_rejects_root_and_non_int_ids(uid, gid):
    with pytest.raises(ValueError):
        PeerPolicy(bridge_uid=uid, bridge_gid=gid)


@pytest.mark.skipif(os.geteuid() == 0, reason="needs a non-root user to create a non-root-owned file")
def test_load_peer_policy_rejects_file_not_owned_by_root(tmp_path):
    path = tmp_path / "policy.json"
    path.write_bytes(policy_bytes())
    os.chmod(path, 0o644)
    with pytest.raises(PermissionError):
        load_peer_policy(str(path))


def test_load_peer_policy_rejects_symlink(tmp_path):
    target = tmp_path / "policy.json"
    target.write_bytes(policy_bytes())
    link = tmp_path / "link.json"
    link.symlink_to(target)
    with pytest.raises(OSError):
        load_peer_policy(str(link))


def test_load_peer_policy_requires_absolute_path():
    with pytest.raises(ValueError):
        load_peer_policy("policy.json")
