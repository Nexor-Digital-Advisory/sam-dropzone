"""OMS read repository.

`OmsRepository` is the contract the API depends on. Every method receives the
session's human principal id; workspace scope is recomputed inside OMS by the
proposed SECURITY DEFINER read functions (sql/proposed/oms_010_portal_read_api.sql),
never taken from the browser or from a caller-supplied workspace list.

`PgOmsRepository` runs the constant SQL files in ../../sql through a
`run(sql, params)` callable provided by one read-only transaction
(pg.ReadOnlyTransactionFactory). `PgRepositoryFactory` binds the two so the API
opens exactly one transaction per request.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, ContextManager, Iterator, Protocol

SQL_DIR = Path(__file__).resolve().parents[2] / "sql"


class RepositoryUnavailable(Exception):
    """OMS could not be read (connection, timeout, permission). Never 'empty'.

    Carries only a SQLSTATE-like code; never driver messages or parameters.
    """

    def __init__(self, sqlstate: str = "XX000"):
        self.sqlstate = sqlstate if isinstance(sqlstate, str) and len(sqlstate) == 5 else "XX000"
        super().__init__(f"oms unavailable: sqlstate={self.sqlstate}")


Cursor = tuple[datetime, str]  # (updated_at, id): keyset for updated_at desc, id asc


class OmsRepository(Protocol):
    def authorized_workspace_ids(self, human_principal_id: str) -> list[str]: ...
    def observed_at(self) -> datetime: ...
    def list_projects(self, human_principal_id: str, after: Cursor | None, limit: int) -> list[dict]: ...
    def project_in_scope(self, human_principal_id: str, project_id: str) -> bool: ...
    def list_tasks(self, human_principal_id: str, project_id: str | None,
                   after: Cursor | None, limit: int) -> list[dict]: ...


RepositoryFactory = Callable[[], ContextManager[OmsRepository]]
Run = Callable[[str, dict[str, Any]], list[dict]]


def _sql(name: str) -> str:
    return (SQL_DIR / name).read_text(encoding="utf-8")


class PgOmsRepository:
    def __init__(self, run: Run):
        self._run = run

    def _query(self, name: str, params: dict[str, Any]) -> list[dict]:
        try:
            return self._run(_sql(name), params)
        except RepositoryUnavailable:
            raise
        except Exception:  # never leak driver messages upward
            raise RepositoryUnavailable("XX000") from None

    def authorized_workspace_ids(self, human_principal_id):
        rows = self._query("authorized_workspaces.sql", {"human_id": human_principal_id})
        return [str(r["workspace_id"]) for r in rows]

    def observed_at(self):
        rows = self._query("observed_at.sql", {})
        return rows[0]["observed_at"]

    def list_projects(self, human_principal_id, after, limit):
        return self._query("list_projects.sql", {
            "human_id": human_principal_id, "after_ts": after[0] if after else None,
            "after_id": after[1] if after else None, "limit": limit})

    def project_in_scope(self, human_principal_id, project_id):
        rows = self._query("project_in_scope.sql", {"human_id": human_principal_id, "project_id": project_id})
        return bool(rows and rows[0].get("in_scope"))

    def list_tasks(self, human_principal_id, project_id, after, limit):
        return self._query("list_tasks.sql", {
            "human_id": human_principal_id, "project_id": project_id,
            "after_ts": after[0] if after else None, "after_id": after[1] if after else None,
            "limit": limit})


class PgRepositoryFactory:
    """One read-only transaction per `with factory() as repo:` block."""

    def __init__(self, transaction_factory: Callable[[], ContextManager[Run]]):
        self._txn = transaction_factory

    @contextmanager
    def __call__(self) -> Iterator[PgOmsRepository]:
        with self._txn() as run:
            yield PgOmsRepository(run)
