"""Static checks on the runtime SQL and the proposed (not applied) OMS-010/010a migrations."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SQL = ROOT / "sql"
RUNTIME = sorted(SQL.glob("*.sql"))
PROPOSED = SQL / "proposed"
MIG = PROPOSED / "oms_010_portal_read_api.sql"
ROLES = PROPOSED / "oms_010a_portal_roles.sql"
ROLLBACK = PROPOSED / "oms_010_rollback.sql"
ROLES_ROLLBACK = PROPOSED / "oms_010a_portal_roles_rollback.sql"
FUNCTIONS = {"oms_private.portal_assert_reader", "oms.portal_authorized_workspaces", "oms.portal_list_projects",
             "oms.portal_project_in_scope", "oms.portal_list_tasks"}


def body(p):
    return re.sub(r"--[^\n]*", "", p.read_text())


def test_runtime_files_present():
    assert {p.name for p in RUNTIME} == {"authorized_workspaces.sql", "list_projects.sql", "list_tasks.sql",
                                         "observed_at.sql", "project_in_scope.sql"}


def test_proposed_files_present():
    assert {p.name for p in PROPOSED.glob("*.sql")} == {MIG.name, ROLES.name, ROLLBACK.name, ROLES_ROLLBACK.name}


def test_runtime_sql_is_select_only_and_parameterized():
    for p in RUNTIME:
        text = body(p)
        assert text.lstrip().upper().startswith("SELECT"), p.name
        assert not re.search(r"\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|COPY|SET)\b", text, re.I), p.name
        assert "{" not in text and "%s" not in text, p.name


def test_runtime_reads_go_through_portal_functions_only():
    for p in RUNTIME:
        if p.name == "observed_at.sql":
            continue
        text = body(p)
        assert re.search(r"oms\.portal_[a-z_]+\(", text), p.name
        assert "%(human_id)s" in text, p.name
        assert not re.search(r"\boms\.(project|work_item|workspace|workspace_membership|principal)\b", text), p.name


def test_all_proposals_are_marked_and_carry_no_password():
    for p in (MIG, ROLES, ROLLBACK, ROLES_ROLLBACK):
        text = p.read_text()
        assert "NOT APPROVED" in text, p.name
        assert not re.search(r"PASSWORD\s+'", text, re.I), p.name


PUBLIC_SIGS = ("oms.portal_authorized_workspaces(uuid)", "oms.portal_list_projects(uuid, timestamptz, uuid, integer)",
               "oms.portal_project_in_scope(uuid, uuid)", "oms.portal_list_tasks(uuid, uuid, timestamptz, uuid, integer)")


def test_010_has_no_role_ddl_and_runs_in_one_transaction():
    text = body(MIG)
    assert not re.search(r"\b(CREATE|ALTER|DROP)\s+ROLE\b", text, re.I)
    assert re.search(r"^BEGIN;", text, re.M) and re.search(r"^COMMIT;\s*$", text, re.M)
    assert text.index("SET LOCAL ROLE sam_oms_owner;") < text.index("CREATE FUNCTION")
    assert "SET LOCAL search_path TO pg_catalog, pg_temp;" in text


def test_010_ownership_follows_pinned_convention():
    text = body(MIG)
    owners = re.findall(r"^ALTER FUNCTION (.*?) OWNER TO ([a-z_]+);", text, re.M)
    assert owners == [(sig, "sam_oms_api") for sig in PUBLIC_SIGS]       # only the four public ones move
    assert "oms_private.portal_assert_reader() OWNER" not in text          # guard stays with sam_oms_owner
    reset, api, back = text.index("RESET ROLE;"), text.index("SET LOCAL ROLE sam_oms_api;"), text.rindex("SET LOCAL ROLE sam_oms_owner;")
    assert text.count("RESET ROLE;") == 1 and reset < text.index("ALTER FUNCTION") < api < back < text.index("$post$")
    for sig in PUBLIC_SIGS:  # API grants issued as sam_oms_api
        assert api < text.index(f"GRANT EXECUTE ON FUNCTION {sig} TO sam_portal_reader;") < back
    assert "GRANT EXECUTE ON FUNCTION oms_private.portal_assert_reader() TO sam_oms_api;" in text


def test_010_preflight_guards():
    text = body(MIG)
    pre = text[text.index("$pre$"):text.index("CREATE FUNCTION")]
    for needle in ("010 must run with current_user sam_oms_owner", "pg_has_role(session_user, 'sam_oms_owner', 'SET')",
                   "010 requires OMS 009", "010 already applied", "010 objects already present",
                   "not owned by sam_oms_owner", "run oms_010a_portal_roles.sql first",
                   "reader roles already hold OMS privileges", "superuser session",
                   "sam_oms_api schema privileges not as pinned", "sam_oms_api lacks SELECT on the six read tables"):
        assert needle in pre, needle


def test_010_postflight_and_ledger_after_all_ddl():
    text = body(MIG)
    post = text.index("$post$")
    ledger = text.index("INSERT INTO oms.schema_migrations")
    assert post > text.rindex("GRANT EXECUTE") and ledger > post and text.index("COMMIT;") > ledger
    assert "VALUES ('010'" in text and ":'migration_sha256'" in text
    assert "expected 5 portal functions" in text


def test_functions_are_definer_with_fixed_search_path_and_revoked():
    text = body(MIG)
    names = set(re.findall(r"CREATE FUNCTION ([a-z_]+\.[a-z_]+)\(", text))
    assert names == FUNCTIONS
    for block in re.split(r"CREATE FUNCTION ", text)[1:]:
        head = block.split("AS $$")[0]
        assert "SECURITY DEFINER" in head and "STABLE" in head
        assert "SET search_path TO 'pg_catalog', 'pg_temp'" in head
        if block.startswith("oms."):
            assert "PERFORM oms_private.portal_assert_reader();" in block, block[:60]
    for name in FUNCTIONS:
        assert re.search(rf"REVOKE ALL ON FUNCTION {re.escape(name)}\(.*?\) FROM PUBLIC;", text), name


def test_grants_are_execute_only():
    text = body(MIG)
    grants = re.findall(r"^GRANT .*?;", text, re.M)
    assert grants and all(g.startswith(("GRANT EXECUTE ON FUNCTION oms.portal_", "GRANT USAGE ON SCHEMA oms ",
                                        "GRANT EXECUTE ON FUNCTION oms_private.portal_assert_reader() TO sam_oms_api;"))
                          for g in grants)
    assert "GRANT USAGE ON SCHEMA oms_private" not in text
    assert not re.search(r"GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\b", text, re.I)


def test_010a_is_idempotent_and_sets_login_defaults():
    text = body(ROLES)
    assert re.search(r"IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'sam_portal_reader'\)", text)
    assert re.search(r"IF NOT EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = 'sam_login_portal_reader'\)", text)
    for setting in ("default_transaction_read_only = on", "statement_timeout = '3s'", "lock_timeout = '1s'",
                    "idle_in_transaction_session_timeout = '5s'"):
        assert f"ALTER ROLE sam_login_portal_reader SET {setting};" in text
    assert "GRANT sam_portal_reader TO sam_login_portal_reader WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;" in text
    assert not re.search(r"(INSERT INTO|UPDATE|DELETE FROM)\s+oms\.schema_migrations", text)  # 010a writes no ledger row


def test_010a_preflight_runs_before_any_role_ddl():
    text = body(ROLES)
    pre = text.index("DO $pre$")
    first_ddl = min(m.start() for m in re.finditer(r"\b(CREATE|ALTER) ROLE\b|\bGRANT\b", text))
    assert pre < first_ddl
    for needle in ("010a must run as a cluster administrator", "010a requires OMS 009 in the ledger",
                   "existing sam_portal_reader is not the intended group", "existing sam_login_portal_reader is not the intended login",
                   "unexpected membership involving the portal roles", "unexpected settings on the portal roles",
                   "portal roles own objects", "OMS database owned by sam_oms_owner",
                   "existing portal role has a connection limit or expiry", "unexpected database privileges on the portal roles",
                   "portal roles hold privileges on another database; refusing",
                   "run with psql -1 (the serialization lock must be held for the whole transaction)"):
        assert needle in text, needle


def test_010_reader_checks_read_the_catalogs_not_information_schema():
    text = body(MIG)
    assert "information_schema" not in text
    assert text.count("aclexplode(c.relacl)") >= 2 and text.count("aclexplode(t.attacl)") >= 2


def test_010a_and_roles_rollback_force_and_check_read_committed():
    for path in (ROLES, ROLES_ROLLBACK):
        text = body(path)
        assert text.index("SET TRANSACTION ISOLATION LEVEL READ COMMITTED;") < text.index("pg_advisory_xact_lock"), path.name
        assert "must run at READ COMMITTED" in text, path.name


def test_roles_rollback_requires_both_roles_and_drops_without_if_exists():
    text = body(ROLES_ROLLBACK)
    assert "portal roles not both present; nothing to roll back" in text
    assert "DROP ROLE IF EXISTS" not in text
    assert re.findall(r"DROP ROLE ([a-z_]+);", text) == ["sam_login_portal_reader", "sam_portal_reader"]


def test_010a_and_roles_rollback_share_the_serialization_lock():
    lock = "pg_advisory_xact_lock(pg_catalog.hashtext('sam.oms010a.portal_roles'))"
    for path in (ROLES, ROLES_ROLLBACK):
        text = body(path)
        assert lock in text and text.index(lock) < text.index("DO $pre$"), path.name
    roles = body(ROLES)
    assert roles.index(lock) < min(m.start() for m in re.finditer(r"\b(CREATE|ALTER) ROLE\b", roles))


def test_010a_grants_connect_as_owner_and_checks_settings():
    text = body(ROLES)
    assert "SET LOCAL ROLE sam_oms_owner;" in text and "GRANT CONNECT ON DATABASE %I TO sam_portal_reader" in text
    assert not re.search(r"GRANT\s+(CREATE|TEMP|TEMPORARY|ALL)\b[^;]*ON DATABASE", text, re.I)
    assert "pg_db_role_setting" in text and "portal role settings not as intended" in text
    assert "portal database privileges not as intended" in text and "portal role limits not as intended" in text
    assert "'TEMP')" in text and "a.grantee = 0" in text   # no TEMP for the login; no PUBLIC database entry


def test_rollback_records_reversal_before_deleting_ledger_row():
    text = body(ROLLBACK)
    assert "SET LOCAL ROLE sam_oms_owner;" in text and "010 is not registered" in text
    for var in ("expected_migration_sha256", "rollback_evidence_ref", "rollback_actor_principal_id"):
        assert f":'{var}'" in text
    for needle in ("applied 010 sha256 differs", "rollback_evidence_ref is required", "active human principal"):
        assert needle in text
    drops = set(re.findall(r"DROP FUNCTION ([a-z_]+\.[a-z_]+)\(", text))
    assert drops == FUNCTIONS
    audit = text.index("oms_private.append_audit(")
    delete = text.index("DELETE FROM oms.schema_migrations WHERE version = '010';")
    assert audit < text.index("DROP FUNCTION") < delete
    assert "'schema_migration.reverted'" in text and "reversal audit event missing" in text
    assert text.index("SET LOCAL ROLE sam_oms_api;") < text.index("DROP FUNCTION oms.portal_list_tasks")
    assert not re.search(r"ALTER TABLE|ADD COLUMN", text, re.I)   # no invented ledger columns
    assert not re.search(r"\b(DROP|TRUNCATE|ALTER)\s+TABLE\b|\bDROP\s+ROLE\b|DELETE FROM oms\.(?!schema_migrations)", text)


def test_roles_rollback_requires_010_rollback_first():
    text = body(ROLES_ROLLBACK)
    assert "run oms_010_rollback.sql first" in text and "portal functions still present" in text
    for var in ("expected_migration_sha256", "rollback_evidence_ref", "rollback_actor_principal_id"):
        assert f":'{var}'" in text
    for needle in ("rollback_evidence_ref is required", "active human principal", "roles reversal audit event missing",
                   "expected_migration_sha256 does not match the latest 010 reversal",
                   "010 was applied and reverted before; pass its sha256, not never-applied", "'matched_010_reversal_event'",
                   "already consumed by a roles rollback (no replay); use roles-only",
                   "roles-only requires the latest 010 reversal to be already consumed", "'mode'",
                   "run with psql -1 (the serialization lock must be held for the whole transaction)"):
        assert needle in text
    lock = "pg_advisory_xact_lock(pg_catalog.hashtext('sam.oms010a.portal_roles'))"
    assert text.index(lock) < text.index("DO $pre$") < text.index("oms_private.append_audit(")
    audit =text.index("oms_private.append_audit(")
    assert "'portal_roles.reverted'" in text and audit < text.index("DROP ROLE")
    assert text.index("REVOKE CONNECT ON DATABASE %I FROM sam_portal_reader") < text.index("DROP ROLE")
    assert re.findall(r"DROP ROLE ([a-z_]+);", text) == ["sam_login_portal_reader", "sam_portal_reader"]
