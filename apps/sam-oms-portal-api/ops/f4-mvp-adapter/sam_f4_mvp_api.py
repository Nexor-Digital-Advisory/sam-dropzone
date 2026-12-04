#!/usr/bin/python3 -I
"""F4 MVP host adapter (CANDIDATE, not executed). ROOT ONLY, one-shot.
Usage (fixed by the root launcher policy):  sam-f4-mvp-api cc|codex|merge   < {"operation": ..., "params": {...}}
Runs the root-owned worker in an ephemeral, read-only, capability-free container on sam-private. The only secrets that
reach the container (via STDIN, never argv/env/files) are the role's own DB password and, for merge dispatch/reconcile
only, a freshly minted GitHub App installation token. The App private key never leaves the host. Output: one JSON line
with safe classes only (no exception text, raw stderr, SQL or credentials). Never retries.
"""
import datetime as _dt
import hashlib
import json
import os
import stat
import subprocess
import sys
import time
import urllib.parse
import uuid

DOCKER = "/usr/bin/docker"
IMAGE = "sha256:525c57cac99fe73c558a4df8f0bf44e45af2f834a3ab4cbdf23c7464961c02e7"
WORKER = "/usr/local/libexec/sam-f4-mvp-worker.py"
DISPATCHER = "/usr/local/libexec/sam-f4-mvp-merge-dispatcher.py"
DISPATCHER_SHA256 = "b09fa3125b6d0b151c1b46324d41349a2b54a801b8040ac37cee39ac3354972e"
TOKEN_TOOL = "/usr/local/libexec/sam-github-app-token.py"
ROLES = {"cc": ("PG_CONNSTRING_CLAUDE_CODE", "sam_login_claude_code"),
         "codex": ("PG_CONNSTRING_CODEX", "sam_login_codex"),
         "merge": ("PG_CONNSTRING_MERGE_BOT", "sam_login_merge_bot")}
ROLE_OPS = {
    "cc": {"register_attempt", "attach_evidence", "record_tool_call", "record_native_usage", "request_handoff", "get_task_status", "hash_manifest",
           "job_claim_start", "job_checkpoint"},
    "codex": {"get_task_status", "record_review_result", "attach_evidence", "record_tool_call", "hash_manifest"},
    "merge": {"verify_merge_authorization", "get_merge_dispatch_state", "dispatch", "reconcile", "hash_manifest"},
}
READ_ONLY = {"get_task_status", "get_merge_dispatch_state", "hash_manifest"}
APP_ENV = ("MERGE_BOT_APP_ID", "MERGE_BOT_PRIVATE_KEY", "MERGE_BOT_INSTALLATION_ID")
CHILD_ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"}
DEADLINE_S = 120


class Fail(Exception):
    """Fixed safe error class only."""


def _no_dupes(pairs):
    d = {}
    for k, v in pairs:
        if k in d:
            raise Fail("duplicate_key")
        d[k] = v
    return d


def _bad_constant(_):
    raise Fail("non_finite_number")


def parse_request(raw, role):
    if len(raw) > 65536:
        raise Fail("request_too_large")
    try:
        req = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_dupes, parse_constant=_bad_constant)
    except (UnicodeDecodeError, ValueError):
        raise Fail("malformed_json")
    if not isinstance(req, dict) or set(req) != {"operation", "params"} or not isinstance(req["params"], dict):
        raise Fail("request_shape")
    if req["operation"] not in ROLE_OPS[role]:
        raise Fail("operation_not_allowed")
    return req


ALLOWED_DB_HOSTS = ("sam-postgres", "172.18.0.2")


def _endpoint_ok(parts):
    """Allowed endpoint only: sam-postgres or 172.18.0.2, port 5432 (or default), /sam_operational, no fragment,
    query keys limited to 'options' (legacy options are DISCARDED; the worker sets its own fixed session options)."""
    try:
        port = parts.port
        query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True) if parts.query else []
    except ValueError:
        return False
    return ((parts.hostname or "") in ALLOWED_DB_HOSTS and port in (None, 5432) and parts.path == "/sam_operational"
            and not parts.fragment and all(k == "options" for k, _ in query))


def db_password(role):
    """Own credential only, returned in memory. (1) A valid URI for the exact own user: percent-decoded password.
    (2) Legacy compatibility for already-configured secrets whose raw userinfo contains '/': exact prefix
    postgres[ql]://<own user>:, password = raw text before the LAST '@' (NOT unquoted; SAM proved it matches the
    stored SCRAM verifier), endpoint parsed separately and held to the same host/port/database/query rules.
    No other user, host or database is ever accepted; nothing here is printed."""
    var, user = ROLES[role]
    raw = os.environ.get(var, "").strip()
    password = ""
    if raw and len(raw) <= 4096 and "\x00" not in raw:
        try:
            u = urllib.parse.urlsplit(raw)
            if (u.scheme in ("postgresql", "postgres") and u.password and "@" in u.netloc
                    and urllib.parse.unquote(u.username or "") == user and _endpoint_ok(u)):
                password = urllib.parse.unquote(u.password)
        except ValueError:
            password = ""
        if not password:
            for prefix in ("postgresql://" + user + ":", "postgres://" + user + ":"):
                if raw.startswith(prefix):
                    rest = raw[len(prefix):]
                    at = rest.rfind("@")
                    if at > 0:
                        try:
                            endpoint = urllib.parse.urlsplit("//" + rest[at + 1:])
                            if endpoint.username is None and endpoint.password is None and _endpoint_ok(endpoint):
                                password = rest[:at]
                        except ValueError:
                            password = ""
                    break
    if not password or "\x00" in password or len(password) > 1024:
        raise Fail("db_credential_unavailable")
    return password


def read_root_file(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise Fail("untrusted_file")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022 or st.st_size > 1_000_000:
            raise Fail("untrusted_file")
        data = os.read(fd, st.st_size + 1)
    finally:
        os.close(fd)
    if len(data) != st.st_size:
        raise Fail("untrusted_file")
    return data


def mint_installation_token():
    """Existing root tool; exact App env only; stdout captured, stderr discarded; token validated, never logged."""
    read_root_file(TOKEN_TOOL)
    env = dict(CHILD_ENV)
    for name in APP_ENV:
        if not os.environ.get(name):
            raise Fail("github_app_env_missing")
        env[name] = os.environ[name]
    try:
        p = subprocess.run(["/usr/bin/python3", "-I", TOKEN_TOOL], env=env, stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False, cwd="/")
    except (OSError, subprocess.TimeoutExpired):
        raise Fail("token_mint_failed")
    out = p.stdout.decode("ascii", "replace").strip()
    if (p.returncode != 0 or not out.startswith("ghs_") or not 8 <= len(out) <= 4096
            or not all(c.isascii() and (c.isalnum() or c in "-._~+/=") for c in out)):
        raise Fail("token_mint_failed")
    return out


def _cleanup(name):
    """Kill/remove ONLY our container, after confirming exact name, image and label."""
    try:
        p = subprocess.run([DOCKER, "inspect", "--format",
                            '{{.Name}}|{{.Image}}|{{index .Config.Labels "sam.purpose"}}', name],
                           env=CHILD_ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           timeout=10, check=False)
        if p.returncode == 0 and p.stdout.decode().strip() == "/" + name + "|" + IMAGE + "|f4-mvp-api":
            subprocess.run([DOCKER, "rm", "-f", name], env=CHILD_ENV, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
            return True
    except (OSError, subprocess.TimeoutExpired):
        pass
    return False


def run_worker(role, child_stdin, with_dispatcher):
    worker = read_root_file(WORKER).decode("utf-8")
    argv_tail = [role]
    if with_dispatcher:
        src = read_root_file(DISPATCHER)
        if hashlib.sha256(src).hexdigest() != DISPATCHER_SHA256:
            raise Fail("dispatcher_hash_mismatch")
        argv_tail.append(src.decode("utf-8"))
    name = "sam-f4-mvp-api-" + str(uuid.uuid4())
    # Only the trusted merge dispatch/reconcile worker gets the existing external-capable network (GitHub API) and a
    # single read-only public CA bundle so default TLS verification works; every worker keeps sam-private (internal)
    # for the database. Fixed names/paths, never caller-supplied.
    merge_client_args = ["--network", "name=sam-egress,gw-priority=1",
                         "--mount", "type=bind,src=/etc/ssl/certs/ca-certificates.crt,dst=/tmp/sam-github-ca.pem,readonly",
                         "--env", "SSL_CERT_FILE=/tmp/sam-github-ca.pem"] if role == "merge" and with_dispatcher else []
    argv = [DOCKER, "run", "--rm", "-i", "--name", name, "--label", "sam.purpose=f4-mvp-api", "--read-only",
            "--user", "999:999", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--network", "sam-private",
            ] + merge_client_args + [
            "--memory", "256m", "--cpus", "1", "--pids-limit", "64", "--entrypoint", "python3", IMAGE,
            "-I", "-B", "-c", worker] + argv_tail
    try:
        proc = subprocess.Popen(argv, env=CHILD_ENV, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, cwd="/", start_new_session=True)
    except OSError:
        raise Fail("docker_unavailable")                              # nothing was started
    try:
        out, _ = proc.communicate(child_stdin, timeout=DEADLINE_S)
        return proc.returncode, out, False, None
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        return None, b"", True, _cleanup(name)


def parse_worker_output(out):
    lines = out.decode("utf-8", "strict").split("\n")
    if len(lines) != 2 or lines[1] != "":
        raise Fail("malformed_worker_output")
    obj = json.loads(lines[0], object_pairs_hook=_no_dupes, parse_constant=_bad_constant)
    if not isinstance(obj, dict) or not isinstance(obj.get("ok"), bool):
        raise Fail("malformed_worker_output")
    return obj


def main():
    started = time.time()
    report = {"ok": False, "role": None, "operation": None, "uncertain": False}
    mutation = False
    try:
        if os.geteuid() != 0:
            raise Fail("root_required")
        if len(sys.argv) != 2 or sys.argv[1] not in ROLES:
            raise Fail("invalid_role")
        role = report["role"] = sys.argv[1]
        raw = sys.stdin.buffer.read(65537)
        report["request_sha256"] = hashlib.sha256(raw).hexdigest()
        req = parse_request(raw, role)
        op = report["operation"] = req["operation"]
        mutation = op not in READ_ONLY
        child = {"password": db_password(role), "operation": op, "params": req["params"]}
        needs_token = op in ("dispatch", "reconcile")
        if needs_token:
            child["github_token"] = mint_installation_token()
        payload = json.dumps(child, ensure_ascii=True, allow_nan=False).encode("ascii")
        child = None
        try:
            rc, out, timed_out, cleaned = run_worker(role, payload, needs_token)
        finally:
            payload = None
        if timed_out:
            report.update(error_class="timeout", container_removed=cleaned,
                          outcome="outcome_unknown" if mutation else "failed", uncertain=mutation)
        else:
            try:
                res = parse_worker_output(out)
            except (Fail, ValueError, UnicodeDecodeError):
                res = None
            if res is None:
                report.update(error_class="malformed_worker_output", outcome="outcome_unknown" if mutation else "failed",
                              uncertain=mutation)
            elif res["ok"] and rc == 0:
                report.update(ok=True, outcome="succeeded", result=res.get("result"))
            else:
                state = res.get("sqlstate")
                certain = bool(state) or res.get("rejected_before_call") is True or not mutation
                report.update(error_class=str(res.get("error_class", "worker_failed"))[:64], sqlstate=state,
                              outcome="failed" if certain else "outcome_unknown", uncertain=not certain)
    except Fail as exc:                                                # always raised before any container started
        report.update(error_class=str(exc), outcome="rejected", uncertain=False)
    except Exception:                                                  # noqa: BLE001  never echo exception text
        report.update(error_class="internal_error", outcome="outcome_unknown" if mutation else "failed", uncertain=mutation)
    finished = time.time()
    report.update(started_at=_dt.datetime.fromtimestamp(started, _dt.timezone.utc).isoformat(),
                  finished_at=_dt.datetime.fromtimestamp(finished, _dt.timezone.utc).isoformat(),
                  duration_ms=int((finished - started) * 1000))
    sys.stdout.write(json.dumps(report, default=str, sort_keys=True) + "\n")
    return 0 if report["ok"] else (3 if report.get("uncertain") else 1)


if __name__ == "__main__":
    sys.exit(main())
