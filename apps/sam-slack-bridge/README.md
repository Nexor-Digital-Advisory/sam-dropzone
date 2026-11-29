# SAM Slack bridge

A small Slack bridge that listens for `app_mention` events over Socket Mode
and hands validated, deduplicated mentions off to a placeholder OMS intake
boundary. Built with [slack_bolt](https://slack.dev/bolt-python/).

## What this is (and isn't)

- It listens for `app_mention` events only, over Socket Mode (no public
  HTTP endpoint needed).
- It only acts on channels/workspaces that are explicitly allowlisted.
- It deduplicates Slack's at-least-once event delivery using a local
  SQLite file, so a restart doesn't cause double-processing.
- **It does NOT integrate with OMS.** `WorkItemIntake.handle()`
  (`src/sam_slack_bridge/intake.py`) is an explicit stub: it logs
  "STUB: would hand off to OMS (no real registration performed)" and does
  nothing else - no network call, no database write, no reply to Slack.
  This is intentional: OMS currently only exposes `oms.register_attempt`,
  which requires an *existing* `assignment_id`. There is no
  `create_work_item` / `create_assignment` (or equivalent) interface yet,
  so there is nothing real for this bridge to call. Wire up `WorkItemIntake`
  once that interface exists.

## Running it

Requires `slack-bolt` and `slack-sdk` (already installed in this repo's
`.venv`). From the repo root:

```
SLACK_BOT_TOKEN=xoxb-... \
SLACK_APP_TOKEN=xapp-... \
SAM_SLACK_BRIDGE_ALLOWLIST_PATH=/path/to/allowlist.json \
python -m sam_slack_bridge.app
```

(with `apps/sam-slack-bridge/src` on `PYTHONPATH`, or run from that
directory).

### Environment variables

- `SLACK_BOT_TOKEN` (required) - the bot token (`xoxb-...`), read at
  startup. Never hardcoded or logged.
- `SLACK_APP_TOKEN` (required) - the app-level token (`xapp-...`) used to
  open the Socket Mode connection. Never hardcoded or logged.
- `SAM_SLACK_BRIDGE_ALLOWLIST_PATH` (required) - path to the allowlist JSON
  file (see below). There is no built-in default; startup fails loudly if
  this isn't set rather than silently falling back to an empty or example
  list.
- `SAM_SLACK_BRIDGE_DEDUP_DB_PATH` (optional) - path to the dedup SQLite
  file. Defaults to `apps/sam-slack-bridge/var/seen_events.sqlite3`
  (created if missing).

## Channel/workspace allowlist

Configured as a JSON file: a list of `{"team_id": ..., "channel_id": ...}`
objects. Only `app_mention` events whose `(team_id, channel_id)` pair
appears in this list are handed off to `WorkItemIntake`; anything else is
logged and skipped - never processed, never replied to.

See `config/allowlist.example.json` for the shape (fake placeholder IDs
only). Point `SAM_SLACK_BRIDGE_ALLOWLIST_PATH` at your own file with real
`team_id`/`channel_id` pairs; don't edit the example file in place.

The requesting human is identified strictly by their Slack user ID
(`event["user"]`) - never by display or real name.

## Deduplication

Slack's Events API delivers events "at least once," so the same
`event_id` can be redelivered (e.g. after a slow ack). `EventDedupStore`
(`src/sam_slack_bridge/dedup.py`) records every processed `event_id` in a
local SQLite file (stdlib `sqlite3`, no extra dependency) with a
timestamp. A redelivered `event_id` is recognized and skipped, including
after a process restart, since the state lives on disk rather than in
memory.

The file lives wherever `SAM_SLACK_BRIDGE_DEDUP_DB_PATH` points (default
`apps/sam-slack-bridge/var/seen_events.sqlite3`). Entries older than the
retention window (default 7 days, set via the `retention_days` constructor
argument) are deleted opportunistically so the file doesn't grow forever.

## Layout

```
apps/sam-slack-bridge/
  src/sam_slack_bridge/
    allowlist.py   - channel/workspace allowlist
    dedup.py        - SQLite event_id dedup store
    intake.py       - WorkItemIntake stub (OMS boundary, not implemented)
    bridge.py       - core event-processing logic (testable without Slack)
    app.py          - Bolt App + SocketModeHandler entrypoint
  tests/             - pytest unit tests
  config/
    allowlist.example.json - example allowlist shape (fake IDs)
```

## Testing

```
pytest apps/sam-slack-bridge/tests
```

Most tests construct event dicts directly and call `process_app_mention()`
rather than running a real Socket Mode connection, since `slack_bolt`'s
`App(token=...)` performs a live `auth_test` API call against Slack at
construction time (unless token verification is disabled), which isn't
suitable for offline unit tests.

`tests/test_app.py` is the exception: it calls the real `build_app()` to
verify the actual listener registration/wiring. It does this by passing
`build_app(token_verification_enabled=False)` with an obviously fake token
(`"xoxb-test-fake-token"`) so the real `App` can be constructed without a
network call, plus a `socket.socket.connect` monkeypatch as a backstop so
the test fails loudly instead of hanging if that ever stops working.
**This is test-only.** `build_app()`'s default is `token_verification_enabled=True`
(slack_bolt's own real default), and `main()` never passes this argument -
production always verifies the token.
