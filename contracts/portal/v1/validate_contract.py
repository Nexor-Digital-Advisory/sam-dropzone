"""Offline structural validation for the portal v1 contract and its fixtures.

This tool reads local JSON only. It establishes neither a live connection nor
the authority of any record that a document claims to describe. Conditional
rules (allOf/if/then) enforce that synthetic provenance never claims a real
observation and that a postgresql:oms source always carries one. Every run also
requires fixtures/expectations.v1.json to list exactly the fixture paths pinned
in contract-manifest.v1.json; an unindexed fixture is not accepted as evidence.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path
import re
import sys
import uuid

CONTRACT_PATH = Path(__file__).with_name("portal-contract.v1.json")
CONTRACT_DIR = CONTRACT_PATH.parent
MANIFEST_PATH = CONTRACT_PATH.with_name("contract-manifest.v1.json")
EXPECTATIONS_PATH = CONTRACT_DIR / "fixtures" / "expectations.v1.json"
MAX_BYTES = 2 * 1024 * 1024
REF_PREFIX = "#/$defs/"


def _no_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON object key")
        result[key] = value
    return result


def load_json(path):
    """Read a bounded local JSON file, rejecting ambiguous duplicate keys."""
    with Path(path).open("rb") as handle:
        raw = handle.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("Document exceeds 2 MiB")
    return json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_no_duplicate_keys)


def load_contract(path=CONTRACT_PATH):
    return load_json(path)


def _is_type(value, expected):
    return {
        "null": lambda: value is None,
        "boolean": lambda: type(value) is bool,
        "integer": lambda: type(value) is int,
        "string": lambda: type(value) is str,
        "array": lambda: type(value) is list,
        "object": lambda: type(value) is dict,
    }[expected]()


def _condition_matches(value, rule):
    """Evaluate the const/enum/required/properties subset used by contract conditions."""
    if "const" in rule:
        return type(value) is type(rule["const"]) and value == rule["const"]
    if "enum" in rule:
        return value in rule["enum"]
    if type(value) is dict:
        for key in rule.get("required", ()):
            if key not in value:
                return False
        for key, child in rule.get("properties", {}).items():
            if key in value and not _condition_matches(value[key], child):
                return False
    return True


def _valid_format(value, name):
    try:
        if name == "uuid":
            return str(uuid.UUID(value)) == value
        if name == "date":
            return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", value)) and bool(dt.date.fromisoformat(value))
        if name == "date-time":
            if not re.match(r"^\d{4}-\d{2}-\d{2}T", value):
                return False
            parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed.tzinfo is not None and parsed.utcoffset() is not None
    except (ValueError, TypeError, OverflowError):
        return False
    raise ValueError(f"Unsupported schema format: {name}")


def resolve_def(resource_meta, contract):
    """Map a fixture's declared resource/kind to its $defs entry."""
    resource = resource_meta.get("resource")
    kind = resource_meta.get("kind")
    table = contract["x-sam"]["resource_defs"]
    if resource not in table:
        raise ValueError(f"Unknown contract resource: {resource}")
    if kind not in table[resource]:
        raise ValueError(f"Resource {resource} does not define kind {kind}")
    return table[resource][kind]


def validate(document, def_name, contract=None):
    """Return structural errors without echoing untrusted field values."""
    contract = contract if contract is not None else load_contract()
    errors = []

    def visit(value, rule, path):
        if "$ref" in rule:
            ref = rule["$ref"]
            if not ref.startswith(REF_PREFIX):
                raise ValueError("Only local definition references are supported")
            visit(value, contract["$defs"][ref[len(REF_PREFIX):]], path)
            return
        for child in rule.get("allOf", ()):
            visit(value, child, path)
        if "if" in rule and _condition_matches(value, rule["if"]):
            visit(value, rule.get("then", {}), path)
        expected = rule.get("type")
        if expected:
            types = expected if isinstance(expected, list) else [expected]
            if not any(_is_type(value, candidate) for candidate in types):
                errors.append(f"{path}: invalid type")
                return
        if "const" in rule and (type(value) is not type(rule["const"]) or value != rule["const"]):
            errors.append(f"{path}: unexpected constant")
        if "enum" in rule and value not in rule["enum"]:
            errors.append(f"{path}: unsupported value")
        if type(value) is dict:
            properties = rule.get("properties", {})
            for key in rule.get("required", []):
                if key not in value:
                    errors.append(f"{path}.{key}: required field missing")
            if rule.get("additionalProperties") is False:
                unexpected = sorted(set(value) - set(properties))
                if unexpected:
                    errors.append(f"{path}: unexpected field ({', '.join(unexpected)})")
            if "minProperties" in rule and len(value) < rule["minProperties"]:
                errors.append(f"{path}: fewer than {rule['minProperties']} fields")
            for key, child_rule in properties.items():
                if key in value:
                    visit(value[key], child_rule, f"{path}.{key}")
        if type(value) is list:
            if len(value) > rule.get("maxItems", len(value)):
                errors.append(f"{path}: row limit exceeded")
            if len(value) < rule.get("minItems", 0):
                errors.append(f"{path}: too few items")
            for index, child in enumerate(value):
                if "items" in rule:
                    visit(child, rule["items"], f"{path}[{index}]")
        if type(value) is str:
            if len(value) < rule.get("minLength", 0):
                errors.append(f"{path}: text too short")
            if len(value) > rule.get("maxLength", len(value)):
                errors.append(f"{path}: text length exceeded")
            if "format" in rule and not _valid_format(value, rule["format"]):
                errors.append(f"{path}: invalid {rule['format']}")
        if type(value) is int and "minimum" in rule and value < rule["minimum"]:
            errors.append(f"{path}: value below minimum")
        if type(value) is int and "maximum" in rule and value > rule["maximum"]:
            errors.append(f"{path}: value above maximum")

    visit(document, contract["$defs"][def_name], "document")
    return errors


def validate_fixture(path, contract=None):
    """Validate one wrapped fixture and return (def_name, errors)."""
    contract = contract if contract is not None else load_contract()
    wrapper = load_json(path)
    meta = wrapper.get("fixture")
    if type(meta) is not dict:
        raise ValueError("Fixture wrapper must contain a 'fixture' object")
    def_name = resolve_def(meta, contract)
    return def_name, validate(wrapper.get("document"), def_name, contract)


def coverage_findings(manifest, expectations, *, contract_dir=CONTRACT_DIR, root=None):
    """Return errors unless expectations lists exactly the manifest fixtures.

    The manifest resolves its paths from the repository root; expectations resolves
    them from the contract directory. Both are compared as repository-relative paths,
    so a fixture listed by neither, by only one, or twice is reported.
    """
    base = Path(contract_dir)
    repository = Path(root) if root is not None else base.parents[2]

    def key(entry, entry_base):
        path = Path(str(entry.get("path", "")))
        candidate = path if path.is_absolute() else entry_base / path
        try:
            return candidate.resolve().relative_to(repository.resolve()).as_posix()
        except ValueError:
            return path.as_posix()

    manifest_keys = [key(entry, repository) for entry in manifest.get("fixtures", [])]
    expectation_keys = [key(entry, base) for entry in expectations.get("fixtures", [])]
    errors = []
    for label, keys in (("manifest", manifest_keys), ("expectations", expectation_keys)):
        duplicates = sorted({item for item in keys if keys.count(item) > 1})
        if duplicates:
            errors.append(f"{label}: duplicate fixture entries ({', '.join(duplicates)})")
    for item in sorted(set(manifest_keys) - set(expectation_keys)):
        errors.append(f"{item}: listed in the manifest but not in expectations")
    for item in sorted(set(expectation_keys) - set(manifest_keys)):
        errors.append(f"{item}: listed in expectations but not in the manifest")
    return errors


PROVENANCE_SOURCE = re.compile(r"[a-z_]+\.[a-z_]+")

PROVENANCE_ENTITIES = {
    "project": "project",
    "task": "task",
    "assignment": "assignment",
    "attentionItem": "attention_item",
    "settingsEnvironment": "settings_environment",
    "settingsPlatform": "settings_platform",
    "toolCounts": "settings_tool",
    "mcpCounts": "settings_mcp_server",
    "integrationCounts": "settings_integration",
    "permissionCounts": "settings_permissions",
    "usageObservation": "usage_observation",
    "usageAggregate": "usage_aggregate",
}


def provenance_findings(contract):
    """Return errors unless every entity field has a declared provenance source.

    Every property of an entity definition must have an entry in
    x-sam.field_provenance, and no entry may name a field the schema dropped.
    The value is either "server_derived" or a table.column reference; that the
    referenced column exists in the OMS reference is checked by the data tests,
    not by this standalone validator.
    """
    meta = contract.get("x-sam") or {}
    declared = meta.get("field_provenance")
    if type(declared) is not dict:
        return ["x-sam.field_provenance: missing mapping"]
    definitions = contract.get("$defs") or {}
    errors = []
    for definition, key in sorted(PROVENANCE_ENTITIES.items()):
        properties = list((definitions.get(definition) or {}).get("properties") or {})
        if not properties:
            errors.append(f"{definition}: definition carries no properties to map")
            continue
        mapping = declared.get(key)
        if type(mapping) is not dict:
            errors.append(f"{definition}: no field_provenance entry named {key}")
            continue
        for field in properties:
            source = mapping.get(field)
            if type(source) is not str or not source.strip():
                errors.append(f"{definition}.{field}: no declared provenance")
            elif source != "server_derived" and not PROVENANCE_SOURCE.match(source):
                errors.append(f"{definition}.{field}: provenance must be server_derived or table.column")
        for field in sorted(set(mapping) - set(properties)):
            errors.append(f"{definition}.{field}: provenance declared for a field the schema no longer has")
    return errors


def main():
    parser = argparse.ArgumentParser(description="Validate portal v1 fixture documents; no network access.")
    parser.add_argument("fixtures", nargs="*", type=Path)
    parser.add_argument("--contract", type=Path, default=CONTRACT_PATH)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()
    contract = load_contract(args.contract)
    contract_dir = Path(args.contract).parent
    failed = 0
    # The coverage check always runs: a fixture the manifest pins but expectations
    # omits is not evidence, even when the file itself validates.
    try:
        manifest = load_json(contract_dir / MANIFEST_PATH.name)
        expectations = load_json(contract_dir / EXPECTATIONS_PATH.relative_to(CONTRACT_DIR))
    except (OSError, ValueError):
        print("coverage: unreadable manifest or expectations index", file=sys.stderr)
        return 1
    provenance_errors = provenance_findings(contract)
    if provenance_errors:
        failed += 1
        for error in provenance_errors[:20]:
            print(f"provenance: {error}", file=sys.stderr)
    elif not args.quiet:
        print("provenance: every entity field has a declared source")
    findings = coverage_findings(manifest, expectations, contract_dir=contract_dir)
    if findings:
        failed += 1
        for finding in findings[:20]:
            print(f"coverage: {finding}", file=sys.stderr)
    elif not args.quiet:
        print(f"coverage: expectations list all {len(manifest['fixtures'])} manifest fixtures and nothing else")
    for path in args.fixtures:
        try:
            def_name, errors = validate_fixture(path, contract)
        except (OSError, ValueError, KeyError, RecursionError):
            print(f"{path}: unreadable or unmapped fixture", file=sys.stderr)
            failed += 1
            continue
        if errors:
            failed += 1
            for error in errors[:20]:
                print(f"{path}: {error}", file=sys.stderr)
        elif not args.quiet:
            print(f"{path}: valid {def_name}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
