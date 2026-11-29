"""Core event-processing logic for the SAM Slack bridge.

This module is deliberately independent of slack_bolt's runtime so it can
be exercised in tests by constructing event/body dicts directly and calling
process_app_mention(), without needing a real Socket Mode connection.
"""

from __future__ import annotations

import logging
from typing import Callable

from .allowlist import Allowlist
from .dedup import EventDedupStore
from .intake import WorkItemIntake

logger = logging.getLogger(__name__)


def process_app_mention(
    event: dict,
    event_id: str,
    team_id: str,
    ack: Callable[[], None],
    allowlist: Allowlist,
    dedup: EventDedupStore,
    intake: WorkItemIntake,
) -> None:
    """Handle one Slack app_mention event.

    Order of operations:
      1. Ack immediately so Slack doesn't treat this as a slow/failed
         delivery and retry it.
      2. Drop anything from a channel/workspace not on the allowlist (log
         and skip - never crash, never reply).
      3. Drop anything already seen (dedup), so at-least-once redelivery of
         the same event_id is a no-op.
      4. Hand off the validated, deduplicated event to WorkItemIntake.

    The requesting human is identified strictly by event["user"] (their
    Slack user ID) - never by display or real name.
    """
    ack()

    channel_id = event.get("channel")
    user_id = event.get("user")

    if not allowlist.is_allowed(team_id=team_id, channel_id=channel_id):
        logger.info(
            "Skipping app_mention: team_id=%s channel_id=%s is not on the allowlist",
            team_id,
            channel_id,
        )
        return

    if dedup.is_duplicate(event_id):
        logger.info("Skipping app_mention: event_id=%s already processed", event_id)
        return

    logger.info(
        "Accepted app_mention from user_id=%s in channel_id=%s (event_id=%s)",
        user_id,
        channel_id,
        event_id,
    )
    intake.handle(event)
