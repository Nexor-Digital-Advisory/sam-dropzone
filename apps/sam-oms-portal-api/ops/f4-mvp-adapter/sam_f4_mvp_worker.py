"""F4 MVP worker (CANDIDATE, not executed). Runs ONLY inside the ephemeral sam-private container started by
f4_mvp_api.py:  python3 -I -B -c <this source> <role> [<frozen merge_dispatcher source>]
stdin: one JSON object {"password", "operation", "params"[, "github_token"]}. stdout: one JSON line. Never prints
credentials, exception text or SQL. Static parameterized operation map; signatures from baseline_schema.sql and
inputs/migration_008.sql. No human-approval/admin API, no direct table access, no arbitrary SQL.
"""
import hashlib
import json
import re
import sys
import types
import urllib.error
import urllib.request

DISPATCHER_SHA256 = "b09fa3125b6d0b151c1b46324d41349a2b54a801b8040ac37cee39ac3354972e"
USERS = {"cc": "sam_login_claude_code", "codex": "sam_login_codex", "merge": "sam_login_merge_bot"}
REPO = "rodolfozamarripatirado/sam-test-pipeline"
API = "https://api.github.com"
REQ = object()
UUID_RE = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
KEY_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:~-]{15,127}\Z")
HEX64_RE = re.compile(r"\A[0-9a-f]{64}\Z")
INSTANCE_RE = re.compile(r"\A[A-Za-z0-9._:-]{16,200}\Z")
TS_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})\Z")

# op -> (SQL, [(param, kind, default)], returns_rows). Positional order and casts follow the exact signatures.
OPS = {
    "register_attempt": ("SELECT attempt_id, attempt_number, status, replayed FROM oms.register_attempt(%s::text, %s::uuid, "
                         "%s::uuid, %s::text, %s::text, %s::text, %s::text, %s::timestamptz, %s::uuid)",
                         [("idempotency_key", "key", REQ), ("assignment_id", "uuid", REQ), ("attempt_id", "uuid", None),
                          ("status", "text", "running"), ("summary", "text", ""), ("error_class", "text", None),
                          ("error_summary", "text", None), ("deadline_at", "ts", None), ("retry_of_attempt_id", "uuid", None)], True),
    "attach_evidence": ("SELECT oms.attach_evidence(%s::text, %s::uuid, %s::text, %s::text, %s::text, %s::text, %s::text, "
                        "%s::text, %s::text, %s::uuid)",
                        [("idempotency_key", "key", REQ), ("attempt_id", "uuid", REQ), ("evidence_type", "text", REQ),
                         ("content_hash", "text", REQ), ("external_system", "text", None), ("external_id", "text", None),
                         ("url", "text", None), ("title", "text", ""), ("classification", "text", "internal"),
                         ("supersedes_id", "uuid", None)], False),
    "record_tool_call": ("SELECT oms.record_tool_call(%s::text, %s::uuid, %s::text, %s::text, %s::timestamptz, %s::bigint, "
                         "%s::uuid, %s::text, %s::text, %s::jsonb, %s::text, %s::text)",
                         [("idempotency_key", "key", REQ), ("attempt_id", "uuid", REQ), ("tool_code", "text", REQ),
                          ("result_status", "text", REQ), ("started_at", "ts", REQ), ("duration_ms", "int", REQ),
                          ("tool_definition_id", "uuid", None), ("tool_version", "text", None), ("policy_ref", "text", None),
                          ("args_redacted", "jobj", {}), ("target", "text", None), ("result_summary", "text", "")], False),
    # Native subscription telemetry: never interpret the CLI's API-equivalent
    # estimate as a cash charge. Existing API derives identity and own-attempt
    # scope; NULL cost with unknown basis is deliberate. No schema/grant change.
    "record_native_usage": ("SELECT oms.record_model_usage(%s::text, %s::uuid, 'unknown'::text, "
                            "'native_claude_ai_subscription'::text, NULL::uuid, NULL::uuid, %s::text, %s::text, "
                            "NULL::uuid, NULL::uuid, NULL::text, %s::bigint, %s::bigint, %s::bigint, "
                            "NULL::numeric, 'USD'::char(3), %s::bigint, 0, %s::jsonb, NULL::uuid)",
                            [("idempotency_key", "key", REQ), ("attempt_id", "uuid", REQ),
                             ("reported_model_id", "text", None), ("reported_provider", "text", None),
                             ("input_tokens", "int", None), ("output_tokens", "int", None),
                             ("cached_tokens", "int", None), ("latency_ms", "int", None),
                             ("metadata", "jobj", {})], False),
    "request_handoff": ("SELECT oms.request_handoff(%s::text, %s::uuid, %s::text, %s::text, %s::jsonb, %s::jsonb, %s::text, %s::uuid)",
                        [("idempotency_key", "key", REQ), ("attempt_id", "uuid", REQ), ("handoff_kind", "text", REQ),
                         ("summary", "text", REQ), ("blockers", "jarr", []), ("decision_refs", "jarr", []),
                         ("evidence_ref", "text", None), ("suggested_to_principal_id", "uuid", None)], False),
    "get_task_status": ("SELECT oms.get_task_status(%s::uuid)", [("work_item_id", "uuid", REQ)], False),
    "record_review_result": ("SELECT oms.record_review_result(%s::text, %s::uuid, %s::uuid, %s::text, %s::jsonb, %s::text, "
                             "%s::jsonb, %s::text)",
                             [("idempotency_key", "key", REQ), ("review_assignment_id", "uuid", REQ), ("attempt_id", "uuid", REQ),
                              ("reviewed_subject_hash", "text", REQ), ("criterion_results", "jarr", REQ),
                              ("recommendation", "text", REQ), ("findings", "jarr", []), ("summary", "text", "")], False),
    "verify_merge_authorization": ("SELECT authorized, authorization_id, repo, pr_number, base_branch, expected_head_sha, "
                                   "replayed, manifest_hash, approval_request_id, approval_decision_id "
                                   "FROM oms.verify_merge_authorization(%s::text, %s::uuid, %s::uuid, %s::jsonb, %s::integer)",
                                   [("idempotency_key", "key", REQ), ("work_item_id", "uuid", REQ), ("attempt_id", "uuid", REQ),
                                    ("manifest", "jobj", REQ), ("ttl_seconds", "int", 900)], True),
    "get_merge_dispatch_state": ("SELECT oms.get_merge_dispatch_state(%s::uuid)", [("authorization_id", "uuid", REQ)], False),
    # READ ONLY: exactly the 008 expression encode(sha256(convert_to(p_manifest::text,'UTF8')),'hex'); built-ins only.
    "hash_manifest": ("SELECT encode(sha256(convert_to(%s::jsonb::text, 'UTF8')), 'hex')", [("manifest", "jobj", REQ)], False),
    # OMS-009 lease runner calls (CC only): signatures exactly as the deployed 009_controller_runner.sql.
    "job_claim_start": ("SELECT oms.job_claim_start(%s::text, %s::uuid, %s::bigint, %s::text, %s::text)",
                        [("idempotency_key", "key", REQ), ("lease_id", "uuid", REQ), ("fence", "int", REQ),
                         ("start_token", "hex64", REQ), ("host_instance_id", "instance", REQ)], False),
    "job_checkpoint": ("SELECT oms.job_checkpoint(%s::text, %s::uuid, %s::bigint, %s::integer, %s::uuid, %s::text, %s::text, "
                       "%s::text, %s::uuid[], %s::text)",
                       [("idempotency_key", "key", REQ), ("lease_id", "uuid", REQ), ("fence", "int", REQ),
                        ("generation", "int", REQ), ("attempt_id", "uuid", REQ), ("phase", "text", REQ),
                        ("last_safe_step", "text", REQ), ("native_session_ref", "text", None),
                        ("evidence_ids", "uuidarr", REQ), ("summary", "text", "")], False),
    "dispatch": (None, [("authorization_id", "uuid", REQ), ("key_prefix", "key", REQ)], False),
    "reconcile": (None, [("authorization_id", "uuid", REQ), ("idempotency_key", "key", REQ)], False),
}
ROLE_OPS = {
    "cc": {"register_attempt", "attach_evidence", "record_tool_call", "record_native_usage", "request_handoff", "get_task_status", "hash_manifest",
           "job_claim_start", "job_checkpoint"},
    "codex": {"get_task_status", "record_review_result", "attach_evidence", "record_tool_call", "hash_manifest"},
    "merge": {"verify_merge_authorization", "get_merge_dispatch_state", "dispatch", "reconcile", "hash_manifest"},
}


class Reject(Exception):
    pass


def _value(kind, v, nullable):
    if v is None:
        if nullable:                                      # only parameters whose SQL default is NULL
            return None
        raise Reject("null_not_allowed")
    if kind == "key":
        ok = isinstance(v, str) and KEY_RE.match(v)
    elif kind == "uuid":
        ok = isinstance(v, str) and UUID_RE.match(v)
    elif kind == "text":
        ok = isinstance(v, str) and "\x00" not in v and len(v) <= 8000
    elif kind == "int":
        ok = type(v) is int and -2**63 <= v < 2**63
    elif kind == "ts":
        ok = isinstance(v, str) and TS_RE.match(v)
    elif kind == "hex64":
        ok = isinstance(v, str) and HEX64_RE.match(v)
    elif kind == "instance":
        ok = isinstance(v, str) and INSTANCE_RE.match(v)
    elif kind == "uuidarr":
        ok = (isinstance(v, list) and len(v) <= 50 and len(set(v)) == len(v)
              and all(isinstance(x, str) and UUID_RE.match(x) for x in v))
    elif kind == "jarr":
        ok = isinstance(v, list)
    elif kind == "jobj":
        ok = isinstance(v, dict)
    else:
        ok = False
    if not ok:
        raise Reject("invalid_" + kind)
    return v


def validate(role, op, params):
    if op not in ROLE_OPS[role] or not isinstance(params, dict):
        raise Reject("operation_not_allowed")
    spec = OPS[op][1]
    names = [n for n, _, _ in spec]
    if not set(params) <= set(names) or any(d is REQ and n not in params for n, _, d in spec):
        raise Reject("unexpected_or_missing_params")
    return [_value(k, params[n] if n in params else d, d is None) for n, k, d in spec]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None                                       # 3xx surfaces as HTTPError; never followed


class GitHubClient:
    """stdlib client for ONE fixed repository; default TLS verification; token only in the Authorization header."""

    def __init__(self, token):
        self._token = token
        self._open = urllib.request.build_opener(_NoRedirect()).open

    def _call(self, method, path, body=None):
        req = urllib.request.Request(API + path, method=method,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"Accept": "application/vnd.github+json", "User-Agent": "sam-f4-mvp",
                                              "X-GitHub-Api-Version": "2022-11-28",
                                              "Authorization": "Bearer " + self._token,
                                              **({"Content-Type": "application/json"} if body is not None else {})})
        with self._open(req, timeout=30) as resp:
            data = json.loads(resp.read(1_000_000).decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("invalid_body")
        return data

    def _check(self, repo, pr):
        if repo.lower() != REPO or type(pr) is not int or pr < 1:
            raise ValueError("repository_not_allowed")

    def get_pull(self, repo, pr):
        self._check(repo, pr)
        d = self._call("GET", "/repos/" + REPO + "/pulls/" + str(pr))
        return {"state": d.get("state"), "merged": d.get("merged"), "base_branch": (d.get("base") or {}).get("ref"),
                "head_sha": (d.get("head") or {}).get("sha"), "merge_commit_sha": d.get("merge_commit_sha")}

    def merge_pull(self, repo, pr, expected_head_sha):
        self._check(repo, pr)
        try:
            d = self._call("PUT", "/repos/" + REPO + "/pulls/" + str(pr) + "/merge",
                           {"sha": expected_head_sha, "merge_method": "squash"})
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500:
                return {"merged": False, "http_status": exc.code}      # definitive refusal
            raise                                                      # 3xx/5xx: ambiguous for the frozen library
        return {"merged": d.get("merged"), "merge_commit_sha": d.get("sha")}


def _dispatcher(source):
    if source is None or hashlib.sha256(source.encode("utf-8")).hexdigest() != DISPATCHER_SHA256:
        raise Reject("dispatcher_hash_mismatch")
    mod = types.ModuleType("merge_dispatcher")
    exec(compile(source, "merge_dispatcher", "exec"), mod.__dict__)      # frozen, hash-pinned source only
    return mod


def run(role, dispatcher_source, request):
    import psycopg
    from psycopg.types.json import Jsonb
    if not isinstance(request, dict) or not isinstance(request.get("password"), str) or not request["password"]:
        raise Reject("invalid_request")
    op, params = request.get("operation"), request.get("params")
    needs_token = op in ("dispatch", "reconcile")
    allowed = {"password", "operation", "params"} | ({"github_token"} if needs_token else set())
    if set(request) != allowed or (needs_token and not isinstance(request["github_token"], str)):
        raise Reject("invalid_request")
    args = validate(role, op, params)
    sql, spec, rows = OPS[op]
    args = [Jsonb(a) if k in ("jarr", "jobj") and a is not None else a for a, (_, k, _) in zip(args, spec)]
    user = USERS[role]
    with psycopg.connect(host="sam-postgres", port=5432, dbname="sam_operational", user=user,
                         password=request["password"], connect_timeout=5, autocommit=True,
                         application_name="sam-f4-mvp-" + role,
                         options="-c statement_timeout=30s -c lock_timeout=3s -c idle_in_transaction_session_timeout=30s") as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT session_user::text, current_user::text")
            if cur.fetchone() != (user, user):
                raise Reject("identity_mismatch")
        if needs_token:
            md, gh = _dispatcher(dispatcher_source), GitHubClient(request["github_token"])
            if op == "dispatch":
                return md.dispatch(conn, gh, {"authorization_id": args[0]}, args[1])
            return md.reconcile(conn, gh, args[0], args[1])
        with conn.cursor() as cur:
            cur.execute(sql, args)
            if rows:
                names = [d.name for d in cur.description]
                return [dict(zip(names, r)) for r in cur.fetchall()]
            return cur.fetchone()[0]


def main():
    out = {"ok": False}
    try:
        role = sys.argv[1] if len(sys.argv) in (2, 3) else None
        if role not in USERS:
            raise Reject("invalid_role")
        raw = sys.stdin.buffer.read(65537)
        if len(raw) > 65536:
            raise Reject("request_too_large")
        request = json.loads(raw.decode("utf-8"), parse_constant=lambda _: (_ for _ in ()).throw(Reject("non_finite")))
        out = {"ok": True, "result": run(role, sys.argv[2] if len(sys.argv) == 3 else None, request)}
    except Reject as exc:                                             # every Reject precedes the operation call
        out = {"ok": False, "error_class": str(exc), "rejected_before_call": True}
    except Exception as exc:                                          # noqa: BLE001  never echo exception text
        state = getattr(exc, "sqlstate", None)
        out = {"ok": False, "error_class": type(exc).__name__[:64],
               "sqlstate": state if isinstance(state, str) and re.fullmatch(r"[0-9A-Z]{5}", state) else None}
    sys.stdout.write(json.dumps(out, default=str, sort_keys=True) + "\n")
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
