# SAM Slack bridge

Listens for `app_mention` events over Socket Mode, validates them into an
`IntakeRequest` v1, stores them in a small local durable outbox, and
delivers them to the admitted SAM controller over a local Unix socket.
Built with [slack_bolt](https://slack.dev/bolt-python/).

```
Slack --(Socket Mode)--> bridge --(local Unix socket)--> SAM controller --> OMS
```

## What this is (and isn't)

- `app_mention` only, over Socket Mode (no public HTTP endpoint).
- Only explicitly allowlisted `(team_id, channel_id)` pairs are accepted.
- **The bridge never calls OMS and holds no OMS credentials.** The
  controller (which owns the OMS identity and calls
  `create_pipeline_task`) decides project, acceptance criteria, executor
  and authority. Slack never supplies any of those.
- **Status: code only, not deployed.** The controller-side processor that
  calls the control client exists in code (`pipeline_processor.py`,
  `controller_app.py`) but has only been tested offline with fakes. The
  service unit, socket directory, root-owned policy files, service
  permissions, and a real end-to-end test do not exist yet. Nothing here
  should be read as "Slack is live". Proposed (not installed) deployment
  artifacts - wrappers, systemd units, secret-policy examples, install,
  smoke and rollback procedure - are in `infra/slack/sam-bridge/`.
- The bridge replies once in the original thread for each controller
  answer (see "Slack thread reply"). That code is tested offline only,
  against a fake Slack client; it has never posted to a real workspace.

## IntakeRequest v1 (`src/sam_slack_bridge/intake.py`)

One JSON object, all fields required strings:

| field        | source                                         | rule                                  |
|--------------|------------------------------------------------|---------------------------------------|
| `schema`     | constant                                       | `"sam.slack_intake.v1"`               |
| `request_id` | UUIDv5(ns, `"{team_id}:{event_id}"`)           | deterministic; see below              |
| `team_id`    | `body.team_id` (or `event.team`)               | `[A-Za-z0-9]{1,64}`                   |
| `channel_id` | `event.channel`                                | `[A-Za-z0-9]{1,64}`                   |
| `thread_ts`  | `event.thread_ts`, else `event.ts`             | `\d{1,12}\.\d{1,9}`                   |
| `user_id`    | `event.user` (Slack user ID, never a name)     | `[A-Za-z0-9]{1,64}`                   |
| `event_id`   | `body.event_id`                                | `[A-Za-z0-9]{1,64}`                   |
| `event_ts`   | `event.event_ts`                               | `\d{1,12}\.\d{1,9}`                   |
| `text`       | `event.text` (raw, mention included)           | non-blank, at most 4000 characters    |

`request_id = uuid5(uuid5(NAMESPACE_URL, "urn:sam:slack-intake:v1"), f"{team_id}:{event_id}")`.
The same Slack event always yields the same `request_id`; the controller
must treat it as an idempotency key.

Missing, malformed or oversize fields are rejected with
`IntakeValidationError(field, reason)`. The error and the log line name the
field and reason only, never the value. Invalid events are acked (a
redelivery can't fix them) and nothing is stored.

## Controller socket protocol (`src/sam_slack_bridge/controller_client.py`)

One request per connection on an `AF_UNIX` stream socket:

1. Bridge sends `IntakeRequest.to_dict()` as one UTF-8 JSON object followed
   by `"\n"`, then half-closes its write side.
2. Controller replies with exactly one UTF-8 JSON object and closes.

Accepted replies (exact key sets, `schema` = `"sam.slack_intake_result.v1"`,
`request_id` must equal the one sent):

```json
{"schema": "sam.slack_intake_result.v1", "status": "created", "request_id": "...", "work_item_id": "<uuid>", "assignment_id": "<uuid>"}
{"schema": "sam.slack_intake_result.v1", "status": "needs_clarification", "request_id": "...", "question": "..."}
{"schema": "sam.slack_intake_result.v1", "status": "rejected", "request_id": "...", "reason": "..."}
```

Anything else - not strict JSON (NaN/Infinity, duplicate keys), extra or
missing keys, unknown status, mismatched `request_id`, non-canonical UUIDs,
empty or >2000-char `question`/`reason`, a reply over 64 KiB - is a protocol
error. Connection failures and timeouts are "unavailable". In both cases
the request stays pending and is retried; it is never marked `created`
without that confirmed reply.

## Controller-side receiver (`src/sam_slack_bridge/controller_server.py`)

**Transport only - not an OMS integration.** `IntakeControllerServer`
accepts the protocol above on a local Unix socket and passes each valid
`IntakeRequest` to an injected `processor(request) -> ControllerResult`.
The server itself decides nothing; the processor wired in by
`controller_app.py` is described in the next section. The server is not
started by `app.py`.

- **Peer authentication (fail-closed):** the connecting process's
  effective UID *and* GID are read from the kernel with `SO_PEERCRED`.
  Only the exact `(bridge_uid, bridge_gid)` pair from the peer policy is
  admitted; nothing in the JSON (e.g. `user_id`, a Slack user) is used to
  authenticate the process. If `SO_PEERCRED` is unavailable the server
  refuses to start. There is no bypass option.
- **Peer policy file:** `{"schema": "sam.slack_intake_peer_policy.v1",
  "bridge_uid": <int>, "bridge_gid": <int>}`, exact keys, both > 0 (root
  uid/gid is never admitted). `load_peer_policy()` only accepts an absolute
  path to a regular, non-symlink file owned by root and not group/world
  writable. Its location and the real UID/GID are deployment decisions
  that are not made yet.
- **Requests:** the server reads until the client half-closes (EOF),
  bounded by 64 KiB and the socket timeout. The whole input must be
  exactly one UTF-8 JSON object ending with the single `"\n"`; any byte
  after that line - even arriving in a later chunk - rejects the request.
  No duplicate keys, no NaN/Infinity, exactly the IntakeRequest v1 keys,
  then `IntakeRequest.from_dict()` validation (including the `request_id`
  derivation check). A client that never half-closes times out.
- **Replies:** built from the processor's `ControllerResult` and re-checked
  with the bridge's own `parse_controller_response()` before sending.
- **No reply, ever, on failure:** denied peer, malformed request, timeout,
  processor exception or invalid result all close the connection without a
  reply. The bridge treats that as a failed delivery and keeps the request
  pending; it is never reported as success.
- **Limits:** `timeout` (default 5 s) bounds every socket read/write;
  `max_connections` (default 4) caps in-flight connections and extra ones
  are closed at once. The timeout can't interrupt a hung processor; the
  processor must bound its own work.
- **Socket directory:** must be owned by the server user (root in
  production), have group `bridge_gid`, allow that group to traverse but
  not write, and give others no access - i.e. `0750`, or `2750` with
  setgid. `0700` is refused because the bridge could not reach the socket;
  `0755`/`0751` are refused because others could. Creating that directory
  (e.g. via the service unit) is a deployment step that is not done here,
  and nothing in this repo touches `/run`.
- **Socket lifecycle:** absolute path. After `bind()` the socket's group is
  changed to `bridge_gid` (the owner stays the server user) and it is
  chmod'ed to `socket_mode` (default `0660`; any "other" bit is refused);
  if either step fails the just-created socket is removed. On startup
  an existing path is removed only if it is a socket owned by the server
  user that nobody is listening on; anything else makes startup fail. On
  close the socket is removed only if it is still the one this server
  created (same device/inode).
- **Logging:** request_id, status, peer UID and error class names only;
  never request text, tokens or processor messages.

## Controller processor (`src/sam_slack_bridge/pipeline_processor.py`, `controller_app.py`)

Runs only in the controller service, as root, started explicitly by the
root secret launcher that injects `PGPASSWORD`:

```
SAM_INTAKE_CONTROLLER_SOCKET=/run/<dir>/intake.sock \
SAM_INTAKE_PEER_POLICY=/etc/sam/<...>/peer-policy.json \
SAM_INTAKE_CONTROLLER_POLICY=/etc/sam/<...>/controller-policy.json \
python3 -m sam_slack_bridge.controller_app
```

The Slack bridge never imports it, never receives `PGPASSWORD`, and has no
Docker/OMS access.

**What it does with each IntakeRequest:**

1. **Sender authorization.** The exact `(team_id, channel_id, user_id)`
   triple must be in the root-owned controller policy's `allowed_senders`;
   an empty list denies everyone. Otherwise it answers `rejected` and does
   not call the API.
2. **V1 syntax.** Only this message shape is accepted (case-insensitive
   keywords, blank lines ignored, the bot mention may be on the first line
   or its own line):

   ```
   @SAM Create task
   Title: <1-200 characters>
   Acceptance: <1-2000 characters>
   ```

   Exactly those three lines, in that order. Anything else answers
   `needs_clarification` with a fixed question that shows this format, and
   does not call the API.
3. **`create_pipeline_task`** through the control client, with:
   - `workspace_id`, `project_id`, `executor_deployment_id`,
     `authority_ref` taken only from the controller policy's `scope`
     (the control client re-checks them exactly against
     `/etc/sam/adr006/controller-scope.json`; that scope is currently the
     F4 test project, not production). Nothing from Slack selects them.
   - `idempotency_key` = `external_ref` = `slack-intake:v1:<request_id>`.
   - `title` from `Title:`; `criteria` =
     `[{"ordinal": 1, "criterion_text": <Acceptance>}]`. No optional fields
     are sent (no description, so the raw Slack text is not stored in OMS).

   This only registers a work_item + assignment + criterion. It does not
   execute any work; execution continues through SAM's gates. It never
   calls `register_attempt` or touches OMS tables directly.
4. **Result.** `created` is returned only when the client exits 0 with
   `ok: true`, `uncertain: false`, `outcome: "succeeded"`,
   `operation: "create_pipeline_task"`, `result.status: "assigned"` and
   canonical UUIDs for `work_item_id`/`assignment_id`. Any other exit code
   (1 failure, 2 not root, 3 uncertain), report, malformed/oversize output
   or timeout raises: the server sends no reply, the bridge keeps the
   request pending and retries later with the same `idempotency_key`. Client
   failures are never turned into `rejected`.

**Control client invocation:** fixed argv
`["/usr/bin/python3", "-I", "/usr/local/libexec/sam-oms-control-client.py"]`,
no shell; env exactly `PATH=/usr/sbin:/usr/bin:/sbin:/bin`,
`LANG=C.UTF-8` and the inherited `PGPASSWORD`; JSON on stdin (max 64 KiB);
stdout capped at 64 KiB; stderr discarded; killed after 45 s (the client's
own deadline is 35 s).

**Controller policy file** (root-owned, same file checks as the peer
policy; see `config/controller-policy.example.json`, fake IDs only):

```json
{
  "schema": "sam.slack_intake_controller_policy.v1",
  "allowed_senders": [{"team_id": "T…", "channel_id": "C…", "user_id": "U…"}],
  "scope": {"workspace_id": "<uuid>", "project_id": "<uuid>",
            "executor_deployment_id": "<uuid>", "authority_ref": "<text>"}
}
```

**Logs:** request_id, outcome category, Slack ids and the returned
work_item/assignment UUIDs only. Never `PGPASSWORD`, request text, or the
client's stdout/stderr (including its `error_class`/`sqlstate`).

## Durable outbox (`src/sam_slack_bridge/outbox.py`, `delivery.py`)

A local SQLite file used only as a temporary transport queue, not as the
source of truth for tasks.

- Primary key is `request_id`. One `INSERT OR IGNORE` transaction both
  stores the validated request and is the dedup check, so an event is
  never "seen" without being stored. A repeated `event_id` is acked and
  not stored or delivered again.
- Allowlist-rejected and invalid events store nothing.
- Slack acks happen only after that insert commits (see below). If the
  insert fails it is logged at ERROR, the event is not acked, and the
  listener raises.
- A background thread delivers due `pending` rows. On controller failure
  the row stays `pending` with exponential backoff (5 s doubling, capped at
  300 s); the loop sleeps until the next row is due (at most 30 s), so
  there is no busy retry. Pending rows are retried after a restart.
- On a confirmed reply the row becomes `created`, `needs_clarification`
  or `rejected`, and its Slack text is deleted from the file. The same
  transaction marks the Slack reply as pending.
- Retention (default 7 days) deletes only terminal rows whose Slack reply
  was sent. Rows with a pending delivery or a pending reply are never
  removed by retention.

## Slack thread reply (`src/sam_slack_bridge/slack_reply.py`)

After a controller answer is stored, the delivery thread posts exactly one
reply attempt sequence per row with `app.client.chat_postMessage`:

- `channel` and `thread_ts` come from the outbox row, copied from the
  validated event at enqueue time (`thread_ts` is the event's own thread,
  or the mention's `ts` for a top-level mention). Nothing from the
  controller's answer chooses where to post. No other channel, no DM.
- Text, in English, built only from the controller's answer - never from
  the original message:
  - `created`: `Task recorded: <work_item_id>. No work has started.`
  - `needs_clarification`: the controller's question.
  - `rejected`: a fixed generic sentence; the controller's reason is not
    shown (it may reference policy).
  Text is escaped (`&`, `<`, `>`), so it can't mention users, `@channel`,
  or link.
- Flags: `mrkdwn=False`, `unfurl_links=False`, `unfurl_media=False`,
  `link_names=False`, `reply_broadcast=False`.
- Scope: `chat.postMessage` needs only `chat:write`, and the bot must
  already be a member of the channel (it is, since it was mentioned
  there). `chat:write.public` is not needed or requested.
- A reply counts as sent only if Slack returns `ok: true`, the same
  `channel`, and a well-formed `ts`. An exception, `ok: false`, or a
  mismatched/missing field keeps it pending, retried with the same 5 s ->
  300 s backoff as delivery. The controller/OMS is never called again for
  a reply retry.
- A redelivered Slack event is a duplicate in the outbox, so it never
  schedules a second reply.
- **Not exactly-once.** If the process crashes after Slack accepted the
  post but before it is marked `sent`, the reply is posted again after
  restart. The task itself is not duplicated (same `request_id` and
  idempotency key).
- Logs carry request_id, status, channel_id and error class names only.
- The file is created mode `0600` (its directory `0700` when the bridge
  creates it). It holds Slack message text while a row is pending.

### Ack semantics and their limits

`build_app()` sets `process_before_response=True`. Without it, Bolt
1.30.0 auto-acks every Events API envelope *before* the listener runs
(`slack_bolt/listener/thread_runner.py`), so a failed persist would still
look acknowledged. With it, the listener (validate + one local insert) runs
first and calls `ack()` only after the commit; if it raises, Bolt returns
a non-200 result and `slack_bolt/adapter/socket_mode/internals.py` does not
send the envelope acknowledgement.

Limits:
- Whether Slack then redelivers the unacked event (and how often) is
  Slack's behaviour and is not verified by these offline tests.
- The tests exercise the real registered listener function directly; they
  do not run a full `app.dispatch()` because Bolt's authorization
  middleware would call Slack's `auth.test`.
- Delivery is at-least-once towards the controller: a crash after the
  controller answered but before the answer is recorded re-sends the same
  `request_id`. Exactly-once task creation therefore depends on the
  controller deduplicating on `request_id`.
- One bridge process per outbox file is assumed (no row leasing between
  processes).

## Running it

From the repo root, with `apps/sam-slack-bridge/src` on `PYTHONPATH`:

```
SLACK_BOT_TOKEN=xoxb-... \
SLACK_APP_TOKEN=xapp-... \
SAM_SLACK_BRIDGE_ALLOWLIST_PATH=/path/to/allowlist.json \
SAM_SLACK_BRIDGE_CONTROLLER_SOCKET=/run/sam-controller/intake.sock \
python -m sam_slack_bridge.app
```

The socket path above is an example; the real path depends on the
not-yet-built controller service.

### Environment variables

- `SLACK_BOT_TOKEN` (required) - bot token, read at startup, never logged.
  Verified against Slack at startup (`token_verification_enabled` stays at
  slack_bolt's default `True` in production).
- `SLACK_APP_TOKEN` (required) - app-level token for Socket Mode, never
  logged.
- `SAM_SLACK_BRIDGE_ALLOWLIST_PATH` (required) - allowlist JSON file. No
  default; startup fails if unset.
- `SAM_SLACK_BRIDGE_CONTROLLER_SOCKET` (required) - absolute path of the
  controller's Unix socket. No default.
- `SAM_SLACK_BRIDGE_CONTROLLER_TIMEOUT_SECONDS` (optional, default `60`) -
  per-operation connect/read timeout. It must exceed the controller's 45 s
  control client limit. It only delays delivery; the Slack ack already
  happened after the SQLite insert.
- `SAM_SLACK_BRIDGE_OUTBOX_DB_PATH` (optional) - outbox SQLite file.
  Default `apps/sam-slack-bridge/var/intake_outbox.sqlite3`.

## Channel/workspace allowlist

A JSON list of `{"team_id": ..., "channel_id": ...}` objects; see
`config/allowlist.example.json` (fake IDs only). Point
`SAM_SLACK_BRIDGE_ALLOWLIST_PATH` at your own file.

## Logging

Logs carry ids only (`request_id`, `event_id`, `team_id`, `channel_id`,
`user_id`, controller `work_item_id`/`assignment_id`) plus error class
names. Message text, controller `question`/`reason` text and tokens are
never logged.

## Layout

```
apps/sam-slack-bridge/
  src/sam_slack_bridge/
    allowlist.py          - channel/workspace allowlist
    intake.py             - IntakeRequest v1 contract + validation
    outbox.py             - SQLite durable outbox (transport queue + dedup)
    controller_client.py  - Unix socket client + strict reply parsing
    controller_server.py  - controller-side Unix socket receiver (transport only)
    pipeline_processor.py - controller-side create_pipeline_task processor
    controller_app.py     - controller service entrypoint (explicit start only)
    delivery.py           - background delivery with bounded backoff
    slack_reply.py        - one reply per answer in the original Slack thread
    bridge.py             - per-event logic: allowlist -> validate -> persist -> ack
    app.py                - Bolt App + SocketModeHandler entrypoint
  tests/                  - offline pytest tests
  config/
    allowlist.example.json
    controller-policy.example.json
    peer-policy.example.json
```

## Testing

```
.venv/bin/python -m pytest apps/sam-slack-bridge/tests
```

All tests are offline. `tests/test_controller_client.py` and
`tests/test_controller_server.py` use throwaway `AF_UNIX` sockets inside
pytest's `tmp_path`; nothing uses TCP/IP. The server tests use real
`SO_PEERCRED` with the local effective UID/GID. UID denial uses a policy
naming another UID; GID denial uses a supplementary group of the test user
(skipped if the user has none). Server tests are skipped when run as root
(the policy never admits uid/gid 0), as is the "policy file not owned by
root" test.

`tests/test_app.py` builds the real App via `build_app(...,
token_verification_enabled=False)` with the obviously fake token
`"xoxb-test-fake-token"`, and also monkeypatches `socket.socket.connect`
so any network attempt fails the test. **Disabling token verification is
test-only**; `main()` never passes that argument.
