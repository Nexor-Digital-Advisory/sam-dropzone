import logging

from sam_slack_bridge.intake import WorkItemIntake


def test_handle_never_raises():
    intake = WorkItemIntake()
    # Should not raise even on a minimal/odd-shaped event dict.
    intake.handle({})
    intake.handle({"user": "U123", "channel": "C123", "text": "<@BOT123> hello"})


def test_handle_logs_a_stub_disclaimer_not_a_success(caplog):
    intake = WorkItemIntake()
    with caplog.at_level(logging.INFO, logger="sam_slack_bridge.intake"):
        intake.handle({"user": "U123", "channel": "C123"})

    assert len(caplog.records) == 1
    message = caplog.records[0].getMessage()
    assert "STUB" in message
    assert "no real registration performed" in message
    assert "U123" in message
    assert "C123" in message
