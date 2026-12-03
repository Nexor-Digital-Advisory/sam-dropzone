"""Controller-side processor: IntakeRequest v1 -> oms create_pipeline_task.

Runs ONLY inside the controller service (controller_app.py), never in the
Slack bridge process. It calls the root-only control client
/usr/local/libexec/sam-oms-control-client.py, which owns the OMS
connection; this module never touches OMS tables and never calls
register_attempt.

create_pipeline_task only REGISTERS a work_item + assignment (+ criteria).
It does not run any work; execution continues through SAM's own gates.

Decisions:
- Sender authorization: exact (team_id, channel_id, user_id) triples from
  the root-owned controller policy; anything else -> "rejected", no API call.
- Format: only the documented V1 syntax (see parse_task_text); anything
  else -> "needs_clarification", no API call.
- workspace/project/executor/authority come only from that policy (and
  the control client re-checks them against its own root-owned scope).
  Nothing from Slack selects them.
- Any control client failure, timeout, uncertain outcome or unconfirmed
  report raises ControlClientError, so the server sends no reply and the
  bridge retries later with the SAME idempotency_key.
- Never logged: PGPASSWORD, request text, client stdout/stderr.
"""

from __future__ import annotations

import json
import logging
import os
import re
import selectors
import subprocess
import time
import uuid
from dataclasses import dataclass
from typing import Callable, FrozenSet, Mapping, Optional, Sequence, Tuple

from .controller_client import ControllerResult, _reject_constant, _reject_duplicate_keys
from .controller_server import read_root_owned_file
from .intake import IntakeRequest

logger = logging.getLogger(__name__)

CONTROL_CLIENT_ARGV = ("/usr/bin/python3", "-I", "/usr/local/libexec/sam-oms-control-client.py")
CONTROL_CLIENT_PATH_ENV = "/usr/sbin:/usr/bin:/sbin:/bin"
CONTROL_CLIENT_TIMEOUT_SECONDS = 45.0  # client's own deadline is 35 s
MAX_CLIENT_INPUT_BYTES = 65536
MAX_CLIENT_OUTPUT_BYTES = 65536

POLICY_SCHEMA = "sam.slack_intake_controller_policy.v1"
MAX_POLICY_BYTES = 64 * 1024

MAX_TITLE_CHARS = 200
MAX_ACCEPTANCE_CHARS = 2000

CLARIFICATION_QUESTION = (
    "To create a task, mention me with exactly these three lines:\n"
    "Create task\n"
    "Title: <short title>\n"
    "Acceptance: <what must be true when it is done>"
)
REJECTION_REASON = "This workspace, channel or user is not authorized to create tasks."

_IDEMPOTENCY_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:~-]{15,127}")
_EXTERNAL_REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/#-]{0,99}")
_SLACK_ID = re.compile(r"[A-Za-z0-9]{1,64}")


class ControlClientError(Exception):
    """No confirmed result; the request must stay pending and be retried
    with the same idempotency_key. The message is safe to log."""


# --------------------------------------------------------------------------
# Root-owned controller policy
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class ControllerScope:
    workspace_id: str
    project_id: str
    executor_deployment_id: str
    authority_ref: str


@dataclass(frozen=True)
class ControllerPolicy:
    allowed_senders: FrozenSet[Tuple[str, str, str]]
    scope: ControllerScope

    def authorizes(self, team_id: str, channel_id: str, user_id: str) -> bool:
        return (team_id, channel_id, user_id) in self.allowed_senders


def parse_controller_policy(raw: bytes) -> ControllerPolicy:
    """{
      "schema": "sam.slack_intake_controller_policy.v1",
      "allowed_senders": [{"team_id": "T..", "channel_id": "C..", "user_id": "U.."}],
      "scope": {"workspace_id": "<uuid>", "project_id": "<uuid>",
                "executor_deployment_id": "<uuid>", "authority_ref": "<text>"}
    }  An empty allowed_senders list denies everyone."""
    if len(raw) > MAX_POLICY_BYTES:
        raise ValueError("controller policy too large")
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_reject_duplicate_keys, parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError):
        raise ValueError("controller policy is not strict JSON") from None
    _require_keys(data, {"schema", "allowed_senders", "scope"}, "controller policy")
    if data["schema"] != POLICY_SCHEMA:
        raise ValueError("unsupported controller policy schema")

    senders = data["allowed_senders"]
    if not isinstance(senders, list):
        raise ValueError("allowed_senders must be a list")
    allowed = set()
    for entry in senders:
        _require_keys(entry, {"team_id", "channel_id", "user_id"}, "allowed_senders entry")
        triple = (entry["team_id"], entry["channel_id"], entry["user_id"])
        if not all(isinstance(v, str) and _SLACK_ID.fullmatch(v) for v in triple):
            raise ValueError("allowed_senders ids must be Slack ids")
        allowed.add(triple)

    scope = data["scope"]
    _require_keys(scope, {"workspace_id", "project_id", "executor_deployment_id", "authority_ref"}, "scope")
    for name in ("workspace_id", "project_id", "executor_deployment_id"):
        _require_canonical_uuid(scope[name], name, ValueError)
    authority_ref = scope["authority_ref"]
    if not isinstance(authority_ref, str) or not authority_ref.strip() or len(authority_ref) > 500:
        raise ValueError("authority_ref must be a non-empty string")
    return ControllerPolicy(
        allowed_senders=frozenset(allowed),
        scope=ControllerScope(
            workspace_id=scope["workspace_id"],
            project_id=scope["project_id"],
            executor_deployment_id=scope["executor_deployment_id"],
            authority_ref=authority_ref,
        ),
    )


def load_controller_policy(path: str) -> ControllerPolicy:
    return parse_controller_policy(read_root_owned_file(path, MAX_POLICY_BYTES))


def _require_keys(obj, keys, what: str) -> None:
    if not isinstance(obj, dict) or set(obj) != keys:
        raise ValueError(f"{what} must have exactly: {', '.join(sorted(keys))}")


def _require_canonical_uuid(value, name: str, error):
    if not isinstance(value, str):
        raise error(f"{name} is not a UUID")
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        raise error(f"{name} is not a UUID") from None
    if str(parsed) != value:
        raise error(f"{name} is not a canonical UUID")
    return value


# --------------------------------------------------------------------------
# V1 message syntax
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class TaskSpec:
    title: str
    acceptance: str


_LEADING_MENTIONS = re.compile(r"^(?:\s*<@[A-Za-z0-9]+(?:\|[^>]*)?>)+")


def parse_task_text(text: str) -> Optional[TaskSpec]:
    """Accept exactly (case-insensitive keywords, blank lines ignored):

        @SAM Create task
        Title: <1..200 chars>
        Acceptance: <1..2000 chars>

    The bot mention may also be on its own line. Returns None for anything
    else, including extra lines or repeated fields."""
    body = _LEADING_MENTIONS.sub("", text, count=1)
    lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
    if len(lines) != 3 or lines[0].lower() != "create task":
        return None
    title = _field(lines[1], "title:")
    acceptance = _field(lines[2], "acceptance:")
    if title is None or acceptance is None:
        return None
    title, acceptance = _unescape(title), _unescape(acceptance)
    if not title or len(title) > MAX_TITLE_CHARS:
        return None
    if not acceptance or len(acceptance) > MAX_ACCEPTANCE_CHARS:
        return None
    return TaskSpec(title=title, acceptance=acceptance)


def _field(line: str, prefix: str) -> Optional[str]:
    if not line.lower().startswith(prefix):
        return None
    return line[len(prefix):].strip()


def _unescape(value: str) -> str:
    # Slack escapes only these three in message text.
    return value.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&").strip()


# --------------------------------------------------------------------------
# Control client request/report
# --------------------------------------------------------------------------


def idempotency_key_for(request_id: str) -> str:
    return f"slack-intake:v1:{request_id}"


def external_ref_for(request_id: str) -> str:
    return f"slack-intake:v1:{request_id}"


def build_create_pipeline_task(request: IntakeRequest, spec: TaskSpec, scope: ControllerScope) -> dict:
    key = idempotency_key_for(request.request_id)
    ref = external_ref_for(request.request_id)
    if not _IDEMPOTENCY_KEY.fullmatch(key) or not _EXTERNAL_REF.fullmatch(ref):
        raise ValueError("derived idempotency_key/external_ref do not match the client contract")
    return {
        "operation": "create_pipeline_task",
        "idempotency_key": key,
        "workspace_id": scope.workspace_id,
        "project_id": scope.project_id,
        "external_ref": ref,
        "title": spec.title,
        "executor_deployment_id": scope.executor_deployment_id,
        "authority_ref": scope.authority_ref,
        "criteria": [{"ordinal": 1, "criterion_text": spec.acceptance}],
    }


def interpret_report(returncode: int, stdout: bytes) -> Tuple[str, str]:
    """Returns (work_item_id, assignment_id). Only an exit-0, ok, certain,
    succeeded report with valid UUIDs is a success; everything else raises
    ControlClientError (retryable)."""
    if returncode != 0:
        raise ControlClientError(f"control client exit {returncode}")
    try:
        report = json.loads(stdout.decode("utf-8"), object_pairs_hook=_reject_duplicate_keys, parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError):
        raise ControlClientError("control client report is not strict JSON") from None
    if not isinstance(report, dict):
        raise ControlClientError("control client report is not an object")
    if report.get("ok") is not True or report.get("uncertain") is not False:
        raise ControlClientError("control client did not confirm success")
    if report.get("outcome") != "succeeded" or report.get("operation") != "create_pipeline_task":
        raise ControlClientError("control client did not confirm success")
    result = report.get("result")
    if not isinstance(result, dict) or result.get("status") != "assigned":
        raise ControlClientError("control client result is incomplete")
    work_item_id = _require_canonical_uuid(result.get("work_item_id"), "work_item_id", ControlClientError)
    assignment_id = _require_canonical_uuid(result.get("assignment_id"), "assignment_id", ControlClientError)
    return work_item_id, assignment_id


# --------------------------------------------------------------------------
# Runner
# --------------------------------------------------------------------------


Runner = Callable[[bytes], Tuple[int, bytes]]


class SubprocessControlClientRunner:
    """Runs the fixed control client argv with no shell and a minimal env
    (PATH, LANG, inherited PGPASSWORD). stderr is discarded, stdout is
    capped, and the whole run - stdin write, stdout read and exit wait - is
    bounded by one `timeout`; on timeout or error the child is killed and
    reaped.

    `argv` exists only so offline tests can run a stand-in script;
    controller_app.py always uses CONTROL_CLIENT_ARGV."""

    def __init__(
        self,
        *,
        argv: Sequence[str] = CONTROL_CLIENT_ARGV,
        timeout: float = CONTROL_CLIENT_TIMEOUT_SECONDS,
        environ: Optional[Mapping[str, str]] = None,
    ):
        self._argv = list(argv)
        self._timeout = timeout
        self._environ = os.environ if environ is None else environ

    def _env(self) -> dict:
        password = self._environ.get("PGPASSWORD")
        if not password:
            raise ControlClientError("PGPASSWORD is not set for the controller")
        return {"PATH": CONTROL_CLIENT_PATH_ENV, "LANG": "C.UTF-8", "PGPASSWORD": password}

    def __call__(self, payload: bytes) -> Tuple[int, bytes]:
        if len(payload) > MAX_CLIENT_INPUT_BYTES:
            raise ControlClientError("control client input too large")
        env = self._env()
        deadline = time.monotonic() + self._timeout
        try:
            proc = subprocess.Popen(
                self._argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                env=env,
                shell=False,
                close_fds=True,
            )
        except OSError as exc:
            raise ControlClientError(f"control client could not start ({type(exc).__name__})") from None
        try:
            stdout = _exchange(proc, payload, deadline)
            try:
                returncode = proc.wait(timeout=max(deadline - time.monotonic(), 0.01))
            except subprocess.TimeoutExpired:
                raise ControlClientError("control client timed out") from None
            return returncode, stdout
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            for stream in (proc.stdin, proc.stdout):
                if not stream.closed:
                    stream.close()


def _exchange(proc: subprocess.Popen, payload: bytes, deadline: float) -> bytes:
    """Write stdin and read stdout concurrently on non-blocking fds, so a
    child that never reads stdin (or never closes stdout) can't block past
    `deadline`, whatever the pipe capacity is. stdout is capped at
    MAX_CLIENT_OUTPUT_BYTES. Raises ControlClientError; the caller kills
    and reaps the child."""
    stdin_fd = proc.stdin.fileno()
    stdout_fd = proc.stdout.fileno()
    os.set_blocking(stdin_fd, False)
    os.set_blocking(stdout_fd, False)
    view = memoryview(payload)
    written = 0
    chunks = []
    total = 0
    with selectors.DefaultSelector() as selector:
        if payload:
            selector.register(stdin_fd, selectors.EVENT_WRITE, "stdin")
        else:
            proc.stdin.close()
        selector.register(stdout_fd, selectors.EVENT_READ, "stdout")
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ControlClientError("control client timed out")
            for key, _ in selector.select(remaining):
                if key.data == "stdin":
                    try:
                        written += os.write(stdin_fd, view[written:])
                    except BlockingIOError:
                        continue
                    except BrokenPipeError:
                        written = len(payload)  # child stopped reading; its exit code decides
                    if written >= len(payload):
                        selector.unregister(stdin_fd)
                        proc.stdin.close()
                else:
                    try:
                        chunk = os.read(stdout_fd, 8192)
                    except BlockingIOError:
                        continue
                    if not chunk:
                        selector.unregister(stdout_fd)
                        continue
                    total += len(chunk)
                    if total > MAX_CLIENT_OUTPUT_BYTES:
                        raise ControlClientError("control client output too large")
                    chunks.append(chunk)
    return b"".join(chunks)


# --------------------------------------------------------------------------
# Processor
# --------------------------------------------------------------------------


class PipelineTaskProcessor:
    def __init__(self, policy: ControllerPolicy, runner: Runner):
        if not isinstance(policy, ControllerPolicy):
            raise TypeError("policy must be a ControllerPolicy")
        self._policy = policy
        self._runner = runner

    def __call__(self, request: IntakeRequest) -> ControllerResult:
        if not self._policy.authorizes(request.team_id, request.channel_id, request.user_id):
            logger.info(
                "Rejected request_id=%s: sender not authorized (team_id=%s channel_id=%s user_id=%s)",
                request.request_id,
                request.team_id,
                request.channel_id,
                request.user_id,
            )
            return ControllerResult(status="rejected", request_id=request.request_id, reason=REJECTION_REASON)

        spec = parse_task_text(request.text)
        if spec is None:
            logger.info("request_id=%s needs clarification: not in V1 task syntax", request.request_id)
            return ControllerResult(
                status="needs_clarification", request_id=request.request_id, question=CLARIFICATION_QUESTION
            )

        payload = json.dumps(
            build_create_pipeline_task(request, spec, self._policy.scope), ensure_ascii=False, allow_nan=False
        ).encode("utf-8")
        try:
            returncode, stdout = self._runner(payload)
            work_item_id, assignment_id = interpret_report(returncode, stdout)
        except ControlClientError as exc:
            logger.warning("create_pipeline_task not confirmed for request_id=%s: %s; will retry", request.request_id, exc)
            raise
        logger.info(
            "create_pipeline_task confirmed for request_id=%s work_item_id=%s assignment_id=%s",
            request.request_id,
            work_item_id,
            assignment_id,
        )
        return ControllerResult(
            status="created", request_id=request.request_id, work_item_id=work_item_id, assignment_id=assignment_id
        )
