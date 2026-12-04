# F4 MVP adapter (`/usr/local/libexec/sam-f4-mvp-api.py` + `sam-f4-mvp-worker.py`)

Source of the installed root-only adapter (launcher policies `f4-mvp-cc`, `f4-mvp-codex`, `f4-mvp-merge`). The API runs
the worker source in an ephemeral, read-only container on `sam-private`. The first commit adds both installed files
byte-for-byte (api `67fbd7e4…`, worker `b6a587af…`); later commits are reviewable diffs against them.
