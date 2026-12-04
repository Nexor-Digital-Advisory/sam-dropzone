import os
import sqlite3
import stat
from datetime import datetime, timedelta, timezone

import pytest

from sam_oms_portal_api.session_store import (MemorySessionStore, SqliteSessionStore, token_digest,
                                              token_from_cookie)

NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
HUMAN = "a0000000-0000-4000-8000-000000000001"


@pytest.fixture
def db(tmp_path):
    return tmp_path / "sessions.db"


def test_file_created_0600_and_only_digests_stored(db):
    store = SqliteSessionStore(db, clock=lambda: NOW)
    token = store.create(HUMAN)
    assert stat.S_IMODE(os.stat(db).st_mode) == 0o600
    raw = db.read_bytes()
    assert token.encode() not in raw
    rows = sqlite3.connect(db).execute("SELECT token_sha256, human_principal_id FROM portal_session").fetchall()
    assert rows == [(token_digest(token), HUMAN)]


def test_survives_restart(db):
    token = SqliteSessionStore(db, clock=lambda: NOW).create(HUMAN)
    reopened = SqliteSessionStore(db, clock=lambda: NOW)
    assert reopened.resolve(token).human_principal_id == HUMAN


def test_expiry_and_revocation(db):
    store = SqliteSessionStore(db, ttl=timedelta(hours=1), clock=lambda: NOW)
    token = store.create(HUMAN)
    assert store.resolve(token, now=NOW + timedelta(minutes=59)) is not None
    assert store.resolve(token, now=NOW + timedelta(hours=1)) is None
    other = store.create(HUMAN)
    assert store.revoke(other) is True and store.resolve(other) is None
    assert store.revoke(other) is False


def test_revoke_principal_and_purge(db):
    store = SqliteSessionStore(db, ttl=timedelta(hours=1), clock=lambda: NOW)
    a, b = store.create(HUMAN), store.create(HUMAN)
    assert store.revoke_principal(HUMAN) == 2
    assert store.resolve(a) is None and store.resolve(b) is None
    store.create(HUMAN)
    assert store.purge_expired(now=NOW + timedelta(hours=2)) == 3


def test_rejects_group_or_world_readable_file(db):
    db.touch(mode=0o644)
    os.chmod(db, 0o644)
    with pytest.raises(PermissionError):
        SqliteSessionStore(db)


def test_missing_directory_is_an_error(tmp_path):
    with pytest.raises(FileNotFoundError):
        SqliteSessionStore(tmp_path / "nope" / "sessions.db")


@pytest.mark.parametrize("bad", ["", "not-a-uuid", "A0000000-0000-4000-8000-000000000001", None])
def test_principal_must_be_lowercase_uuid(db, bad):
    with pytest.raises(ValueError):
        SqliteSessionStore(db).create(bad)


@pytest.mark.parametrize("cls", ["sqlite", "memory"])
def test_activation_is_single_use_and_expires(db, cls):
    store = SqliteSessionStore(db, clock=lambda: NOW) if cls == "sqlite" else MemorySessionStore(clock=lambda: NOW)
    code = store.create_activation(HUMAN)
    token = store.redeem_activation(code, now=NOW + timedelta(minutes=1))
    assert token and store.resolve(token, now=NOW + timedelta(minutes=1)).human_principal_id == HUMAN
    assert store.redeem_activation(code, now=NOW + timedelta(minutes=1)) is None
    late = store.create_activation(HUMAN)
    assert store.redeem_activation(late, now=NOW + timedelta(minutes=6)) is None
    assert store.redeem_activation("forged", now=NOW) is None
    assert store.redeem_activation("x" * 300, now=NOW) is None


def test_activation_code_not_stored_in_clear(db):
    store = SqliteSessionStore(db, clock=lambda: NOW)
    code = store.create_activation(HUMAN)
    assert code.encode() not in db.read_bytes()


def test_overlong_token_rejected_without_lookup(db):
    assert SqliteSessionStore(db).resolve("x" * 300) is None


def test_cookie_parsing():
    assert token_from_cookie("a=1; sam_portal_session=tok; b=2") == "tok"
    assert token_from_cookie("sam_portal_session=") is None
    assert token_from_cookie(None) is None
