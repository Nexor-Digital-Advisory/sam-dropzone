#!/usr/bin/python3 -I
"""Root-owned stage 1 for sam-slack-bridge.service.

Installed as /opt/sam/slack-bridge/libexec/sam-slack-bridge-launch.py
(root:root 0755) and run by the existing secret launcher:

    /usr/local/libexec/sam-secrets-launch.py sam-slack-bridge <TASK_ID>

whose policy injects SLACK_BOT_TOKEN and SLACK_APP_TOKEN and executes
    /usr/bin/python3 -I /opt/sam/slack-bridge/libexec/sam-slack-bridge-launch.py

This stage runs as root, imports nothing from the bridge code, checks the
target account and paths, then execs setpriv to become sam-slack-bridge
(UID/GID resolved by name here, never root, no supplementary groups,
no_new_privs, no capabilities) and runs stage 2 with the venv interpreter.
The tokens travel only in the new process environment - never in argv,
never printed. The bridge never receives PGPASSWORD or any OMS access.
"""

import grp
import os
import pwd
import stat
import sys

CODE_ROOT = "/opt/sam/slack-bridge"
SRC = CODE_ROOT + "/src"
VENV_PYTHON = CODE_ROOT + "/venv/bin/python3"
STAGE2 = CODE_ROOT + "/libexec/sam-slack-bridge-run.py"
SETPRIV = "/usr/bin/setpriv"
BRIDGE_ACCOUNT = "sam-slack-bridge"
STATE_DIR = "/var/lib/sam/slack-bridge"
ALLOWLIST = "/opt/sam/slack-bridge/config/allowlist.json"
SOCKET = "/run/sam-slack-intake/intake.sock"
FORBIDDEN_GROUPS = ("root", "sudo", "admin", "wheel", "adm", "docker", "lxd", "systemd-journal")


def fail(message: str) -> None:
    sys.stderr.write(f"sam-slack-bridge-launch: {message}\n")
    sys.exit(1)


def require_root_owned(path: str) -> None:
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode):
        fail(f"{path} must not be a symlink")
    if st.st_uid != 0 or st.st_mode & 0o022:
        fail(f"{path} must be owned by root and not group/world writable")


def bridge_identity():
    try:
        account = pwd.getpwnam(BRIDGE_ACCOUNT)
        group = grp.getgrnam(BRIDGE_ACCOUNT)
    except KeyError:
        fail(f"system account/group {BRIDGE_ACCOUNT} does not exist")
    uid, gid = account.pw_uid, group.gr_gid
    if uid == 0 or gid == 0 or account.pw_gid != gid:
        fail(f"{BRIDGE_ACCOUNT} must be a non-root user whose primary group is {BRIDGE_ACCOUNT}")
    for name in FORBIDDEN_GROUPS:
        try:
            members = grp.getgrnam(name).gr_mem
        except KeyError:
            continue
        if BRIDGE_ACCOUNT in members:
            fail(f"{BRIDGE_ACCOUNT} must not be a member of group {name}")
    return uid, gid


def check_state_dir(uid: int, gid: int) -> None:
    st = os.lstat(STATE_DIR)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        fail(f"{STATE_DIR} must be a real directory")
    if (st.st_uid, st.st_gid) != (uid, gid) or stat.S_IMODE(st.st_mode) != 0o700:
        fail(f"{STATE_DIR} must be {BRIDGE_ACCOUNT}:{BRIDGE_ACCOUNT} 0700")


def main() -> None:
    if os.geteuid() != 0:
        fail("must be started as root by the secret launcher")
    bot_token = os.environ.get("SLACK_BOT_TOKEN", "")
    app_token = os.environ.get("SLACK_APP_TOKEN", "")
    if not bot_token.startswith("xoxb-") or not app_token.startswith("xapp-"):
        fail("SLACK_BOT_TOKEN/SLACK_APP_TOKEN missing or of the wrong kind")
    if os.environ.get("PGPASSWORD"):
        fail("PGPASSWORD must never reach the bridge")

    # venv/bin/python3 itself is a symlink to the system interpreter, so
    # check the directories that contain it rather than the link.
    for path in (
        "/opt/sam",
        CODE_ROOT,
        SRC,
        CODE_ROOT + "/venv",
        CODE_ROOT + "/venv/bin",
        CODE_ROOT + "/libexec",
        STAGE2,
        SETPRIV,
    ):
        require_root_owned(path)
    uid, gid = bridge_identity()
    check_state_dir(uid, gid)

    env = {
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "HOME": STATE_DIR,
        "USER": BRIDGE_ACCOUNT,
        "LOGNAME": BRIDGE_ACCOUNT,
        "SLACK_BOT_TOKEN": bot_token,
        "SLACK_APP_TOKEN": app_token,
        "SAM_SLACK_BRIDGE_ALLOWLIST_PATH": ALLOWLIST,
        "SAM_SLACK_BRIDGE_CONTROLLER_SOCKET": SOCKET,
        "SAM_SLACK_BRIDGE_OUTBOX_DB_PATH": STATE_DIR + "/intake_outbox.sqlite3",
    }
    argv = [
        SETPRIV,
        f"--reuid={uid}",
        f"--regid={gid}",
        "--clear-groups",
        "--no-new-privs",
        "--inh-caps=-all",
        "--bounding-set=-all",
        "--",
        VENV_PYTHON,
        "-I",
        STAGE2,
    ]
    os.chdir(STATE_DIR)
    os.execve(SETPRIV, argv, env)


if __name__ == "__main__":
    main()
