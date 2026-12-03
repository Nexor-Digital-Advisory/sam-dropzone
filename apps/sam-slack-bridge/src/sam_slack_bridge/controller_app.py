"""SAM intake controller service entrypoint (separate from the Slack bridge).

Start explicitly, as root, from the root secret launcher that injects
PGPASSWORD:

    SAM_INTAKE_CONTROLLER_SOCKET=/run/<dir>/intake.sock \\
    SAM_INTAKE_PEER_POLICY=/etc/sam/<...>/peer-policy.json \\
    SAM_INTAKE_CONTROLLER_POLICY=/etc/sam/<...>/controller-policy.json \\
    python3 -m sam_slack_bridge.controller_app

Nothing in the Slack bridge (app.py) imports or starts this module; the
bridge process never sees PGPASSWORD.
"""

from __future__ import annotations

import logging
import os
import signal
import threading

from .controller_server import IntakeControllerServer, load_peer_policy
from .pipeline_processor import PipelineTaskProcessor, SubprocessControlClientRunner, load_controller_policy

logger = logging.getLogger(__name__)

# Calls run the control client serially per connection; the bridge's
# single delivery thread rarely needs more than one.
MAX_CONNECTIONS = 2
SOCKET_IO_TIMEOUT_SECONDS = 5.0


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    if os.geteuid() != 0:
        raise SystemExit("controller must run as root (the control client requires it)")
    if not os.environ.get("PGPASSWORD"):
        raise SystemExit("PGPASSWORD must be injected by the root secret launcher")

    peer_policy = load_peer_policy(os.environ["SAM_INTAKE_PEER_POLICY"])
    controller_policy = load_controller_policy(os.environ["SAM_INTAKE_CONTROLLER_POLICY"])
    processor = PipelineTaskProcessor(controller_policy, SubprocessControlClientRunner())

    server = IntakeControllerServer(
        os.environ["SAM_INTAKE_CONTROLLER_SOCKET"],
        policy=peer_policy,
        processor=processor,
        timeout=SOCKET_IO_TIMEOUT_SECONDS,
        max_connections=MAX_CONNECTIONS,
    )
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    server.start()
    try:
        stop.wait()
    finally:
        server.close()
        logger.info("Intake controller stopped")


if __name__ == "__main__":
    main()
