"""Offline validation dossier for the portal.v1 data layer (PV1-DATA-08).

Every check reads committed bytes: no database connection, no SQL execution and
no privilege catalog read. The dossier pins the reviewed source hashes, the
structural limits the contract and modules share, the operation names the SQL
proposals admit, and the ceiling the offline timing check must stay under.

This is review evidence. It is not production acceptance, not a query plan, and
not a substitute for a disposable database run with distinct session identities.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
from typing import Any, Mapping, Sequence

LEDGER_PATH = "contracts/portal/v1/validation-ledger.v1.json"
CONTRACT_PATH = "contracts/portal/v1/portal-contract.v1.json"
MANIFEST_PATH = "contracts/portal/v1/contract-manifest.v1.json"
EXPECTATIONS_PATH = "contracts/portal/v1/fixtures/expectations.v1.json"
INVENTORY_PATH = "apps/sam-oms-portal-adapter/inventory/oms-capabilities.v1.json"
SCHEMA_PATH = "reference/oms/baseline_schema.sql"
PROPOSAL_DIR = "infra/vps/migrations/proposals/portal-v1"
SNAPSHOT_SQL = "apps/sam-oms-portal-adapter/snapshot.sql"

# The operations the baseline already admitted before portal.v1 writes.
BASELINE_OPERATIONS = (
    "register_attempt", "record_tool_call", "record_model_usage", "attach_evidence",
    "record_review_result", "request_handoff", "record_human_decision",
)

DATA_SOURCES = (
    ("apps/sam-oms-portal-adapter/scoped_reads.py", "module"),
    ("apps/sam-oms-portal-adapter/project_writes.py", "module"),
    ("apps/sam-oms-portal-adapter/task_writes.py", "module"),
    ("apps/sam-oms-portal-adapter/settings_catalog.py", "module"),
    ("apps/sam-oms-portal-adapter/supervision.py", "module"),
    ("apps/sam-oms-portal-adapter/validate_snapshot.py", "validator"),
    ("apps/sam-oms-portal-adapter/validation_dossier.py", "validation_tool"),
    ("apps/sam-oms-portal-adapter/snapshot.schema.json", "snapshot_schema"),
    ("apps/sam-oms-portal-adapter/snapshot.sql", "read_surface"),
    ("apps/sam-oms-portal-adapter/inventory/oms-capabilities.v1.json", "inventory"),
    ("contracts/portal/v1/portal-contract.v1.json", "contract"),
    ("contracts/portal/v1/contract-manifest.v1.json", "contract_manifest"),
    ("contracts/portal/v1/fixtures/expectations.v1.json", "fixtures_index"),
    ("contracts/portal/v1/mock-responses.v1.json", "mock_responses"),
    ("contracts/portal/v1/validate_contract.py", "contract_validator"),
    ("infra/vps/migrations/proposals/portal-v1/0001_portal_v1_scoped_reads.sql", "sql_proposal"),
    ("infra/vps/migrations/proposals/portal-v1/0002_portal_v1_project_writes.sql", "sql_proposal"),
    ("infra/vps/migrations/proposals/portal-v1/0003_portal_v1_task_writes.sql", "sql_proposal"),
    (SCHEMA_PATH, "schema_reference"),
)

OBSERVED_PATTERNS = (
    "apps/sam-oms-portal-adapter/*.py",
    "apps/sam-oms-portal-adapter/*.json",
    "apps/sam-oms-portal-adapter/*.sql",
    "apps/sam-oms-portal-adapter/inventory/*.json",
    "contracts/portal/v1/*.py",
    "contracts/portal/v1/*.json",
    "infra/vps/migrations/proposals/portal-v1/*.sql",
)

CONSTANT_SOURCES = {
    "MAX_LIMIT": "apps/sam-oms-portal-adapter/scoped_reads.py",
    "LIST_LIMIT": "apps/sam-oms-portal-adapter/settings_catalog.py",
    "ATTENTION_LIMIT": "apps/sam-oms-portal-adapter/supervision.py",
    "USAGE_LIMIT": "apps/sam-oms-portal-adapter/supervision.py",
    "MAX_CRITERIA": "apps/sam-oms-portal-adapter/task_writes.py",
    "MAX_ACTIVE_ASSIGNMENTS": "apps/sam-oms-portal-adapter/task_writes.py",
}

FORBIDDEN_IMPORTS = frozenset({
    "psycopg", "psycopg2", "asyncpg", "sqlalchemy", "requests",
    "urllib", "socket", "http", "subprocess",
})
ADMIN_MARKERS = ("sam_admin", "oms_admin")

SECRET_PATTERNS = (
    r"postgres(?:ql)?://",
    r"password\s*=",
    r"PRIVATE KEY",
    r"\bghp_[A-Za-z0-9]{20,}",
    r"\bAKIA[0-9A-Z]{16}\b",
    r"\bBEGIN [A-Z ]*PRIVATE",
    r"\beyJ[A-Za-z0-9_-]{20,}\.",
)
EMAIL_PATTERN = r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"
UUID_PATTERN = r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b"
SYNTHETIC_UUID_PREFIX = "90000000-"

SQL_PRIVILEGE_PATTERN = re.compile(
    r"(?mi)^\s*(GRANT|REVOKE|CREATE\s+ROLE|ALTER\s+ROLE|ALTER\s+DEFAULT\s+PRIVILEGES)\b"
)
SQL_DESTRUCTIVE_PATTERN = re.compile(
    r"(?i)\b(DROP\s+(TABLE|SCHEMA|ROLE|DATABASE)|TRUNCATE)\b"
)
CREATE_FUNCTION_PATTERN = re.compile(
    r"(?m)^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(oms(?:_private)?\.[a-z_]+)\s*\("
)
OPERATION_ALLOWLIST_PATTERN = re.compile(r"operation\s*=\s*ANY\s*\(\s*ARRAY\s*\[(.*?)\]\s*\)", re.S)
PROJECT_SOURCE = "apps/sam-oms-portal-adapter/project_writes.py"
TASK_SOURCE = "apps/sam-oms-portal-adapter/task_writes.py"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def _json(root: Path, relative: str) -> Any:
    return json.loads((root / relative).read_text(encoding="utf-8"))


def contract_version(contract: Mapping[str, Any]) -> str:
    """The version is declared at the top level or under the x-sam metadata."""
    if type(contract.get("contract_version")) is str:
        return contract["contract_version"]
    return contract["x-sam"]["contract_version"]


def _text(root: Path, relative: str) -> str:
    return (root / relative).read_text(encoding="utf-8")


def strip_sql_comments(sql: str) -> str:
    """Remove line comments so prose about grants is not read as a statement."""
    return "\n".join(line for line in sql.split("\n") if not line.lstrip().startswith("--"))


def secret_findings(text: str) -> list[str]:
    return [pattern for pattern in SECRET_PATTERNS if re.search(pattern, text)]


def observed_source_paths(root: Path) -> set[str]:
    """Every data-layer source a reviewer must see in the ledger."""
    observed = {
        path.relative_to(root).as_posix()
        for pattern in OBSERVED_PATTERNS
        for path in root.glob(pattern)
    }
    observed.discard(LEDGER_PATH)
    observed.add(SCHEMA_PATH)
    return observed


def module_constants(root: Path) -> dict[str, int]:
    """Read the bounded-value constants without importing the modules."""
    constants: dict[str, int] = {}
    for name, relative in CONSTANT_SOURCES.items():
        match = re.search(rf"(?m)^{name}\s*=\s*(\d+)\s*$", _text(root, relative))
        if match is not None:
            constants[name] = int(match.group(1))
    return constants


def contract_array_limits(root: Path) -> dict[str, int]:
    """Map each referenced definition to the maxItems a response enforces."""
    contract = _json(root, CONTRACT_PATH)
    limits: dict[str, int] = {}

    def walk(node: Any) -> None:
        if type(node) is dict:
            items = node.get("items")
            maximum = node.get("maxItems")
            if type(maximum) is int and type(items) is dict:
                reference = items.get("$ref")
                if type(reference) is str and reference.startswith("#/$defs/"):
                    name = reference.rsplit("/", 1)[-1]
                    limits[name] = max(limits.get(name, 0), maximum)
            for value in node.values():
                walk(value)
        elif type(node) is list:
            for value in node:
                walk(value)

    walk(contract["$defs"])
    return limits


def contract_resources(root: Path) -> set[str]:
    """Every resource value a response definition declares."""
    contract = _json(root, CONTRACT_PATH)
    found: set[str] = set()

    def walk(node: Any) -> None:
        if type(node) is dict:
            resource = node.get("resource")
            if type(resource) is dict and type(resource.get("const")) is str:
                found.add(resource["const"])
            for value in node.values():
                walk(value)
        elif type(node) is list:
            for value in node:
                walk(value)

    walk(contract)
    return found


def sql_operation_allowlist(root: Path) -> set[str]:
    """Union of the operation names each proposal admits to idempotency_begin."""
    names: set[str] = set()
    for path in sorted(root.glob(f"{PROPOSAL_DIR}/*.sql")):
        sql = strip_sql_comments(path.read_text(encoding="utf-8"))
        for block in OPERATION_ALLOWLIST_PATTERN.findall(sql):
            names.update(re.findall(r"'([a-z_]+)'", block))
    return names


def module_operations(root: Path) -> set[str]:
    """Operation names the write modules pass to hashing and replay."""
    project = set(re.findall(r'"(create_project|update_project)"', _text(root, PROJECT_SOURCE)))
    task = set(re.findall(r'_canonical_hash\("([a-z_]+)"', _text(root, TASK_SOURCE)))
    return project | task


def created_functions(sql: str) -> list[str]:
    return CREATE_FUNCTION_PATTERN.findall(sql)


def created_function_headers(sql: str) -> list[tuple[str, str]]:
    """Pair each function with the text between its declaration and its body."""
    pairs: list[tuple[str, str]] = []
    for match in CREATE_FUNCTION_PATTERN.finditer(sql):
        remainder = sql[match.end():]
        pairs.append((match.group(1), remainder.split("AS $", 1)[0]))
    return pairs


def rollback_block(sql: str) -> str:
    match = re.search(r"(?s)Rollback:(.*?)(?=\n\s*\n)", sql)
    return match.group(1) if match is not None else ""


def build_ledger(root: Path) -> dict:
    """Assemble the dossier from committed bytes; no connection, no SQL."""
    contract = _json(root, CONTRACT_PATH)
    inventory = _json(root, INVENTORY_PATH)
    constants = module_constants(root)
    return {
        "kind": "portal_v1_validation_ledger",
        "ledger_version": "1.0",
        "story": "PV1-DATA-08",
        "status": "READY FOR REVIEW",
        "contract_version": contract_version(contract),
        "baseline": {
            "repository": inventory["baseline"]["repository"],
            "branch": inventory["baseline"]["branch"],
            "commit": inventory["baseline"]["commit"],
            "schema_sha256": sha256_file(root / SCHEMA_PATH),
            "schema_only_reference": True,
        },
        "sources": [
            {"path": path, "role": role, "sha256": sha256_file(root / path)}
            for path, role in DATA_SOURCES
        ],
        "budgets": {
            "project_page_limit": constants["MAX_LIMIT"],
            "task_page_limit": constants["MAX_LIMIT"],
            "settings_list_limit": constants["LIST_LIMIT"],
            "attention_limit": constants["ATTENTION_LIMIT"],
            "usage_observation_limit": constants["USAGE_LIMIT"],
            "criteria_limit": constants["MAX_CRITERIA"],
            "active_assignment_limit": constants["MAX_ACTIVE_ASSIGNMENTS"],
        },
        "performance_ceiling_ms": 2000,
        "evidence": {
            "database_connection_used": False,
            "sql_executed": False,
            "privilege_catalog_read": False,
            "administrator_login_used": False,
            "query_plans_observed": False,
            "index_proposed": False,
        },
        "review": {
            "implementer": "FreeBuff 3 data workstream",
            "reviewer": "to be assigned independently; not this implementer",
            "self_acceptance": False,
        },
        "notes": [
            "No index is proposed because no table statistics or query plan were observable offline.",
            "Measured timings are a regression signal for this module set, not a production SLA.",
            "A disposable database run with distinct session identities remains required before acceptance.",
            "The contract, manifest, expectations index, shared mock-response bundle and validator hashes were refreshed for the DATA-FIX-01 synthetic-provenance delta. The bundle covers positive and negative fixtures for projects, tasks, settings, supervision and usage. No SQL, grant, role or live observation changed, and the f1bc37e fixture bytes stay pinned and untouched.",
            "DATA-FIX-01 D4: $defs.counts now enforces the unavailable-total pair in both directions (basis=unavailable requires total=null; total=null requires basis=unavailable). fixtures/synthetic/projects-unavailable-total.response.json is the canonical no-session representation and is published as the projects-unavailable-total variant of the mock bundle; fixtures/invalid/projects-unavailable-total-with-count.response.json proves a fixture-wide count cannot carry that basis. No SQL, grant, role, database connection or live observation changed.",
            "OMS-008: the contract unknown now records deployment as unverified instead of asserting non-deployment, because a separate 26 Nov note records a deployment while the baseline reference records a proposal with no deployment evidence. No field, fixture, SQL, grant, role or live observation changed; the mock bundle still pins only synthetic fixture bytes.",
            "validate_contract.py now always fails unless expectations.v1.json lists exactly the fixtures in contract-manifest.v1.json, so an unindexed or stale fixture cannot pass as structural evidence; the check runs on every invocation, including with no fixture paths. No contract, fixture, manifest or mock bundle bytes changed.",
        ],
    }


def verify_sources(root: Path, ledger: Mapping[str, Any], *,
                   observed: Sequence[str] | None = None) -> list[str]:
    """Report missing files, changed bytes and unlisted data-layer sources."""
    violations: list[str] = []
    listed = {entry["path"]: entry["sha256"] for entry in ledger.get("sources", [])}
    for path, expected in listed.items():
        file = root / path
        if not file.is_file():
            violations.append(f"{path}: listed in the ledger but missing")
        elif sha256_file(file) != expected:
            violations.append(f"{path}: bytes changed since review")
    seen = set(observed) if observed is not None else observed_source_paths(root)
    for path in sorted(seen - set(listed)):
        violations.append(f"{path}: data-layer source not covered by the ledger")
    return violations


def manifest_findings(root: Path) -> list[str]:
    """The manifest must describe the contract, expectations and mock bundle exactly."""
    violations: list[str] = []
    manifest = _json(root, MANIFEST_PATH)
    for key in ("contract", "expectations", "mock_responses"):
        entry = manifest[key]
        file = root / entry["path"]
        if not file.is_file():
            violations.append(f"{entry['path']}: pinned file is missing")
            continue
        data = file.read_bytes()
        if len(data) != entry["bytes"]:
            violations.append(f"{entry['path']}: {len(data)} bytes, manifest says {entry['bytes']}")
        if sha256_bytes(data) != entry["sha256"]:
            violations.append(f"{entry['path']}: hash differs from the manifest")
    return violations


def contract_version_findings(root: Path) -> list[str]:
    """Every module must speak the version the contract declares."""
    contract = contract_version(_json(root, CONTRACT_PATH))
    violations: list[str] = []
    for relative in (
        "apps/sam-oms-portal-adapter/scoped_reads.py",
        "apps/sam-oms-portal-adapter/project_writes.py",
        "apps/sam-oms-portal-adapter/task_writes.py",
        "apps/sam-oms-portal-adapter/settings_catalog.py",
        "apps/sam-oms-portal-adapter/supervision.py",
    ):
        match = re.search(r'CONTRACT_VERSION\s*=\s*"([^"]+)"', _text(root, relative))
        if match is None:
            violations.append(f"{relative}: no CONTRACT_VERSION")
        elif match.group(1) != contract:
            violations.append(f"{relative}: {match.group(1)} != {contract}")
    return violations


def resource_findings(root: Path) -> list[str]:
    """Every resource a module returns must exist in the contract."""
    allowed = contract_resources(root)
    violations: list[str] = []
    for relative in (
        "apps/sam-oms-portal-adapter/scoped_reads.py",
        "apps/sam-oms-portal-adapter/project_writes.py",
        "apps/sam-oms-portal-adapter/task_writes.py",
        "apps/sam-oms-portal-adapter/settings_catalog.py",
        "apps/sam-oms-portal-adapter/supervision.py",
    ):
        for resource in set(re.findall(r'"resource":\s*"([a-z_]+)"', _text(root, relative))):
            if resource not in allowed:
                violations.append(f"{relative}: resource '{resource}' is not in the contract")
    return violations


def privilege_findings(root: Path) -> list[str]:
    """No grant, role or destructive statement may hide in the proposals."""
    violations: list[str] = []
    proposals = sorted(root.glob(f"{PROPOSAL_DIR}/*.sql"))
    for path in proposals:
        relative = path.relative_to(root).as_posix()
        raw = path.read_text(encoding="utf-8")
        sql = strip_sql_comments(raw)
        for match in SQL_PRIVILEGE_PATTERN.finditer(sql):
            violations.append(f"{relative}: '{match.group(1)}' statement proposed")
        if SQL_DESTRUCTIVE_PATTERN.search(sql):
            violations.append(f"{relative}: destructive statement proposed")
        if "PROPOSAL ONLY" not in raw or "Not applied" not in raw:
            violations.append(f"{relative}: does not declare itself unapplied")
        if re.search(r"(?i)\bCREATE\s+(?:UNIQUE\s+)?INDEX\b", sql):
            violations.append(f"{relative}: index proposed without plan evidence")
        for name, header in created_function_headers(raw):
            if name.startswith("oms.") and "SECURITY DEFINER" not in header:
                violations.append(f"{relative}: {name} is not SECURITY DEFINER")
            if "SET search_path TO 'pg_catalog', 'pg_temp'" not in header:
                violations.append(f"{relative}: {name} does not pin search_path")
    return violations


def rollback_findings(root: Path) -> list[str]:
    """Each proposal must say how to undo every function it introduces."""
    violations: list[str] = []
    for path in sorted(root.glob(f"{PROPOSAL_DIR}/*.sql")):
        relative = path.relative_to(root).as_posix()
        raw = path.read_text(encoding="utf-8")
        block = rollback_block(raw)
        if not block.strip():
            violations.append(f"{relative}: no rollback note")
            continue
        for name in created_functions(raw):
            if name.rsplit(".", 1)[-1] not in block:
                violations.append(f"{relative}: rollback omits {name}")
        if re.search(r"(?i)\bROLLBACK\b", strip_sql_comments(raw)):
            violations.append(f"{relative}: rollback appears as executable SQL, not a note")
    return violations


def operation_findings(root: Path) -> list[str]:
    """The replay keys must be exactly the operations the SQL functions admit."""
    violations: list[str] = []
    allowed = sql_operation_allowlist(root)
    missing_baseline = set(BASELINE_OPERATIONS) - allowed
    for name in sorted(missing_baseline):
        violations.append(f"{name}: baseline operation is no longer admitted")
    write_operations = allowed - set(BASELINE_OPERATIONS)
    module = module_operations(root)
    for name in sorted(module - allowed):
        violations.append(f"{name}: module replays an operation no function admits")
    for name in sorted(write_operations - module):
        violations.append(f"{name}: admitted by SQL but never produced by a module")
    return violations


def limit_findings(root: Path) -> list[str]:
    """Module bounds and contract bounds must be the same numbers."""
    constants = module_constants(root)
    arrays = contract_array_limits(root)
    contract = _json(root, CONTRACT_PATH)
    pagination_max = contract["$defs"]["pagination"]["properties"]["limit"]["maximum"]
    violations: list[str] = []

    def expect(label: str, actual: Any, expected: Any) -> None:
        if actual != expected:
            violations.append(f"{label}: {actual!r} != contract {expected!r}")

    expect("MAX_LIMIT", constants.get("MAX_LIMIT"), pagination_max)
    expect("project items", arrays.get("project"), pagination_max)
    expect("task items", arrays.get("task"), pagination_max)
    expect("LIST_LIMIT", constants.get("LIST_LIMIT"), arrays.get("settingsEnvironment"))
    expect("settings platforms", arrays.get("settingsPlatform"), constants.get("LIST_LIMIT"))
    expect("ATTENTION_LIMIT", constants.get("ATTENTION_LIMIT"), arrays.get("attentionItem"))
    expect("USAGE_LIMIT", constants.get("USAGE_LIMIT"), arrays.get("usageObservation"))
    expect("MAX_CRITERIA", constants.get("MAX_CRITERIA"), arrays.get("criterionInput"))
    return violations


def fixture_findings(root: Path) -> list[str]:
    """Fixtures must stay synthetic and free of secrets or real addresses."""
    violations: list[str] = []
    fixtures = root / "contracts" / "portal" / "v1" / "fixtures"
    for path in sorted(fixtures.rglob("*.json")):
        relative = path.relative_to(root).as_posix()
        raw = path.read_text(encoding="utf-8")
        for pattern in secret_findings(raw):
            violations.append(f"{relative}: secret-like pattern {pattern}")
        if re.search(EMAIL_PATTERN, raw):
            violations.append(f"{relative}: contains an email address")
        for value in re.findall(UUID_PATTERN, raw):
            if not value.startswith(SYNTHETIC_UUID_PREFIX):
                violations.append(f"{relative}: {value} is outside the synthetic namespace")
    return violations


def isolation_findings(root: Path) -> list[str]:
    """Modules must stay I/O free and no artifact may name an admin login."""
    violations: list[str] = []
    for path in sorted((root / "apps" / "sam-oms-portal-adapter").glob("*.py")):
        relative = path.relative_to(root).as_posix()
        imports = re.findall(r"(?m)^\s*(?:import|from)\s+([A-Za-z0-9_.]+)", path.read_text(encoding="utf-8"))
        for name in imports:
            if name.split(".")[0] in FORBIDDEN_IMPORTS:
                violations.append(f"{relative}: imports {name}")
    for path in sorted(root.glob("infra/vps/migrations/proposals/portal-v1/*.sql")):
        raw = path.read_text(encoding="utf-8")
        for marker in ADMIN_MARKERS:
            if marker in raw:
                violations.append(f"{path.name}: references {marker}")
    for path in sorted(root.glob("contracts/portal/v1/*.json")):
        raw = path.read_text(encoding="utf-8")
        for marker in ADMIN_MARKERS:
            if marker in raw:
                violations.append(f"{path.name}: references {marker}")
    return violations


def write_ledger(root: Path) -> Path:
    ledger = build_ledger(root)
    path = root / LEDGER_PATH
    path.write_text(json.dumps(ledger, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return path


def main(argv: Sequence[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Build or verify the portal.v1 validation dossier.")
    parser.add_argument("--root", default=".", help="repository root")
    parser.add_argument("--write", action="store_true", help="regenerate the ledger after review")
    args = parser.parse_args(argv)
    root = Path(args.root).resolve()
    if args.write:
        print(f"wrote {write_ledger(root)}")
        return 0
    ledger = json.loads((root / LEDGER_PATH).read_text(encoding="utf-8"))
    problems = (
        verify_sources(root, ledger)
        + manifest_findings(root)
        + contract_version_findings(root)
        + resource_findings(root)
        + privilege_findings(root)
        + rollback_findings(root)
        + operation_findings(root)
        + limit_findings(root)
        + fixture_findings(root)
        + isolation_findings(root)
    )
    for problem in problems:
        print(problem)
    print(f"{len(problems)} violation(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
