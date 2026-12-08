# P6-06 — Final authenticated QA pass (attempt log)

- **Run date (UTC):** 2026-12-04
- **Executed at:** 2026-12-04T23:42:45Z → 2026-12-04T23:42:56Z
- **Origin under test:** `https://ai-server-01.tail80d9f4.ts.net:8448/`
- **Runtime (actual):** Debian GNU/Linux 12 (bookworm) container, host `83cc2a19d746`, user `freebuff`, cwd `/workspace`, Node v24.22.3, kernel `Linux 6.1.0-40-cloud-amd64`. **Not the VPS host**: no `tailscale` binary and no `/var/run/tailscale` socket in this runtime.
- **Overall result:** **BLOCKED** — the origin was not reachable from the runtime; no HTTP request reached the service, so no case could be executed.
- **Product code / SQL / BSM / systemd / firewall / Tailscale:** not modified. `git diff` empty. No write endpoint was called. No credential or session was created, guessed or persisted.
- **Harness:** v2 (`logs/p6-06/qa-cases.mjs`) — every case now emits `status`, `x-request-id` and `body_sha256`, including cases that never get an HTTP response. See §6.

## 1. Reachability precheck (authoritative)

| Check | Result | Evidence |
|---|---|---|
| DNS `ai-server-01.tail80d9f4.ts.net` | **RESOLVED** `100.73.243.107` (A, IPv4, CGNAT/Tailscale range) at 2026-12-04T23:42:45.418Z | Docker resolver `127.0.0.11`, search domain `tail80d9f4.ts.net` |
| TCP connect `100.73.243.107:8448` | **FAILED** `EHOSTUNREACH` (`errno -113`), 60 ms, at 23:42:45.486Z | `net.connect` |
| TLS handshake (SNI `ai-server-01.tail80d9f4.ts.net`) | **NOT PERFORMED** — connection rejected before handshake, `EHOSTUNREACH`, 9 ms | `tls.connect` |
| HTTPS `GET /api/v1/session` (anonymous) | **NO HTTP STATUS** — request never left the host, `EHOSTUNREACH`, 86 ms | `https.request` error path |
| Exact error text | `connect EHOSTUNREACH 100.73.243.107:8448` | transcript step `https_get` |

**Diagnosis — why it is unreachable.** This is a network-path denial, not a service refusal:

| Control probe to same IP | Result | Interpretation |
|---|---|---|
| `:20128` (OmniRoute inference router) | **OPEN**, 3 ms | A narrow host-side path exists for that one service |
| `:443` | `EHOSTUNREACH`, 3 ms | Tailnet route/port absent |
| `:80` | `EHOSTUNREACH`, 2 ms | Tailnet route/port absent |
| `:22` | `ETIMEDOUT` (5 s) | Filtered / no response |
| `api.github.com:443` | **OPEN**, 91 ms | General internet egress works |
| `mcp.slack.com:443` | **OPEN**, 4 ms | General internet egress works |

DNS resolution therefore does **not** imply reachability: the container resolves MagicDNS names but has no general route into the tailnet for `:8448`. Only `100.73.243.107:20128` is reachable, consistent with the single DNAT/proxy carve-out already documented for the inference router. No `tailscale` client runs in this runtime, so no tailnet interface (e.g. `tailscale0` or a 100.x address) could be used to reach the origin.

**Reachability transcript hashes**

- Canonical transcript `sha256`: `b9f1880249282d4a9c8576d77b6b3f5a27d39436c85808073b05f52d0ca3a007`
- Transcript file `logs/p6-06/reachability-transcript.json` `sha256`: `36f79676cc57a42c4e701cd2ce758906d69e2e799afa2755cffa92267f5ded07`
- Raw run output: `logs/p6-06/reachability.out` (exit 0, harness `logs/p6-06/reachability.mjs`)

## 2. Authoritative matrix

Status vocabulary: **PASS** verified observed, **FAIL** observed deviation, **BLOCKED** prerequisite missing so the case was not executed, **NOT RUN** deliberately not executed.

| # | Case | Expected | Status | Reason / evidence |
|---|---|---|---|---|
| 0 | Reachability precheck | Origin reachable from runtime | **FAIL (environment), BLOCKED (QA)** | DNS ok → `100.73.243.107`; TCP `:8448` `EHOSTUNREACH`. Hash `b9f1880…` |
| 1 | Anonymous `GET /api/v1/session` | 401 | **BLOCKED** | No HTTP response; connection never established |
| 2 | Anonymous `GET /api/v1/projects` | 401 | **BLOCKED** | Same |
| 3 | Anonymous `GET /api/v1/tasks` | 401 | **BLOCKED** | Same |
| 4 | Authenticated `GET /api/v1/session` | 200 + live PostgreSQL provenance | **BLOCKED** | Origin unreachable **and** no operator-issued activation code supplied |
| 5 | Authenticated `GET /api/v1/projects` | 200, real rows, pagination | **BLOCKED** | Same |
| 6 | Authenticated `GET /api/v1/tasks` | 200, real rows, pagination | **BLOCKED** | Same |
| 7 | Cross-workspace access | 404, no existence leakage | **BLOCKED** | Origin unreachable **and** no second workspace identity available |
| 8 | Expired / invalid session | 401 | **BLOCKED** | Origin unreachable; no invalid/expired token material to test with |
| 9 | Invalid parameters, unsupported methods | Fixed error envelope, no stack leakage | **BLOCKED** | No HTTP exchange possible |
| 10 | Security headers, cookie flags, log hygiene | Compliant, no token/cookie leakage | **BLOCKED** | No response headers or service logs obtainable from this runtime |
| 11 | Endpoint tailnet-only, not public | Reachable on tailnet only | **BLOCKED** | Partial indirect evidence only: origin name is MagicDNS resolving to 100.64/10; no route from here, and no public-IP probe possible. Not a confirmation |
| 12 | POST/PUT/PATCH/DELETE rejected | 405 / fixed envelope | **BLOCKED** | Not attempted by policy; origin unreachable anyway |

Authentication prerequisites:

| Item | Available? | Status |
|---|---|---|
| Operator-issued single-use activation code | **No** (not supplied; none present in env) | **BLOCKED** |
| Second workspace identity (for case 7) | **No** | **BLOCKED** |
| Notion credential for report update (`NOTION_TOKEN`) | **No** — key exists in `.env` with empty value; no `.secrets/mcp` Notion token; no Notion MCP tool exposed in this runtime | **BLOCKED** |

## 3. What was and was not done

- Executed: DNS lookup, TCP connects (5 ports), one TLS handshake attempt, one anonymous HTTPS GET to `/api/v1/session` (never reached the server), egress control probes.
- Not executed: all 12 behavioral cases; any authenticated request; any write method; any login/emission; any systemd, firewall, Tailscale or SQL command.
- No credentials created, guessed or persisted. No session invented.
- No commit created. The only new files are QA evidence under `logs/p6-06/`.

## 4. Remaining blockers

1. **Network path to the origin from the QA runtime.** `:8448` returns `EHOSTUNREACH` while `:20128` on the same IP is reachable; the runtime has no Tailscale client. The pass must run from a host joined to the tailnet (or with a proxy carve-out for `:8448`), not from this container.
2. **Operator-issued activation code** for cases 4–6 and 8–10 (single-use, supplied out of band; must never be committed).
3. **Second workspace identity** for the cross-workspace 404 case.
4. **Notion access** to publish this matrix into the P6-06 report.

## 5. Re-run procedure (once access is fixed)

From a tailnet-joined host, with no product changes:

```bash
# precheck
getent hosts ai-server-01.tail80d9f4.ts.net
curl -sS -o /dev/null -w '%{http_code}\n' https://ai-server-01.tail80d9f4.ts.net:8448/api/v1/session
# expect 401
```

Then execute cases 1–12 in order: anonymous 401s, authenticated 200s with PostgreSQL provenance, cross-workspace 404, invalid/expired 401, malformed params, headers/cookies, log scan for `Bearer`/`session=`/token material, and 405 on write methods. Record status, `x-request-id`, timestamp and body hash per case.

## 6. Harness v2 — hardened evidence contract (2026-12-05)

The case runner was rebuilt as `logs/p6-06/qa-cases.mjs`. Every case record, unconditionally, carries:

| Field | Type | Semantics |
|---|---|---|
| `status` | integer \| null | HTTP status code; `null` when no response was received |
| `x_request_id` | string \| null | `x-request-id` response header; `null` when no response was received |
| `body_sha256` | hex string \| null | sha256 over the raw response body bytes (full body, never truncated before hashing) |
| `verdict` | enum | `PASS` / `FAIL` / `BLOCKED` / `NOT RUN` |
| `reason` | string | why the verdict was reached (transport error text or expectation mismatch) |
| `method`, `path`, `auth`, `elapsed_ms`, `at` | — | request shape and timing |

Guardrails built into the harness (enforced in code, not just documented):

- Auth material only from operator-set env (`P6_SESSION`, `P6_SESSION_B`, `P6_EXPIRED_SESSION`, `P6_COOKIE`). Values are never printed or written to the transcript — only `auth_present: true/false`.
- No login or session-issuance call exists in the harness.
- Write methods are **not sent** unless `P6_ALLOW_WRITE_PROBES=1`; case 12 emits `NOT RUN` by default.
- Response bodies are never stored verbatim: `body_sha256` + a 512-byte preview with `Bearer`/`token`/`set-cookie`/long-opaque-string redaction.
- Case 7 and 9 additionally flag `body_leak_suspected` on stack-path patterns; case 10 checks HSTS, `x-content-type-options`, `x-request-id` and `HttpOnly`/`Secure`/`SameSite` cookie flags.

### 6.1 Emitter self-test (proves the contract without touching the origin)

`node logs/p6-06/qa-cases.mjs --self-test` runs the real request path against a loopback stub returning `401` with `x-request-id: self-test-req-1` and a body containing a bearer token.

- Result: **PASS** — `status_401`, `x_request_id`, `body_hash_present_and_32_bytes_hex`, `body_hash_matches_bytes`, `bearer_redacted`, `second_case_fields`, `distinct_body_hashes` all true.
- Artifact: `logs/p6-06/harness-selftest.json` `sha256 f59afac85591396078025f33b2eb4304cf27581c120f14dc54b400178a742f43`.

### 6.2 Re-run against the deployed origin (2026-12-05T00:01:38Z)

Attempted from this same Debian container (still no `tailscale` binary / socket, no tailnet route):

| Step | Result |
|---|---|
| DNS `ai-server-01.tail80d9f4.ts.net` | resolved `100.73.243.107` |
| TCP `:8448` | `EHOSTUNREACH` (`errno -113`), 92 ms |
| Every executed case | `status: null`, `x_request_id: null`, `body_sha256: null`, verdict `BLOCKED`, reason `no HTTP response: EHOSTUNREACH` |

Summary: **11 BLOCKED, 1 NOT RUN** (case 12, write-probe policy). Case 11 stays `BLOCKED`: no response from this vantage point does not prove tailnet-only exposure.

- Transcript: `logs/p6-06/qa-cases.json`, canonical `transcript_sha256 484195c73837918d1f0ab1c61771eee0104fb335991a1af63158410dec5ea1d9`, file `sha256 301d69f02c3198a02213c66bd72fd4d98af7a0f870ae4fd5089d40a2f76f5fba`.
- Raw console: `logs/p6-06/qa-cases.out` (exit 0).

The matrix in §2 is unchanged in substance: hardening the harness did not make the origin reachable, and no authenticated case can run without an operator-issued code and a second workspace identity.

### 6.3 Notion publish status

**NOT UPDATED / BLOCKED.** `.mcp.json` declares a `notion` HTTP MCP server (`https://mcp.notion.com/mcp`, OAuth callback port 3119), but no Notion tool is exposed to this runtime, `NOTION_TOKEN` is absent or empty in `.env` (non-empty keys are only `GITHUB_REDIRECT_URI`, `JIRA_BASE_URL`, `SLACK_APP_ID`, `SLACK_TEAM_ID`, `SENTRY_URL`), and there is no `.secrets/` Notion token. This report is the authoritative, paste-ready source for that page.
