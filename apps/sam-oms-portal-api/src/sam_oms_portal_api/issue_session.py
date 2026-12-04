"""Private operator command (host only, audited, temporary): issue or revoke.

    python -m sam_oms_portal_api.issue_session --session-db PATH --audit-log PATH --principal <uuid>
    python -m sam_oms_portal_api.issue_session --session-db PATH --audit-log PATH --revoke-principal <uuid>

Not exposed over HTTP. Must run on the host as the service user (the session
file is 0600). Issuing creates a single-use activation code valid 5 minutes,
printed only to an interactive terminal (refused when stdout is redirected so
it never lands in logs or files). The operator opens
    https://<tailnet portal>/api/v1/session/activate?code=<code>
in the admitted person's browser; that response sets the session cookie.

Every action appends one JSON line to the audit log (created 0600, append
only): time, action, principal, issuing OS user/uid, expiry or revoke count.
The code and tokens are never written to the audit log.

The principal must be a human OMS principal; an unknown principal gets an
empty scope (it is never widened).
"""
from __future__ import annotations

import argparse
import json
import os
import pwd
import stat
import sys
from datetime import datetime, timezone
from typing import Callable, TextIO

from .session_store import ACTIVATION_TTL, SqliteSessionStore


def _audit(path: str, record: dict) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        if stat.S_IMODE(os.fstat(fd).st_mode) & 0o077:
            raise PermissionError("audit log must not be accessible by group or others")
        os.write(fd, (json.dumps(record, separators=(",", ":"), sort_keys=True) + "\n").encode())
    finally:
        os.close(fd)


def _operator() -> dict:
    uid = os.getuid()
    try:
        name = pwd.getpwuid(uid).pw_name
    except KeyError:
        name = None
    return {"uid": uid, "user": name, "sudo_user": os.environ.get("SUDO_USER")}


def main(argv: list[str] | None = None, out: TextIO = sys.stdout,
         clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)) -> int:
    parser = argparse.ArgumentParser(description="Issue or revoke portal sessions (operator only).")
    parser.add_argument("--session-db", required=True)
    parser.add_argument("--audit-log", required=True)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--principal", help="human principal UUID to admit")
    group.add_argument("--revoke-principal", help="revoke every active session of this principal")
    args = parser.parse_args(argv)
    if not os.path.isabs(args.audit_log):
        sys.stderr.write("--audit-log must be an absolute path\n")
        return 2
    store = SqliteSessionStore(args.session_db, clock=clock)
    now = clock()
    try:
        if args.revoke_principal:
            count = store.revoke_principal(args.revoke_principal, now=now)
            _audit(args.audit_log, {"at": now.isoformat(), "action": "revoke_principal",
                                    "principal": args.revoke_principal, "revoked": count,
                                    "operator": _operator()})
            out.write(f"revoked {count} session(s)\n")
            return 0
        if not out.isatty():
            sys.stderr.write("refusing to print an activation code to a non-terminal\n")
            return 2
        code = store.create_activation(args.principal, now=now)
    except ValueError:
        sys.stderr.write("principal must be a lowercase UUID\n")
        return 2
    _audit(args.audit_log, {"at": now.isoformat(), "action": "issue_activation", "principal": args.principal,
                            "expires_at": (now + ACTIVATION_TTL).isoformat(), "operator": _operator()})
    out.write("single-use activation code (valid 5 minutes):\n")
    out.write(f"  /api/v1/session/activate?code={code}\n")
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
