#!/usr/bin/python3 -I
"""Root-owned entry for sam-slack-intake-controller.service.

Installed as /opt/sam/slack-bridge/libexec/sam-slack-intake-controller.py
(root:root 0755) and run by the existing secret launcher:

    /usr/local/libexec/sam-secrets-launch.py sam-slack-intake-controller <TASK_ID>

whose policy injects PGPASSWORD and executes
    /usr/bin/python3 -I /opt/sam/slack-bridge/libexec/sam-slack-intake-controller.py

Runs as root because the OMS control client requires root. Uses only the
system interpreter and the stdlib-only controller modules from the
root-owned code tree; it never imports third-party packages and never
imports from the current directory. All paths are fixed here because the
launcher does not pass arbitrary environment variables.
"""

import grp
import os
import pwd
import stat
import sys

CODE_ROOT = "/opt/sam/slack-bridge"
SRC = CODE_ROOT + "/src"
PACKAGE = SRC + "/sam_slack_bridge"
BRIDGE_ACCOUNT = "sam-slack-bridge"
RUN_DIR = "/run/sam-slack-intake"
SOCKET = RUN_DIR + "/intake.sock"
PEER_POLICY = "/etc/sam/slack-bridge/peer-policy.json"
CONTROLLER_POLICY = "/etc/sam/slack-bridge/controller-policy.json"


def fail(message: str) -> None:
    sys.stderr.write(f"sam-slack-intake-controller: {message}\n")
    sys.exit(1)


def require_root_owned(path: str, *, directory: bool) -> None:
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode):
        fail(f"{path} must not be a symlink")
    if directory != stat.S_ISDIR(st.st_mode):
        fail(f"{path} has the wrong file type")
    if st.st_uid != 0 or st.st_mode & 0o022:
        fail(f"{path} must be owned by root and not group/world writable")


def check_code_tree() -> None:
    for path in ("/opt/sam", CODE_ROOT, SRC, PACKAGE):
        require_root_owned(path, directory=True)
    for name in sorted(os.listdir(PACKAGE)):
        if name.endswith(".py"):
            require_root_owned(os.path.join(PACKAGE, name), directory=False)


def bridge_identity():
    try:
        account = pwd.getpwnam(BRIDGE_ACCOUNT)
        group = grp.getgrnam(BRIDGE_ACCOUNT)
    except KeyError:
        fail(f"system account/group {BRIDGE_ACCOUNT} does not exist")
    if account.pw_uid == 0 or group.gr_gid == 0 or account.pw_gid != group.gr_gid:
        fail(f"{BRIDGE_ACCOUNT} must be a non-root user whose primary group is {BRIDGE_ACCOUNT}")
    return account.pw_uid, group.gr_gid


def prepare_run_dir(bridge_gid: int) -> None:
    """systemd creates RUN_DIR (RuntimeDirectory=, root:root 0750). Give the
    bridge group traverse access: root:sam-slack-bridge 2750."""
    st = os.lstat(RUN_DIR)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != 0:
        fail(f"{RUN_DIR} must be a root-owned directory created by systemd")
    os.chown(RUN_DIR, 0, bridge_gid)
    os.chmod(RUN_DIR, 0o2750)


def main() -> None:
    if os.geteuid() != 0:
        fail("must run as root")
    if not os.environ.get("PGPASSWORD"):
        fail("PGPASSWORD was not provided by the secret launcher")

    check_code_tree()
    bridge_uid, bridge_gid = bridge_identity()
    prepare_run_dir(bridge_gid)

    sys.path.insert(0, SRC)
    from sam_slack_bridge.controller_server import load_peer_policy

    peer = load_peer_policy(PEER_POLICY)
    if (peer.bridge_uid, peer.bridge_gid) != (bridge_uid, bridge_gid):
        fail(f"{PEER_POLICY} does not match the {BRIDGE_ACCOUNT} account")

    os.environ["SAM_INTAKE_CONTROLLER_SOCKET"] = SOCKET
    os.environ["SAM_INTAKE_PEER_POLICY"] = PEER_POLICY
    os.environ["SAM_INTAKE_CONTROLLER_POLICY"] = CONTROLLER_POLICY

    from sam_slack_bridge.controller_app import main as controller_main

    controller_main()


if __name__ == "__main__":
    main()
