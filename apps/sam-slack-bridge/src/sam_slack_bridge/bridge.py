"""Core event-processing logic for the SAM Slack bridge.

Independent of slack_bolt's runtime so it can be exercised in tests by
constructing event dicts directly. Never logs message text or tokens.
"""

from __future__ import annotations

import logging
import time
from typing import Callable, Optional

from .allowlist import Allowlist
from .intake import IntakeValidationError, build_intake_request
from .outbox import IntakeOutbox

logger = logging.getLogger(__name__)

SKIPPED_NOT_ALLOWLISTED = "skipped_not_allowlisted"
REJECTED_INVALID = "rejected_invalid"
DUPLICATE = "duplicate"
ENQUEUED = "enqueued"


class IntakePersistenceError(RuntimeError):
    """The event could not be stored; it was NOT acked so Slack can redeliver."""


def process_app_mention(
    *,
    event: dict,
    event_id,
    team_id,
    ack: Callable[[], None],
    allowlist: Allowlist,
    outbox: IntakeOutbox,
    on_enqueued: Optional[Callable[[], None]] = None,
    clock: Callable[[], float] = time.time,
) -> str:
    """Handle one Slack app_mention event.

      1. Not on the allowlist: ack, log, store nothing.
      2. Fails IntakeRequest v1 validation: ack (a redelivery can't fix it),
         log field + reason only, store nothing.
      3. Store it in the outbox. The insert is also the dedup check. If
         storing fails: log, do NOT ack, raise - so it never looks like
         success and Slack may redeliver.
      4. Ack only after the row is durably stored.

    The requesting human is identified strictly by their Slack user ID.
    """
    channel_id = event.get("channel")
    if not allowlist.is_allowed(team_id=team_id, channel_id=channel_id):
        ack()
        logger.info(
            "Skipping app_mention: team_id=%r channel_id=%r is not on the allowlist",
            team_id,
            channel_id,
        )
        return SKIPPED_NOT_ALLOWLISTED

    try:
        request = build_intake_request(event=event, event_id=event_id, team_id=team_id)
    except IntakeValidationError as exc:
        ack()
        logger.warning(
            "Rejecting app_mention in channel_id=%r: invalid %s (%s)",
            channel_id,
            exc.field,
            exc.reason,
        )
        return REJECTED_INVALID

    try:
        is_new = outbox.enqueue(request, now=clock())
    except Exception as exc:
        logger.error(
            "FAILED to persist app_mention request_id=%s event_id=%s (%s); not acked",
            request.request_id,
            request.event_id,
            type(exc).__name__,
        )
        raise IntakePersistenceError("app_mention could not be persisted") from None

    ack()

    if not is_new:
        logger.info(
            "Skipping app_mention: request_id=%s event_id=%s already stored",
            request.request_id,
            request.event_id,
        )
        return DUPLICATE

    logger.info(
        "Stored app_mention request_id=%s event_id=%s user_id=%s channel_id=%s for delivery",
        request.request_id,
        request.event_id,
        request.user_id,
        request.channel_id,
    )
    if on_enqueued is not None:
        on_enqueued()
    return ENQUEUED
