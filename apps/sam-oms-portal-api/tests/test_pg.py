"""Read-only transaction factory against a fake DB-API driver (no database)."""
import pytest

from sam_oms_portal_api.pg import (BEGIN_SQL, ROLLBACK_SQL, SET_TIMEOUTS_SQL, SET_TXN_SQL,
                                   ConnectionSecret, ReadOnlyTransactionFactory, Timeouts)
from sam_oms_portal_api.repository import PgRepositoryFactory, RepositoryUnavailable

LOGIN = "sam_login_portal_reader"
SECRET = ConnectionSecret("172.18.0.2", 5432, "sam_operational", LOGIN, "s3cr3t-value")


class DriverError(Exception):
    def __init__(self, sqlstate, message="host=172.18.0.2 user=x password=s3cr3t-value"):
        super().__init__(message)
        self.sqlstate = sqlstate


class FakeCursor:
    def __init__(self, conn):
        self.conn, self.description, self._rows = conn, None, []

    def execute(self, sql, params=None):
        self.conn.log.append((sql, params))
        if self.conn.fail_on and self.conn.fail_on in sql:
            raise DriverError(self.conn.fail_state)
        if "statement_timestamp" in sql:
            self.description, self._rows = [("observed_at",)], [("2026-12-04T12:00:00Z",)]
        elif "portal_authorized_workspaces" in sql:
            self.description, self._rows = [("workspace_id",)], [("ws-1",)]
        else:
            self.description, self._rows = None, []

    def fetchall(self):
        return self._rows


class FakeConn:
    def __init__(self, fail_on=None, fail_state="57014"):
        self.log, self.closed, self.fail_on, self.fail_state = [], False, fail_on, fail_state

    def cursor(self):
        return FakeCursor(self)

    def close(self):
        self.closed = True


def factory(conn, secret=SECRET, timeouts=Timeouts(), connect=None):
    seen = {}

    def _connect(sec, timeout):
        seen["timeout"] = timeout
        return conn

    return ReadOnlyTransactionFactory(lambda: secret, LOGIN, connect=connect or _connect, timeouts=timeouts), seen


def test_exact_statement_order_and_always_rollback():
    conn = FakeConn()
    txn, seen = factory(conn)
    with PgRepositoryFactory(txn)() as repo:
        assert repo.authorized_workspace_ids("a0000000-0000-4000-8000-000000000001") == ["ws-1"]
    sqls = [s for s, _ in conn.log]
    assert sqls[0] == BEGIN_SQL
    assert sqls[1] == SET_TXN_SQL and "READ ONLY" in SET_TXN_SQL and "REPEATABLE READ" in SET_TXN_SQL
    assert sqls[2] == SET_TIMEOUTS_SQL
    assert conn.log[2][1] == {"statement": "3000ms", "lock": "1000ms", "idle": "5000ms"}
    assert "portal_authorized_workspaces" in sqls[3]
    assert sqls[-1] == ROLLBACK_SQL and conn.closed
    assert not any("COMMIT" in s.upper() for s in sqls)
    assert seen["timeout"] == 3


def test_timeouts_are_local_to_the_transaction():
    assert SET_TIMEOUTS_SQL.count(", true)") == 3


def test_statement_timeout_maps_to_unavailable_without_driver_text():
    conn = FakeConn(fail_on="portal_list_projects", fail_state="57014")
    txn, _ = factory(conn)
    with pytest.raises(RepositoryUnavailable) as info:
        with PgRepositoryFactory(txn)() as repo:
            repo.list_projects("a0000000-0000-4000-8000-000000000001", None, 10)
    assert info.value.sqlstate == "57014"
    assert "s3cr3t" not in str(info.value) and "172.18" not in str(info.value)
    assert info.value.__cause__ is None and info.value.__suppress_context__
    assert conn.log[-1][0] == ROLLBACK_SQL and conn.closed


def test_read_only_violation_surfaces_25006():
    conn = FakeConn(fail_on="portal_list_tasks", fail_state="25006")
    txn, _ = factory(conn)
    with pytest.raises(RepositoryUnavailable) as info:
        with PgRepositoryFactory(txn)() as repo:
            repo.list_tasks("a0000000-0000-4000-8000-000000000001", None, None, 10)
    assert info.value.sqlstate == "25006"


def test_setup_failure_still_rolls_back_and_closes():
    conn = FakeConn(fail_on="READ ONLY", fail_state="25001")
    txn, _ = factory(conn)
    with pytest.raises(RepositoryUnavailable):
        with txn():
            pass
    assert conn.log[-1][0] == ROLLBACK_SQL and conn.closed


def test_connect_failure_hides_driver_message():
    def boom(sec, timeout):
        raise DriverError("08001")
    txn, _ = factory(FakeConn(), connect=boom)
    with pytest.raises(RepositoryUnavailable) as info:
        with txn():
            pass
    assert info.value.sqlstate == "08001" and "s3cr3t" not in repr(info.value)


def test_wrong_login_is_refused_before_connecting():
    called = []
    other = ConnectionSecret("h", 5432, "sam_operational", "sam_login_codex", "pw")
    txn, _ = factory(FakeConn(), secret=other, connect=lambda s, t: called.append(1))
    with pytest.raises(RepositoryUnavailable) as info:
        with txn():
            pass
    assert info.value.sqlstate == "28000" and called == []


def test_secret_repr_hides_values():
    text = repr(SECRET) + str(SECRET)
    assert "s3cr3t" not in text and "172.18" not in text and "sam_operational" not in text


@pytest.mark.parametrize("kwargs", [dict(connect_s=0), dict(statement_ms=50), dict(lock_ms=5000),
                                    dict(idle_in_transaction_ms=1000)])
def test_timeout_bounds(kwargs):
    with pytest.raises(ValueError):
        Timeouts(**kwargs)


def test_expected_login_must_be_sam_login():
    with pytest.raises(ValueError):
        ReadOnlyTransactionFactory(lambda: SECRET, "postgres")
