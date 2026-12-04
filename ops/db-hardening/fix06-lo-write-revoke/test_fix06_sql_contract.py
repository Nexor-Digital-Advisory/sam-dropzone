"""Static contract of FIX-06 (no database). Run: python -m pytest -q -p no:cacheprovider ops/db-hardening/fix06-lo-write-revoke"""
import json
from pathlib import Path
import re

import pytest

HERE = Path(__file__).resolve().parent
APPLY = HERE / "fix06_revoke_public_lo_write.sql"
ROLLBACK = HERE / "fix06_revoke_public_lo_write_rollback.sql"
VERIFY = HERE / "fix06_verify.sql"
CONFIRM = HERE / "fix06_confirm.sql"
WRITE = ["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)",
         "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)",
         "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]
CANDIDATES = WRITE + ["pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]
READ = ["lo_open", "loread", "lo_get", "lo_lseek", "lo_tell", "lo_close", "lo_export"]
LOCK = "pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public'))"


def body(path):
    return "\n".join(line for line in path.read_text(encoding="utf-8").splitlines() if not line.lstrip().startswith("--"))


def setting(path, name):
    m = re.search(r"set_config\('sam\." + name + r"',\s*'(\[.*?\])',\s*true\)", body(path), re.S)
    return json.loads(m.group(1))


def candidates(path):
    return setting(path, "fix06_candidates")


def test_candidate_list_is_the_write_functions_and_identical_everywhere():
    assert candidates(APPLY) == CANDIDATES
    assert candidates(VERIFY) == CANDIDATES
    assert candidates(CONFIRM) == CANDIDATES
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
    assert "ambiguous latest FIX-06 apply (duplicate txid)" in text and "occurred_at DESC" not in text
    assert candidates(ROLLBACK) == CANDIDATES
    assert "current_setting('sam.fix06_write')::jsonb ? (x ->> 'function')" in text   # GRANT list re-filtered (write functions only)


def test_verify_status_requires_every_condition():
    text = body(VERIFY)
    applied = text[text.index("'status', CASE WHEN"):text.index("THEN 'applied'")]
    for cond in ("db_ok", "inventory_complete", "public_n = 0", "reach_n = 0", "lo_n = 0", "unrestored_apply"):
        assert cond in applied, cond
    assert "'inconsistent'" in text and "'failed'" in text
    assert "FROM applies ORDER BY tx DESC LIMIT 1" in text and "AS ambiguous" in text
    for cond in ("scan_n = 0", "NOT ambiguous", "drift_n = 0", "payload_ok"):
        assert cond in applied, cond


@pytest.mark.parametrize("path", [APPLY, ROLLBACK, CONFIRM])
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
    assert text.index("SET LOCAL lock_timeout = '30s';") < text.index(LOCK)     # every lock wait is bounded
    if path is ROLLBACK:
        assert "LOCK TABLE pg_catalog.pg_proc IN SHARE MODE;" in text
    else:
        assert "-- BEGIN CATALOG LOCKS" in path.read_text(encoding="utf-8")
    if path is CONFIRM:
        return

    assert "current_database() <> 'sam_operational'" in text
    assert "principal_type = 'human' AND status = 'active'" in text
    assert "SET LOCAL ROLE sam_oms_owner;" in text and "oms_private.append_audit(" in text
    assert text.index("oms_private.append_audit(") < text.index("ON FUNCTION %s")   # audited in the same transaction
    assert "pg_catalog.txid_current()::text" in text


@pytest.mark.parametrize("path", [APPLY, ROLLBACK, VERIFY, CONFIRM])
def test_independent_of_oms010_and_the_ledger(path):
    text = body(path)
    assert "schema_migrations" not in text
    assert "portal" not in text.lower()
    assert "oms010" not in text.lower() and "010" not in re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}", "", text)


def test_apply_refuses_when_large_objects_or_code_depend_on_the_write_path():
    text = body(APPLY)
    assert "'pg_largeobject_metadata'" in fragment(APPLY, "CATALOG LOCKS")
    assert "FROM pg_largeobject_metadata" in text and "large objects exist" in text
    assert text.count("concurrent write transactions in %; run in a quiet window") == 2   # before REVOKE and before commit
    assert text.index("concurrent write transactions") < text.index("ON FUNCTION %s") < text.rindex("concurrent write transactions")
    assert "a.backend_xid IS NOT NULL" in text
    assert "cardinality(reasons) > 0" in text and "a stored definition calls a large-object write function" in text
    assert "the lo extension (lo_manage) is present" in text
    assert "C/internal routines exist and cannot be scanned" in text
    assert "superuser-owned SECURITY DEFINER routines exist" in text
    assert "nothing to revoke" in text


def test_verify_is_read_only():
    text = body(VERIFY)
    assert text.lstrip().startswith("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;") and text.rstrip().endswith("ROLLBACK;")
    assert "\nSELECT pg_catalog.set_config" not in text          # one JSON object on stdout
    assert not re.search(r"\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b", text)


@pytest.mark.parametrize("path", [APPLY, ROLLBACK, VERIFY, CONFIRM])
def test_no_secrets(path):
    text = path.read_text(encoding="utf-8")
    assert not re.search(r"(?i)password|BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?://", text)


NODE_TREE_COLUMNS = ["pg_proc.proargdefaults", "pg_proc.prosqlbody", "pg_type.typdefaultbin", "pg_class.relpartbound", "pg_attrdef",
                     "pg_constraint", "pg_index", "pg_statistic_ext", "pg_rewrite", "pg_trigger", "pg_policy", "pg_partitioned_table",
                     "pg_publication_rel"]   # every pg_node_tree column of PostgreSQL 16's pg_catalog (live inventory)


def scan_block(path):
    text = path.read_text(encoding="utf-8")
    return text[text.index("  -- BEGIN DEPENDENCY SCAN"):text.index("  -- END DEPENDENCY SCAN")]


def test_dependency_scan_identical_in_apply_and_confirm_and_complete():
    block = scan_block(APPLY)
    assert block == scan_block(CONFIRM) == scan_block(VERIFY)
    # guards folded into the scan (also enforced at confirmation and by verify)
    for reason in ("the lo extension (lo_manage) is present", "C/internal routines exist and cannot be scanned",
                   "superuser-owned SECURITY DEFINER routines exist",
                   "routine body uses Unicode escapes (U&) and cannot be scanned", "p.prosrc ~* 'u&'",
                   "max_prepared_transactions')::int > 0 OR EXISTS (SELECT 1 FROM pg_prepared_xacts)"):
        assert reason in block, reason
    for column in NODE_TREE_COLUMNS:
        assert "'" + column in block, column
    assert "(:funcid|:opfuncid|:aggfnoid|:winfnoid|:hashfuncid|:negfuncid) " in block          # exact OIDs, no name regex
    assert "a.atttypid = 'regproc'::regtype" in block and "EXECUTE format('SELECT count(*) FROM pg_catalog.%I WHERE %I::oid = ANY ($1)'" in block
    for agg in ("aggtransfn", "aggfinalfn", "aggcombinefn", "aggserialfn", "aggdeserialfn", "aggmtransfn", "aggminvtransfn", "aggmfinalfn"):
        assert agg in block, agg
    for col in ("castfunc", "tgfoid", "evtfoid", "lanplcallfoid", "laninline", "lanvalidator", "fdwhandler", "fdwvalidator"):
        assert col in block, col
    # unparsed bodies: superset, no word boundary and no parenthesis requirement (quoted names, comments)
    assert "p.prosqlbody IS NULL" in block
    assert "p.prosrc ~* '(lo_creat|lo_create|lo_from_bytea|lowrite|lo_put|lo_truncate|lo_truncate64|lo_unlink|lo_import)'" in block
    assert "\\m" not in block and "\\s*\\(" not in block
    assert "p.prokind <> 'a'" in body(APPLY)          # aggregate stubs are covered by pg_aggregate, not refused as internal


def test_confirmation_waits_then_confirms_or_safely_restores():
    text = body(CONFIRM)
    assert "pg_stat_clear_snapshot()" in text and "a.xact_start IS NOT NULL" in text
    assert "a.pid = o.pid AND a.backend_start = o.backend_start AND a.xact_start = o.xact_start" in text
    assert "nothing changed, re-run the confirmation" in text and "BETWEEN 1 AND 600" in text
    assert text.index("pg_stat_clear_snapshot()") < text.index("DO $catlocks$") < text.index("DO $decide$")
    assert "large objects exist after the apply" in text
    for msg in ("is not the latest FIX-06 apply", "already rolled back; nothing to confirm", "already confirmed (no replay)",
                "payload is inconsistent with the fixed candidate list", "ACL drift on", "confirmation audit event missing"):
        assert msg in text, msg
    assert "'large_object_write.public_confirmed'" in text and "'large_object_write.public_restored'" in text
    assert "'confirms_event'" in text and "'restores_event'" in text
    assert not re.search(r"\bREVOKE\b", text)
    assert re.findall(r"GRANT [A-Z ]+ON FUNCTION %s TO (\w+)", text) == ["PUBLIC"]
    restore = text[text.index("DO $restore$"):text.index("$restore$;")]
    assert "IF current_setting('sam.fix06_outcome') = 'restored' THEN" in restore
    assert "current_setting('sam.fix06_write')::jsonb ? (x ->> 'function')" in restore


def test_apply_requires_confirmation_and_verify_knows_it():
    assert "'requires_confirmation', true" in body(APPLY)
    text = body(VERIFY)
    assert "'pending_confirmation'" in text and "AND unrestored_apply AND confirmed THEN 'applied'" in text
    assert "'large_object_write.public_confirmed'" in text


def fragment(path, name):
    text = path.read_text(encoding="utf-8")
    return text[text.index("-- BEGIN " + name):text.index("-- END " + name)]


def test_catalog_locks_cover_every_scanned_catalog_in_apply_and_confirm():
    block = fragment(APPLY, "CATALOG LOCKS")
    assert block == fragment(CONFIRM, "CATALOG LOCKS")
    assert "a.atttypid IN ('regproc'::regtype, 'pg_node_tree'::regtype)" in block
    for rel in ("pg_proc", "pg_largeobject_metadata", "pg_cast", "pg_trigger", "pg_event_trigger", "pg_language",
                "pg_foreign_data_wrapper", "pg_extension", "pg_aggregate"):
        assert "'" + rel + "'" in block, rel
    assert "EXECUTE format('LOCK TABLE pg_catalog.%I IN SHARE MODE', t)" in block
    apply = APPLY.read_text(encoding="utf-8")
    assert apply.index("-- BEGIN CATALOG LOCKS") < apply.index("DO $pre$")       # held before the scan, until commit


def test_confirmation_requires_a_committed_apply_from_an_earlier_transaction():
    text = body(CONFIRM)
    assert "(ev ->> 'txid')::bigint = pg_catalog.txid_current()" in text
    assert "pg_catalog.txid_status((ev ->> 'txid')::bigint) IS DISTINCT FROM 'committed'" in text
    assert text.index("txid_status") < text.index("CREATE TEMP TABLE fix06_older")


def test_event_provenance_and_ambiguity():
    sel = fragment(CONFIRM, "APPLY EVENT SELECTION")
    assert sel == fragment(ROLLBACK, "APPLY EVENT SELECTION")
    assert "policy_ref = 'fix06_revoke_public_lo_write.sql' AND event_payload ->> 'session_user' = 'sam_admin'" in sel
    assert "'^[1-9][0-9]{0,17}$'" in sel and "ambiguous latest FIX-06 apply (duplicate txid)" in sel
    for path in (CONFIRM, ROLLBACK):
        text = body(path)
        assert "policy_ref IN ('fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql')" in text, path.name
    assert "AND event_payload ->> 'session_user' = 'sam_admin' AND policy_ref = 'fix06_confirm.sql'" in body(CONFIRM)
    verify = body(VERIFY)
    assert "event_payload ->> 'session_user' = 'sam_admin'" in verify
    for ref in ("'fix06_revoke_public_lo_write.sql'", "'fix06_revoke_public_lo_write_rollback.sql', 'fix06_confirm.sql'",
                "event_type = 'large_object_write.public_confirmed' AND policy_ref = 'fix06_confirm.sql'"):
        assert ref in verify, ref


def test_confirmation_audit_is_bounded_with_a_minimal_fallback():
    text = body(CONFIRM)
    audit = text[text.index("DO $audit$"):text.index("$audit$;", text.index("DO $audit$") + 10)]
    assert "WHERE ord <= 10" in audit and "left(r, 160)" in audit
    assert audit.count("oms_private.append_audit(") == 2 and "EXCEPTION WHEN SQLSTATE 'SAM03' THEN" in audit
    assert "truncated: full payload rejected by the audit helper" in audit
    assert text.index("DO $audit$") < text.index("DO $restore$")      # the audit cannot block the safe rollback


def test_verify_reports_drift_against_the_recorded_post_apply_state():
    text = body(VERIFY)
    assert "drift AS (" in text and "FROM pre_arr pa, jsonb_array_elements(pa.pre) e" in text
    assert "ACL drift since the latest apply on" in text and "|| current_setting('sam.fix06_reasons')::jsonb" in text


DEFAULT_ACL = [{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": False, "privilege": "EXECUTE"},
               {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": False, "privilege": "EXECUTE"}]


@pytest.mark.parametrize("path", [APPLY, ROLLBACK, CONFIRM, VERIFY])
def test_restorable_contract_constants(path):
    assert setting(path, "fix06_write") == WRITE
    assert setting(path, "fix06_default_acl") == DEFAULT_ACL


def test_restoration_never_grants_import_and_only_from_the_default_acl():
    check = fragment(CONFIRM, "RESTORABLE CHECK")
    assert check == fragment(ROLLBACK, "RESTORABLE CHECK")
    assert "NOT current_setting('sam.fix06_write')::jsonb ? f" in check
    assert "x -> 'acl' IS DISTINCT FROM current_setting('sam.fix06_default_acl')::jsonb" in check
    for path, block in ((CONFIRM, "$restore$"), (ROLLBACK, "$grant$")):
        text = body(path)
        loop = text[text.index("DO " + block):text.index(block + ";")]
        assert "current_setting('sam.fix06_write')::jsonb ? (x ->> 'function')" in loop, path.name
        assert "x -> 'acl' = current_setting('sam.fix06_default_acl')::jsonb" in loop, path.name
        assert "sam.fix06_candidates" not in loop, path.name                  # never the full list (lo_import)
        assert text.index("records a pre-state that is not restorable") < text.index("DO " + block)
    assert "lo_export" not in json.dumps(WRITE) and all("lo_import" not in f for f in WRITE)
    apply = body(APPLY)
    assert "but its ACL is not restorable by FIX-06" in apply                  # apply refuses what restore could not undo


def test_scan_excludes_bootstrap_objects_by_oid_not_by_schema_name():
    block = scan_block(APPLY)
    assert "nspname NOT IN" not in block and block.count("p.oid >= 16384") == 5
    for path in (APPLY, CONFIRM, VERIFY, ROLLBACK):
        assert "nspname NOT IN ('pg_catalog', 'information_schema')" not in path.read_text(encoding="utf-8"), path.name


def test_catalog_locks_include_role_and_schema_metadata():
    block = fragment(APPLY, "CATALOG LOCKS")
    for rel in ("pg_authid", "pg_auth_members", "pg_namespace"):
        assert "'" + rel + "'" in block, rel


def test_markers_and_txids_validated_identically():
    txre = "'^[1-9][0-9]{0,17}$'"
    for path in (CONFIRM, ROLLBACK, VERIFY):
        text = body(path)
        assert "'^[0-9]{1,18}$'" not in text, path.name                      # no leading zeros
        assert txre in text, path.name
    for path in (CONFIRM, ROLLBACK):
        text = body(path)
        assert text.count("AND event_payload ->> 'database' = current_database() AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'") >= 1
    assert "event_payload ->> 'session_user' = 'sam_admin' AND event_payload ->> 'txid' ~ '^[1-9][0-9]{0,17}$'" in body(VERIFY)


def test_verify_payload_validation_and_pending_status():
    text = body(VERIFY)
    assert "payload_ok AS (" in text and "latest apply payload invalid" in text
    assert "WHERE (SELECT ok FROM payload_ok)" in text                         # drift only against a valid baseline
    assert "CASE WHEN jsonb_typeof(la.event_payload -> 'pre') = 'array'" in text   # malformed -> invalid, never an error
    pending = text[text.index("THEN 'applied'"):text.index("THEN 'pending_confirmation'")]
    assert "scan_n" not in pending and "lo_n" not in pending                   # confirm decides; conditions listed in failed


def test_confirmation_lows():
    text = body(CONFIRM)
    assert "EXCEPTION WHEN SQLSTATE 'SAM03' THEN" in text and "WHEN OTHERS" not in text
    assert "'large_object_count', current_setting('sam.fix06_lo_n')::bigint" in text
