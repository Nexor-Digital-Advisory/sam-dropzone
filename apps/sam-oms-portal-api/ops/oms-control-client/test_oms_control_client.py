"""F4-INF-06A tests for oms_control_client.py (stdlib unittest; synthetic secrets/ids; no docker, no database).
They do NOT prove PostgreSQL/docker behaviour: SAM must exercise the client against a disposable SCRAM login
before any installation or admission.
Run:  python3 -I -m unittest -v test_oms_control_client.py      (NOT RUN by the author)."""
import base64
import inspect
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import oms_control_client as c  # noqa: E402

SECRET = "synthetic-Pw-'\"\\$x-0123456789"           # never a real credential
WS, PJ = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
EXE, REV = "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"
WI, AT = "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"
AUTH = "ADR-006:controller-authority:synthetic"
HEXID = "abcdef12-3456-4abc-8def-abcdef123456"
HEXID2 = "fedcba98-7654-4fed-bcba-0987654321fe"
SCOPE = {"workspace_id": WS, "project_id": PJ, "executor_deployment_id": EXE, "reviewer_deployment_id": REV,
         "authority_ref": AUTH}
MIGRATION = (HERE / "inputs" / "migration_008.sql").read_text(encoding="utf-8")


def create_req(**over):
    r = {"operation": "create_pipeline_task", "idempotency_key": "ctl-create-0000000001", "workspace_id": WS,
         "project_id": PJ, "external_ref": "GH-42", "title": "Synthetic task", "executor_deployment_id": EXE,
         "authority_ref": AUTH, "criteria": [{"ordinal": 1, "criterion_text": "works"}]}
    r.update(over)
    return r


def assign_req(**over):
    r = {"operation": "assign_reviewer", "idempotency_key": "ctl-assign-0000000001", "work_item_id": WI,
         "attempt_id": AT, "reviewer_deployment_id": REV, "criteria_version": 1}
    r.update(over)
    return r


def raw(obj):
    return json.dumps(obj).encode("utf-8")


class FakeRunner:
    def __init__(self, rc=0, out=b"", err=b"", timed_out=False, exc=None):
        self.rc, self.out, self.err, self.timed_out, self.exc = rc, out, err, timed_out, exc
        self.calls = []

    def __call__(self, argv, env, stdin, deadline):
        self.calls.append((argv, env, stdin, deadline))
        if self.exc:
            raise self.exc
        return self.rc, self.out, self.err, self.timed_out


CREATE_OK = (json.dumps({"work_item_id": WI, "assignment_id": AT, "agent_profile_id": REV, "agent_deployment_id": EXE,
                         "criteria_version": 1, "criterion_count": 1, "status": "assigned"}) + "\n").encode()
PROBE_OK = (json.dumps({"session_user": c.DB_USER, "current_user": c.DB_USER, "database": c.DB_NAME,
                        "statement_timeout": "30s", "lock_timeout": "3s", "idle_in_transaction_session_timeout": "30s",
                        "application_name": c.APP_NAME, "server_version_num": "160004"}) + "\n").encode()


def run(obj_or_bytes, runner, scope=SCOPE, password=SECRET):
    data = obj_or_bytes if isinstance(obj_or_bytes, bytes) else raw(obj_or_bytes)
    return c.execute(data, password, scope, runner=runner)


def assert_clean(test, report):
    text = json.dumps(report)
    for needle in (SECRET, "SCRAM-SHA-256", "Synthetic task", "works", "FATAL", "ERROR", "psql:"):
        test.assertNotIn(needle, text)


class StrictSchemaTests(unittest.TestCase):
    def rejected(self, data, cls=None, scope=SCOPE):
        r = FakeRunner()
        rep = run(data, r, scope)
        self.assertFalse(rep["ok"]); self.assertEqual(rep["outcome"], "rejected"); self.assertEqual(r.calls, [])
        if cls:
            self.assertEqual(rep["error_class"], cls)
        return rep

    def test_json_shape(self):
        self.rejected(b'{"operation":"probe","operation":"probe"}', "duplicate_key")
        self.rejected(b'{"operation":"probe","x":NaN}', "non_finite_number")
        self.rejected(b'{"operation":"probe","x":Infinity}', "non_finite_number")
        self.rejected(b'{"operation":"probe","x":1.0}', "float_not_allowed")
        self.rejected(b'["probe"]', "request_not_object")
        self.rejected(b'\xff\xfe', "malformed_json")
        self.rejected(b'{"operation":', "malformed_json")
        self.rejected(b" " * (c.MAX_REQUEST + 1), "request_too_large")

    def test_operation_explicit_and_allowlisted(self):
        self.rejected({}, "operation_not_allowed")
        for op in ("register_attempt", "verify_merge_authorization", "record_merge_result", "record_human_decision",
                   "record_review_result", "sql", "PROBE"):
            self.rejected({"operation": op}, "operation_not_allowed")
        self.rejected({"operation": "probe", "sql": "SELECT 1"}, "unexpected_or_missing_keys")

    def test_unknown_and_missing_keys(self):
        self.rejected(create_req(extra=1), "unexpected_or_missing_keys")
        r = create_req(); del r["criteria"]
        self.rejected(r, "unexpected_or_missing_keys")
        self.rejected(assign_req(command=["/bin/sh"]), "unexpected_or_missing_keys")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "x", "weight": 1}]), "unexpected_or_missing_keys")

    def test_uuid_and_idempotency(self):
        # R-F4-12: the fixture must contain hex letters, otherwise upper() is a no-op and proves nothing.
        self.assertNotEqual(HEXID.upper(), HEXID)
        self.assertEqual(c.validate_request(assign_req(work_item_id=HEXID), SCOPE)[1]["work_item_id"], HEXID)
        self.rejected(assign_req(work_item_id=HEXID.upper()), "invalid_uuid")
        self.rejected(assign_req(work_item_id=HEXID[:9] + HEXID[9:].upper()), "invalid_uuid")   # mixed case
        for bad in ("{" + HEXID + "}", HEXID.replace("-", ""), 1, None, True, HEXID + " ", "urn:uuid:" + HEXID):
            self.rejected(assign_req(work_item_id=bad), "invalid_uuid")
        for bad in ("", "short-key", "x" * 129, "-leading-dash-key-0001", "key with space 000001", "kéy-0000000000001", 7):
            self.rejected(assign_req(idempotency_key=bad), "invalid_idempotency_key")
        self.assertEqual(c._idem("k" * 128), "k" * 128)
        self.assertEqual(c._idem("A" + "." * 15), "A" + "." * 15)

    def test_integers_reject_bool_and_bounds(self):
        for bad in (True, False, 0, -1, 2147483648, "1"):
            self.rejected(assign_req(criteria_version=bad), "invalid_integer")
        self.rejected(create_req(criteria=[{"ordinal": True, "criterion_text": "x"}]), "invalid_integer")
        self.rejected(create_req(criteria=[{"ordinal": 100, "criterion_text": "x"}]), "invalid_integer")

    def test_criteria_rules_follow_the_api(self):
        self.rejected(create_req(criteria=[]), "invalid_criteria")
        self.rejected(create_req(criteria=[{"ordinal": i, "criterion_text": "x"} for i in range(1, 52)]), "invalid_criteria")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "a"}, {"ordinal": 1, "criterion_text": "b"}]),
                      "duplicate_ordinal")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "a", "required": False}]), "no_required_criterion")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "a", "required": "yes"}]), "invalid_criteria")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "a", "verification_method": "vibes"}]),
                      "invalid_enum")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "   "}]), "text_length")
        self.rejected(create_req(criteria=[{"ordinal": 1, "criterion_text": "x" * 2001}]), "text_length")

    def test_text_bounds_and_control_characters(self):
        self.rejected(create_req(title=""), "text_length")
        self.rejected(create_req(title="x" * 301), "text_length")
        self.rejected(create_req(title="a\nb"), "control_character")
        self.rejected(create_req(title="a\x00b"), "control_character")
        self.rejected(create_req(description="a\x1bb"), "control_character")
        self.rejected(create_req(description="x" * 8001), "text_length")
        self.rejected(b'{"operation":"assign_reviewer","x":"\\ud800"}', "unexpected_or_missing_keys")
        lone_surrogate = json.dumps(create_req(title="@@")).replace("@@", "\\ud800").encode("ascii")
        self.rejected(lone_surrogate, "invalid_text")                    # escaped lone surrogate in title
        self.assertEqual(c.validate_request(create_req(description="l1\n\tl2"), SCOPE)[1]["description"], "l1\n\tl2")

    def test_enums_external_ref_and_timestamps(self):
        self.rejected(create_req(work_type="bug"), "invalid_enum")
        self.rejected(create_req(priority="urgent"), "invalid_enum")
        self.rejected(create_req(complexity="huge"), "invalid_enum")
        for bad in ("", "-x", "a b", "a'b", "x" * 101):
            self.rejected(create_req(external_ref=bad), "invalid_external_ref")
        for bad in ("2027-01-01", "2027-01-01T00:00:00", "2027-02-30T00:00:00Z", "tomorrow", 1700000000):
            self.rejected(assign_req(due_at=bad), "invalid_timestamp")
        self.assertEqual(c.validate_request(assign_req(due_at="2027-01-01T00:00:00Z"), SCOPE)[1]["due_at"],
                         "2027-01-01T00:00:00+00:00")


class ScopeTests(unittest.TestCase):
    def test_mutations_require_scope_probe_does_not(self):
        for req in (create_req(), assign_req()):
            r = FakeRunner()
            rep = run(req, r, scope=None)
            self.assertEqual((rep["error_class"], r.calls), ("scope_unavailable", []))
        r = FakeRunner(out=PROBE_OK)
        self.assertTrue(run({"operation": "probe"}, r, scope=None)["ok"])

    def test_scope_mismatch_denied(self):
        other = "77777777-7777-4777-8777-777777777777"
        for req in (create_req(workspace_id=other), create_req(project_id=other), create_req(executor_deployment_id=other),
                    create_req(authority_ref="other-authority"), assign_req(reviewer_deployment_id=other)):
            r = FakeRunner()
            self.assertEqual(run(req, r)["error_class"], "scope_mismatch")
            self.assertEqual(r.calls, [])

    def _scope_file(self, root, content, mode=0o644):
        os.makedirs(os.path.join(root, "adr006"), mode=0o755)
        path = os.path.join(root, "adr006", "controller-scope.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        os.chmod(path, mode)
        return path

    def test_load_scope_file_checks(self):
        uid = os.getuid()
        with tempfile.TemporaryDirectory() as root:
            path = self._scope_file(root, json.dumps(SCOPE))
            self.assertEqual(c.load_scope(path, uid, root), SCOPE)
            self.assertIsNone(c.load_scope(path, uid + 1, root))                     # not owned by the expected owner
            os.chmod(path, 0o664)
            self.assertIsNone(c.load_scope(path, uid, root))                         # group writable
            os.chmod(path, 0o644)
            os.chmod(os.path.dirname(path), 0o777)
            self.assertIsNone(c.load_scope(path, uid, root))                         # writable parent directory
            os.chmod(os.path.dirname(path), 0o755)
            link = os.path.join(root, "adr006", "link.json")
            os.symlink(path, link)
            self.assertIsNone(c.load_scope(link, uid, root))                         # symlink
            self.assertIsNone(c.load_scope(os.path.join(root, "adr006", "missing.json"), uid, root))
        for bad in (dict(SCOPE, extra="x"), {k: v for k, v in SCOPE.items() if k != "authority_ref"},
                    dict(SCOPE, project_id="*"), dict(SCOPE, project_id=None), [SCOPE]):
            with tempfile.TemporaryDirectory() as root:
                self.assertIsNone(c.load_scope(self._scope_file(root, json.dumps(bad)), uid, root))
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(c.load_scope(self._scope_file(root, '{"workspace_id":"a","workspace_id":"b"}'), uid, root))

    def test_no_hardcoded_project_scope(self):
        src = (HERE / "oms_control_client.py").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", src), [])
        self.assertNotIn("PO01", src)
        self.assertIn('load_scope(SCOPE_PATH, 0, "/")', src)
        self.assertEqual(c.SCOPE_PATH, "/etc/sam/adr006/controller-scope.json")


class InjectionTests(unittest.TestCase):
    NASTY = "x'); DROP TABLE oms.work_item; -- \\ \\gexec :'v' $$ $q$ é漢🙂"

    def test_payload_only_as_base64_literal(self):
        req = create_req(title=self.NASTY, description=self.NASTY + "\n" + self.NASTY,
                         criteria=[{"ordinal": 1, "criterion_text": self.NASTY}])
        op, args = c.validate_request(req, SCOPE)
        sql = c.build_sql(op, args)
        sql.encode("ascii")
        for frag in ("DROP TABLE", "\\gexec", ":'v'", "$q$", "é", "x');"):
            self.assertNotIn(frag, sql)
        literals = re.findall(r"pg_catalog\.decode\('([^']*)', 'base64'\)", sql)
        self.assertEqual(len(literals), 1)
        self.assertRegex(literals[0], r"\A[A-Za-z0-9+/]*={0,2}\Z")
        self.assertEqual(json.loads(base64.b64decode(literals[0]).decode("utf-8")), args)
        self.assertEqual(sql.count("'"), CREATE_TEMPLATE_QUOTES)

    def test_no_psql_meta_or_variables(self):
        for op, args in (("probe", {}), c.validate_request(create_req(), SCOPE), c.validate_request(assign_req(), SCOPE)):
            sql = c.build_sql(op, args)
            self.assertNotRegex(sql, r"(?m)^\s*\\")
            self.assertNotIn("\\", sql)
            self.assertNotRegex(re.sub(r"'[^']*'", "''", sql), r"(?<![:\w]):(?!:)['\"]?[A-Za-z_]")


CREATE_TEMPLATE_QUOTES = c.build_sql(*c.validate_request(create_req(), SCOPE)).count("'")


def sql_signature(name):
    m = re.search(r"CREATE FUNCTION oms\." + name + r"\((.*?)\) RETURNS", MIGRATION, re.S)
    params = []
    for p in re.split(r",\s*(?=p_)", " ".join(m.group(1).split())):
        dm = re.match(r"(p_\w+) (.+?)(?: DEFAULT (.+))?$", p)
        typ = {"timestamp with time zone": "timestamptz", "integer": "int4"}.get(dm.group(2), dm.group(2))
        params.append((dm.group(1), typ, dm.group(3)))
    return params


def client_call(template):
    return [("p_" + n, t) for n, t in re.findall(r"\(p\.j->>?'(\w+)'\)::pg_catalog\.(\w+)", template)]


def sql_default(expr):
    if expr is None:
        return "<required>"
    m = re.match(r"(NULL|'(.*)')::", expr)
    return None if m.group(1) == "NULL" else m.group(2)


class SignatureTests(unittest.TestCase):
    def test_positional_arguments_match_migration_exactly(self):
        for name, template in (("create_pipeline_task", c.CREATE_SQL), ("assign_reviewer", c.ASSIGN_SQL)):
            sig = sql_signature(name)
            self.assertEqual(client_call(template), [(n, t) for n, t, _ in sig], name)
            self.assertEqual(len(re.findall(r"\boms\.\w+\(", template)), 1)
        self.assertEqual(",".join(t for _, t, _ in sql_signature("create_pipeline_task")),
                         "text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,timestamptz,timestamptz")
        self.assertIn("oms.create_pipeline_task(text,uuid,uuid,text,text,uuid,text,jsonb,uuid,text,text,text,text,"
                      "timestamptz,timestamptz)", MIGRATION)
        self.assertIn("oms.assign_reviewer(text,uuid,uuid,uuid,integer,timestamptz)", MIGRATION)

    def test_defaults_match_migration(self):
        _, args = c.validate_request(create_req(), SCOPE)
        for pname, _, default in sql_signature("create_pipeline_task"):
            if default is not None:
                self.assertEqual(args[pname[2:]], sql_default(default), pname)
        _, args = c.validate_request(assign_req(), SCOPE)
        for pname, _, default in sql_signature("assign_reviewer"):
            if default is not None:
                self.assertEqual(args[pname[2:]], sql_default(default), pname)

    def test_enums_match_migration(self):
        for values in (c.WORK_TYPES, c.PRIORITIES, c.COMPLEXITIES, c.METHODS):
            self.assertIn("(" + ",".join("'" + v + "'" for v in values) + ")", MIGRATION.replace(", '", ",'"))
        self.assertIn("^[A-Za-z0-9][A-Za-z0-9._:/#-]*$", MIGRATION)
        self.assertIn("^[A-Za-z0-9][A-Za-z0-9._:~-]*$", MIGRATION)


class CommandTests(unittest.TestCase):
    def test_fixed_tcp_command_and_minimal_env(self):
        r = FakeRunner(out=PROBE_OK)
        with mock.patch.dict(os.environ, {"BWS_ACCESS_TOKEN": "bws-synthetic", "PGHOST": "/var/run/postgresql",
                                          "PGOPTIONS": "-c statement_timeout=0", "DOCKER_HOST": "tcp://evil"}):
            self.assertTrue(run({"operation": "probe"}, r)["ok"])
        argv, env, stdin, deadline = r.calls[0]
        self.assertEqual(argv, [
            "/usr/bin/docker", "exec", "-i", "-e", "PGPASSWORD", "-e", "PGCONNECT_TIMEOUT=5",
            "-e", "PGAPPNAME=sam-oms-controller-client", "-e",
            "PGOPTIONS=-c statement_timeout=30s -c lock_timeout=3s -c idle_in_transaction_session_timeout=30s "
            "-c application_name=sam-oms-controller-client -c search_path=pg_catalog,pg_temp",
            "sam-postgres", "/usr/bin/psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=sqlstate",
            "-h", "sam-postgres", "-p", "5432", "-U", "sam_login_orchestrator", "-d", "sam_operational", "-w", "-f", "-"])
        self.assertEqual(env, {"PATH": c.CHILD_PATH, "LANG": "C.UTF-8", "PGPASSWORD": SECRET})
        self.assertNotIn(SECRET, " ".join(argv))
        for bad in ("127.0.0.1", "localhost", "/var/run", "-c", "--command", "sam_admin", "BWS"):
            self.assertNotIn(bad, argv)
        self.assertEqual(deadline, 35.0)
        self.assertNotIn(SECRET.encode(), stdin)

    def test_fixed_pgappname_matches_guard_and_is_not_overridable(self):
        """R-F4-15 regression (static only; the real psql behaviour is proven by SAM's disposable rerun, not here)."""
        self.assertEqual(c.APP_NAME, "sam-oms-controller-client")
        self.assertIn("current_setting('application_name') <> '" + c.APP_NAME + "'", c.AUTH_GUARD)
        with mock.patch.dict(os.environ, {"PGAPPNAME": "evil", "PGOPTIONS": "-c application_name=evil"}):
            argv = c.build_argv()
            r = FakeRunner(out=PROBE_OK)
            self.assertTrue(run({"operation": "probe"}, r)["ok"])
        self.assertEqual(r.calls[0][0], argv)
        envs = [argv[i + 1] for i, a in enumerate(argv[:argv.index(c.CONTAINER)]) if a == "-e"]
        self.assertEqual([e for e in envs if e.startswith("PGAPPNAME")], ["PGAPPNAME=" + c.APP_NAME])
        self.assertEqual(envs, ["PGPASSWORD", "PGCONNECT_TIMEOUT=5", "PGAPPNAME=" + c.APP_NAME, "PGOPTIONS=" + c.PGOPTIONS])
        self.assertIn("-c application_name=" + c.APP_NAME, c.PGOPTIONS)              # PGOPTIONS kept unchanged
        self.assertNotIn("evil", " ".join(argv))
        self.assertEqual(set(r.calls[0][1]), {"PATH", "LANG", "PGPASSWORD"})          # host env still minimal
        self.assertEqual(list(inspect.signature(c.build_argv).parameters), [])        # no caller override

    def test_password_validation(self):
        for bad in (None, "", "a\x00b", b"bytes", "x" * 1025):
            r = FakeRunner(out=PROBE_OK)
            rep = run({"operation": "probe"}, r, password=bad)
            self.assertEqual((rep["error_class"], r.calls), ("password_unavailable", []))

    def test_auth_guard_precedes_the_single_call(self):
        for op, args, call in (("create_pipeline_task", c.validate_request(create_req(), SCOPE)[1], "oms.create_pipeline_task("),
                               ("assign_reviewer", c.validate_request(assign_req(), SCOPE)[1], "oms.assign_reviewer("),
                               ("probe", {}, "SELECT pg_catalog.json_build_object(")):
            sql = c.build_sql(op, args)
            self.assertTrue(sql.startswith("DO $sam_guard$"))
            self.assertLess(sql.index("END\n$sam_guard$;"), sql.index(call))
            self.assertEqual(len(re.findall(r"\boms\.\w+\(", sql)), 0 if op == "probe" else 1)
            for bad in ("BEGIN;", "COMMIT", "register_attempt", "merge", "approval", "record_", "set_config", "SET ROLE",
                        "pg_authid", "rolpassword", "EXECUTE"):
                self.assertNotIn(bad, sql)
        guard = c.AUTH_GUARD
        for frag in ("session_user::text <> 'sam_login_orchestrator'", "current_user::text <> 'sam_login_orchestrator'",
                     "current_database()::text <> 'sam_operational'", "current_setting('statement_timeout') <> '30s'",
                     "current_setting('lock_timeout') <> '3s'", "current_setting('idle_in_transaction_session_timeout') <> '30s'",
                     "pg_db_role_setting", "ARRAY['idle_in_transaction_session_timeout=30s', 'lock_timeout=3s', 'statement_timeout=30s']",
                     "ERRCODE = 'SAMCG'"):
            self.assertIn(frag, guard)


class OutcomeTests(unittest.TestCase):
    def test_create_success_returns_only_api_result(self):
        r = FakeRunner(out=CREATE_OK)
        rep = run(create_req(), r)
        self.assertTrue(rep["ok"]); self.assertEqual(len(r.calls), 1)
        self.assertEqual(rep["result"], json.loads(CREATE_OK))
        self.assertEqual(set(rep), {"ok", "operation", "request_sha256", "uncertain", "outcome", "result", "started_at",
                                    "finished_at", "duration_ms"})
        assert_clean(self, rep)

    def test_timeout_is_outcome_unknown_without_retry(self):
        r = FakeRunner(rc=-9, timed_out=True)
        rep = run(create_req(), r)
        self.assertEqual((rep["outcome"], rep["uncertain"], rep["error_class"], len(r.calls)),
                         ("outcome_unknown", True, "timeout", 1))
        rep = run({"operation": "probe"}, FakeRunner(timed_out=True))
        self.assertEqual((rep["outcome"], rep["uncertain"]), ("failed", False))

    def test_sql_error_redacted_to_sqlstate(self):
        err = ("psql:<stdin>:21: ERROR:  SAM07\nDETAIL: " + SECRET + " Synthetic task\n").encode()
        rep = run(create_req(), FakeRunner(rc=3, out=b"", err=err))
        self.assertEqual((rep["error_class"], rep["sqlstate"], rep["uncertain"]), ("sql_error", "SAM07", False))
        assert_clean(self, rep)
        self.assertEqual(rep["outcome"], "failed")
        rep = run(create_req(), FakeRunner(rc=3, err=b"ERROR: something odd " + SECRET.encode()))
        # unparsable rc=3 on a mutation: consistent outcome_unknown + uncertain
        self.assertEqual((rep["sqlstate"], rep["outcome"], rep["uncertain"]), (None, "outcome_unknown", True))
        assert_clean(self, rep)
        rep = run({"operation": "probe"}, FakeRunner(rc=3, err=b"garbage"))
        self.assertEqual((rep["sqlstate"], rep["outcome"], rep["uncertain"]), (None, "failed", False))

    def test_auth_guard_failure(self):
        rep = run(assign_req(), FakeRunner(rc=3, err=b"psql:<stdin>:17: ERROR:  SAMCG\n"))
        self.assertEqual((rep["error_class"], rep["sqlstate"], rep["outcome"], rep["uncertain"]),
                         ("auth_guard_failed", "SAMCG", "failed", False))

    def test_malformed_or_unexpected_response_denied(self):
        bad_outputs = (b"", b"not json\n", CREATE_OK + CREATE_OK, CREATE_OK.rstrip(b"\n"), b"[1]\n",
                       json.dumps(dict(json.loads(CREATE_OK), extra=1)).encode() + b"\n",
                       json.dumps(dict(json.loads(CREATE_OK), agent_deployment_id=REV)).encode() + b"\n",
                       b'{"work_item_id":"a","work_item_id":"b"}\n', b"\xff\n")
        for out in bad_outputs:
            rep = run(create_req(), FakeRunner(out=out))
            self.assertFalse(rep["ok"]); self.assertEqual((rep["outcome"], rep["uncertain"]), ("outcome_unknown", True))
            self.assertNotIn("result", rep)
        bad = json.dumps({"review_assignment_id": WI, "work_item_id": EXE, "attempt_id": AT, "reviewer_principal_id": REV,
                          "criteria_version": 1, "status": "pending"}).encode() + b"\n"
        self.assertEqual(run(assign_req(), FakeRunner(out=bad))["error_class"], "unexpected_result")

    def test_probe_identity_checked_and_nologin_safe(self):
        wrong = json.dumps(dict(json.loads(PROBE_OK), current_user="sam_admin")).encode() + b"\n"
        self.assertEqual(run({"operation": "probe"}, FakeRunner(out=wrong))["error_class"], "probe_identity_mismatch")
        err = ('psql: error: connection to server at "sam-postgres" (172.18.0.2), port 5432 failed: FATAL:  role '
               '"sam_login_orchestrator" is not permitted to log in ' + SECRET + "\n").encode()
        rep = run({"operation": "probe"}, FakeRunner(rc=2, err=err))
        self.assertEqual((rep["error_class"], rep["outcome"], rep["uncertain"]), ("connection_failed", "failed", False))
        assert_clean(self, rep)
        self.assertNotIn("172.18", json.dumps(rep))

    def test_internal_exception_is_redacted(self):
        rep = run(create_req(), FakeRunner(exc=RuntimeError("boom " + SECRET)))
        self.assertEqual((rep["error_class"], rep["uncertain"]), ("internal_error", True))
        assert_clean(self, rep)

    def test_cli_is_root_only_and_not_overridable(self):
        self.assertEqual(list(inspect.signature(c.main).parameters), [])
        out = mock.MagicMock()
        with mock.patch.object(c.os, "geteuid", return_value=1000), mock.patch.object(c.sys, "stdout", out):
            self.assertEqual(c.main(), 2)
        self.assertIn("root_required", "".join(call.args[0] for call in out.write.call_args_list))


def enc(obj):
    return json.dumps(obj).encode("utf-8") + b"\n"


GOOD_CREATE = {"work_item_id": HEXID, "assignment_id": HEXID2, "agent_profile_id": AT, "agent_deployment_id": EXE,
               "criteria_version": 1, "criterion_count": 1, "status": "assigned"}
GOOD_ASSIGN = {"review_assignment_id": HEXID2, "work_item_id": WI, "attempt_id": AT, "reviewer_principal_id": HEXID,
               "criteria_version": 1, "status": "pending"}
BAD_UUIDS = ("invalid", False, True, 7, None, "", HEXID.upper(), HEXID.replace("-", ""), [HEXID], {"id": HEXID})
BAD_CREATE = dict(
    {k: BAD_UUIDS for k in ("work_item_id", "assignment_id", "agent_profile_id")},
    agent_deployment_id=BAD_UUIDS + (REV, HEXID),                          # valid UUID but not the scoped executor
    criteria_version=(True, False, 0, 2, -1, "1", None, [1]),
    criterion_count=(999, 0, 2, True, False, "1", None, -1),
    status=("not-assigned", "ASSIGNED", "pending", "", True, None, ["assigned"]))
BAD_ASSIGN = dict(
    {k: BAD_UUIDS for k in ("review_assignment_id", "reviewer_principal_id")},
    work_item_id=BAD_UUIDS + (HEXID,), attempt_id=BAD_UUIDS + (HEXID,),    # valid UUIDs but not the requested ones
    criteria_version=(True, False, 0, 2, -1, "1", None),
    status=("assigned", "PENDING", "", True, None))


class ResultValidationTests(unittest.TestCase):
    """R-F4-13: every result field is validated for type and value; nothing malformed ever reaches the report."""
    CREATE_ARGS = c.validate_request(create_req(), SCOPE)[1]
    ASSIGN_ARGS = c.validate_request(assign_req(), SCOPE)[1]

    def test_valid_results_accepted(self):
        self.assertEqual(c.parse_result("create_pipeline_task", self.CREATE_ARGS, enc(GOOD_CREATE)), GOOD_CREATE)
        self.assertEqual(c.parse_result("assign_reviewer", self.ASSIGN_ARGS, enc(GOOD_ASSIGN)), GOOD_ASSIGN)
        three = c.validate_request(create_req(criteria=[{"ordinal": i, "criterion_text": "c"} for i in (1, 2, 3)]), SCOPE)[1]
        self.assertEqual(c.parse_result("create_pipeline_task", three, enc(dict(GOOD_CREATE, criterion_count=3)))
                         ["criterion_count"], 3)
        v7 = c.validate_request(assign_req(criteria_version=7), SCOPE)[1]
        self.assertEqual(c.parse_result("assign_reviewer", v7, enc(dict(GOOD_ASSIGN, criteria_version=7)))
                         ["criteria_version"], 7)

    def test_sam_reported_case_is_rejected(self):
        bad = {"work_item_id": "invalid", "assignment_id": False, "agent_profile_id": 7, "agent_deployment_id": EXE,
               "criteria_version": True, "criterion_count": 999, "status": "not-assigned"}
        with self.assertRaises(c.Reject):
            c.parse_result("create_pipeline_task", self.CREATE_ARGS, enc(bad))

    def _each_bad_field(self, op, good, bad_map, args, req):
        for field, values in bad_map.items():
            for value in values:
                with self.subTest(op=op, field=field, value=value):
                    out = enc(dict(good, **{field: value}))
                    with self.assertRaises(c.Reject):
                        c.parse_result(op, args, out)
                    rep = run(req, FakeRunner(out=out))
                    self.assertEqual((rep["ok"], rep["outcome"], rep["uncertain"]), (False, "outcome_unknown", True))
                    self.assertNotIn("result", rep)
                    if isinstance(value, str) and len(value) >= 4:     # short values could collide with sha/timestamps
                        self.assertNotIn(value, json.dumps(rep))

    def test_create_each_bad_field_independently(self):
        self._each_bad_field("create_pipeline_task", GOOD_CREATE, BAD_CREATE, self.CREATE_ARGS, create_req())

    def test_assign_each_bad_field_independently(self):
        self._each_bad_field("assign_reviewer", GOOD_ASSIGN, BAD_ASSIGN, self.ASSIGN_ARGS, assign_req())

    def test_float_values_rejected(self):
        for op, good, args in (("create_pipeline_task", GOOD_CREATE, self.CREATE_ARGS),
                               ("assign_reviewer", GOOD_ASSIGN, self.ASSIGN_ARGS)):
            with self.assertRaises(c.Reject):
                c.parse_result(op, args, enc(dict(good, criteria_version=1.0)))

    def test_probe_fields(self):
        good = json.loads(PROBE_OK)
        self.assertEqual(c.parse_result("probe", {}, enc(dict(good, server_version_num="160016")))["server_version_num"],
                         "160016")
        for value in (True, 160004, None, "150004", "170000", "16000", "1600040", "16x004", " 160004", "160004\n",
                      "secret-token-ghp_abcdefghijklmnopqrstuvwx", "١٦٠٠٠٤"):
            with self.subTest(server_version_num=value):
                with self.assertRaises(c.Reject):
                    c.parse_result("probe", {}, enc(dict(good, server_version_num=value)))
                rep = run({"operation": "probe"}, FakeRunner(out=enc(dict(good, server_version_num=value))))
                self.assertFalse(rep["ok"]); self.assertNotIn("result", rep)
                self.assertNotIn("secret-token", json.dumps(rep))
        for key in ("session_user", "current_user", "database", "statement_timeout", "lock_timeout",
                    "idle_in_transaction_session_timeout", "application_name"):
            for value in (True, None, 30, "x", good[key].upper() + "x"):
                with self.subTest(key=key, value=value), self.assertRaises(c.Reject):
                    c.parse_result("probe", {}, enc(dict(good, **{key: value})))


class ProcessCleanupTests(unittest.TestCase):
    def _proc(self, side_effects):
        proc = mock.MagicMock(pid=4242, returncode=-15)
        proc.communicate.side_effect = side_effects
        return proc

    def test_term_then_success(self):
        proc = self._proc([subprocess.TimeoutExpired("docker", 35), (b"", b"")])
        with mock.patch.object(c.subprocess, "Popen", return_value=proc) as popen, \
                mock.patch.object(c.os, "killpg") as killpg:
            rc, out, err, timed_out = c.popen_runner(["/usr/bin/docker"], {"PATH": "/usr/bin"}, b"sql", 35.0)
        self.assertTrue(timed_out); self.assertEqual((out, err), (b"", b""))
        killpg.assert_called_once_with(4242, signal.SIGTERM)
        kwargs = popen.call_args.kwargs
        self.assertTrue(kwargs["start_new_session"]); self.assertEqual(kwargs["env"], {"PATH": "/usr/bin"})
        self.assertNotIn("shell", kwargs)
        self.assertEqual(proc.communicate.call_args_list[1].kwargs["timeout"], 5.0)

    def test_term_grace_expires_then_kill(self):
        proc = self._proc([subprocess.TimeoutExpired("docker", 35), subprocess.TimeoutExpired("docker", 5), (b"", b"")])
        with mock.patch.object(c.subprocess, "Popen", return_value=proc), mock.patch.object(c.os, "killpg") as killpg:
            self.assertTrue(c.popen_runner(["/usr/bin/docker"], {}, b"", 35.0)[3])
        self.assertEqual([call.args for call in killpg.call_args_list], [(4242, signal.SIGTERM), (4242, signal.SIGKILL)])
        self.assertEqual([call.kwargs["timeout"] for call in proc.communicate.call_args_list], [35.0, 5.0, 5.0])

    def test_kill_not_reaped_is_unconfirmed_with_finite_waits(self):
        """R-F4-14: TERM timeout -> KILL timeout -> CleanupUnconfirmed; no wait is unbounded."""
        timeouts = [subprocess.TimeoutExpired("docker", t) for t in (35, 5, 5)]
        proc = self._proc(timeouts)
        with mock.patch.object(c.subprocess, "Popen", return_value=proc), mock.patch.object(c.os, "killpg") as killpg:
            with self.assertRaises(c.CleanupUnconfirmed) as ctx:
                c.popen_runner(["/usr/bin/docker"], {}, b"", 35.0)
        self.assertEqual(str(ctx.exception), "cleanup_unconfirmed")
        self.assertEqual([call.args for call in killpg.call_args_list], [(4242, signal.SIGTERM), (4242, signal.SIGKILL)])
        waits = [call.kwargs.get("timeout") for call in proc.communicate.call_args_list]
        self.assertEqual(waits, [35.0, 5.0, 5.0])
        self.assertNotIn(None, waits)

    def test_unconfirmed_cleanup_reported_uncertain_single_call(self):
        for req, outcome, uncertain in ((create_req(), "outcome_unknown", True), (assign_req(), "outcome_unknown", True),
                                        ({"operation": "probe"}, "failed", False)):
            proc = self._proc([subprocess.TimeoutExpired("docker", t) for t in (35, 5, 5)])
            with mock.patch.object(c.subprocess, "Popen", return_value=proc) as popen, mock.patch.object(c.os, "killpg"):
                rep = c.execute(raw(req), SECRET, SCOPE, runner=c.popen_runner)
            self.assertEqual(popen.call_count, 1)                                # one call, never retried
            self.assertEqual((rep["error_class"], rep["outcome"], rep["uncertain"], rep["ok"]),
                             ("cleanup_unconfirmed", outcome, uncertain, False))
            self.assertNotIn("result", rep)
            assert_clean(self, rep)

    def test_normal_completion(self):
        proc = self._proc([(b"out", b"err")]); proc.returncode = 0
        with mock.patch.object(c.subprocess, "Popen", return_value=proc), mock.patch.object(c.os, "killpg") as killpg:
            self.assertEqual(c.popen_runner(["/usr/bin/docker"], {}, b"", 35.0), (0, b"out", b"err", False))
        killpg.assert_not_called()


class PolicyTests(unittest.TestCase):
    def test_launcher_policy_exact(self):
        # Published copy: the policy file and its BWS project/secret reference ids stay on the host (public bridge).
        path = HERE / "oms-controller.policy.json"
        if not path.exists():
            self.skipTest("host launcher policy not present (kept off the public bridge)")
        policy = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(set(policy), {"project_id", "secrets", "command"})
        self.assertEqual(list(policy["secrets"]), ["PGPASSWORD"])
        self.assertEqual(policy["command"], ["/usr/bin/python3", "-I", "-B", "/usr/local/libexec/sam-oms-control-client.py"])



# ---- controller_assign_reviewer (OMS-009 controller path) ----------------------------------------------------------
OMS009 = (HERE / "inputs" / "009_controller_control.sql").read_text(encoding="utf-8")
BASELINE_SHA256 = {  # the installed client's templates before this operation was added
    "AUTH_GUARD": "a67c07693c0c4b024d1c4c0b20b9baf517a6c3331a387d63983d7823097b7433",
    "PROBE_SQL": "ef399939bbe68c595d418c12696739dde3fd402fc6ffd6ea2815bc16c6f77949",
    "CREATE_SQL": "23e0180b1e61bcd02b7157cccb048adf79e19a0c341b19c195c199e4f45546b6",
    "ASSIGN_SQL": "a017df9c4413bd51fb718170f30d99c8827b62fa9648007333d18fb34d8d3d97",
    "_DECODE": "3e47207824687b16f869893c33383bcfc5f3b581a3faac9d193ebd1c8a36f341"}
GOOD_CTL = {"contract": "v1", "review_assignment_id": HEXID2, "work_item_id": WI, "attempt_id": AT,
            "reviewer_deployment_id": REV, "reviewer_principal_id": HEXID, "criteria_version": 1, "due_at": None,
            "status": "pending"}
BAD_CTL = dict(
    BAD_ASSIGN,
    contract=("v2", "V1", "", None, True, 1, ["v1"]),
    reviewer_deployment_id=BAD_UUIDS + (EXE, HEXID),                     # valid UUID but not the scoped reviewer
    due_at=("2026-12-04T00:00:00+00:00", 0, False, ["x"]))               # request had no due_at


def ctl_req(**over):
    return assign_req(operation="controller_assign_reviewer", **over)


def sql009_signature(name):
    m = re.search(r"CREATE FUNCTION oms\." + name + r"\((.*?)\)\s+RETURNS", OMS009, re.S)
    params = []
    for p in re.split(r",\s*(?=p_)", " ".join(m.group(1).split())):
        dm = re.match(r"(p_\w+) (.+?)(?: DEFAULT (.+))?$", p)
        typ = {"timestamp with time zone": "timestamptz", "integer": "int4"}.get(dm.group(2), dm.group(2))
        params.append((dm.group(1), typ, dm.group(3)))
    return params


class ControllerAssignReviewerTests(unittest.TestCase):
    ARGS = c.validate_request(ctl_req(), SCOPE)[1]

    def test_existing_operations_unchanged(self):
        import hashlib
        for name, digest in BASELINE_SHA256.items():
            self.assertEqual(hashlib.sha256(getattr(c, name).encode()).hexdigest(), digest, name)
        self.assertEqual(c.SQL_BY_OP["create_pipeline_task"], c.CREATE_SQL)
        self.assertEqual(c.SQL_BY_OP["assign_reviewer"], c.ASSIGN_SQL)
        for op, req in (("create_pipeline_task", create_req()), ("assign_reviewer", assign_req())):
            self.assertIn("oms." + op + "(", c.build_sql(*c.validate_request(req, SCOPE)))

    def test_signature_matches_deployed_oms009(self):
        sig = sql009_signature("controller_assign_reviewer")
        self.assertEqual(client_call(c.CONTROLLER_ASSIGN_SQL), [(n, t) for n, t, _ in sig])
        self.assertEqual(",".join(t for _, t, _ in sig), "text,uuid,uuid,uuid,int4,timestamptz")
        self.assertEqual(sig[-1][2], "NULL")
        self.assertEqual(len(re.findall(r"\boms\.\w+\(", c.CONTROLLER_ASSIGN_SQL)), 1)
        self.assertIn("REVOKE ALL ON FUNCTION oms.controller_assign_reviewer(text, uuid, uuid, uuid, integer, "
                      "timestamp with time zone) FROM PUBLIC;", OMS009)
        self.assertIsNone(self.ARGS["due_at"])

    def test_validation_and_scope_same_as_assign(self):
        op, args = c.validate_request(ctl_req(), SCOPE)
        self.assertEqual((op, args), ("controller_assign_reviewer", c.validate_request(assign_req(), SCOPE)[1]))
        for bad, cls in ((ctl_req(reviewer_deployment_id=EXE), "scope_mismatch"),
                         (ctl_req(reviewer_deployment_id=HEXID), "scope_mismatch"),
                         (ctl_req(extra=1), "unexpected_or_missing_keys"),
                         (ctl_req(criteria_version=0), "invalid_int"),
                         (ctl_req(idempotency_key="short"), "invalid_idempotency_key")):
            with self.assertRaises(c.Reject) as ctx:
                c.validate_request(bad, SCOPE)
            if cls != "invalid_int":
                self.assertEqual(ctx.exception.error_class, cls)
        with self.assertRaises(c.Reject) as ctx:
            c.validate_request(ctl_req(), None)
        self.assertEqual(ctx.exception.error_class, "scope_unavailable")
        r = FakeRunner(out=enc(GOOD_CTL))
        rep = run(ctl_req(), r, scope=None)
        self.assertEqual((rep["outcome"], rep["error_class"], r.calls), ("rejected", "scope_unavailable", []))
        rep = run(ctl_req(reviewer_deployment_id=EXE), r)
        self.assertEqual((rep["outcome"], rep["error_class"], r.calls), ("rejected", "scope_mismatch", []))
        with self.assertRaises(c.Reject):
            c.validate_request({"operation": "oms.controller_assign_reviewer"}, SCOPE)

    def test_sql_is_guarded_single_call(self):
        sql = c.build_sql("controller_assign_reviewer", self.ARGS)
        self.assertTrue(sql.startswith(c.AUTH_GUARD))
        self.assertLess(sql.index("END\n$sam_guard$;"), sql.index("oms.controller_assign_reviewer("))
        self.assertEqual(re.findall(r"\boms\.\w+\(", sql), ["oms.controller_assign_reviewer("])
        self.assertNotIn("oms.assign_reviewer(", sql)
        self.assertNotIn("\\", sql)
        payload = json.loads(base64.b64decode(re.search(r"decode\('([A-Za-z0-9+/=]+)'", sql).group(1)))
        self.assertEqual(payload, self.ARGS)

    def test_result_validation(self):
        self.assertEqual(c.parse_result("controller_assign_reviewer", self.ARGS, enc(GOOD_CTL)), GOOD_CTL)
        due = c.validate_request(ctl_req(due_at="2030-01-01T00:00:00Z"), SCOPE)[1]
        self.assertEqual(c.parse_result("controller_assign_reviewer", due,
                                        enc(dict(GOOD_CTL, due_at="2030-01-01T00:00:00+00:00")))["status"], "pending")
        with self.assertRaises(c.Reject):
            c.parse_result("controller_assign_reviewer", due, enc(GOOD_CTL))         # due_at requested, null returned
        with self.assertRaises(c.Reject):                                             # old-shape result is not accepted
            c.parse_result("controller_assign_reviewer", self.ARGS, enc(GOOD_ASSIGN))
        ResultValidationTests._each_bad_field(self, "controller_assign_reviewer", GOOD_CTL, BAD_CTL, self.ARGS, ctl_req())

    def test_execute_success_and_failure_classes(self):
        r = FakeRunner(out=enc(GOOD_CTL))
        rep = run(ctl_req(), r)
        self.assertEqual((rep["ok"], rep["operation"], rep["outcome"], rep["result"]), (True, "controller_assign_reviewer", "succeeded", GOOD_CTL))
        self.assertEqual(r.calls[0][0], c.build_argv())
        self.assertNotIn(SECRET, json.dumps(rep))
        rep = run(ctl_req(), FakeRunner(rc=3, err=b"psql:<stdin>:20: ERROR:  42501\n"))
        self.assertEqual((rep["outcome"], rep["sqlstate"], rep["uncertain"]), ("failed", "42501", False))
        rep = run(ctl_req(), FakeRunner(timed_out=True))
        self.assertEqual((rep["outcome"], rep["uncertain"]), ("outcome_unknown", True))


# ---- controller_reserve_slot / controller_release_slot (OMS-009 lease path) ------------------------------------------
ROUTE, LEASE, ASG = "77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888", "99999999-9999-4999-8999-999999999999"


def reserve_req(**over):
    r = {"operation": "controller_reserve_slot", "idempotency_key": "ctl-reserve-0000000001", "work_item_id": WI,
         "operation_kind": "execute", "deployment_id": EXE, "model_route_id": ROUTE, "lease_seconds": 900, "candidate_id": ASG}
    r.update(over)
    return r


def release_req(**over):
    r = {"operation": "controller_release_slot", "idempotency_key": "ctl-release-0000000001", "lease_id": LEASE,
         "fence": 1, "outcome": "completed"}
    r.update(over)
    return r


GOOD_RESERVE = {"contract": "v1", "outcome": "reserved", "lease_id": LEASE, "fence": 1,
                "lease_expires_at": "2026-12-04T12:00:00+00:00", "work_item_id": WI, "operation_kind": "execute",
                "assignment_id": ASG, "review_assignment_id": None, "agent_deployment_id": EXE, "attempt_id": None,
                "subject_hash": None, "prior_attempt_number": 0, "resume_of_lease_id": None, "resume_checkpoint_id": None}
GOOD_RELEASE = {"contract": "v1", "lease_id": LEASE, "fence": 1, "outcome": "completed", "attempt_id": AT,
                "released_at": "2026-12-04T12:00:00+00:00"}


class ControllerLeaseTests(unittest.TestCase):
    RES = c.validate_request(reserve_req(), SCOPE)[1]
    REL = c.validate_request(release_req(), SCOPE)[1]

    def test_signatures_match_deployed_oms009(self):
        for name, tmpl, types in (("controller_reserve_slot", c.RESERVE_SQL, "text,uuid,text,uuid,uuid,int4,uuid"),
                                  ("controller_release_slot", c.RELEASE_SQL, "text,uuid,int8,text")):
            sig = sql009_signature(name)
            norm = [(n, {"bigint": "int8"}.get(t, t)) for n, t, _ in sig]
            self.assertEqual(client_call(tmpl), norm, name)
            self.assertEqual(",".join(t for _, t in norm), types)
            self.assertEqual(re.findall(r"\boms\.\w+\(", tmpl), ["oms." + name + "("])
        self.assertIn("p_outcome NOT IN ('not_started', 'aborted_before_attempt', 'completed', 'paused',", OMS009)
        for o in c.RELEASE_OUTCOMES:
            self.assertIn("'" + o + "'", OMS009)

    def test_reserve_scope_and_validation(self):
        self.assertEqual(self.RES["deployment_id"], EXE)
        for bad, cls in ((reserve_req(deployment_id=REV), "scope_mismatch"),            # reviewer cannot be leased to execute
                         (reserve_req(deployment_id=HEXID), "scope_mismatch"),
                         (reserve_req(operation_kind="review"), "operation_kind_not_allowed"),
                         (reserve_req(lease_seconds=59), "invalid_integer"),
                         (reserve_req(lease_seconds=3601), "invalid_integer"),
                         (reserve_req(lease_seconds=True), "invalid_integer"),
                         (reserve_req(candidate_id="x"), "invalid_uuid"),
                         (reserve_req(extra=1), "unexpected_or_missing_keys")):
            with self.assertRaises(c.Reject) as ctx:
                c.validate_request(bad, SCOPE)
            if cls != "invalid_uuid":
                self.assertEqual(ctx.exception.error_class, cls, bad)
        r = FakeRunner(out=enc(GOOD_RESERVE))
        self.assertEqual(run(reserve_req(deployment_id=REV), r)["error_class"], "scope_mismatch"); self.assertEqual(r.calls, [])
        self.assertEqual(run(reserve_req(), r, scope=None)["error_class"], "scope_unavailable"); self.assertEqual(r.calls, [])

    def test_release_validation(self):
        for o in c.RELEASE_OUTCOMES:
            self.assertEqual(c.validate_request(release_req(outcome=o), SCOPE)[1]["outcome"], o)
        for bad in (release_req(outcome="done"), release_req(fence=0), release_req(fence=True), release_req(lease_id="x"),
                    release_req(extra=1)):
            with self.assertRaises(c.Reject):
                c.validate_request(bad, SCOPE)

    def test_guarded_single_call(self):
        for op, args in (("controller_reserve_slot", self.RES), ("controller_release_slot", self.REL)):
            sql = c.build_sql(op, args)
            self.assertTrue(sql.startswith(c.AUTH_GUARD))
            self.assertEqual(re.findall(r"\boms\.\w+\(", sql), ["oms." + op + "("])
            payload = json.loads(base64.b64decode(re.search(r"decode\('([A-Za-z0-9+/=]+)'", sql).group(1)))
            self.assertEqual(payload, args)

    def test_reserve_results(self):
        self.assertEqual(c.parse_result("controller_reserve_slot", self.RES, enc(GOOD_RESERVE)), GOOD_RESERVE)
        self.assertEqual(c.parse_result("controller_reserve_slot", self.RES, enc({"outcome": "busy"})), {"outcome": "busy"})
        self.assertEqual(c.parse_result("controller_reserve_slot", self.RES, enc(dict(GOOD_RESERVE, replayed=True))), GOOD_RESERVE)
        bad_map = {"lease_id": BAD_UUIDS, "fence": (0, -1, True, "1", None),
                   "outcome": ("busy", "RESERVED", None), "contract": ("v2", None),
                   "work_item_id": (HEXID,), "assignment_id": (HEXID,), "agent_deployment_id": (REV,),
                   "operation_kind": ("review",), "attempt_id": (AT,), "review_assignment_id": (HEXID,),
                   "subject_hash": ("a" * 64,), "prior_attempt_number": (1, True, None), "resume_of_lease_id": (HEXID,),
                   "lease_expires_at": (None, 1)}
        ResultValidationTests._each_bad_field(self, "controller_reserve_slot", GOOD_RESERVE, bad_map, self.RES, reserve_req())
        for weird in ({"outcome": "busy", "x": 1}, dict(GOOD_RESERVE, replayed=False), dict(GOOD_RESERVE, extra=1)):
            with self.assertRaises(c.Reject):
                c.parse_result("controller_reserve_slot", self.RES, enc(weird))

    def test_release_results(self):
        self.assertEqual(c.parse_result("controller_release_slot", self.REL, enc(GOOD_RELEASE)), GOOD_RELEASE)
        ns = c.validate_request(release_req(outcome="not_started"), SCOPE)[1]
        self.assertEqual(c.parse_result("controller_release_slot", ns,
                                        enc(dict(GOOD_RELEASE, outcome="not_started", attempt_id=None)))["outcome"], "not_started")
        bad_map = {"lease_id": (HEXID,), "fence": (2, True), "outcome": ("failed", "not_started"),
                   "attempt_id": (None, "x"), "released_at": (None, 5), "contract": ("v2",)}
        ResultValidationTests._each_bad_field(self, "controller_release_slot", GOOD_RELEASE, bad_map, self.REL, release_req())

    def test_execute_end_to_end_fake(self):
        rep = run(reserve_req(), FakeRunner(out=enc(GOOD_RESERVE)))
        self.assertEqual((rep["ok"], rep["outcome"], rep["result"]["lease_id"]), (True, "succeeded", LEASE))
        rep = run(release_req(), FakeRunner(rc=3, err=b"psql:<stdin>:20: ERROR:  SAM02\n"))
        self.assertEqual((rep["outcome"], rep["sqlstate"], rep["uncertain"]), ("failed", "SAM02", False))

if __name__ == "__main__":
    unittest.main()
