"""Offline tests for the controller-side create_pipeline_task processor.

No OMS, no real control client, no real PGPASSWORD: the API is replaced by
a fake runner, or by a stand-in Python script for the subprocess runner
tests. The end-to-end test uses a local AF_UNIX socket in tmp_path.
"""

import hashlib
import json
import logging
import os
import re
import sys
import textwrap
import time
from pathlib import Path

import pytest

from sam_slack_bridge.allowlist import Allowlist
from sam_slack_bridge.bridge import process_app_mention
from sam_slack_bridge.controller_client import ControllerError, ControllerResult, UnixSocketControllerClient
from sam_slack_bridge.controller_server import IntakeControllerServer, PeerPolicy
from sam_slack_bridge.delivery import IntakeDeliverer
from sam_slack_bridge.intake import build_intake_request
from sam_slack_bridge.outbox import IntakeOutbox, backoff_seconds
from sam_slack_bridge import pipeline_processor
from sam_slack_bridge.pipeline_processor import (
    CLARIFICATION_QUESTION,
    CONTROL_CLIENT_ARGV,
    MAX_CLIENT_OUTPUT_BYTES,
    POLICY_SCHEMA,
    REJECTION_REASON,
    ControlClientError,
    ControllerPolicy,
    PipelineTaskProcessor,
    SubprocessControlClientRunner,
    TaskSpec,
    interpret_report,
    parse_controller_policy,
    parse_task_text,
)

FAKE_PASSWORD = "fake-pg-password-zq81"  # obviously fake; never a real credential
SECRET_MARKER = "marker-p4j7"
WORKSPACE_ID = "00000000-0000-4000-8000-000000000001"
PROJECT_ID = "00000000-0000-4000-8000-000000000002"
EXECUTOR_ID = "00000000-0000-4000-8000-000000000003"
AUTHORITY_REF = "TEST-authority-ref"
WORK_ITEM_ID = "11111111-1111-4111-8111-111111111111"
ASSIGNMENT_ID = "22222222-2222-4222-8222-222222222222"

VALID_TEXT = f"<@UBOT1> Create task\nTitle: Fix {SECRET_MARKER} redirect\nAcceptance: Login lands on /home"


def policy_dict(senders=(("T111", "C111", "U123"),)):
    return {
        "schema": POLICY_SCHEMA,
        "allowed_senders": [{"team_id": t, "channel_id": c, "user_id": u} for t, c, u in senders],
        "scope": {
            "workspace_id": WORKSPACE_ID,
            "project_id": PROJECT_ID,
            "executor_deployment_id": EXECUTOR_ID,
            "authority_ref": AUTHORITY_REF,
        },
    }


def make_policy(**kwargs) -> ControllerPolicy:
    return parse_controller_policy(json.dumps(policy_dict(**kwargs)).encode())


def make_request(text=VALID_TEXT, event_id="Ev001", team_id="T111", channel="C111", user="U123"):
    event = {
        "user": user,
        "channel": channel,
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": text,
    }
    return build_intake_request(event=event, event_id=event_id, team_id=team_id)


def report(**overrides):
    body = {
        "ok": True,
        "operation": "create_pipeline_task",
        "request_sha256": "0" * 64,
        "uncertain": False,
        "outcome": "succeeded",
        "started_at": "2026-01-01T00:00:00Z",
        "finished_at": "2026-01-01T00:00:01Z",
        "duration_ms": 1000,
        "result": {
            "work_item_id": WORK_ITEM_ID,
            "assignment_id": ASSIGNMENT_ID,
            "agent_profile_id": "33333333-3333-4333-8333-333333333333",
            "agent_deployment_id": EXECUTOR_ID,
            "criteria_version": 1,
            "criterion_count": 1,
            "status": "assigned",
        },
    }
    body.update(overrides)
    return json.dumps(body).encode() + b"\n"


UNCERTAIN = (3, report(ok=False, uncertain=True, outcome="uncertain", result=None))


class FakeRunner:
    def __init__(self, *responses):
        self.responses = list(responses) or [(0, report())]
        self.payloads = []

    def __call__(self, payload):
        self.payloads.append(json.loads(payload))
        response = self.responses[min(len(self.payloads), len(self.responses)) - 1]
        if isinstance(response, Exception):
            raise response
        return response


# ---------------------------------------------------------------- syntax


@pytest.mark.parametrize(
    "text, title, acceptance",
    [
        (VALID_TEXT, f"Fix {SECRET_MARKER} redirect", "Login lands on /home"),
        ("<@UBOT1>\ncreate TASK\n\ntitle:  A  \nACCEPTANCE: B", "A", "B"),
        ("Create task\nTitle: Q&amp;A &lt;page&gt;\nAcceptance: ok", "Q&A <page>", "ok"),
        ("<@UBOT1|sam> Create task\nTitle: T\nAcceptance: " + "a" * 2000, "T", "a" * 2000),
    ],
)
def test_parse_task_text_accepts_v1_syntax(text, title, acceptance):
    assert parse_task_text(text) == TaskSpec(title=title, acceptance=acceptance)


@pytest.mark.parametrize(
    "text",
    [
        "<@UBOT1> please fix the login redirect",
        "<@UBOT1> Create task\nTitle: T",
        "<@UBOT1> Create task\nTitle:\nAcceptance: ok",
        "<@UBOT1> Create task\nTitle: T\nAcceptance:   ",
        "<@UBOT1> Create task\nAcceptance: ok\nTitle: T",
        "<@UBOT1> Create task\nTitle: T\nTitle: U\nAcceptance: ok",
        "<@UBOT1> Create task\nTitle: T\nAcceptance: ok\nProject: other",
        "<@UBOT1> Create a task\nTitle: T\nAcceptance: ok",
        "<@UBOT1> Create task\nTitle: " + "t" * 201 + "\nAcceptance: ok",
        "<@UBOT1> Create task\nTitle: T\nAcceptance: " + "a" * 2001,
    ],
)
def test_parse_task_text_rejects_everything_else(text):
    assert parse_task_text(text) is None


# ---------------------------------------------------------------- processor


def test_valid_request_calls_api_once_and_maps_created():
    runner = FakeRunner()
    request = make_request()

    result = PipelineTaskProcessor(make_policy(), runner)(request)

    assert result == ControllerResult(
        status="created", request_id=request.request_id, work_item_id=WORK_ITEM_ID, assignment_id=ASSIGNMENT_ID
    )
    assert len(runner.payloads) == 1
    payload = runner.payloads[0]
    assert payload == {
        "operation": "create_pipeline_task",
        "idempotency_key": f"slack-intake:v1:{request.request_id}",
        "workspace_id": WORKSPACE_ID,
        "project_id": PROJECT_ID,
        "external_ref": f"slack-intake:v1:{request.request_id}",
        "title": f"Fix {SECRET_MARKER} redirect",
        "executor_deployment_id": EXECUTOR_ID,
        "authority_ref": AUTHORITY_REF,
        "criteria": [{"ordinal": 1, "criterion_text": "Login lands on /home"}],
    }
    assert re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:~-]{15,127}", payload["idempotency_key"])
    assert re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/#-]{0,99}", payload["external_ref"])


def test_same_request_id_gives_same_keys_and_payload():
    runner = FakeRunner(UNCERTAIN, (0, report()))
    processor = PipelineTaskProcessor(make_policy(), runner)

    with pytest.raises(ControlClientError):
        processor(make_request())
    processor(make_request())
    PipelineTaskProcessor(make_policy(), runner)(make_request())  # e.g. after a restart

    assert runner.payloads[0] == runner.payloads[1] == runner.payloads[2]
    other = FakeRunner()
    PipelineTaskProcessor(make_policy(), other)(make_request(event_id="Ev002"))
    assert other.payloads[0]["idempotency_key"] != runner.payloads[0]["idempotency_key"]


def test_incomplete_request_needs_clarification_without_api_call():
    runner = FakeRunner()
    request = make_request(text="<@UBOT1> Create task\nTitle: only a title")

    result = PipelineTaskProcessor(make_policy(), runner)(request)

    assert result == ControllerResult(
        status="needs_clarification", request_id=request.request_id, question=CLARIFICATION_QUESTION
    )
    assert runner.payloads == []


@pytest.mark.parametrize(
    "kwargs",
    [{"team_id": "T999"}, {"channel": "C999"}, {"user": "U999"}],
)
def test_unauthorized_sender_or_channel_is_rejected_without_api_call(kwargs):
    runner = FakeRunner()
    request = make_request(**kwargs)

    result = PipelineTaskProcessor(make_policy(), runner)(request)

    assert result == ControllerResult(status="rejected", request_id=request.request_id, reason=REJECTION_REASON)
    assert runner.payloads == []


def test_empty_allowlist_denies_everyone():
    runner = FakeRunner()
    result = PipelineTaskProcessor(make_policy(senders=()), runner)(make_request())
    assert result.status == "rejected"
    assert runner.payloads == []


def test_authorization_is_checked_before_syntax():
    runner = FakeRunner()
    result = PipelineTaskProcessor(make_policy(), runner)(make_request(text="hello", user="U999"))
    assert result.status == "rejected"


def test_slack_text_cannot_choose_scope():
    runner = FakeRunner()
    text = (
        "<@UBOT1> Create task\nTitle: project_id=99999999-9999-4999-8999-999999999999\n"
        "Acceptance: authority_ref=ROOT"
    )
    PipelineTaskProcessor(make_policy(), runner)(make_request(text=text))
    payload = runner.payloads[0]
    assert (payload["project_id"], payload["authority_ref"]) == (PROJECT_ID, AUTHORITY_REF)


@pytest.mark.parametrize(
    "response",
    [
        UNCERTAIN,
        (1, report(ok=False, outcome="failed", result=None, error_class="OperationalError", sqlstate="08006")),
        (2, report(ok=False, outcome="failed", result=None)),
        (0, report(ok=False)),
        (0, report(uncertain=True)),
        (0, report(outcome="replayed_conflict")),
        (0, report(operation="register_attempt")),
        (0, report(result={**json.loads(report())["result"], "status": "planned"})),
        (0, report(result={**json.loads(report())["result"], "work_item_id": "not-a-uuid"})),
        (0, report(result={**json.loads(report())["result"], "assignment_id": None})),
        (0, report(result=None)),
        (0, b"not json"),
        (0, b""),
        (0, b"[]"),
        ControlClientError("control client timed out"),
    ],
)
def test_failed_or_uncertain_reports_raise_retryable_never_rejected(response):
    runner = FakeRunner(response)
    with pytest.raises(ControlClientError):
        PipelineTaskProcessor(make_policy(), runner)(make_request())
    assert len(runner.payloads) == 1


def test_interpret_report_success():
    assert interpret_report(0, report()) == (WORK_ITEM_ID, ASSIGNMENT_ID)


def test_logs_never_contain_text_password_or_client_output(caplog, monkeypatch):
    monkeypatch.setenv("PGPASSWORD", FAKE_PASSWORD)
    noisy_failure = (1, report(ok=False, outcome="failed", result=None, error_class=f"Boom {SECRET_MARKER}"))
    runner = FakeRunner(noisy_failure, (0, report()))
    processor = PipelineTaskProcessor(make_policy(), runner)
    with caplog.at_level(logging.DEBUG):
        with pytest.raises(ControlClientError):
            processor(make_request())
        processor(make_request())
        processor(make_request(text=f"{SECRET_MARKER} chatter"))
        processor(make_request(user="U999"))

    assert caplog.records
    assert SECRET_MARKER not in caplog.text
    assert FAKE_PASSWORD not in caplog.text
    assert "OperationalError" not in caplog.text and "Boom" not in caplog.text


# ---------------------------------------------------------------- controller policy


def test_example_policy_file_parses():
    raw = (Path(__file__).resolve().parents[1] / "config" / "controller-policy.example.json").read_bytes()
    assert parse_controller_policy(raw).authorizes("T00000000", "C00000000", "U00000000")


@pytest.mark.parametrize(
    "mutate",
    [
        lambda d: d.update(extra=1),
        lambda d: d.update(schema="other"),
        lambda d: d.update(allowed_senders={}),
        lambda d: d["allowed_senders"].append({"team_id": "T1", "channel_id": "C1"}),
        lambda d: d["allowed_senders"].append({"team_id": "T1", "channel_id": "C1", "user_id": "U 1"}),
        lambda d: d["scope"].update(project_id="not-a-uuid"),
        lambda d: d["scope"].update(workspace_id=WORKSPACE_ID.upper().replace("-4000-", "-4ABC-")),
        lambda d: d["scope"].update(authority_ref=""),
        lambda d: d["scope"].update(task_class_id=WORKSPACE_ID),
        lambda d: d["scope"].pop("executor_deployment_id"),
    ],
)
def test_controller_policy_rejects_malformed(mutate):
    data = policy_dict()
    mutate(data)
    with pytest.raises(ValueError):
        parse_controller_policy(json.dumps(data).encode())


# ---------------------------------------------------------------- subprocess runner


def test_real_argv_is_fixed():
    assert CONTROL_CLIENT_ARGV == ("/usr/bin/python3", "-I", "/usr/local/libexec/sam-oms-control-client.py")


def stand_in(tmp_path, body):
    script = tmp_path / "stand_in_client.py"
    script.write_text(textwrap.dedent(body))
    return [sys.executable, "-I", str(script)]


def test_runner_uses_minimal_env_no_shell_and_passes_stdin(tmp_path):
    argv = stand_in(
        tmp_path,
        """
        import hashlib, json, os, sys
        data = sys.stdin.buffer.read()
        print(json.dumps({"env": sorted(os.environ), "pw_ok": os.environ.get("PGPASSWORD") == "%s",
                          "sha": hashlib.sha256(data).hexdigest()}))
        sys.stderr.write("noise on stderr")
        """ % FAKE_PASSWORD,
    )
    runner = SubprocessControlClientRunner(
        argv=argv, timeout=10, environ={"PGPASSWORD": FAKE_PASSWORD, "HOME": "/root", "SLACK_BOT_TOKEN": "x"}
    )
    payload = b'{"operation": "create_pipeline_task"}'

    returncode, stdout = runner(payload)

    out = json.loads(stdout)
    assert returncode == 0
    assert set(out["env"]) <= {"PATH", "LANG", "PGPASSWORD", "LC_CTYPE"}
    assert {"PATH", "LANG", "PGPASSWORD"} <= set(out["env"])
    assert out["pw_ok"] is True
    assert out["sha"] == hashlib.sha256(payload).hexdigest()


def test_runner_requires_pgpassword_before_spawning(tmp_path):
    marker = tmp_path / "spawned"
    argv = stand_in(tmp_path, f"open({str(marker)!r}, 'w').close()")
    with pytest.raises(ControlClientError):
        SubprocessControlClientRunner(argv=argv, environ={})(b"{}")
    assert not marker.exists()


def test_runner_times_out_and_kills(tmp_path):
    argv = stand_in(tmp_path, "import time; time.sleep(30)")
    with pytest.raises(ControlClientError, match="timed out"):
        SubprocessControlClientRunner(argv=argv, timeout=0.5, environ={"PGPASSWORD": FAKE_PASSWORD})(b"{}")


def test_runner_caps_output(tmp_path):
    argv = stand_in(tmp_path, f"import sys; sys.stdout.write('x' * {MAX_CLIENT_OUTPUT_BYTES + 10})")
    with pytest.raises(ControlClientError, match="too large"):
        SubprocessControlClientRunner(argv=argv, timeout=10, environ={"PGPASSWORD": FAKE_PASSWORD})(b"{}")


def test_runner_reports_nonzero_exit_without_raising(tmp_path):
    argv = stand_in(tmp_path, "import sys; print('{}'); sys.exit(3)")
    returncode, _ = SubprocessControlClientRunner(argv=argv, timeout=10, environ={"PGPASSWORD": FAKE_PASSWORD})(b"{}")
    assert returncode == 3


BIG_PAYLOAD = b"x" * (1024 * 1024)  # larger than any Linux pipe buffer


def test_runner_bounds_stdin_write_when_child_never_reads(tmp_path, monkeypatch):
    # The production input cap (64 KiB) can equal the default pipe size, so
    # raise it for this test only to guarantee the write would block.
    monkeypatch.setattr(pipeline_processor, "MAX_CLIENT_INPUT_BYTES", len(BIG_PAYLOAD))
    pid_file = tmp_path / "child.pid"
    argv = stand_in(
        tmp_path,
        f"""
        import os, time
        with open({str(pid_file)!r}, "w") as f:
            f.write(str(os.getpid()))
        time.sleep(30)  # stdin stays open and is never read
        """,
    )
    runner = SubprocessControlClientRunner(argv=argv, timeout=1.0, environ={"PGPASSWORD": FAKE_PASSWORD})

    started = time.monotonic()
    with pytest.raises(ControlClientError, match="timed out"):
        runner(BIG_PAYLOAD)
    elapsed = time.monotonic() - started

    assert elapsed < 3.0
    pid = int(pid_file.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)  # killed and reaped, no zombie left


def test_runner_streams_payload_larger_than_pipe_buffer(tmp_path, monkeypatch):
    monkeypatch.setattr(pipeline_processor, "MAX_CLIENT_INPUT_BYTES", len(BIG_PAYLOAD))
    argv = stand_in(
        tmp_path,
        """
        import hashlib, sys
        print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())
        """,
    )
    returncode, stdout = SubprocessControlClientRunner(
        argv=argv, timeout=10, environ={"PGPASSWORD": FAKE_PASSWORD}
    )(BIG_PAYLOAD)
    assert returncode == 0
    assert stdout.strip().decode() == hashlib.sha256(BIG_PAYLOAD).hexdigest()


def test_runner_refuses_oversize_input(tmp_path):
    argv = stand_in(tmp_path, "pass")
    with pytest.raises(ControlClientError):
        SubprocessControlClientRunner(argv=argv, environ={"PGPASSWORD": FAKE_PASSWORD})(b"x" * 65537)


# ---------------------------------------------------------------- end to end over the local socket


@pytest.fixture
def run_dir(tmp_path):
    if os.geteuid() == 0 or os.getegid() == 0:
        pytest.skip("PeerPolicy never admits uid/gid 0; run as a non-root user")
    d = tmp_path / "run"
    d.mkdir()
    os.chown(d, -1, os.getegid())
    os.chmod(d, 0o750)
    return d


def test_uncertain_then_success_through_bridge_outbox_is_created_once(run_dir, tmp_path):
    runner = FakeRunner(UNCERTAIN, (0, report()))
    server = IntakeControllerServer(
        str(run_dir / "intake.sock"),
        policy=PeerPolicy(bridge_uid=os.geteuid(), bridge_gid=os.getegid()),
        processor=PipelineTaskProcessor(make_policy(), runner),
        timeout=3,
    )
    outbox = IntakeOutbox(tmp_path / "outbox.sqlite3")
    request = make_request()
    event = {
        "type": "app_mention",
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": VALID_TEXT,
    }
    process_app_mention(
        event=event,
        event_id="Ev001",
        team_id="T111",
        ack=lambda: None,
        allowlist=Allowlist.from_pairs([("T111", "C111")]),
        outbox=outbox,
    )

    class Clock:
        def __init__(self):
            self.t = time.time() + 60  # after the real-time enqueue above

        def __call__(self):
            return self.t

    clock = Clock()
    with server:
        deliverer = IntakeDeliverer(outbox, UnixSocketControllerClient(server.path, timeout=5), clock=clock)
        assert deliverer.run_once() == 0
        assert outbox.get(request.request_id)["status"] == "pending"
        clock.t += backoff_seconds(1)
        assert deliverer.run_once() == 1

    row = outbox.get(request.request_id)
    assert (row["status"], row["work_item_id"], row["assignment_id"]) == ("created", WORK_ITEM_ID, ASSIGNMENT_ID)
    assert len(runner.payloads) == 2
    assert runner.payloads[0]["idempotency_key"] == runner.payloads[1]["idempotency_key"]


def test_rejected_sender_reaches_bridge_as_terminal_rejected(run_dir):
    runner = FakeRunner()
    with IntakeControllerServer(
        str(run_dir / "intake.sock"),
        policy=PeerPolicy(bridge_uid=os.geteuid(), bridge_gid=os.getegid()),
        processor=PipelineTaskProcessor(make_policy(), runner),
        timeout=3,
    ) as server:
        result = UnixSocketControllerClient(server.path, timeout=5).submit(make_request(user="U999"))
    assert result.status == "rejected"
    assert runner.payloads == []


def test_failure_never_reaches_bridge_as_a_result(run_dir):
    with IntakeControllerServer(
        str(run_dir / "intake.sock"),
        policy=PeerPolicy(bridge_uid=os.geteuid(), bridge_gid=os.getegid()),
        processor=PipelineTaskProcessor(make_policy(), FakeRunner(UNCERTAIN)),
        timeout=3,
    ) as server:
        with pytest.raises(ControllerError):
            UnixSocketControllerClient(server.path, timeout=5).submit(make_request())
