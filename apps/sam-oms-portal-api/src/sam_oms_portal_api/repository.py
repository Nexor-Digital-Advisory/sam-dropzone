"""OMS read repository.

`OmsRepository` is the contract the API depends on. `PgOmsRepository` runs the
parameterized SELECTs in ../sql through an injected `run_query(sql, params)`
callable (driver-agnostic; the caller must open a READ ONLY transaction with a
statement timeout). No driver or connection string lives in this module.
"""
from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Protocol, Sequence

SQL_DIR = Path(__file__).resolve().parents[2] / "sql"


class RepositoryUnavailable(Exception):
    """OMS could not be read (connection, timeout, permission). Never 'empty'."""


Cursor = tuple[datetime, str]  # (updated_at, id), descending keyset


class OmsRepository(Protocol):
    def authorized_workspace_ids(self, human_principal_id: str, at: datetime) -> list[str]: ...
    def list_projects(self, workspace_ids: Sequence[str], after: Cursor | None, limit: int) -> list[dict]: ...
    def project_in_scope(self, project_id: str, workspace_ids: Sequence[str]) -> bool: ...
    def list_tasks(self, workspace_ids: Sequence[str], project_id: str | None,
                   after: Cursor | None, limit: int) -> list[dict]: ...


def _sql(name: str) -> str:
    return (SQL_DIR / name).read_text(encoding="utf-8")


class PgOmsRepository:
    def __init__(self, run_query: Callable[[str, dict[str, Any]], list[dict]]):
        self._run = run_query

    def _query(self, name: str, params: dict[str, Any]) -> list[dict]:
        try:
            return self._run(_sql(name), params)
        except RepositoryUnavailable:
            raise
        except Exception as exc:  # do not leak driver messages upward
            raise RepositoryUnavailable(type(exc).__name__) from None

    def authorized_workspace_ids(self, human_principal_id, at):
        rows = self._query("authorized_workspaces.sql", {"human_id": human_principal_id, "at": at})
        return [str(r["id"]) for r in rows]

    def list_projects(self, workspace_ids, after, limit):
        return self._query("list_projects.sql", {
            "workspace_ids": list(workspace_ids), "after_ts": after[0] if after else None,
            "after_id": after[1] if after else None, "limit": limit})

    def project_in_scope(self, project_id, workspace_ids):
        rows = self._query("project_in_scope.sql", {"project_id": project_id, "workspace_ids": list(workspace_ids)})
        return bool(rows)

    def list_tasks(self, workspace_ids, project_id, after, limit):
        return self._query("list_tasks.sql", {
            "workspace_ids": list(workspace_ids), "project_id": project_id,
            "after_ts": after[0] if after else None, "after_id": after[1] if after else None,
            "limit": limit})
