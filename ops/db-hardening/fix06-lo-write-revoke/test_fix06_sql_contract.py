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
MUTATING = (APPLY, ROLLBACK, CONFIRM)
ALL = (APPLY, ROLLBACK, VERIFY, CONFIRM)
WRITE = ["pg_catalog.lo_creat(integer)", "pg_catalog.lo_create(oid)", "pg_catalog.lo_from_bytea(oid,bytea)",
         "pg_catalog.lowrite(integer,bytea)", "pg_catalog.lo_put(oid,bigint,bytea)", "pg_catalog.lo_truncate(integer,integer)",
         "pg_catalog.lo_truncate64(integer,bigint)", "pg_catalog.lo_unlink(oid)"]
CANDIDATES = WRITE + ["pg_catalog.lo_import(text)", "pg_catalog.lo_import(text,oid)"]
DEFAULT_ACL = [{"grantee": "PUBLIC", "grantor": "sam_admin", "grantable": False, "privilege": "EXECUTE"},
               {"grantee": "sam_admin", "grantor": "sam_admin", "grantable": False, "privilege": "EXECUTE"}]
READ = ["lo_open", "loread", "lo_get", "lo_lseek", "lo_tell", "lo_close", "lo_export"]
LOCK = "pg_advisory_xact_lock(pg_catalog.hashtext('sam.fix06.lo_write_public'))"
PINNED = "e5be01c899c1b615115fbff8d0e8447dacfe01220cba5a04abbcef48d6ab3033"
TXRE = "'^[1-9][0-9]{0,17}$'"
NODE_TREE_COLUMNS = ["pg_proc.proargdefaults", "pg_proc.prosqlbody", "pg_type.typdefaultbin", "pg_class.relpartbound", "pg_attrdef",
                     "pg_constraint", "pg_index", "pg_statistic_ext", "pg_rewrite", "pg_trigger", "pg_policy", "pg_partitioned_table",
                     "pg_publication_rel"]   # every pg_node_tree column of PostgreSQL 16's pg_catalog (live inventory)


def raw(path):
    return path.read_text(encoding="utf-8")


def body(path):
    return "\n".join(line for line in raw(path).splitlines() if not line.lstrip().startswith("--"))


def fragment(path, name):
    text = raw(path)
    return text[text.index("-- BEGIN " + name):text.index("-- END " + name)]


def scan_block(path):
    return fragment(path, "DEPENDENCY SCAN")


def jsonb_literals(path):
    return [json.loads(m) for m in re.findall(r"'(\[[^']*\])'::jsonb", body(path))]


def block(path, tag):
    text = body(path)
    start = text.index("DO $" + tag + "$")
    return text[start:text.index("$" + tag + "$;", start + 5)]


# ---------------------------------------------------------------- policy literals (FIX-06f HIGH)
@pytest.mark.parametrize("path", ALL)
def test_policy_is_literal_and_never_a_session_setting(path):
    text = raw(path)
    for guc in ("sam.fix06_candidates", "sam.fix06_write", "sam.fix06_default_acl", "sam.fix06_target", "sam.fix06_pre",
                "sam.fix06_event", "sam.fix06_outcome", "sam.fix06_reasons"):
        if path is VERIFY and guc == "sam.fix06_reasons":
            continue          # the verifier passes its own scan result within its read-only transaction (no foreign code)
        assert guc not in text, (path.name, guc)
    lists = [x for x in jsonb_literals(path) if x and isinstance(x[0], str)]
    assert lists and all(x in (CANDIDATES, WRITE) for x in lists), path.name
    assert CANDIDATES in lists, path.name
    acls = [x for x in jsonb_literals(path) if x and isinstance(x[0], dict)]
    assert all(x == DEFAULT_ACL for x in acls), path.name


def test_write_list_and_default_acl_literals_where_acls_change():
    for path in MUTATING:
        lits = jsonb_literals(path)
        assert WRITE in lits, path.name
        assert DEFAULT_ACL in lits, path.name
    for name in READ:
        assert not any(c.split(".")[1].startswith(name + "(") for c in CANDIDATES), name
    assert all("lo_import" not in f and "lo_export" not in f for f in WRITE)


# ---------------------------------------------------------------- one local load, one decision block
def test_each_mutating_script_audits_and_changes_acls_in_one_block():
    for path, tag in ((APPLY, "pre"), (ROLLBACK, "rollback"), (CONFIRM, "decide")):
        blk = block(path, tag)
        assert "oms_private.append_audit(" in blk and "ON FUNCTION %s" in blk, path.name
        assert blk.index("IS DISTINCT FROM '" + PINNED + "'") < blk.index("oms_private.append_audit(") < blk.index("ON FUNCTION %s"), path.name
        assert "SET LOCAL ROLE" not in blk and "EXECUTE 'RESET ROLE'" in blk, path.name     # helper runs as sam_admin
        assert "identity changed during the audit call" in blk, path.name
        # nothing after the audit call is read from session settings
        after = blk[blk.index("oms_private.append_audit("):]
        assert "current_setting('sam.fix06_" not in after.replace("current_setting('sam.fix06_waited_ms', true)", ""), path.name
    assert "SET LOCAL ROLE" not in raw(APPLY) + raw(ROLLBACK) + raw(CONFIRM)                     # no role switch at all


def all_fragments(path, name):
    text, out, pos = raw(path), [], 0
    while ("-- BEGIN " + name) in text[pos:]:
        a = text.index("-- BEGIN " + name, pos)
        b = text.index("-- END " + name, a)
        out.append(text[a:b])
        pos = b + 1
    return out


def test_apply_event_loaded_once_and_locked():
    load = fragment(ROLLBACK, "APPLY EVENT LOAD")
    copies = all_fragments(CONFIRM, "APPLY EVENT LOAD")
    assert len(copies) == 2 and all(c == load for c in copies)          # wait block AND decision block (LOW, FIX-06h)
    assert load.count("FROM oms.audit_event WHERE id = latest FOR SHARE") == 1
    assert "audit_event WHERE id = current_setting" not in raw(CONFIRM) + raw(ROLLBACK)
    assert "jsonb_typeof(x -> 'public_execute') IS DISTINCT FROM 'boolean'" in load
    assert "(x ->> 'public_execute')::boolean" not in load and "x ->> 'public_execute' = 'true'" not in load
    assert "records a pre-state that is not restorable" in load
    assert "v_restore := (SELECT" in load and "x -> 'acl' = '[" in load
    for marker in ("restores_event' = latest::text", "confirms_event' = latest::text"):
        assert marker in load
    assert load.count("(event_payload ->> 'txid')::bigint END > apply_tx") == 2     # markers strictly after the apply
    assert load.count("coalesce(pg_catalog.txid_status((event_payload ->> 'txid')::bigint), 'committed') END = 'committed'") == 2
    assert load.count("< pg_snapshot_xmax(pg_current_snapshot())::text::bigint") == 2   # never a future txid
    assert load.count("(event_payload ->> 'txid')::bigint % 4294967296 = xmin::text::bigint END") == 2   # bound to its row
    assert "IF n_restored > 1 OR n_confirmed > 1 THEN" in load and "duplicate lifecycle markers" in load


# ---------------------------------------------------------------- audit path pin
def test_audit_path_pin_identical_and_complete():
    pin = fragment(APPLY, "AUDIT PATH PIN")
    assert pin == fragment(CONFIRM, "AUDIT PATH PIN") == fragment(ROLLBACK, "AUDIT PATH PIN")
    assert "'" + PINNED + "'" in pin
    for item in ("('oms_private', 'append_audit')", "('oms_private', 'check_text')", "('oms_private', 'assert_redacted_json')",
                 "('oms', 'reject_immutable_mutation')", "pg_get_functiondef(p.oid)", "FROM pg_trigger t",
                 "t.tgrelid = 'oms.audit_event'::regclass", "'rules'", "'defaults'", "'columns'", "'constraints'", "'rls'",
                 "'owner'", "'secdef'", "'config'", "'indexes'", "pg_get_indexdef(i.indexrelid)", "'access_method'", "c.relam", "a.attnotnull::text"):
        assert item in pin, item
    after = fragment(APPLY, "AFTER AUDIT CALL")
    assert after == fragment(CONFIRM, "AFTER AUDIT CALL") == fragment(ROLLBACK, "AFTER AUDIT CALL")
    assert "SET LOCAL search_path TO pg_catalog, pg_temp" in after


def test_catalog_locks_cover_the_pinned_and_scanned_catalogs_in_all_mutating_scripts():
    locks = fragment(APPLY, "CATALOG LOCKS")
    assert locks == fragment(CONFIRM, "CATALOG LOCKS") == fragment(ROLLBACK, "CATALOG LOCKS")
    assert "a.atttypid IN ('regproc'::regtype, 'pg_node_tree'::regtype)" in locks     # pg_attrdef, pg_constraint, pg_rewrite, pg_class...
    for rel in ("pg_proc", "pg_largeobject_metadata", "pg_cast", "pg_trigger", "pg_event_trigger", "pg_language",
                "pg_foreign_data_wrapper", "pg_extension", "pg_aggregate", "pg_authid", "pg_auth_members", "pg_namespace"):
        assert "'" + rel + "'" in locks, rel
    for path in MUTATING:
        text = raw(path)
        assert text.index("-- BEGIN CATALOG LOCKS") < text.index("-- BEGIN AUDIT PATH PIN"), path.name


# ---------------------------------------------------------------- shared guards
@pytest.mark.parametrize("path", MUTATING)
def test_guards(path):
    text = body(path)
    assert text.index("SET TRANSACTION ISOLATION LEVEL READ COMMITTED;") < text.index(LOCK)
    assert text.index("SET LOCAL lock_timeout = '30s';") < text.index(LOCK)
    assert "pg_catalog.set_config('sam.fix06_txn', pg_catalog.txid_current()::text, true)" in text
    assert "current_setting('sam.fix06_txn', true) IS DISTINCT FROM pg_catalog.txid_current()::text" in text
    for part in ("mode = 'ExclusiveLock'", "objsubid = 1", "classid = ((k >> 32) & 4294967295)::oid", "objid = (k & 4294967295)::oid"):
        assert part in text, part
    assert "session_user <> 'sam_admin' OR current_user <> 'sam_admin'" in text
    assert "(SELECT usename FROM pg_stat_activity WHERE pid = pg_backend_pid()) IS DISTINCT FROM 'sam_admin'" in text
    assert "AND principal_type = 'human' AND status = 'active' FOR SHARE" in text
    assert "current_database() <> 'sam_operational'" in text
    assert "pg_catalog.txid_current()::text" in text


# ---------------------------------------------------------------- apply
def test_apply_revokes_only_from_public_and_grants_nothing():
    text = body(APPLY)
    assert not re.search(r"\bGRANT\b", text)
    assert re.findall(r"REVOKE [A-Z ]+ON FUNCTION %s FROM (\w+)", text) == ["PUBLIC"]
    assert "FOR c IN SELECT jsonb_array_elements_text(tgt) LOOP" in text        # local target
    assert "bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE')" in text
    assert "aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))" in text
    assert "has a grant to a named role" in text and "but its ACL is not restorable by FIX-06" in text
    assert "is not exactly its prior ACL minus PUBLIC" in text
    assert "a non-superuser role can still execute a large-object write function" in text
    assert "'requires_confirmation', true" in text


def test_apply_refuses_when_large_objects_or_code_depend_on_the_write_path():
    text = body(APPLY)
    assert "FROM pg_largeobject_metadata" in text and "large objects exist" in text
    assert text.count("concurrent write transactions in %; run in a quiet window") == 2
    assert text.index("concurrent write transactions") < text.index("ON FUNCTION %s") < text.rindex("concurrent write transactions")
    assert "cardinality(reasons) > 0" in text and "a stored definition calls a large-object write function" in text
    assert "nothing to revoke" in text


# ---------------------------------------------------------------- rollback / confirm restoration
@pytest.mark.parametrize("path", (ROLLBACK, CONFIRM))
def test_restoration_grants_only_validated_write_functions_to_public(path):
    text = body(path)
    assert not re.search(r"\bREVOKE\b", text)
    assert re.findall(r"GRANT [A-Z ]+ON FUNCTION %s TO (\w+)", text) == ["PUBLIC"]
    assert "FOR c IN SELECT jsonb_array_elements_text(v_restore) LOOP" in text
    assert "is not a restorable write function" in text
    assert "a server-side file function is executable by PUBLIC after the restore" in text
    for msg in ("is not the latest FIX-06 apply", "ACL drift on", "not restored to its recorded pre-state",
                "payload is inconsistent with the fixed candidate list", "ambiguous latest FIX-06 apply (duplicate txid)"):
        assert msg in text, msg
    assert "occurred_at DESC" not in text


def test_rollback_and_confirm_messages():
    assert "already rolled back (no replay)" in body(ROLLBACK) and "rollback audit event missing" in body(ROLLBACK)
    text = body(CONFIRM)
    for msg in ("already rolled back; nothing to confirm", "already confirmed (no replay)", "confirmation audit event missing",
                "large objects exist after the apply"):
        assert msg in text, msg
    decide = block(CONFIRM, "decide")
    assert "IF outcome = 'restored' THEN" in decide and decide.index("IF outcome = 'restored' THEN") < decide.index("GRANT EXECUTE")


# ---------------------------------------------------------------- confirmation
def test_confirmation_requires_a_committed_apply_and_waits():
    text = body(CONFIRM)
    assert text.count("apply_tx = pg_catalog.txid_current() OR pg_catalog.txid_status(apply_tx) IS DISTINCT FROM 'committed'") == 2
    wait = block(CONFIRM, "wait")
    assert wait.index("txid_status") < wait.index("v_older := ARRAY(")
    assert "l.locktype = 'virtualxid' AND l.granted" in wait and "a.backend_type IS DISTINCT FROM 'autovacuum worker'" in wait
    assert "= ANY (v_older)" in wait and "xact_start" not in wait
    assert not re.search(r"\bCREATE\b", body(CONFIRM))                       # no DDL at all in the confirmation
    assert "nothing changed, re-run the confirmation" in wait and "BETWEEN 1 AND 600" in text
    raw_text = raw(CONFIRM)
    assert raw_text.index("$wait$;") < raw_text.index("-- BEGIN CATALOG LOCKS") < raw_text.index("DO $decide$")


def test_confirmation_audit_bounded_with_sam03_fallback_and_output_set_last():
    decide = block(CONFIRM, "decide")
    assert "WHERE ord <= 10" in decide and "left(r, 160)" in decide
    assert decide.count("oms_private.append_audit(") == 1 and "EXCEPTION WHEN SQLSTATE 'SAM03' THEN" in decide
    assert "WHEN OTHERS" not in decide
    # the pre-check runs in a subtransaction that inserts nothing; the single insert is in the main transaction
    sub = decide[decide.index("PERFORM oms_private.assert_redacted_json('audit payload', p_full, 8192, 'object');"):decide.index("PERFORM oms_private.append_audit(")]
    assert "EXCEPTION WHEN SQLSTATE 'SAM03' THEN" in sub and "END;" in sub
    assert "'large_object_count', lo_n" in decide and "lo_n := (SELECT count(*) FROM pg_largeobject_metadata)" in decide
    assert decide.rindex("oms_private.append_audit(") < decide.index("set_config('sam.fix06_out'")
    assert body(CONFIRM).rstrip().endswith("SELECT current_setting('sam.fix06_out');")


# ---------------------------------------------------------------- dependency scan
def test_dependency_scan_identical_and_complete():
    blk = scan_block(APPLY)
    assert blk == scan_block(CONFIRM) == scan_block(VERIFY)
    for column in NODE_TREE_COLUMNS:
        assert "'" + column in blk, column
    assert "(:funcid|:opfuncid|:aggfnoid|:winfnoid|:hashfuncid|:negfuncid) " in blk
    assert "a.atttypid = 'regproc'::regtype" in blk
    for agg in ("aggtransfn", "aggfinalfn", "aggcombinefn", "aggserialfn", "aggdeserialfn", "aggmtransfn", "aggminvtransfn", "aggmfinalfn"):
        assert agg in blk, agg
    for col in ("castfunc", "tgfoid", "evtfoid", "lanplcallfoid", "laninline", "lanvalidator", "fdwhandler", "fdwvalidator"):
        assert col in blk, col
    assert "p.prosqlbody IS NULL" in blk
    assert "p.prosrc ~* '(lo_creat|lo_create|lo_from_bytea|lowrite|lo_put|lo_truncate|lo_truncate64|lo_unlink|lo_import)'" in blk
    for reason in ("the lo extension (lo_manage) is present", "C/internal routines exist and cannot be scanned",
                   "superuser-owned SECURITY DEFINER routines exist", "routine body uses Unicode escapes (U&) and cannot be scanned",
                   "p.prosrc ~* 'u&'", "max_prepared_transactions')::int > 0 OR EXISTS (SELECT 1 FROM pg_prepared_xacts)"):
        assert reason in blk, reason
    assert "nspname NOT IN" not in blk and blk.count("p.oid >= 16384") == 5 and "p.prokind <> 'a'" in blk


# ---------------------------------------------------------------- verifier
def test_verify_contract():
    text = body(VERIFY)
    assert text.lstrip().startswith("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;") and text.rstrip().endswith("ROLLBACK;")
    assert not re.search(r"\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b", text)
    assert "\nSELECT pg_catalog.set_config" not in text and "PERFORM set_config('sam.fix06_reasons'" in text
    applied = text[text.index("'status', CASE WHEN"):text.index("THEN 'applied'")]
    for cond in ("public_n = 0", "reach_n = 0", "lo_n = 0", "scan_n = 0", "NOT ambiguous", "payload_ok", "drift_n = 0",
                 "unrestored_apply", "confirmed"):
        assert cond in applied, cond
    assert "apply_tx_ok" not in applied            # applied rests on the confirmation; txid status may be discarded later
    assert text.count("AND marker_tx_ok)") == 2 and "AS marker_tx_ok" in text
    advice = text[text.index("THEN 'latest apply not confirmed (run fix06_confirm.sql)'") - 300:text.index("THEN 'latest apply not confirmed (run fix06_confirm.sql)'")]
    for cond in ("NOT ambiguous", "NOT markers_ambiguous", "payload_ok", "drift_n = 0", "apply_tx_ok", "unrestored_apply", "NOT confirmed"):
        assert cond in advice, cond                                        # advise only when the confirmation would run
    assert "the confirmation would refuse" in text
    assert "% 4294967296 = xmin::text::bigint" in text and "AS markers_ambiguous" in text
    assert "'status', CASE WHEN markers_ambiguous OR lo_export_public THEN 'inconsistent'" in text
    pending = text[text.index("THEN 'applied'"):text.index("THEN 'pending_confirmation'")]
    assert "apply_tx_ok" in pending and "scan_n" not in pending and "lo_n" not in pending
    assert "jsonb_typeof(x -> 'public_execute') IS DISTINCT FROM 'boolean'" in text
    assert "x ->> 'public_execute' = 'true'" not in text
    assert text.count("AND tx > (SELECT tx FROM last_apply)") == 4           # restore/confirm markers + their duplicate counts
    assert "pg_snapshot_xmax(pg_current_snapshot())" in text and "pg_catalog.txid_status(la.tx)" in text
    assert "latest apply transaction is not committed or not verifiable" in text
    assert "WHERE (SELECT ok FROM payload_ok)" in text and "latest apply payload invalid" in text
    assert "event_payload ->> 'session_user' = 'sam_admin' AND event_payload ->> 'txid' ~ " + TXRE in text


@pytest.mark.parametrize("path", (CONFIRM, ROLLBACK, VERIFY))
def test_canonical_txids(path):
    text = body(path)
    assert "'^[0-9]{1,18}$'" not in text and TXRE in text


# ---------------------------------------------------------------- independence and hygiene
@pytest.mark.parametrize("path", ALL)
def test_independent_of_oms010_and_the_ledger(path):
    text = body(path)
    assert "schema_migrations" not in text
    assert "portal" not in text.lower()
    assert "oms010" not in text.lower() and "010" not in re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}", "", text)


@pytest.mark.parametrize("path", ALL)
def test_no_secrets(path):
    assert not re.search(r"(?i)password|BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?://", raw(path))


def test_restore_events_record_the_prestate_acls():
    rb = block(ROLLBACK, "rollback")
    assert "'pre', ev -> 'pre'" in rb
    decide = block(CONFIRM, "decide")
    assert "'pre', CASE outcome WHEN 'confirmed' THEN NULL ELSE ev -> 'pre' END" in decide
    assert decide.index("'pre', CASE outcome") < decide.index("p_full := p_min ||")   # also in the minimal fallback payload


def test_fix06h_guards():
    for path, tags in ((APPLY, ("pre",)), (ROLLBACK, ("rollback",)), (CONFIRM, ("wait", "decide"))):
        for tag in tags:
            blk = block(path, tag)
            assert "IF EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled <> 'D') THEN" in blk, (path.name, tag)
            assert blk.index("enabled event triggers exist") < blk.index("ON FUNCTION %s") if "ON FUNCTION %s" in blk else True
    assert "has_function_privilege('public', 'pg_catalog.lo_export(oid,text)'::regprocedure, 'EXECUTE') THEN" in block(APPLY, "pre")
    assert "not a baseline FIX-06 can restore" in body(APPLY)
    rb = block(ROLLBACK, "rollback")
    assert "IF apply_tx >= pg_catalog.txid_current() OR pg_catalog.txid_status(apply_tx) IS DISTINCT FROM 'committed' THEN" in rb
    assert rb.index("apply_tx >= pg_catalog.txid_current()") < rb.index("GRANT EXECUTE")


def test_fix06i_changes():
    apply = body(APPLY)
    # (1) the apply's concurrent-writer window uses the confirmation's backend set
    assert apply.count("a.backend_type IS DISTINCT FROM 'autovacuum worker' AND a.backend_xid IS NOT NULL") == 2
    assert "a.backend_type = 'client backend'" not in apply
    assert "a.backend_type IS DISTINCT FROM 'autovacuum worker'" in block(CONFIRM, "wait")
    # (2) lo_export executable by PUBLIC is a verifier drift signal -> inconsistent, never advice to confirm
    verify = body(VERIFY)
    assert "has_function_privilege('public', 'pg_catalog.lo_export(oid,text)'::regprocedure, 'EXECUTE') AS lo_export_public" in verify
    assert "'status', CASE WHEN markers_ambiguous OR lo_export_public THEN 'inconsistent'" in verify
    advice = verify[verify.index("THEN 'latest apply not confirmed (run fix06_confirm.sql)'") - 300:verify.index("THEN 'latest apply not confirmed (run fix06_confirm.sql)'")]
    assert "NOT lo_export_public" in advice
    # ... and is not newly handled by confirm/rollback (their pre-existing postflight check is unchanged)
    for path in (CONFIRM, ROLLBACK):
        assert "lo_export_public" not in body(path)
    # (3) nullability is part of each pinned column
    assert "|| ':notnull=' || a.attnotnull::text" in fragment(APPLY, "AUDIT PATH PIN")
