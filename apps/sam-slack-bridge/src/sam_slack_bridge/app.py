"""Socket Mode entrypoint for the SAM Slack bridge.

Reads SLACK_BOT_TOKEN and SLACK_APP_TOKEN from the process environment at
startup (never hardcoded, never printed/logged) and listens for
app_mention events over Socket Mode via slack_bolt's SocketModeHandler.

Run with:
    SLACK_BOT_TOKEN=... SLACK_APP_TOKEN=... \\
    SAM_SLACK_BRIDGE_ALLOWLIST_PATH=/path/to/allowlist.json \\
    python -m sam_slack_bridge.app

See apps/sam-slack-bridge/README.md for the full list of environment
variables and what each one does.
"""

from __future__ import annotations

import logging
import os

from slack_bolt import App
from slack_bolt.adapter.socket_mode import SocketModeHandler

from .allowlist import Allowlist
from .bridge import process_app_mention
from .dedup import EventDedupStore
from .intake import WorkItemIntake

logger = logging.getLogger(__name__)

_PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))
_APP_ROOT = os.path.abspath(os.path.join(_PACKAGE_DIR, "..", ".."))
DEFAULT_DEDUP_DB_PATH = os.path.join(_APP_ROOT, "var", "seen_events.sqlite3")


def build_app(*, token_verification_enabled: bool = True) -> App:
    """Construct the slack_bolt App and wire up the app_mention listener.

    Split out from main() so tests (or a WSGI-style host) can build the
    App without also starting a blocking Socket Mode connection.

    token_verification_enabled defaults to True (slack_bolt's own real
    production default): the real app_mention listener is behind a live
    Slack `auth_test` check at construction time. The only reason this is
    exposed as a parameter at all is so tests can pass False with an
    obviously fake token and build the real App without any network call -
    production code (main(), below) never passes this argument and must
    keep getting the real, verifying behavior.
    """
    bot_token = os.environ["SLACK_BOT_TOKEN"]
    app = App(token=bot_token, token_verification_enabled=token_verification_enabled)

    allowlist_path = os.environ["SAM_SLACK_BRIDGE_ALLOWLIST_PATH"]
    dedup_db_path = os.environ.get("SAM_SLACK_BRIDGE_DEDUP_DB_PATH", DEFAULT_DEDUP_DB_PATH)

    dedup_dir = os.path.dirname(dedup_db_path)
    if dedup_dir:
        os.makedirs(dedup_dir, exist_ok=True)

    allowlist = Allowlist.from_file(allowlist_path)
    dedup = EventDedupStore(dedup_db_path)
    intake = WorkItemIntake()

    @app.event("app_mention")
    def on_app_mention(event, body, ack):
        event_id = body.get("event_id")
        team_id = body.get("team_id") or event.get("team")
        process_app_mention(
            event=event,
            event_id=event_id,
            team_id=team_id,
            ack=ack,
            allowlist=allowlist,
            dedup=dedup,
            intake=intake,
        )

    return app


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    app_token = os.environ["SLACK_APP_TOKEN"]
    app = build_app()
    handler = SocketModeHandler(app, app_token)
    handler.start()


if __name__ == "__main__":
    main()
