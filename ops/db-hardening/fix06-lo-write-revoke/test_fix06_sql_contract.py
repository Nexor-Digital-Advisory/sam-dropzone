"""Static contract of FIX-06 (no database). Run: python -m pytest -q -p no:cacheprovider ops/db-hardening/fix06-lo-write-revoke"""
import json
from pathlib import Path
import re

import pytest

HERE = Path(__file__).resolve().parent
APPLY = HERE / "fix06_revoke_public_lo_write.sql"
ROLLBACK = HERE / "fix06_revoke_public_lo_write_rollback.sql"
VERIFY = HERE / "fix06_verify.sql"
WRITE = ["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)",
         "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)",
         "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]
CANDIDATES = WRITE + ["pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]
READ = ["lo_open", "loread", "lo_get", "lo_lseek", "lo_tell", "lo_close", "lo_export"]
LOCK = "pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public'))"


def body(path):
    return "\n".join(line for line in path.read_text(encoding="utf-8").splitlines() if not line.lstrip().startswith("--"))


def candidates(path):
    m = re.search(r"'(\[\"pg_catalog\.lo_creat\(integer\)\".*?\])'", body(path), re.S)
    return json.loads(m.group(1))


def test_candidate_list_is_the_write_functions_and_identical_everywhere():
    assert candidates(APPLY) == CANDIDATES
    assert candidates(VERIFY) == CANDIDATES
    for name in READ:
        assert not any(c.split(".")[1].startswith(name + "(") for c in CANDIDATES), name


def test_apply_revokes_only_from_public_and_grants_nothing():
    text = body(APPLY)
    assert not re.search(r"\bGRANT\b", text)
    assert re.findall(r"REVOKE [A-Z ]+ON FUNCTION %s FROM (\w+)", text) == ["PUBLIC"]
    assert "WHERE a.grantee = 0" not in text          # the target comes from the real ACL capture below
    assert "bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE')" in text
    assert "aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))" in text
    assert "is not exactly its prior ACL minus PUBLIC" in text
    assert "a non-superuser role can still execute a large-object write function" in text
    assert "has a grant to a named role" in text               # named grants are refused, never revoked here


def test_rollback_restores_only_the_recorded_set_to_public():
    text = body(ROLLBACK)
    assert not re.search(r"\bREVOKE\b", text)
    assert re.findall(r"GRANT [A-Z ]+ON FUNCTION %s TO (\w+)", text) == ["PUBLIC"]
    assert "event_payload -> 'revoked'" in text
    for msg in ("is not the latest FIX-06 apply", "already rolled back (no replay)", "ACL drift on",
                "not restored to its recorded pre-state", "rollback audit event missing",
                "payload is inconsistent with the fixed candidate list"):
        assert msg in text, msg
    assert "ORDER BY (event_payload ->> 'txid')::bigint DESC LIMIT 1" in text and "occurred_at DESC" not in text
    assert candidates(ROLLBACK) == CANDIDATES
    assert "current_setting('sam.fix06_candidates')::jsonb ? (x ->> 'function')" in text   # GRANT list re-filtered


def test_verify_status_requires_every_condition():
    text = body(VERIFY)
    applied = re.search(r"CASE WHEN (.*?) THEN 'applied'", text, re.S).group(1)
    for cond in ("db_ok", "inventory_complete", "public_n = 0", "reach_n = 0", "lo_n = 0", "unrestored_apply"):
        assert cond in applied, cond
    assert "'inconsistent'" in text and "'failed'" in text
    assert "ORDER BY (event_payload ->> 'txid')::bigint DESC LIMIT 1" in text


@pytest.mark.parametrize("path", [APPLY, ROLLBACK])
def test_guards_shared_by_apply_and_rollback(path):
    text = body(path)
    assert text.index("SET TRANSACTION ISOLATION LEVEL READ COMMITTED;") < text.index(LOCK)
    assert "must run at READ COMMITTED" in text
    assert "run with psql -1" in text and "pg_backend_pid()" in text
    # one transaction: the marker set with the lock is checked against this transaction's txid
    assert "pg_catalog.set_config('sam.fix06_txn', pg_catalog.txid_current()::text, true)" in text
    assert "current_setting('sam.fix06_txn', true) IS DISTINCT FROM pg_catalog.txid_current()::text" in text
    # the exact advisory lock tag (database, both key halves, exclusive)
    for part in ("mode = 'ExclusiveLock'", "objsubid = 1", "classid = ((k >> 32) & 4294967295)::oid", "objid = (k & 4294967295)::oid"):
        assert part in text, part
    # authenticated, session and current identity
    assert "session_user <> 'sam_admin' OR current_user <> 'sam_admin'" in text
    assert "(SELECT usename FROM pg_stat_activity WHERE pid = pg_backend_pid()) IS DISTINCT FROM 'sam_admin'" in text
    assert "AND principal_type = 'human' AND status = 'active' FOR SHARE" in text
    assert "LOCK TABLE pg_catalog.pg_proc IN SHARE MODE;" in text
    assert "current_database() <> 'sam_operational'" in text
    assert "principal_type = 'human' AND status = 'active'" in text
    assert "SET LOCAL ROLE sam_oms_owner;" in text and "oms_private.append_audit(" in text
    assert text.index("oms_private.append_audit(") < text.index("ON FUNCTION %s")   # audited in the same transaction
    assert "pg_catalog.txid_current()::text" in text


@pytest.mark.parametrize("path", [APPLY, ROLLBACK, VERIFY])
def test_independent_of_oms010_and_the_ledger(path):
    text = body(path)
    assert "schema_migrations" not in text
    assert "portal" not in text.lower()
    assert "oms010" not in text.lower() and "010" not in re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}", "", text)


def test_apply_refuses_when_large_objects_or_code_depend_on_the_write_path():
    text = body(APPLY)
    assert "LOCK TABLE pg_catalog.pg_largeobject_metadata IN SHARE MODE;" in text
    assert "FROM pg_largeobject_metadata" in text and "large objects exist" in text
    assert text.count("concurrent write transactions in %; run in a quiet window") == 2   # before REVOKE and before commit
    assert text.index("concurrent write transactions") < text.index("ON FUNCTION %s") < text.rindex("concurrent write transactions")
    assert "a.backend_xid IS NOT NULL" in text
    for scanned in ("p.prosrc ~* pat", "p.prosqlbody IS NOT NULL AND pg_get_functiondef(p.oid) ~* pat", "pg_get_ruledef(rw.oid) ~* pat",
                    "pg_get_expr(d.adbin, d.adrelid) ~* pat", "pg_get_constraintdef(k2.oid) ~* pat", "pg_get_indexdef(i.indexrelid) ~* pat",
                    "pg_get_expr(pl.polqual, pl.polrelid)", "pg_get_triggerdef(t.oid) ~* pat"):
        assert scanned in text, scanned
    assert "a stored definition calls a large-object write function" in text
    assert "the lo extension (lo_manage) is present" in text
    assert "C/internal routines exist and cannot be scanned" in text
    assert "superuser-owned SECURITY DEFINER routines exist" in text
    assert "nothing to revoke" in text


def test_verify_is_read_only():
    text = body(VERIFY)
    assert text.lstrip().startswith("BEGIN TRANSACTION READ ONLY;") and text.rstrip().endswith("ROLLBACK;")
    assert not re.search(r"\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b", text)


@pytest.mark.parametrize("path", [APPLY, ROLLBACK, VERIFY])
def test_no_secrets(path):
    text = path.read_text(encoding="utf-8")
    assert not re.search(r"(?i)password|BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?://", text)
