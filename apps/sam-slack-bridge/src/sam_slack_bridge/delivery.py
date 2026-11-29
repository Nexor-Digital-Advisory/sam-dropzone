"""Delivers pending outbox rows to the SAM controller.

At-least-once towards the controller, keyed by the deterministic
request_id: a crash after the controller answered but before the answer
is recorded re-sends the same request_id, so the controller must treat
request_id as an idempotency key. A row leaves "pending" only when the
controller has confirmed an answer for it.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Callable

from .controller_client import ControllerError
from .outbox import IntakeOutbox

logger = logging.getLogger(__name__)

DEFAULT_BATCH_SIZE = 20
DEFAULT_IDLE_SECONDS = 30.0


class IntakeDeliverer:
    def __init__(
        self,
        outbox: IntakeOutbox,
        client,
        *,
        clock: Callable[[], float] = time.time,
        batch_size: int = DEFAULT_BATCH_SIZE,
        replier=None,
    ):
        self._outbox = outbox
        self._client = client
        self._clock = clock
        self._batch_size = batch_size
        self._replier = replier

    def run_once(self) -> int:
        """Attempt every due pending row once. Returns how many got a
        confirmed controller answer."""
        answered = 0
        for request in self._outbox.due(now=self._clock(), limit=self._batch_size):
            try:
                result = self._client.submit(request)
            except ControllerError as exc:
                self._outbox.mark_failed(request.request_id, type(exc).__name__, now=self._clock())
                logger.warning(
                    "Controller delivery failed for request_id=%s (%s); left pending for retry",
                    request.request_id,
                    type(exc).__name__,
                )
                continue
            self._outbox.record_result(result, now=self._clock())
            answered += 1
            logger.info(
                "Controller answered request_id=%s status=%s work_item_id=%s assignment_id=%s",
                result.request_id,
                result.status,
                result.work_item_id,
                result.assignment_id,
            )
        return answered

    def run_forever(
        self,
        stop: threading.Event,
        wake: threading.Event,
        *,
        idle_seconds: float = DEFAULT_IDLE_SECONDS,
    ) -> None:
        """Loop until stop is set. Sleeps until the next delivery or Slack
        reply is due (or a new event wakes it), never longer than
        idle_seconds, so a failing controller or Slack can't cause a busy
        loop."""
        while not stop.is_set():
            wake.clear()
            try:
                self.run_once()
                if self._replier is not None:
                    self._replier.run_once()
                self._outbox.cleanup(now=self._clock())
                next_due = self._outbox.next_due_at()
            except Exception as exc:
                logger.error("Delivery loop error (%s); will retry", type(exc).__name__)
                next_due = None
            wait = idle_seconds
            if next_due is not None:
                wait = min(idle_seconds, max(next_due - self._clock(), 0.0))
            if wait > 0:
                wake.wait(wait)
            if stop.is_set():
                return
