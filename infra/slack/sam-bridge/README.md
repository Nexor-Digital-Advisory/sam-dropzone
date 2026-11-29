# SAM Slack bridge - deployment artifacts and runbook

Versioned artifacts and runbook for running the two bridge processes on
the VPS. Status: a manual deny-all start of both units has passed; the
units are not enabled (no `[Install]` section) and the one-mention smoke
test has not been run. Enabling autostart and any non-empty allowlist
each need their own explicit approval. Code: `apps/sam-slack-bridge`.

```
Slack --Socket Mode--> sam-slack-bridge.service        (user sam-slack-bridge)
                           | AF_UNIX /run/sam-slack-intake/intake.sock
                           v  (SO_PEERCRED uid+gid)
                       sam-slack-intake-controller.service (root)
                           | fixed argv, stdin JSON
                           v
                       /usr/local/libexec/sam-oms-control-client.py -> OMS (F4 test scope only)
```

## Contents

| file | installed as | owner / mode |
|------|--------------|--------------|
| `libexec/sam-slack-intake-controller.py` | `/opt/sam/slack-bridge/libexec/` | root:root 0755 |
| `libexec/sam-slack-bridge-launch.py` | `/opt/sam/slack-bridge/libexec/` | root:root 0755 |
| `libexec/sam-slack-bridge-run.py` | `/opt/sam/slack-bridge/libexec/` | root:root 0644 |
| `libexec/verify-controller-scope.py` | `/opt/sam/slack-bridge/libexec/` | root:root 0755 |
| `systemd/sam-slack-intake-controller.service` | `/etc/systemd/system/` | root:root 0644 |
| `systemd/sam-slack-bridge.service` | `/etc/systemd/system/` | root:root 0644 |
| `secret-policies/sam-slack-intake-controller.json.example` | `/etc/sam/secret-policies/sam-slack-intake-controller.json` | root:root 0600 |
| `secret-policies/sam-slack-bridge.json.example` | `/etc/sam/secret-policies/sam-slack-bridge.json` | root:root 0600 |
| `config/allowlist.deny-all.json` | `/opt/sam/slack-bridge/config/allowlist.json` | root:sam-slack-bridge 0640 |
| `config/peer-policy.template.json` | `/etc/sam/slack-bridge/peer-policy.json` | root:root 0600 |
| `config/controller-policy.template.json` | `/etc/sam/slack-bridge/controller-policy.json` | root:root 0600 |
| `requirements.txt` | bridge venv only | - |
| `sbin/sam-slack-smoke` | `/usr/local/sbin/sam-slack-smoke` (smoke only, then removed) | root:root 0755 |
| `sudoers/sam-slack-smoke.example` | `/etc/sudoers.d/sam-slack-smoke` (smoke only, then removed) | root:root 0440 |

Other paths:

- `/opt/sam/slack-bridge/src/sam_slack_bridge/` - code, root:root, dirs
  0755, files 0644. Copied from a reviewed commit; never imported from
  `/home/sam-ops`.
- `/opt/sam/slack-bridge/venv/` - bridge venv, root:root, not writable by
  the bridge user.
- `/var/lib/sam/slack-bridge/` - outbox SQLite, sam-slack-bridge:sam-slack-bridge 0700.
- `/run/sam-slack-intake/` - created by systemd, set to root:sam-slack-bridge
  2750 by the controller wrapper; socket `intake.sock` root:sam-slack-bridge 0660.
- `/opt/sam/slack-bridge/config/` - root:root 0755; holds only the bridge
  allowlist (root:sam-slack-bridge 0640), the one config file the bridge
  user must read. `/etc/sam` is root:root 0700 and is not opened up.
- `/etc/sam/slack-bridge/` - root:root 0700; root-only controller files
  (peer policy, controller policy). The bridge never reads it.

## Process and secret separation

- **Controller** (`sam-slack-intake-controller.service`): root. The secret
  launcher injects only `PGPASSWORD` (sam-infra project) and runs the
  wrapper with `/usr/bin/python3 -I`. The wrapper checks the code tree is
  root-owned and not group/world writable, checks the peer policy matches
  the real `sam-slack-bridge` uid/gid, prepares `/run/sam-slack-intake`,
  then imports only stdlib-based controller modules from
  `/opt/sam/slack-bridge/src`. Its only child is the fixed control client
  (env: `PATH`, `LANG`, `PGPASSWORD`).
- **Bridge** (`sam-slack-bridge.service`): starts as root only for the
  secret launcher, which injects only `SLACK_BOT_TOKEN`/`SLACK_APP_TOKEN`
  (sam-integrations project). Stage 1 (`sam-slack-bridge-launch.py`)
  refuses to run if `PGPASSWORD` is present, checks the account (non-root,
  primary group `sam-slack-bridge`, not in sudo/admin/wheel/adm/docker/lxd/
  systemd-journal), the state dir and code ownership, then execs
  `setpriv --reuid --regid --clear-groups --no-new-privs --inh-caps=-all
  --bounding-set=-all` into the venv interpreter. Tokens are passed in the
  environment only, never argv. Stage 2 (`sam-slack-bridge-run.py`)
  re-checks real/effective/saved uid+gid and groups before importing the
  bridge.
- No token is shared between the two processes; neither unit has TCP
  between them; the bridge has no sudo, Docker or OMS access.
- The launcher passes no arbitrary environment, so all paths are
  constants in the wrappers.

## Identifiers already filled in (non-secret)

These are identifiers only - never secret values. Tokens and the password
are fetched by the launcher at start and never appear in this repo.

| what | value |
|------|-------|
| sam-infra project (controller policy `project_id`) | `116c93f6-9011-4236-b891-b505004e8e3b` |
| `PGPASSWORD` secret (controller) | `b93fcfa2-2320-4383-aeba-b50e0130c68b` |
| sam-integrations project (bridge policy `project_id`) | `c38899f8-3573-4b82-9f87-b5060130ec26` |
| `SLACK_BOT_TOKEN` <- BSM `SLACK_BOT_TOKEN_SAM_AI_SERVER_01` | `cbc83681-be5a-44f1-b7a7-b51100100824` |
| `SLACK_APP_TOKEN` <- BSM `SLACK_APP_TOKEN_SAM_AI_SERVER_01` | `a6b9bcb4-cc8d-49de-a44f-b51100106219` |
| launcher `TASK_ID`, controller unit | `SAM-SLACK-INTAKE-CONTROLLER` (static audit label) |
| launcher `TASK_ID`, bridge unit | `SAM-SLACK-BRIDGE` (static audit label) |

The `TASK_ID` labels match the launcher's accepted pattern
`[A-Za-z0-9_.:-]{1,128}`; they are audit labels, not OMS work_item ids.

`/etc/sam/adr006/controller-scope.json` is a flat object with
`workspace_id`, `project_id`, `executor_deployment_id`,
`reviewer_deployment_id`, `authority_ref`. The controller policy copies
all of them except `reviewer_deployment_id`, which `create_pipeline_task`
requests don't use; `verify-controller-scope.py` compares those four.

## Install procedure (DO NOT RUN until reviewed and approved)

Run as root on the VPS. Stop at the first unexpected result and go to
"Rollback".

1. **Prerequisites.** Resolve the items in "Remaining checks". Confirm
   with `sam_verify`/read-only checks that
   `/etc/sam/adr006/controller-scope.json` is still the F4 test scope.
2. **Account.**
   `useradd --system --user-group --no-create-home --home-dir /var/lib/sam/slack-bridge --shell /usr/sbin/nologin sam-slack-bridge`.
   Verify `id sam-slack-bridge` shows only its own group.
3. **Code.** From the reviewed commit `<SHA>` in the repo checkout:
   ```
   install -d -o root -g root -m 0755 /opt/sam /opt/sam/slack-bridge /opt/sam/slack-bridge/src /opt/sam/slack-bridge/libexec
   git archive <SHA> apps/sam-slack-bridge/src/sam_slack_bridge | tar -x --no-same-owner --strip-components=3 -C /opt/sam/slack-bridge/src
   chown -R root:root /opt/sam/slack-bridge/src && chmod -R u=rwX,go=rX /opt/sam/slack-bridge/src
   install -o root -g root -m 0755 infra/slack/sam-bridge/libexec/sam-slack-intake-controller.py infra/slack/sam-bridge/libexec/sam-slack-bridge-launch.py infra/slack/sam-bridge/libexec/verify-controller-scope.py /opt/sam/slack-bridge/libexec/
   install -o root -g root -m 0644 infra/slack/sam-bridge/libexec/sam-slack-bridge-run.py /opt/sam/slack-bridge/libexec/
   ```
   Remove the obsolete `dedup.py` from the copy if it is still in the
   commit.
4. **Bridge venv.** `python3 -m venv /opt/sam/slack-bridge/venv`, then
   install `requirements.txt` with hashes (`--require-hashes`), as root.
   `chown -R root:root /opt/sam/slack-bridge/venv`.
5. **State and config dirs.**
   ```
   install -d -o sam-slack-bridge -g sam-slack-bridge -m 0700 /var/lib/sam/slack-bridge
   install -d -o root -g root -m 0755 /opt/sam/slack-bridge/config
   install -o root -g sam-slack-bridge -m 0640 infra/slack/sam-bridge/config/allowlist.deny-all.json /opt/sam/slack-bridge/config/allowlist.json
   install -d -o root -g root -m 0700 /etc/sam/slack-bridge
   ```
   (`/var/lib/sam` itself: root:root 0755. Do not change `/etc/sam`.)
6. **Peer policy.** Copy `config/peer-policy.template.json` to
   `/etc/sam/slack-bridge/peer-policy.json` (root:root 0600), replacing the
   placeholders with the integer outputs of `id -u sam-slack-bridge` and
   `id -g sam-slack-bridge`. The placeholders are strings, so an unedited
   file is rejected.
7. **Controller policy.** Copy `config/controller-policy.template.json`
   to `/etc/sam/slack-bridge/controller-policy.json` (root:root 0600).
   Copy the four scope values from `/etc/sam/adr006/controller-scope.json`
   exactly (`workspace_id`, `project_id`, `executor_deployment_id`,
   `authority_ref`); leave `allowed_senders` empty (deny-all) until a
   user and channel are designated. Then run
   `/usr/bin/python3 -I /opt/sam/slack-bridge/libexec/verify-controller-scope.py`
   and continue only on `scope VERIFIED`. If it reports that the fields
   were not found, the scope file changed: stop and review. Never widen
   the client scope or its permissions.
8. **Secret policies.** Install the two `.example` files unchanged as
   `/etc/sam/secret-policies/sam-slack-intake-controller.json` and
   `/etc/sam/secret-policies/sam-slack-bridge.json` (root:root 0600). They
   already hold the project/secret UUIDs above and no secret values.
9. **Units.** Install both units unchanged to
   `/etc/systemd/system/`, `systemctl daemon-reload`,
   `systemd-analyze verify` both. **Do not enable** (the units have no
   `[Install]` section).
10. **Controller first.** `systemctl start sam-slack-intake-controller`.
    Check: `journalctl -u sam-slack-intake-controller` shows "listening";
    `stat /run/sam-slack-intake` = root:sam-slack-bridge 2750 and
    `stat /run/sam-slack-intake/intake.sock` = root:sam-slack-bridge 0660;
    `ss -xl | grep intake.sock`; `ss -tlnp` shows nothing new.
11. **Bridge, still deny-all.** `systemctl start sam-slack-bridge`. Check:
    `ps -o user,group,supgrp -C python3` shows the bridge as
    sam-slack-bridge with no supplementary groups; the journal shows the
    Socket Mode connection and no token or message text; a test mention
    in any channel is logged as "not on the allowlist" and nothing is
    stored.
12. **Smoke (one controlled mention).** See below. Only then decide on
    adding an `[Install]` section and enabling - a separate, explicit
    approval.

## Smoke test - exactly one controlled mention

Setup (temporary, minimal): add one test channel the bot has been invited
to (`team_id`, `channel_id`) to `/opt/sam/slack-bridge/config/allowlist.json`
(keep root:sam-slack-bridge 0640),
and the same channel plus one tester's `user_id` to `allowed_senders` in
`controller-policy.json`. Restart both services.

The tester posts exactly one message in that channel:

```
@SAM Create task
Title: Slack bridge smoke test
Acceptance: A thread reply shows the recorded work item id
```

Pass criteria (all required):

1. The bridge journal shows one "Stored app_mention request_id=..." and
   no Slack redelivery for that event.
2. The controller journal shows one "create_pipeline_task confirmed for
   request_id=... work_item_id=... assignment_id=...".
3. One reply in the same thread: `Task recorded: <work_item_id>. No work
   has started.` - no channel broadcast, no mentions, no unfurl.
4. A read-only check (`sam_verify`) shows exactly one work_item and one
   assignment in the F4 test project with `external_ref`
   `slack-intake:v1:<request_id>`, status `assigned`, one criterion, and
   no attempt registered.
5. `sqlite3 /var/lib/sam/slack-bridge/intake_outbox.sqlite3` (as root):
   the row is `created`, `reply_status = sent`, `payload` NULL.
6. Neither journal contains the message text, a token or `PGPASSWORD`.

Any failure: stop both services, keep the journals, go to Rollback. After
the smoke, put the allowlist and `allowed_senders` back to empty unless
wider use has been approved separately.

## Smoke helper (`sbin/sam-slack-smoke`, NOT installed)

A root-owned helper so the smoke above can be run by sam-ops under a
narrow sudo rule instead of ad-hoc root commands. Python stdlib only; the
team/channel/human IDs, the authorized F4 scope, paths, units and the
600 s limit are constants in the script. If the F4 scope is ever
legitimately changed, the helper must be changed and re-reviewed; it will
refuse to open a window until then. It never posts to Slack, never writes to OMS, and only opens
the outbox read-only.

| subcommand | does |
|------------|------|
| `precheck` | both units active and `static`; allowlist root:sam-slack-bridge 0640 and `[]`; controller policy root:root 0600 with `allowed_senders: []`; the controller policy scope AND `/etc/sam/adr006/controller-scope.json` each exactly equal the authorized F4 scope fixed in the helper (`AUTHORIZED_SCOPE`: F4 workspace, project, executor and `F4-INF-06D:technical-test-pipeline:...` authority) - the two agreeing on some other project is refused; socket dir/socket modes; reports whether a window was already used |
| `enable` | precheck; private backups in `/root/sam-slack-smoke` (0700, files 0600); records the window; schedules a transient root timer `sam-slack-smoke-restore` that runs `restore` after 600 s; then allows the one fixed sender in the controller policy, restarts the controller, allows the one fixed channel in the bridge allowlist, restarts the bridge. Any error restores deny-all immediately. One-shot: refused if a window record already exists |
| `status` | window state and remaining time, unit state, allowlist/sender counts, outbox rows since the window opened (ids and states only), journal pattern counts and a count of lines containing leak markers. Never prints journal lines, message text or secrets. Restores first if the deadline passed or a previous restore failed |
| `restore` | idempotent: cancel the deadline timer if one was scheduled - reported as cancelled only when `systemctl stop` exits 0, otherwise the window stays `restore_failed` and the error is printed; allowlist `[]` and restart the bridge (stops intake first); replace the controller policy atomically (root:root 0600) with the exact pre-window backup, after validating that backup is deny-all and the authorized F4 scope, and restart the controller - if the backup is unusable, force `allowed_senders: []` on the current policy, restart, and still report failure; verify deny-all and that the policy equals the backup; mark the window `restored` or `restore_failed`. Tries every step even if one fails; a later `status` retries a failed restore |

All writes are atomic (temp file in the same directory, `fchown`/`fchmod`
before `rename`, fsync) with the same owner and mode as before.

Install (root, after review, only for the smoke):

```
install -o root -g root -m 0755 infra/slack/sam-bridge/sbin/sam-slack-smoke /usr/local/sbin/sam-slack-smoke
install -o root -g root -m 0440 infra/slack/sam-bridge/sudoers/sam-slack-smoke.example /etc/sudoers.d/sam-slack-smoke
visudo -cf /etc/sudoers.d/sam-slack-smoke
```

Use (sam-ops): `sudo /usr/local/sbin/sam-slack-smoke precheck`, then
`enable` only when the human is at the channel, `status` to follow, and
`restore` as soon as the reply is confirmed (the timer restores anyway
after 600 s). Then `status` once more to confirm `window=restored`.

After the smoke is reviewed: `rm /etc/sudoers.d/sam-slack-smoke`
and `rm /usr/local/sbin/sam-slack-smoke`. Keep or archive
`/root/sam-slack-smoke` (root-only backups and the window record). A
second window needs a fresh human decision: root removes
`/root/sam-slack-smoke/window.json` (and, if systemd still lists it,
`systemctl reset-failed sam-slack-smoke-restore.service`).

## Rollback

1. `systemctl stop sam-slack-bridge sam-slack-intake-controller`.
2. Remove `/etc/systemd/system/sam-slack-bridge.service` and
   `/etc/systemd/system/sam-slack-intake-controller.service`;
   `systemctl daemon-reload`.
3. Remove `/etc/sam/secret-policies/sam-slack-bridge.json` and
   `/etc/sam/secret-policies/sam-slack-intake-controller.json`.
4. Remove `/opt/sam/slack-bridge` (code, venv, `config/allowlist.json`)
   and `/etc/sam/slack-bridge` (controller policies). Leave `/etc/sam`
   itself and its permissions untouched.
5. `/var/lib/sam/slack-bridge` may hold pending Slack message text:
   archive it root-only if needed for diagnosis, otherwise delete it.
6. `userdel sam-slack-bridge` (removes its group).
7. OMS rows created by a smoke test are NOT removed by this rollback; they
   live in the F4 test project and are handled by the normal OMS process.

## Remaining checks before install

Resolved and no longer blocking: project/secret UUIDs, launcher
`TASK_ID` labels, and the schema of `controller-scope.json` (see
"Identifiers already filled in").

1. **Launcher process model.** Does it `exec` the command (so the wrapper
   becomes the unit's main process) or keep running as a parent? If it
   stays as parent, does it forward SIGTERM? The units use
   `KillMode=control-group`, which stops every process in the unit either
   way, so this affects clean shutdown logging, not correctness.
2. **Launcher under hardening.** `NoNewPrivileges=yes` applies only to the
   controller unit; confirm the launcher works there with it,
   `ProtectSystem=full` and `PrivateTmp=yes` (first manual start, step
   10). The bridge unit needs `NoNewPrivileges=no` at start so the root
   launcher can `setpriv` to sam-slack-bridge; stage 1 passes
   `--no-new-privs`, so the non-root bridge process runs with
   `NoNewPrivs=1` (check `/proc/<pid>/status`).
3. **Smoke participants.** Designate the single test channel and tester
   before the smoke; until then both allowlists stay deny-all.
