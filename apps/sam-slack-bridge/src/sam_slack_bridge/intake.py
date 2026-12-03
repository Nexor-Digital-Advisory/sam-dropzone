"""IntakeRequest v1: the versioned contract the Slack bridge hands to the
admitted SAM controller (never to OMS directly).

The bridge only describes *what was asked, by whom, where*. Project,
acceptance criteria, executor and authority are decided by the controller;
Slack never supplies them.

Validation errors name the offending field and the reason only - never the
field's value - so they are safe to log.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import asdict, dataclass

SCHEMA = "sam.slack_intake.v1"
MAX_TEXT_CHARS = 4000

# Fixed, derived namespace: changing it would change every request_id.
REQUEST_ID_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "urn:sam:slack-intake:v1")

_SLACK_ID = re.compile(r"[A-Za-z0-9]{1,64}")
_SLACK_TS = re.compile(r"[0-9]{1,12}\.[0-9]{1,9}")


class IntakeValidationError(ValueError):
    def __init__(self, field: str, reason: str):
        super().__init__(f"{field}: {reason}")
        self.field = field
        self.reason = reason


def derive_request_id(team_id: str, event_id: str) -> str:
    """Deterministic UUIDv5 of (team_id, event_id).

    Both inputs are validated to [A-Za-z0-9] before this is called, so the
    ":" separator can't be ambiguous.
    """
    return str(uuid.uuid5(REQUEST_ID_NAMESPACE, f"{team_id}:{event_id}"))


@dataclass(frozen=True)
class IntakeRequest:
    request_id: str
    team_id: str
    channel_id: str
    thread_ts: str
    user_id: str
    event_id: str
    event_ts: str
    text: str
    schema: str = SCHEMA

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> "IntakeRequest":
        if data.get("schema") != SCHEMA:
            raise IntakeValidationError("schema", "unsupported schema")
        request = _validated(
            team_id=data.get("team_id"),
            channel_id=data.get("channel_id"),
            thread_ts=data.get("thread_ts"),
            user_id=data.get("user_id"),
            event_id=data.get("event_id"),
            event_ts=data.get("event_ts"),
            text=data.get("text"),
        )
        if data.get("request_id") != request.request_id:
            raise IntakeValidationError("request_id", "does not match team_id/event_id")
        return request


def build_intake_request(*, event: dict, event_id, team_id) -> IntakeRequest:
    """Build an IntakeRequest from a Slack app_mention event.

    A top-level mention has no thread_ts; its own ts becomes the thread root
    so any later reply lands in a thread under the original message.
    """
    return _validated(
        team_id=team_id,
        channel_id=event.get("channel"),
        thread_ts=event.get("thread_ts") or event.get("ts"),
        user_id=event.get("user"),
        event_id=event_id,
        event_ts=event.get("event_ts"),
        text=event.get("text"),
    )


def _validated(*, team_id, channel_id, thread_ts, user_id, event_id, event_ts, text) -> IntakeRequest:
    for field, value in (
        ("team_id", team_id),
        ("channel_id", channel_id),
        ("user_id", user_id),
        ("event_id", event_id),
    ):
        _require_match(field, value, _SLACK_ID)
    for field, value in (("thread_ts", thread_ts), ("event_ts", event_ts)):
        _require_match(field, value, _SLACK_TS)

    if not isinstance(text, str) or not text.strip():
        raise IntakeValidationError("text", "missing or empty")
    if len(text) > MAX_TEXT_CHARS:
        raise IntakeValidationError("text", f"longer than {MAX_TEXT_CHARS} characters")

    return IntakeRequest(
        request_id=derive_request_id(team_id, event_id),
        team_id=team_id,
        channel_id=channel_id,
        thread_ts=thread_ts,
        user_id=user_id,
        event_id=event_id,
        event_ts=event_ts,
        text=text,
    )


def _require_match(field: str, value, pattern: re.Pattern) -> None:
    if not isinstance(value, str) or not value:
        raise IntakeValidationError(field, "missing")
    if not pattern.fullmatch(value):
        raise IntakeValidationError(field, "malformed or oversize")
