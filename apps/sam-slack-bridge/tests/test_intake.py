import uuid

import pytest

from sam_slack_bridge.intake import (
    MAX_TEXT_CHARS,
    SCHEMA,
    IntakeRequest,
    IntakeValidationError,
    build_intake_request,
    derive_request_id,
)

SECRET_TEXT = "please deploy the private-marker-7731 thing"


def make_event(**overrides):
    event = {
        "type": "app_mention",
        "user": "U123",
        "channel": "C111",
        "ts": "1700000000.000100",
        "event_ts": "1700000000.000100",
        "text": SECRET_TEXT,
    }
    event.update(overrides)
    return {k: v for k, v in event.items() if v is not None}


def test_valid_event_builds_v1_request():
    request = build_intake_request(event=make_event(), event_id="Ev001", team_id="T111")

    assert request.schema == SCHEMA == "sam.slack_intake.v1"
    assert request.team_id == "T111"
    assert request.channel_id == "C111"
    assert request.user_id == "U123"
    assert request.event_id == "Ev001"
    assert request.event_ts == "1700000000.000100"
    assert request.thread_ts == "1700000000.000100"
    assert request.text == SECRET_TEXT
    assert set(request.to_dict()) == {
        "schema", "request_id", "team_id", "channel_id", "thread_ts",
        "user_id", "event_id", "event_ts", "text",
    }


def test_reply_in_existing_thread_keeps_that_thread_ts():
    request = build_intake_request(
        event=make_event(thread_ts="1699999999.000001"), event_id="Ev001", team_id="T111"
    )
    assert request.thread_ts == "1699999999.000001"


def test_request_id_is_deterministic_uuid_of_team_and_event():
    a = build_intake_request(event=make_event(), event_id="Ev001", team_id="T111")
    b = build_intake_request(event=make_event(text="different text"), event_id="Ev001", team_id="T111")
    other_team = build_intake_request(event=make_event(), event_id="Ev001", team_id="T222")
    other_event = build_intake_request(event=make_event(), event_id="Ev002", team_id="T111")

    assert a.request_id == b.request_id == derive_request_id("T111", "Ev001")
    assert a.request_id != other_team.request_id
    assert a.request_id != other_event.request_id
    assert str(uuid.UUID(a.request_id)) == a.request_id


def test_round_trip_through_dict():
    request = build_intake_request(event=make_event(), event_id="Ev001", team_id="T111")
    assert IntakeRequest.from_dict(request.to_dict()) == request


def test_from_dict_rejects_tampered_request_id_and_schema():
    data = build_intake_request(event=make_event(), event_id="Ev001", team_id="T111").to_dict()
    with pytest.raises(IntakeValidationError) as exc:
        IntakeRequest.from_dict({**data, "request_id": str(uuid.uuid4())})
    assert exc.value.field == "request_id"
    with pytest.raises(IntakeValidationError) as exc:
        IntakeRequest.from_dict({**data, "schema": "sam.slack_intake.v2"})
    assert exc.value.field == "schema"


@pytest.mark.parametrize(
    "event_overrides, event_id, team_id, field",
    [
        ({"user": None}, "Ev001", "T111", "user_id"),
        ({"channel": None}, "Ev001", "T111", "channel_id"),
        ({"ts": None}, "Ev001", "T111", "thread_ts"),
        ({"event_ts": None}, "Ev001", "T111", "event_ts"),
        ({"text": None}, "Ev001", "T111", "text"),
        ({"text": "   "}, "Ev001", "T111", "text"),
        ({}, None, "T111", "event_id"),
        ({}, "Ev001", None, "team_id"),
        ({}, "Ev001", "", "team_id"),
    ],
)
def test_missing_fields_are_rejected_by_name(event_overrides, event_id, team_id, field):
    with pytest.raises(IntakeValidationError) as exc:
        build_intake_request(event=make_event(**event_overrides), event_id=event_id, team_id=team_id)
    assert exc.value.field == field
    assert exc.value.reason == "missing" or field == "text"


@pytest.mark.parametrize(
    "event_overrides, event_id, team_id, field",
    [
        ({"user": "U" * 65}, "Ev001", "T111", "user_id"),
        ({"channel": "C1:11"}, "Ev001", "T111", "channel_id"),
        ({"ts": "not-a-ts"}, "Ev001", "T111", "thread_ts"),
        ({"event_ts": "1" * 13 + ".1"}, "Ev001", "T111", "event_ts"),
        ({}, "Ev" + "1" * 63, "T111", "event_id"),
        ({}, "Ev001", "T1 11", "team_id"),
        ({"user": 123}, "Ev001", "T111", "user_id"),
    ],
)
def test_malformed_or_oversize_ids_are_rejected(event_overrides, event_id, team_id, field):
    with pytest.raises(IntakeValidationError) as exc:
        build_intake_request(event=make_event(**event_overrides), event_id=event_id, team_id=team_id)
    assert exc.value.field == field


def test_text_at_limit_is_accepted_and_over_limit_is_rejected():
    ok = build_intake_request(event=make_event(text="a" * MAX_TEXT_CHARS), event_id="Ev001", team_id="T111")
    assert len(ok.text) == MAX_TEXT_CHARS

    with pytest.raises(IntakeValidationError) as exc:
        build_intake_request(event=make_event(text="a" * (MAX_TEXT_CHARS + 1)), event_id="Ev001", team_id="T111")
    assert exc.value.field == "text"


def test_validation_error_message_never_contains_the_value():
    with pytest.raises(IntakeValidationError) as exc:
        build_intake_request(
            event=make_event(text=SECRET_TEXT * 200), event_id="Ev001", team_id="T111"
        )
    assert "private-marker-7731" not in str(exc.value)
