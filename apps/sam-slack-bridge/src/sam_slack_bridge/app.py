"""Socket Mode entrypoint for the SAM Slack bridge.

Reads SLACK_BOT_TOKEN and SLACK_APP_TOKEN from the process environment at
startup (never hardcoded, never printed/logged) and listens for
app_mention events over Socket Mode via slack_bolt's SocketModeHandler.
Accepted events go to a local durable outbox; a background thread delivers
them to the SAM controller's local Unix socket. The bridge never talks to
OMS and holds no OMS credentials.

See apps/sam-slack-bridge/README.md for the environment variables.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Callable, Optional

from slack_bolt import App
from slack_bolt.adapter.socket_mode import SocketModeHandler

from .allowlist import Allowlist
from .bridge import process_app_mention
from .controller_client import UnixSocketControllerClient
from .delivery import IntakeDeliverer
from .outbox import IntakeOutbox
from .slack_reply import SlackReplier

logger = logging.getLogger(__name__)

_PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))
_APP_ROOT = os.path.abspath(os.path.join(_PACKAGE_DIR, "..", ".."))
DEFAULT_OUTBOX_DB_PATH = os.path.join(_APP_ROOT, "var", "intake_outbox.sqlite3")
# The controller may wait up to 45 s on the OMS control client before it
# replies; this only delays delivery, never the Slack ack (which happens
# right after the SQLite insert).
DEFAULT_CONTROLLER_TIMEOUT_SECONDS = 60.0


def open_outbox_from_env() -> IntakeOutbox:
    path = os.environ.get("SAM_SLACK_BRIDGE_OUTBOX_DB_PATH", DEFAULT_OUTBOX_DB_PATH)
    directory = os.path.dirname(path)
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, mode=0o700)
    return IntakeOutbox(path)


def build_app(
    *,
    outbox: IntakeOutbox,
    on_enqueued: Optional[Callable[[], None]] = None,
    token_verification_enabled: bool = True,
) -> App:
    """Construct the slack_bolt App and wire up the app_mention listener.

    process_before_response=True makes Bolt run the listener before it
    acknowledges the Socket Mode envelope (otherwise Bolt auto-acks Events
    API requests before the listener even starts). The listener only
    validates and does one local SQLite insert, then acks, so the ack
    stays well inside Slack's 3 s window; delivery happens on another
    thread. If the insert fails the listener raises without acking.

    token_verification_enabled defaults to True (slack_bolt's real default).
    It is a parameter only so tests can build the real App with a fake
    token and no network call; main() never passes it.
    """
    bot_token = os.environ["SLACK_BOT_TOKEN"]
    app = App(
        token=bot_token,
        token_verification_enabled=token_verification_enabled,
        process_before_response=True,
    )

    allowlist = Allowlist.from_file(os.environ["SAM_SLACK_BRIDGE_ALLOWLIST_PATH"])

    @app.event("app_mention")
    def on_app_mention(event, body, ack):
        process_app_mention(
            event=event,
            event_id=body.get("event_id"),
            team_id=body.get("team_id") or event.get("team"),
            ack=ack,
            allowlist=allowlist,
            outbox=outbox,
            on_enqueued=on_enqueued,
        )

    return app


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    app_token = os.environ["SLACK_APP_TOKEN"]
    client = UnixSocketControllerClient(
        os.environ["SAM_SLACK_BRIDGE_CONTROLLER_SOCKET"],
        timeout=float(
            os.environ.get("SAM_SLACK_BRIDGE_CONTROLLER_TIMEOUT_SECONDS", DEFAULT_CONTROLLER_TIMEOUT_SECONDS)
        ),
    )
    outbox = open_outbox_from_env()

    stop = threading.Event()
    wake = threading.Event()
    app = build_app(outbox=outbox, on_enqueued=wake.set)
    deliverer = IntakeDeliverer(outbox, client, replier=SlackReplier(outbox, app.client))

    worker = threading.Thread(
        target=deliverer.run_forever, args=(stop, wake), name="sam-intake-delivery", daemon=True
    )
    worker.start()
    try:
        SocketModeHandler(app, app_token).start()
    finally:
        stop.set()
        wake.set()


if __name__ == "__main__":
    main()
