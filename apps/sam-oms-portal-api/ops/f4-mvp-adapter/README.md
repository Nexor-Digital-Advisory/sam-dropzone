# F4 MVP adapter (`/usr/local/libexec/sam-f4-mvp-api.py` + `sam-f4-mvp-worker.py`)

Source of the installed root-only adapter (launcher policies `f4-mvp-cc`, `f4-mvp-codex`, `f4-mvp-merge`). The API runs
the worker source in an ephemeral, read-only container on `sam-private`. The first commit adds both installed files
byte-for-byte (api `67fbd7e4…`, worker `b6a587af…`); later commits are reviewable diffs against them.

## OMS-009 lease runner operations (cc only)

`job_claim_start(text, uuid, bigint, text, text)` and `job_checkpoint(text, uuid, bigint, integer, uuid, text, text, text,
uuid[], text)`, with signatures exactly as in `009_controller_runner.sql` (part of the deployed OMS-009 bundle `e5f093b4…`).
Codex and merge cannot call them.

- `start_token`: exactly 64 lowercase hex characters.
- `host_instance_id`: 16–200 characters from `[A-Za-z0-9._:-]`.
- `evidence_ids`: at most 50 unique UUIDs.
- `native_session_ref`: has no SQL default but accepts NULL, so here it is optional and nullable.

The existing operations are hash-pinned in `test_f4_mvp_adapter.py`.
