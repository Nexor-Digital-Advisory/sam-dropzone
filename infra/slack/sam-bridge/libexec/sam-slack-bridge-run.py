"""Stage 2 for sam-slack-bridge.service, already running as sam-slack-bridge.

Installed as /opt/sam/slack-bridge/libexec/sam-slack-bridge-run.py
(root:root 0644) and executed only by stage 1 through setpriv:

    /opt/sam/slack-bridge/venv/bin/python3 -I /opt/sam/slack-bridge/libexec/sam-slack-bridge-run.py

Re-checks the real/effective UID/GID and groups against the nominal
account before importing any bridge code, then imports it from the fixed
root-owned tree (never from the current directory).
"""

import os
import pwd
import sys

SRC = "/opt/sam/slack-bridge/src"
BRIDGE_ACCOUNT = "sam-slack-bridge"


def fail(message: str) -> None:
    sys.stderr.write(f"sam-slack-bridge: {message}\n")
    sys.exit(1)


def main() -> None:
    try:
        account = pwd.getpwnam(BRIDGE_ACCOUNT)
    except KeyError:
        fail(f"account {BRIDGE_ACCOUNT} does not exist")
    uid, gid = account.pw_uid, account.pw_gid
    if uid == 0 or gid == 0:
        fail("refusing to run the bridge as root")
    if os.getresuid() != (uid, uid, uid) or os.getresgid() != (gid, gid, gid):
        fail(f"not running as {BRIDGE_ACCOUNT}")
    if set(os.getgroups()) - {gid}:
        fail("unexpected supplementary groups")
    if os.environ.get("PGPASSWORD"):
        fail("PGPASSWORD must never reach the bridge")

    sys.path.insert(0, SRC)
    from sam_slack_bridge.app import main as bridge_main

    bridge_main()


if __name__ == "__main__":
    main()
