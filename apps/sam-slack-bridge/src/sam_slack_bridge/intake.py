"""Adapter boundary for handing a validated Slack app_mention off to OMS.

STUB ONLY - THIS DOES NOT INTEGRATE WITH OMS.

There is currently no OMS interface for creating new work items or
assignments from scratch: oms.register_attempt requires an *existing*
assignment_id, and no create_work_item / create_assignment equivalent
exists yet. WorkItemIntake.handle() is a deliberate placeholder for that
not-yet-built integration. It logs that it would hand off to OMS and then
does nothing else - no network calls, no database writes, no reply to
Slack. Do not mistake this for a working OMS integration.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)


class WorkItemIntake:
    """Placeholder adapter standing in for real OMS work-item intake.

    This is the explicit boundary between "a validated, deduplicated
    app_mention" and "OMS". Its current implementation is a stub: `handle()`
    never raises and never claims to have registered anything - it only
    logs a clearly-marked STUB message. Replace this once an OMS interface
    for creating new work items/assignments (as opposed to registering an
    attempt against an existing assignment_id) actually exists.
    """

    def handle(self, event: dict) -> None:
        user_id = event.get("user")
        channel_id = event.get("channel")
        logger.info(
            "STUB: would hand off to OMS (no real registration performed) "
            "for user_id=%s channel_id=%s",
            user_id,
            channel_id,
        )
