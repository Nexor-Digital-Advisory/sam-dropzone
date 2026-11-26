"""Nonsecret Settings catalog for portal.v1, without I/O.

The caller supplies catalog rows read through an approved route and the
authorization scope resolved server-side. Only allowlisted metadata fields are
projected: no raw JSON configuration, connection string, credential reference
or tool payload can pass through this module. Declared catalog status is never
converted into an observed runtime-health claim.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

from scoped_reads import ReadScope, ScopeError

CONTRACT_VERSION = "portal.v1"
LIST_LIMIT = 100
CATALOG_SCOPE = "installation_catalog"
HEALTH = {"status": "unknown", "basis": "declared catalog status only; no runtime probe"}
BOUNDARY = "nonsecret catalog metadata under an authorized scope; no runtime probe"

ENVIRONMENT_TYPES = ("local", "vps", "cloud", "development", "staging", "production")
ENVIRONMENT_STATUSES = ("planned", "active", "degraded", "offline", "retired")
PLATFORM_TYPES = ("agent_runtime", "model_router", "workflow", "database", "integration", "monitoring", "other")
PLATFORM_STATUSES = ("planned", "active", "degraded", "offline", "retired")
TOOL_CLASSES = ("read", "write", "create", "delete", "admin", "other")
MCP_STATUSES = ("proposed", "configured", "authorized", "verified", "disabled", "retired")
INTEGRATION_STATUSES = ("proposed", "configured", "authorized", "verified", "disabled", "revoked")
INTEGRATION_SCOPES = ("environment", "runtime", "agent_group", "agent", "workspace")
THEMES = ("light", "dark", "system")

# The complete projection: any other source field is ignored, never forwarded.
ALLOWED_FIELDS = {
    "environments": ("code", "name", "environment_type", "status", "observed_at"),
    "platforms": ("code", "name", "platform_type", "status"),
    "tools": ("operation_class",),
    "mcp_servers": ("status",),
    "integrations": ("scope_type", "scope_id", "status"),
    "memberships": ("role_code", "role_status", "valid_from", "valid_until"),
}

FORBIDDEN_SETTINGS_FIELDS = frozenset({
    "secret", "secret_ref", "secret_reference", "secret_ref_id", "password", "token",
    "api_key", "private_key", "dsn", "connection_string", "endpoint_url",
    "allowed_resources", "architecture", "resource_limits", "attributes",
    "execution_limits", "escalation_rules", "event_data", "reason", "evidence_ref",
    "actor_id", "human_id", "role", "authority_ref",
    "environments", "platforms", "tools", "mcp_servers", "integrations", "permissions",
    "catalog_scope", "health", "environment_status", "platform_status", "workspace_id",
})


class CatalogError(Exception):
    """A refusal that carries no row content."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _timestamp(value: Any) -> datetime:
    if type(value) is not str:
        raise CatalogError("invalid_catalog_row", "A catalog timestamp is not an RFC 3339 string.")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise CatalogError("invalid_catalog_row", "A catalog timestamp has no offset.")
    return parsed.astimezone(timezone.utc)


def _enum(value: Any, allowed: Sequence[str], field_name: str) -> str:
    if value not in allowed:
        raise CatalogError("invalid_catalog_row", f"{field_name} is not a known catalog value.")
    return value


def _text(value: Any, limit: int) -> str:
    text = str(value)
    if not text.strip():
        raise CatalogError("invalid_catalog_row", "A catalog label is empty.")
    return text[:limit]


def _rows(rows: Any, key: str) -> list[Mapping[str, Any]]:
    value = rows.get(key, []) if isinstance(rows, Mapping) else []
    if type(value) is not list:
        raise CatalogError("invalid_catalog_row", "Catalog rows must be a list.")
    for row in value:
        if type(row) is not dict:
            raise CatalogError("invalid_catalog_row", "A catalog row must be an object.")
    return value


def _project(row: Mapping[str, Any], key: str) -> dict:
    return {name: row.get(name) for name in ALLOWED_FIELDS[key]}


def _distribution(rows: Sequence[Mapping[str, Any]], field_name: str, values: Sequence[str]) -> dict:
    counts = {value: 0 for value in values}
    for row in rows:
        value = _enum(row.get(field_name), values, field_name)
        counts[value] += 1
    return counts


def _unavailable_distribution(values: Sequence[str]) -> dict:
    return {value: None for value in values}


def _null_counts(values: Sequence[str], with_other_scope: bool = False) -> dict:
    counts = {
        "count": None,
        "basis": "unavailable",
        "by_status": _unavailable_distribution(values),
        "truncated": False,
    }
    if with_other_scope:
        counts["other_scope_count"] = None
    return counts


def _catalog_sections(rows: Mapping[str, Any], scope: ReadScope) -> dict:
    environments = sorted(
        (
            {
                "code": _text(row.get("code"), 80),
                "name": _text(row.get("name"), 160),
                "environment_type": _enum(row.get("environment_type"), ENVIRONMENT_TYPES, "environment_type"),
                "status": _enum(row.get("status"), ENVIRONMENT_STATUSES, "environment status"),
                "observed_at": row.get("observed_at"),
            }
            for row in _rows(rows, "environments")
        ),
        key=lambda item: item["code"],
    )
    for item in environments:
        if item["observed_at"] is not None:
            _timestamp(item["observed_at"])

    platforms = sorted(
        (
            {
                "code": _text(row.get("code"), 80),
                "name": _text(row.get("name"), 160),
                "platform_type": _enum(row.get("platform_type"), PLATFORM_TYPES, "platform_type"),
                "status": _enum(row.get("status"), PLATFORM_STATUSES, "platform status"),
            }
            for row in _rows(rows, "platforms")
        ),
        key=lambda item: item["code"],
    )

    tools = _rows(rows, "tools")
    tool_distribution = _distribution(tools, "operation_class", TOOL_CLASSES)

    mcp_servers = _rows(rows, "mcp_servers")
    mcp_distribution = _distribution(mcp_servers, "status", MCP_STATUSES)

    integrations = _rows(rows, "integrations")
    workspace_bindings = []
    for row in integrations:
        scope_type = _enum(row.get("scope_type"), INTEGRATION_SCOPES, "integration scope_type")
        _enum(row.get("status"), INTEGRATION_STATUSES, "integration status")
        if scope_type == "workspace" and row.get("scope_id") == scope.workspace_id:
            workspace_bindings.append(row)
    integration_distribution = _distribution(workspace_bindings, "status", INTEGRATION_STATUSES)

    return {
        "environments": environments[:LIST_LIMIT],
        "environments_total": len(environments),
        "environments_truncated": len(environments) > LIST_LIMIT,
        "platforms": platforms[:LIST_LIMIT],
        "platforms_total": len(platforms),
        "platforms_truncated": len(platforms) > LIST_LIMIT,
        "tools": {
            "count": len(tools),
            "basis": "catalog_rows",
            "by_operation_class": tool_distribution,
            "truncated": False,
        },
        "mcp_servers": {
            "count": len(mcp_servers),
            "basis": "catalog_rows",
            "by_status": mcp_distribution,
            "truncated": False,
        },
        "integrations": {
            "count": len(workspace_bindings),
            "basis": "catalog_rows",
            "by_status": integration_distribution,
            "other_scope_count": len(integrations) - len(workspace_bindings),
            "truncated": False,
        },
        "permissions": _permissions(_rows(rows, "memberships"), scope),
    }


def _permissions(memberships: Sequence[Mapping[str, Any]], scope: ReadScope) -> dict:
    valid_roles = set()
    valid_count = 0
    for row in memberships:
        role_code = row.get("role_code")
        _enum(row.get("role_status"), ("active", "retired"), "role status")
        if role_code is None or type(role_code) is not str:
            raise CatalogError("invalid_catalog_row", "A membership has no role code.")
        if row.get("role_status") != "active":
            continue
        if _timestamp(row.get("valid_from")) > scope.as_of:
            continue
        valid_until = row.get("valid_until")
        if valid_until is not None and _timestamp(valid_until) <= scope.as_of:
            continue
        valid_roles.add(role_code)
        valid_count += 1
    return {
        "role_code_count": len(valid_roles),
        "membership_count": valid_count,
        "basis": "scoped_rows",
    }


def catalog_document(
    scope: ReadScope,
    rows: Mapping[str, Any],
    *,
    available: bool = True,
    mode: str = "snapshot",
) -> dict:
    """Return a contract-valid settings document for one authorized workspace."""
    if mode not in ("snapshot", "live"):
        raise ValueError("mode must be 'snapshot' or 'live'")
    scope.require(scope.workspace_id)

    if available:
        sections = _catalog_sections(rows, scope)
    else:
        sections = {
            "environments": [],
            "environments_total": None,
            "environments_truncated": False,
            "platforms": [],
            "platforms_total": None,
            "platforms_truncated": False,
            "tools": {
                "count": None,
                "basis": "unavailable",
                "by_operation_class": _unavailable_distribution(TOOL_CLASSES),
                "truncated": False,
            },
            "mcp_servers": {
                "count": None,
                "basis": "unavailable",
                "by_status": _unavailable_distribution(MCP_STATUSES),
                "truncated": False,
            },
            "integrations": _null_counts(INTEGRATION_STATUSES, with_other_scope=True),
            "permissions": {"role_code_count": None, "membership_count": None, "basis": "unavailable"},
        }

    return {
        "contract_version": CONTRACT_VERSION,
        "resource": "settings",
        "generated_at": _iso(scope.as_of),
        "provenance": {
            "source": "postgresql:oms",
            "contract_version": CONTRACT_VERSION,
            "mode": mode,
            "authorization": "server_authorized_scope",
            "scope": {"label": scope.label, "workspace_id": scope.workspace_id},
            "observed_at": _iso(scope.as_of),
            "read_only": True,
        },
        "catalog_scope": CATALOG_SCOPE,
        "health": dict(HEALTH),
        **sections,
    }


def theme_preference(payload: Any) -> dict:
    """Validate a personal display preference; infrastructure fields are refused."""
    if type(payload) is not dict:
        raise CatalogError("invalid_request", "The preference payload must be an object.")
    unexpected = set(payload) - {"theme"}
    if unexpected & FORBIDDEN_SETTINGS_FIELDS:
        raise CatalogError("forbidden_settings_field", "Infrastructure and secret fields are not personal preferences.")
    if unexpected:
        raise CatalogError("unknown_field", f"Unsupported preference field: {sorted(unexpected)[0]}")
    if payload.get("theme") not in THEMES:
        raise CatalogError("invalid_request", "Theme must be light, dark or system.")
    return {"theme": payload["theme"]}


__all__ = [
    "ALLOWED_FIELDS", "BOUNDARY", "CATALOG_SCOPE", "CONTRACT_VERSION", "CatalogError",
    "HEALTH", "THEMES", "catalog_document", "theme_preference",
]
