#!/usr/bin/python3 -I
"""F4-INF-06A  SAM OMS-008 controller client.  PREPARED, NOT EXECUTED, UNREVIEWED, NOT INSTALLED.

ROOT-ONLY, ONE-SHOT, MANUAL. Reads exactly one JSON request on stdin, runs exactly one fixed psql session
(docker exec sam-postgres /usr/bin/psql over TCP as sam_login_orchestrator) and prints one JSON report.
No loop, queue, daemon, model, gh or external network. Allowed operations: probe, create_pipeline_task,
assign_reviewer (signatures exactly as inputs/migration_008.sql), controller_assign_reviewer (signature exactly as the
deployed OMS-009 inputs/009_controller_control.sql; OMS-009 revoked the controller's direct oms.assign_reviewer),
controller_reserve_slot (operation_kind 'execute' only, scoped executor deployment) and controller_release_slot
(same source). No approval/merge/register_attempt/review/admin API.
The only secret is PGPASSWORD, received from the root secret launcher; it reaches docker through the
environment (`-e PGPASSWORD`, name only) and never appears in argv, output or errors.
Boundary: root/Docker maintenance access is accepted risk SAM-RISK-001; this is NOT hostile-OS isolation.
"""
import base64
import datetime as _dt
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import sys
import time

# ---- fixed boundaries (not overridable from the CLI) ------------------------------------------------------------
DOCKER = "/usr/bin/docker"
CONTAINER = "sam-postgres"
PSQL = "/usr/bin/psql"
DB_HOST = "sam-postgres"          # TCP to the container's network name (verified 172.18.0.2), never local trust
DB_PORT = "5432"
DB_USER = "sam_login_orchestrator"
DB_NAME = "sam_operational"
APP_NAME = "sam-oms-controller-client"
PGOPTIONS = ("-c statement_timeout=30s -c lock_timeout=3s -c idle_in_transaction_session_timeout=30s "
             "-c application_name=" + APP_NAME + " -c search_path=pg_catalog,pg_temp")
SCOPE_PATH = "/etc/sam/adr006/controller-scope.json"
CHILD_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
MAX_REQUEST = 65536
DEADLINE_S = 35.0
TERM_GRACE_S = 5.0
GUARD_SQLSTATE = "SAMCG"

UUID_RE = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
IDEM_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:~-]{15,127}\Z")            # oms_private.idempotency_begin
EXTREF_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:/#-]{0,99}\Z")            # create_pipeline_task
TS_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})\Z")
B64_RE = re.compile(r"\A[A-Za-z0-9+/]*={0,2}\Z")
PG16_VERSION_RE = re.compile(r"\A16[0-9]{4}\Z")                               # server_version_num, major 16 only
SQLSTATE_RE = re.compile(r"\Apsql:<stdin>:\d+: (?:ERROR|FATAL):  ([0-9A-Z]{5})\Z")
WORK_TYPES = ("epic", "feature", "story", "task", "incident", "research", "decision", "change")
PRIORITIES = ("critical", "high", "normal", "low")
COMPLEXITIES = ("unknown", "small", "medium", "large", "very_large")
METHODS = ("review", "automated", "demonstration", "measurement", "other")
RELEASE_OUTCOMES = ("not_started", "aborted_before_attempt", "completed", "paused", "cancelled", "failed")
SCOPE_KEYS = ("workspace_id", "project_id", "executor_deployment_id", "reviewer_deployment_id", "authority_ref")
INT4_MAX = 2147483647


class Reject(Exception):
    """Request, scope or environment rejected before any database contact. Carries a fixed safe class only."""
    def __init__(self, error_class):
        super().__init__(error_class)
        self.error_class = error_class


# ---- strict JSON -------------------------------------------------------------------------------------------------
def _no_dupes(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise Reject("duplicate_key")
        out[k] = v
    return out


def _no_constant(_):
    raise Reject("non_finite_number")


def _no_float(_):
    raise Reject("float_not_allowed")


def parse_json_object(raw, limit=MAX_REQUEST):
    if not isinstance(raw, (bytes, bytearray)) or len(raw) > limit:
        raise Reject("request_too_large" if isinstance(raw, (bytes, bytearray)) else "request_invalid")
    try:
        text = bytes(raw).decode("utf-8", errors="strict")
        obj = json.loads(text, object_pairs_hook=_no_dupes, parse_constant=_no_constant, parse_float=_no_float)
    except Reject:
        raise
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Reject("malformed_json")
    if not isinstance(obj, dict):
        raise Reject("request_not_object")
    return obj


# ---- field validators (aligned with inputs/migration_008.sql) ----------------------------------------------------
def _text(v, lo, hi, multiline=False):
    """check_text semantics: btrim length >= lo, length <= hi; no NUL/controls (tab/newline only when multiline)."""
    if not isinstance(v, str):
        raise Reject("invalid_text")
    try:
        v.encode("utf-8", errors="strict")                 # lone surrogates rejected
    except UnicodeEncodeError:
        raise Reject("invalid_text")
    allowed = "\t\n" if multiline else ""
    if any((ord(c) < 32 and c not in allowed) or ord(c) == 127 for c in v):
        raise Reject("control_character")
    if len(v.strip(" ")) < lo or len(v) > hi:
        raise Reject("text_length")
    return v


def _uuid(v):
    if not isinstance(v, str) or not UUID_RE.match(v):
        raise Reject("invalid_uuid")
    return v


def _idem(v):
    if not isinstance(v, str) or not IDEM_RE.match(v):
        raise Reject("invalid_idempotency_key")
    return v


def _pos_int(v, hi=INT4_MAX):
    if type(v) is not int or not 1 <= v <= hi:          # bool is rejected (type(True) is bool)
        raise Reject("invalid_integer")
    return v


def _ts(v):
    if v is None:
        return None
    if not isinstance(v, str) or not TS_RE.match(v):
        raise Reject("invalid_timestamp")
    try:
        parsed = _dt.datetime.fromisoformat(v[:-1] + "+00:00" if v.endswith("Z") else v)
    except ValueError:
        raise Reject("invalid_timestamp")
    if parsed.tzinfo is None:
        raise Reject("invalid_timestamp")
    return parsed.isoformat()


def _enum(v, allowed):
    if not isinstance(v, str) or v not in allowed:
        raise Reject("invalid_enum")
    return v


def _keys(obj, required, optional=()):
    keys = set(obj)
    if not set(required) <= keys or not keys <= set(required) | set(optional):
        raise Reject("unexpected_or_missing_keys")


def _criteria(v):
    if not isinstance(v, list) or not 1 <= len(v) <= 50:
        raise Reject("invalid_criteria")
    out, seen, required = [], set(), 0
    for item in v:
        if not isinstance(item, dict):
            raise Reject("invalid_criteria")
        _keys(item, ("ordinal", "criterion_text"), ("required", "verification_method"))
        ordinal = _pos_int(item["ordinal"], 99)
        if ordinal in seen:
            raise Reject("duplicate_ordinal")
        seen.add(ordinal)
        c = {"ordinal": ordinal, "criterion_text": _text(item["criterion_text"], 1, 2000, multiline=True)}
        if "required" in item:
            if type(item["required"]) is not bool:
                raise Reject("invalid_criteria")
            c["required"] = item["required"]
        if "verification_method" in item:
            c["verification_method"] = _enum(item["verification_method"], METHODS)
        required += 1 if c.get("required", True) else 0
        out.append(c)
    if required == 0:
        raise Reject("no_required_criterion")
    return out


def validate_request(obj, scope):
    """Return (operation, canonical args dict). Mutations require a validated scope and must match it exactly."""
    op = obj.get("operation")
    if op == "probe":
        _keys(obj, ("operation",))
        return op, {}
    if op not in ("create_pipeline_task", "assign_reviewer", "controller_assign_reviewer", "controller_reserve_slot",
                  "controller_release_slot"):
        raise Reject("operation_not_allowed")
    if scope is None:
        raise Reject("scope_unavailable")
    if op == "controller_reserve_slot":
        _keys(obj, ("operation", "idempotency_key", "work_item_id", "operation_kind", "deployment_id", "model_route_id",
                    "lease_seconds", "candidate_id"))
        if obj["operation_kind"] != "execute":
            raise Reject("operation_kind_not_allowed")
        a = {"idempotency_key": _idem(obj["idempotency_key"]), "work_item_id": _uuid(obj["work_item_id"]),
             "operation_kind": "execute", "deployment_id": _uuid(obj["deployment_id"]),
             "model_route_id": _uuid(obj["model_route_id"]), "lease_seconds": _pos_int(obj["lease_seconds"], 3600),
             "candidate_id": _uuid(obj["candidate_id"])}
        if a["lease_seconds"] < 60:
            raise Reject("invalid_integer")
        if a["deployment_id"] != scope["executor_deployment_id"]:
            raise Reject("scope_mismatch")
        return op, a
    if op == "controller_release_slot":
        _keys(obj, ("operation", "idempotency_key", "lease_id", "fence", "outcome"))
        a = {"idempotency_key": _idem(obj["idempotency_key"]), "lease_id": _uuid(obj["lease_id"]),
             "fence": _pos_int(obj["fence"], 2**63 - 1), "outcome": _enum(obj["outcome"], RELEASE_OUTCOMES)}
        return op, a
    if op == "create_pipeline_task":
        _keys(obj, ("operation", "idempotency_key", "workspace_id", "project_id", "external_ref", "title",
                    "executor_deployment_id", "authority_ref", "criteria"),
              ("task_class_id", "description", "work_type", "priority", "complexity", "due_at", "target_at"))
        if not isinstance(obj["external_ref"], str) or not EXTREF_RE.match(obj["external_ref"]):
            raise Reject("invalid_external_ref")
        a = {
            "idempotency_key": _idem(obj["idempotency_key"]),
            "workspace_id": _uuid(obj["workspace_id"]),
            "project_id": _uuid(obj["project_id"]),
            "external_ref": obj["external_ref"],
            "title": _text(obj["title"], 1, 300),
            "executor_deployment_id": _uuid(obj["executor_deployment_id"]),
            "authority_ref": _text(obj["authority_ref"], 1, 500),
            "criteria": _criteria(obj["criteria"]),
            "task_class_id": None if obj.get("task_class_id") is None else _uuid(obj["task_class_id"]),
            "description": _text(obj.get("description", ""), 0, 8000, multiline=True),
            "work_type": _enum(obj.get("work_type", "task"), WORK_TYPES),
            "priority": _enum(obj.get("priority", "normal"), PRIORITIES),
            "complexity": _enum(obj.get("complexity", "unknown"), COMPLEXITIES),
            "due_at": _ts(obj.get("due_at")),
            "target_at": _ts(obj.get("target_at")),
        }
        for key in ("workspace_id", "project_id", "executor_deployment_id", "authority_ref"):
            if a[key] != scope[key]:
                raise Reject("scope_mismatch")
        return op, a
    _keys(obj, ("operation", "idempotency_key", "work_item_id", "attempt_id", "reviewer_deployment_id", "criteria_version"),
          ("due_at",))
    a = {
        "idempotency_key": _idem(obj["idempotency_key"]),
        "work_item_id": _uuid(obj["work_item_id"]),
        "attempt_id": _uuid(obj["attempt_id"]),
        "reviewer_deployment_id": _uuid(obj["reviewer_deployment_id"]),
        "criteria_version": _pos_int(obj["criteria_version"]),
        "due_at": _ts(obj.get("due_at")),
    }
    if a["reviewer_deployment_id"] != scope["reviewer_deployment_id"]:
        raise Reject("scope_mismatch")
    return op, a


# ---- root-owned scope config ---------------------------------------------------------------------------------------
def _safe_dir(path, owner_uid):
    st = os.lstat(path)
    return stat.S_ISDIR(st.st_mode) and st.st_uid == owner_uid and not st.st_mode & 0o022


def load_scope(path=SCOPE_PATH, owner_uid=0, trusted_root="/"):
    """Read the controller scope. Any absence, symlink, ownership/mode drift or schema drift -> None (mutations denied)."""
    try:
        d = os.path.dirname(path)
        while True:
            if not _safe_dir(d, owner_uid):
                return None
            if d == trusted_root or d == os.path.dirname(d):
                break
            d = os.path.dirname(d)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != owner_uid or st.st_mode & 0o022 or st.st_size > 4096:
                return None
            raw = os.read(fd, 4097)
        finally:
            os.close(fd)
        obj = parse_json_object(raw, 4096)
        if set(obj) != set(SCOPE_KEYS):
            return None
        scope = {k: _uuid(obj[k]) for k in SCOPE_KEYS if k != "authority_ref"}
        scope["authority_ref"] = _text(obj["authority_ref"], 1, 500)
        return scope
    except (OSError, Reject):
        return None


# ---- SQL (fixed text; the only variable is a validated base64 literal) ---------------------------------------------
AUTH_GUARD = """DO $sam_guard$
BEGIN
  IF session_user::text <> 'sam_login_orchestrator' OR current_user::text <> 'sam_login_orchestrator'
     OR pg_catalog.current_database()::text <> 'sam_operational'
     OR pg_catalog.current_setting('statement_timeout') <> '30s'
     OR pg_catalog.current_setting('lock_timeout') <> '3s'
     OR pg_catalog.current_setting('idle_in_transaction_session_timeout') <> '30s'
     OR pg_catalog.current_setting('application_name') <> 'sam-oms-controller-client'
     OR (SELECT pg_catalog.array_agg(c.item ORDER BY c.item)
           FROM pg_catalog.pg_db_role_setting s JOIN pg_catalog.pg_roles r ON r.oid = s.setrole,
                pg_catalog.unnest(s.setconfig) AS c(item)
          WHERE r.rolname = session_user AND s.setdatabase = 0
            AND pg_catalog.split_part(c.item, '=', 1) IN ('statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout'))
        IS DISTINCT FROM ARRAY['idle_in_transaction_session_timeout=30s', 'lock_timeout=3s', 'statement_timeout=30s']::text[] THEN
    RAISE EXCEPTION USING ERRCODE = 'SAMCG', MESSAGE = 'controller session guard failed';
  END IF;
END
$sam_guard$;
"""

PROBE_SQL = """SELECT pg_catalog.json_build_object('session_user', session_user, 'current_user', current_user,
  'database', pg_catalog.current_database(), 'statement_timeout', pg_catalog.current_setting('statement_timeout'),
  'lock_timeout', pg_catalog.current_setting('lock_timeout'),
  'idle_in_transaction_session_timeout', pg_catalog.current_setting('idle_in_transaction_session_timeout'),
  'application_name', pg_catalog.current_setting('application_name'),
  'server_version_num', pg_catalog.current_setting('server_version_num'))::text;
"""

_DECODE = "WITH p AS (SELECT pg_catalog.convert_from(pg_catalog.decode('{b64}', 'base64'), 'UTF8')::pg_catalog.jsonb AS j)\n"

CREATE_SQL = _DECODE + """SELECT oms.create_pipeline_task(
  (p.j->>'idempotency_key')::pg_catalog.text, (p.j->>'workspace_id')::pg_catalog.uuid, (p.j->>'project_id')::pg_catalog.uuid,
  (p.j->>'external_ref')::pg_catalog.text, (p.j->>'title')::pg_catalog.text, (p.j->>'executor_deployment_id')::pg_catalog.uuid,
  (p.j->>'authority_ref')::pg_catalog.text, (p.j->'criteria')::pg_catalog.jsonb, (p.j->>'task_class_id')::pg_catalog.uuid,
  (p.j->>'description')::pg_catalog.text, (p.j->>'work_type')::pg_catalog.text, (p.j->>'priority')::pg_catalog.text,
  (p.j->>'complexity')::pg_catalog.text, (p.j->>'due_at')::pg_catalog.timestamptz, (p.j->>'target_at')::pg_catalog.timestamptz
)::pg_catalog.text FROM p;
"""

ASSIGN_SQL = _DECODE + """SELECT oms.assign_reviewer(
  (p.j->>'idempotency_key')::pg_catalog.text, (p.j->>'work_item_id')::pg_catalog.uuid, (p.j->>'attempt_id')::pg_catalog.uuid,
  (p.j->>'reviewer_deployment_id')::pg_catalog.uuid, (p.j->>'criteria_version')::pg_catalog.int4,
  (p.j->>'due_at')::pg_catalog.timestamptz
)::pg_catalog.text FROM p;
"""

CONTROLLER_ASSIGN_SQL = _DECODE + """SELECT oms.controller_assign_reviewer(
  (p.j->>'idempotency_key')::pg_catalog.text, (p.j->>'work_item_id')::pg_catalog.uuid, (p.j->>'attempt_id')::pg_catalog.uuid,
  (p.j->>'reviewer_deployment_id')::pg_catalog.uuid, (p.j->>'criteria_version')::pg_catalog.int4,
  (p.j->>'due_at')::pg_catalog.timestamptz
)::pg_catalog.text FROM p;
"""

RESERVE_SQL = _DECODE + """SELECT oms.controller_reserve_slot(
  (p.j->>'idempotency_key')::pg_catalog.text, (p.j->>'work_item_id')::pg_catalog.uuid, (p.j->>'operation_kind')::pg_catalog.text,
  (p.j->>'deployment_id')::pg_catalog.uuid, (p.j->>'model_route_id')::pg_catalog.uuid, (p.j->>'lease_seconds')::pg_catalog.int4,
  (p.j->>'candidate_id')::pg_catalog.uuid
)::pg_catalog.text FROM p;
"""

RELEASE_SQL = _DECODE + """SELECT oms.controller_release_slot(
  (p.j->>'idempotency_key')::pg_catalog.text, (p.j->>'lease_id')::pg_catalog.uuid, (p.j->>'fence')::pg_catalog.int8,
  (p.j->>'outcome')::pg_catalog.text
)::pg_catalog.text FROM p;
"""

RESULT_KEYS = {
    "probe": ("session_user", "current_user", "database", "statement_timeout", "lock_timeout",
              "idle_in_transaction_session_timeout", "application_name", "server_version_num"),
    "create_pipeline_task": ("work_item_id", "assignment_id", "agent_profile_id", "agent_deployment_id",
                             "criteria_version", "criterion_count", "status"),
    "assign_reviewer": ("review_assignment_id", "work_item_id", "attempt_id", "reviewer_principal_id",
                        "criteria_version", "status"),
    "controller_assign_reviewer": ("contract", "review_assignment_id", "work_item_id", "attempt_id",
                                   "reviewer_deployment_id", "reviewer_principal_id", "criteria_version", "due_at",
                                   "status"),
    "controller_reserve_slot": ("contract", "outcome", "lease_id", "fence", "lease_expires_at", "work_item_id",
                                "operation_kind", "assignment_id", "review_assignment_id", "agent_deployment_id",
                                "attempt_id", "subject_hash", "prior_attempt_number", "resume_of_lease_id",
                                "resume_checkpoint_id"),
    "controller_release_slot": ("contract", "lease_id", "fence", "outcome", "attempt_id", "released_at"),
}
SQL_BY_OP = {"create_pipeline_task": CREATE_SQL, "assign_reviewer": ASSIGN_SQL,
             "controller_assign_reviewer": CONTROLLER_ASSIGN_SQL, "controller_reserve_slot": RESERVE_SQL,
             "controller_release_slot": RELEASE_SQL}


def build_sql(op, args):
    if op == "probe":
        return AUTH_GUARD + PROBE_SQL
    payload = json.dumps(args, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False)
    b64 = base64.b64encode(payload.encode("ascii")).decode("ascii")
    if not B64_RE.match(b64):
        raise Reject("encoding_failed")
    return AUTH_GUARD + SQL_BY_OP[op].replace("{b64}", b64)


def build_argv():
    # R-F4-15: psql sets application_name='psql' at startup unless PGAPPNAME is set, overriding PGOPTIONS; the fixed
    # non-secret PGAPPNAME makes the session name match the strict auth guard. Value is a constant, never from env.
    return [DOCKER, "exec", "-i", "-e", "PGPASSWORD", "-e", "PGCONNECT_TIMEOUT=5", "-e", "PGAPPNAME=" + APP_NAME,
            "-e", "PGOPTIONS=" + PGOPTIONS, CONTAINER, PSQL, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=sqlstate",
            "-h", DB_HOST, "-p", DB_PORT, "-U", DB_USER, "-d", DB_NAME, "-w", "-f", "-"]


def build_env(password):
    if not isinstance(password, str) or not password or "\x00" in password or len(password) > 1024:
        raise Reject("password_unavailable")
    return {"PATH": CHILD_PATH, "LANG": "C.UTF-8", "PGPASSWORD": password}


# ---- process runner (injectable for tests) -------------------------------------------------------------------------
def popen_runner(argv, env, stdin_bytes, deadline_s=DEADLINE_S):
    """Return (returncode, stdout, stderr, timed_out). TERM then KILL the whole process group on deadline."""
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env=env, close_fds=True, start_new_session=True, cwd="/")
    try:
        out, err = proc.communicate(stdin_bytes, timeout=deadline_s)
        return proc.returncode, out, err, False
    except subprocess.TimeoutExpired:
        for sig in (signal.SIGTERM, signal.SIGKILL):        # every wait is finite (TERM_GRACE_S each)
            try:
                os.killpg(proc.pid, sig)
            except ProcessLookupError:
                pass
            try:
                proc.communicate(timeout=TERM_GRACE_S)
                return proc.returncode, b"", b"", True
            except subprocess.TimeoutExpired:
                continue
        raise CleanupUnconfirmed()


class CleanupUnconfirmed(RuntimeError):
    """The local docker client process group was not reaped after TERM and KILL. Fixed message, no output carried.
    This says nothing about server-side cancellation (bounded only by the server's 30s statement_timeout)."""
    def __init__(self):
        super().__init__("cleanup_unconfirmed")


# ---- result handling -----------------------------------------------------------------------------------------------
def _sqlstate(stderr):
    """Only a fixed psql line shape with a 5-char SQLSTATE is ever extracted; nothing else from stderr is returned."""
    try:
        lines = stderr.decode("utf-8", errors="strict").splitlines()
    except UnicodeDecodeError:
        return None
    for line in lines:
        m = SQLSTATE_RE.match(line)
        if m:
            return m.group(1)
    return None


def parse_result(op, args, stdout):
    try:
        lines = stdout.decode("utf-8", errors="strict").split("\n")
    except UnicodeDecodeError:
        raise Reject("malformed_response")
    if len(lines) != 2 or lines[1] != "":
        raise Reject("malformed_response")
    obj = parse_json_object(lines[0].encode("utf-8"))
    if op == "controller_reserve_slot":
        if obj == {"outcome": "busy"}:                      # single slot occupied: normal answer, key not consumed
            return obj
        if obj.get("replayed") is True:                     # idempotent replay of the same reservation
            obj = {k: v for k, v in obj.items() if k != "replayed"}
    if set(obj) != set(RESULT_KEYS[op]):
        raise Reject("malformed_response")
    if op == "probe":
        expected = {"session_user": DB_USER, "current_user": DB_USER, "database": DB_NAME, "statement_timeout": "30s",
                    "lock_timeout": "3s", "idle_in_transaction_session_timeout": "30s", "application_name": APP_NAME}
        if any(type(obj[k]) is not str or obj[k] != v for k, v in expected.items()):
            raise Reject("probe_identity_mismatch")
        if type(obj["server_version_num"]) is not str or not PG16_VERSION_RE.match(obj["server_version_num"]):
            raise Reject("probe_identity_mismatch")
        return obj
    if op == "create_pipeline_task":
        ok = (all(_is_uuid(obj[k]) for k in ("work_item_id", "assignment_id", "agent_profile_id", "agent_deployment_id"))
              and obj["agent_deployment_id"] == args["executor_deployment_id"]
              and _is_int(obj["criteria_version"]) and obj["criteria_version"] == 1
              and _is_int(obj["criterion_count"]) and obj["criterion_count"] == len(args["criteria"])
              and type(obj["status"]) is str and obj["status"] == "assigned")
    elif op == "controller_reserve_slot":
        ok = (obj["contract"] == "v1" and obj["outcome"] == "reserved"
              and _is_uuid(obj["lease_id"]) and _is_int(obj["fence"]) and obj["fence"] >= 1
              and type(obj["lease_expires_at"]) is str
              and obj["work_item_id"] == args["work_item_id"] and obj["operation_kind"] == "execute"
              and obj["assignment_id"] == args["candidate_id"] and obj["agent_deployment_id"] == args["deployment_id"]
              and obj["review_assignment_id"] is None and obj["attempt_id"] is None and obj["subject_hash"] is None
              and obj["resume_of_lease_id"] is None and obj["resume_checkpoint_id"] is None
              and _is_int(obj["prior_attempt_number"]) and obj["prior_attempt_number"] == 0)
    elif op == "controller_release_slot":
        ok = (obj["contract"] == "v1" and obj["lease_id"] == args["lease_id"] and obj["fence"] == args["fence"]
              and _is_int(obj["fence"]) and obj["outcome"] == args["outcome"] and type(obj["released_at"]) is str
              and (obj["attempt_id"] is None or _is_uuid(obj["attempt_id"]))
              and (obj["attempt_id"] is not None) == (args["outcome"] not in ("not_started", "aborted_before_attempt")))
    elif op == "controller_assign_reviewer":
        ok = (type(obj["contract"]) is str and obj["contract"] == "v1"
              and all(_is_uuid(obj[k]) for k in ("review_assignment_id", "work_item_id", "attempt_id",
                                                 "reviewer_deployment_id", "reviewer_principal_id"))
              and obj["work_item_id"] == args["work_item_id"] and obj["attempt_id"] == args["attempt_id"]
              and obj["reviewer_deployment_id"] == args["reviewer_deployment_id"]
              and _is_int(obj["criteria_version"]) and obj["criteria_version"] >= 1
              and obj["criteria_version"] == args["criteria_version"]
              and (obj["due_at"] is None if args["due_at"] is None else type(obj["due_at"]) is str)
              and type(obj["status"]) is str and obj["status"] == "pending")
    else:
        ok = (all(_is_uuid(obj[k]) for k in ("review_assignment_id", "work_item_id", "attempt_id", "reviewer_principal_id"))
              and obj["work_item_id"] == args["work_item_id"] and obj["attempt_id"] == args["attempt_id"]
              and _is_int(obj["criteria_version"]) and obj["criteria_version"] >= 1
              and obj["criteria_version"] == args["criteria_version"]
              and type(obj["status"]) is str and obj["status"] == "pending")
    if not ok:
        raise Reject("unexpected_result")
    return obj


def _is_uuid(v):
    return type(v) is str and UUID_RE.match(v) is not None


def _is_int(v):
    return type(v) is int                                   # bool excluded: type(True) is bool


def execute(raw, password, scope, runner=popen_runner, clock=time.time):
    """Pure orchestration (testable). Never retries; never returns payload, password, stdout or stderr on failure."""
    started = clock()
    report = {"ok": False, "operation": None, "request_sha256": None, "uncertain": False}
    op = None
    try:
        report["request_sha256"] = hashlib.sha256(bytes(raw)).hexdigest() if isinstance(raw, (bytes, bytearray)) else None
        obj = parse_json_object(raw)
        op, args = validate_request(obj, scope)
        report["operation"] = op
        env = build_env(password)
        sql = build_sql(op, args).encode("ascii")
        mutation = op != "probe"
        rc, out, err, timed_out = runner(build_argv(), env, sql, DEADLINE_S)
        if timed_out:
            report.update(error_class="timeout", outcome="outcome_unknown" if mutation else "failed", uncertain=mutation)
        elif rc == 0:
            try:
                report["result"] = parse_result(op, args, out)
                report.update(ok=True, outcome="succeeded")
            except Reject as exc:
                report.update(error_class=exc.error_class, outcome="outcome_unknown" if mutation else "failed",
                              uncertain=mutation)
        elif rc == 3:
            state = _sqlstate(err)
            unknown = mutation and state is None                 # unparsable failure: cannot prove nothing committed
            report.update(error_class="auth_guard_failed" if state == GUARD_SQLSTATE else "sql_error", sqlstate=state,
                          outcome="outcome_unknown" if unknown else "failed", uncertain=unknown)
        elif rc == 2:
            report.update(error_class="connection_failed", outcome="outcome_unknown" if mutation else "failed",
                          uncertain=mutation)
        else:
            report.update(error_class="client_failed", outcome="outcome_unknown" if mutation else "failed",
                          uncertain=mutation)
    except Reject as exc:
        report.update(error_class=exc.error_class, outcome="rejected", uncertain=False)
    except CleanupUnconfirmed:
        mutation = op not in (None, "probe")
        report.update(error_class="cleanup_unconfirmed", outcome="outcome_unknown" if mutation else "failed",
                      uncertain=mutation)
    except Exception:                                  # noqa: BLE001  never echo exception text (may hold secrets)
        mutation = op not in (None, "probe")
        report.update(error_class="internal_error", outcome="outcome_unknown" if mutation else "failed", uncertain=mutation)
    finished = clock()
    report.update(started_at=_iso(started), finished_at=_iso(finished), duration_ms=int(round((finished - started) * 1000)))
    return report


def _iso(t):
    return _dt.datetime.fromtimestamp(t, _dt.timezone.utc).isoformat()


def main():
    if os.geteuid() != 0:
        sys.stdout.write(json.dumps({"ok": False, "error_class": "root_required", "outcome": "rejected"}) + "\n")
        return 2
    password = os.environ.get("PGPASSWORD")
    raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
    report = execute(raw, password, load_scope(SCOPE_PATH, 0, "/"))
    password = None
    sys.stdout.write(json.dumps(report, sort_keys=True, ensure_ascii=True) + "\n")
    return 0 if report["ok"] else (3 if report.get("uncertain") else 1)


if __name__ == "__main__":
    sys.exit(main())
