#!/usr/bin/python3 -I
"""Install-time check, run manually as root BEFORE starting the controller:

    /usr/bin/python3 -I /opt/sam/slack-bridge/libexec/verify-controller-scope.py

Compares the `scope` of /etc/sam/slack-bridge/controller-policy.json with
the control client's root-owned /etc/sam/adr006/controller-scope.json.

controller-scope.json is a flat object with workspace_id, project_id,
executor_deployment_id, reviewer_deployment_id and authority_ref. The
intake controller policy carries the first, second, third and fifth;
reviewer_deployment_id is not used by create_pipeline_task requests and is
not compared. If any compared field is missing (schema changed), the tool
stops and asks for a manual comparison instead of guessing. It prints
field names and match/mismatch only, never the values. Exit 0 only when
all four fields are present and equal.
"""

import json
import os
import sys

SRC = "/opt/sam/slack-bridge/src"
CONTROLLER_POLICY = "/etc/sam/slack-bridge/controller-policy.json"
CLIENT_SCOPE = "/etc/sam/adr006/controller-scope.json"
FIELDS = ("workspace_id", "project_id", "executor_deployment_id", "authority_ref")


def main() -> int:
    if os.geteuid() != 0:
        print("must run as root")
        return 2
    sys.path.insert(0, SRC)
    from sam_slack_bridge.controller_server import read_root_owned_file
    from sam_slack_bridge.pipeline_processor import load_controller_policy

    policy = load_controller_policy(CONTROLLER_POLICY)
    client_scope = json.loads(read_root_owned_file(CLIENT_SCOPE, 64 * 1024).decode("utf-8"))
    if not isinstance(client_scope, dict) or any(f not in client_scope for f in FIELDS):
        print(f"{CLIENT_SCOPE}: expected top-level fields not found; compare manually. NOT verified.")
        return 3

    ok = True
    for field in FIELDS:
        equal = getattr(policy.scope, field) == client_scope[field]
        ok = ok and equal
        print(f"{field}: {'match' if equal else 'MISMATCH'}")
    print(f"allowed_senders entries: {len(policy.allowed_senders)}")
    print("scope VERIFIED" if ok else "scope NOT verified")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
