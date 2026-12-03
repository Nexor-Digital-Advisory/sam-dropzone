"""Posts one short reply in the original Slack thread for each terminal
controller answer stored in the outbox.

- Channel and thread come only from the outbox row (copied from the
  validated IntakeRequest at enqueue time), never from the controller.
- Text is built only from the controller's answer, never from the
  original request. It is escaped so it can't mention anyone or link.
- chat.postMessage with mrkdwn, unfurls, link_names and reply_broadcast
  all off. Needs only the bot's existing chat:write scope; the bot must
  already be in the channel.
- A failed post (exception or ok=false) keeps the reply pending with
  bounded backoff; the controller/OMS is never called again for it.
- At-least-once, NOT exactly-once: a crash after Slack accepted the post
  but before it is marked "sent" re-posts the same reply on restart.
  The task itself is not duplicated (request_id is unchanged).
"""

from __future__ import annotations

import logging
import re
import time
from typing import Callable

from .outbox import IntakeOutbox, PendingReply

logger = logging.getLogger(__name__)

DEFAULT_BATCH_SIZE = 20
MAX_REPLY_CHARS = 2500

REJECTED_TEXT = "Sorry, this request can't be accepted here."

_SLACK_TS = re.compile(r"[0-9]{1,12}\.[0-9]{1,9}")


class ReplyNotConfirmed(Exception):
    pass


def render_reply(reply: PendingReply) -> str:
    if reply.status == "created":
        text = f"Task recorded: {reply.work_item_id}. No work has started."
    elif reply.status == "needs_clarification":
        text = reply.controller_message or "Please rephrase your request."
    elif reply.status == "rejected":
        # The controller's reason is deliberately not echoed.
        text = REJECTED_TEXT
    else:
        raise ValueError("no reply for this status")
    return _escape(text)[:MAX_REPLY_CHARS]


def _escape(text: str) -> str:
    # Slack control characters: with these escaped, text can't form
    # <@user>, <!channel>, <#channel> or <url> markup.
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class SlackReplier:
    def __init__(
        self,
        outbox: IntakeOutbox,
        web_client,
        *,
        clock: Callable[[], float] = time.time,
        batch_size: int = DEFAULT_BATCH_SIZE,
    ):
        self._outbox = outbox
        self._web_client = web_client
        self._clock = clock
        self._batch_size = batch_size

    def run_once(self) -> int:
        """Attempt every due reply once. Returns how many were confirmed."""
        sent = 0
        for reply in self._outbox.due_replies(now=self._clock(), limit=self._batch_size):
            try:
                reply_ts = self._post(reply)
            except Exception as exc:
                self._outbox.mark_reply_failed(reply.request_id, type(exc).__name__, now=self._clock())
                logger.warning(
                    "Slack reply failed for request_id=%s (%s); left pending for retry",
                    reply.request_id,
                    type(exc).__name__,
                )
                continue
            self._outbox.mark_reply_sent(reply.request_id, reply_ts, now=self._clock())
            sent += 1
            logger.info(
                "Slack reply sent for request_id=%s status=%s channel_id=%s",
                reply.request_id,
                reply.status,
                reply.channel_id,
            )
        return sent

    def _post(self, reply: PendingReply) -> str:
        response = self._web_client.chat_postMessage(
            channel=reply.channel_id,
            thread_ts=reply.thread_ts,
            text=render_reply(reply),
            mrkdwn=False,
            unfurl_links=False,
            unfurl_media=False,
            reply_broadcast=False,
            link_names=False,
        )
        if response.get("ok") is not True:
            raise ReplyNotConfirmed("ok is not true")
        if response.get("channel") != reply.channel_id:
            raise ReplyNotConfirmed("channel mismatch")
        ts = response.get("ts")
        if not isinstance(ts, str) or not _SLACK_TS.fullmatch(ts):
            raise ReplyNotConfirmed("missing or malformed ts")
        return ts
