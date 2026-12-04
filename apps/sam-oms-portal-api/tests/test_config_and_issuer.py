import io
import json
import os
import stat
from datetime import datetime, timezone

import pytest

from sam_oms_portal_api import issue_session
from sam_oms_portal_api.config import ConfigError, load_config, take_db_password

BASE = {"SAM_PORTAL_DB_HOST": "172.18.0.2", "SAM_PORTAL_DB_USER": "sam_login_portal_reader",
        "SAM_PORTAL_SESSION_DB": "/var/lib/sam-portal-api/sessions.db", "SAM_PORTAL_PORT": "18790"}
HUMAN = "a0000000-0000-4000-8000-000000000001"
NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)


def test_defaults():
    cfg = load_config(BASE)
    assert (cfg.bind, cfg.port, cfg.unix_socket) == ("127.0.0.1", 18790, None)
    assert (cfg.timeouts.statement_ms, cfg.timeouts.lock_ms, cfg.timeouts.idle_in_transaction_ms) == (3000, 1000, 5000)
    assert cfg.db_name == "sam_operational" and cfg.db_port == 5432
    assert cfg.session_ttl.total_seconds() == 28800


def test_unix_socket_mode():
    env = dict(BASE, SAM_PORTAL_SOCKET="/run/sam-portal-api/api.sock")
    env.pop("SAM_PORTAL_PORT")
    cfg = load_config(env)
    assert cfg.unix_socket == "/run/sam-portal-api/api.sock" and cfg.bind is None


@pytest.mark.parametrize("override", [
    {"SAM_PORTAL_BIND": "0.0.0.0"}, {"SAM_PORTAL_BIND": "100.73.243.107"},
    {"SAM_PORTAL_DB_USER": "postgres"}, {"SAM_PORTAL_DB_USER": "sam_admin"},
    {"SAM_PORTAL_SESSION_DB": "relative.db"}, {"SAM_PORTAL_STATEMENT_TIMEOUT_MS": "0"},
    {"SAM_PORTAL_LOCK_TIMEOUT_MS": "9000"}, {"SAM_PORTAL_SOCKET": "/run/x.sock"},
    {"SAM_PORTAL_DB_HOST": ""}, {"SAM_PORTAL_PORT": "70000"}])
def test_invalid_config_refused(override):
    with pytest.raises(ConfigError):
        load_config(dict(BASE, **override))


def test_password_taken_once_and_removed():
    env = {"SAM_PORTAL_DB_PASSWORD": "pw"}
    assert take_db_password(env) == "pw" and "SAM_PORTAL_DB_PASSWORD" not in env
    with pytest.raises(ConfigError):
        take_db_password(env)


class Tty(io.StringIO):
    def isatty(self):
        return True


def test_issuer_prints_code_only_to_tty_and_audits(tmp_path):
    db, audit = str(tmp_path / "s.db"), str(tmp_path / "audit.jsonl")
    out = Tty()
    assert issue_session.main(["--session-db", db, "--audit-log", audit, "--principal", HUMAN],
                              out=out, clock=lambda: NOW) == 0
    code = out.getvalue().split("code=")[1].strip()
    assert stat.S_IMODE(os.stat(audit).st_mode) == 0o600
    record = json.loads(open(audit).read().strip())
    assert record["action"] == "issue_activation" and record["principal"] == HUMAN
    assert record["expires_at"] == "2026-12-04T12:05:00+00:00" and "uid" in record["operator"]
    assert code not in open(audit).read()


def test_issuer_refuses_non_tty(tmp_path):
    out = io.StringIO()
    rc = issue_session.main(["--session-db", str(tmp_path / "s.db"), "--audit-log", str(tmp_path / "a.jsonl"),
                             "--principal", HUMAN], out=out)
    assert rc == 2 and out.getvalue() == ""


def test_issuer_revoke_is_audited(tmp_path):
    db, audit = str(tmp_path / "s.db"), str(tmp_path / "a.jsonl")
    from sam_oms_portal_api.session_store import SqliteSessionStore
    SqliteSessionStore(db).create(HUMAN)
    out = io.StringIO()
    assert issue_session.main(["--session-db", db, "--audit-log", audit, "--revoke-principal", HUMAN], out=out) == 0
    assert "revoked 1" in out.getvalue()
    assert json.loads(open(audit).read())["action"] == "revoke_principal"


def test_issuer_rejects_bad_principal_and_relative_audit(tmp_path):
    assert issue_session.main(["--session-db", str(tmp_path / "s.db"), "--audit-log", str(tmp_path / "a"),
                               "--principal", "nope"], out=Tty()) == 2
    assert issue_session.main(["--session-db", str(tmp_path / "s.db"), "--audit-log", "a.jsonl",
                               "--principal", HUMAN], out=Tty()) == 2


def test_issuer_refuses_world_readable_audit_log(tmp_path):
    audit = tmp_path / "a.jsonl"
    audit.touch()
    os.chmod(audit, 0o644)
    with pytest.raises(PermissionError):
        issue_session.main(["--session-db", str(tmp_path / "s.db"), "--audit-log", str(audit),
                            "--principal", HUMAN], out=Tty())
