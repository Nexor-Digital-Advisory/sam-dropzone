"""Client for the admitted SAM controller's local Unix socket.

The bridge holds no OMS credentials and never calls OMS. It sends one
IntakeRequest v1 to the controller and accepts exactly one of three
strictly-validated answers; anything else is a protocol error and the
request stays pending.

Wire format (one request per connection):
  client -> controller: one UTF-8 JSON object (IntakeRequest.to_dict()),
                        terminated by "\\n", then the client half-closes.
  controller -> client: one UTF-8 JSON object, then the controller closes.
"""

from __future__ import annotations

import json
import os
import socket
import uuid
from dataclasses import dataclass
from typing import Optional

from .intake import IntakeRequest

RESULT_SCHEMA = "sam.slack_intake_result.v1"
MAX_RESPONSE_BYTES = 64 * 1024
MAX_MESSAGE_CHARS = 2000

_RESULT_KEYS = {
    "created": {"schema", "status", "request_id", "work_item_id", "assignment_id"},
    "needs_clarification": {"schema", "status", "request_id", "question"},
    "rejected": {"schema", "status", "request_id", "reason"},
}


class ControllerError(Exception):
    """Delivery did not get a confirmed answer; the request stays pending."""


class ControllerUnavailable(ControllerError):
    pass


class ControllerProtocolError(ControllerError):
    pass


@dataclass(frozen=True)
class ControllerResult:
    status: str
    request_id: str
    work_item_id: Optional[str] = None
    assignment_id: Optional[str] = None
    question: Optional[str] = None
    reason: Optional[str] = None


class UnixSocketControllerClient:
    def __init__(self, socket_path: str, *, timeout: float = 5.0):
        if not os.path.isabs(socket_path):
            raise ValueError("controller socket path must be absolute")
        if timeout <= 0:
            raise ValueError("controller timeout must be positive")
        self._socket_path = socket_path
        self._timeout = timeout

    def submit(self, request: IntakeRequest) -> ControllerResult:
        payload = json.dumps(request.to_dict(), ensure_ascii=False).encode("utf-8") + b"\n"
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(self._timeout)
                sock.connect(self._socket_path)
                sock.sendall(payload)
                sock.shutdown(socket.SHUT_WR)
                raw = _read_all(sock)
        except OSError as exc:  # includes socket.timeout / ConnectionRefusedError
            raise ControllerUnavailable(type(exc).__name__) from None
        return parse_controller_response(raw, expected_request_id=request.request_id)


def _read_all(sock: socket.socket) -> bytes:
    chunks = []
    total = 0
    while True:
        chunk = sock.recv(8192)
        if not chunk:
            return b"".join(chunks)
        total += len(chunk)
        if total > MAX_RESPONSE_BYTES:
            raise ControllerProtocolError("response too large")
        chunks.append(chunk)


def parse_controller_response(raw: bytes, *, expected_request_id: str) -> ControllerResult:
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ControllerProtocolError("response too large")
    try:
        data = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_constant,
        )
    except (UnicodeDecodeError, ValueError):
        raise ControllerProtocolError("response is not strict JSON") from None

    if not isinstance(data, dict):
        raise ControllerProtocolError("response is not a JSON object")
    if data.get("schema") != RESULT_SCHEMA:
        raise ControllerProtocolError("unsupported result schema")
    status = data.get("status")
    if status not in _RESULT_KEYS:
        raise ControllerProtocolError("unknown status")
    if set(data) != _RESULT_KEYS[status]:
        raise ControllerProtocolError(f"unexpected fields for status {status}")
    if data["request_id"] != expected_request_id:
        raise ControllerProtocolError("request_id mismatch")

    if status == "created":
        return ControllerResult(
            status=status,
            request_id=expected_request_id,
            work_item_id=_require_uuid(data["work_item_id"], "work_item_id"),
            assignment_id=_require_uuid(data["assignment_id"], "assignment_id"),
        )
    if status == "needs_clarification":
        return ControllerResult(
            status=status,
            request_id=expected_request_id,
            question=_require_message(data["question"], "question"),
        )
    return ControllerResult(
        status=status,
        request_id=expected_request_id,
        reason=_require_message(data["reason"], "reason"),
    )


def _reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _reject_constant(name):
    raise ValueError("non-standard JSON constant")


def _require_uuid(value, field: str) -> str:
    if not isinstance(value, str):
        raise ControllerProtocolError(f"{field} is not a string")
    try:
        parsed = uuid.UUID(value)
    except ValueError:
        raise ControllerProtocolError(f"{field} is not a UUID") from None
    if str(parsed) != value:
        raise ControllerProtocolError(f"{field} is not a canonical UUID")
    return value


def _require_message(value, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ControllerProtocolError(f"{field} is missing or empty")
    if len(value) > MAX_MESSAGE_CHARS:
        raise ControllerProtocolError(f"{field} is too long")
    return value
