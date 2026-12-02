"""Offline, stdlib validation for snapshot.schema.json's supported keywords.

This utility reads local JSON only. It authenticates neither an operator nor an
export and cannot establish that a record was read from PostgreSQL.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path
import re
import sys
import uuid

SCHEMA_PATH = Path(__file__).with_name("snapshot.schema.json")
MAX_BYTES = 5 * 1024 * 1024


def _is_type(value, expected):
    return {
        "null": lambda: value is None,
        "boolean": lambda: type(value) is bool,
        "integer": lambda: type(value) is int,
        "string": lambda: type(value) is str,
        "array": lambda: type(value) is list,
        "object": lambda: type(value) is dict,
    }[expected]()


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


def validate_snapshot(snapshot, schema=None):
    """Return structural errors without including untrusted field values."""
    schema = schema if schema is not None else json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    errors = []

    def visit(value, rule, path):
        if "$ref" in rule:
            prefix = "#/$defs/"
            if not rule["$ref"].startswith(prefix):
                raise ValueError("Only local definition references are supported")
            visit(value, schema["$defs"][rule["$ref"][len(prefix):]], path)
            return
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
            if rule.get("additionalProperties") is False and set(value) - set(properties):
                errors.append(f"{path}: unexpected field(s)")
            for key, child_rule in properties.items():
                if key in value:
                    visit(value[key], child_rule, f"{path}.{key}")
        if type(value) is list:
            if len(value) > rule.get("maxItems", len(value)):
                errors.append(f"{path}: row limit exceeded")
            for index, child in enumerate(value):
                if "items" in rule:
                    visit(child, rule["items"], f"{path}[{index}]")
        if type(value) is str:
            if len(value) > rule.get("maxLength", len(value)):
                errors.append(f"{path}: text length exceeded")
            if "format" in rule and not _valid_format(value, rule["format"]):
                errors.append(f"{path}: invalid {rule['format']}")
        if type(value) is int and "minimum" in rule and value < rule["minimum"]:
            errors.append(f"{path}: value below minimum")

    visit(snapshot, schema, "snapshot")
    return errors


def _no_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON object key")
        result[key] = value
    return result


def load_snapshot(path):
    """Read a bounded local JSON file, rejecting ambiguous duplicate keys."""
    with Path(path).open("rb") as handle:
        raw = handle.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError("Snapshot exceeds 5 MiB")
    return json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_no_duplicate_keys)


def main():
    parser = argparse.ArgumentParser(description="Validate a local OMS snapshot; no network or database access.")
    parser.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    try:
        errors = validate_snapshot(load_snapshot(args.snapshot))
    except (OSError, ValueError, RecursionError):
        print("Invalid or unreadable snapshot JSON.", file=sys.stderr)
        return 1
    if errors:
        for error in errors[:20]:
            print(error, file=sys.stderr)
        if len(errors) > 20:
            print(f"{len(errors) - 20} additional validation errors.", file=sys.stderr)
        return 1
    print("Valid snapshot structure. Provenance and authorization require trusted operator review.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
