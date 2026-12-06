"""Compatibility shim: increment 1 imported sessions from here."""
from .session_store import (  # noqa: F401
    COOKIE_NAME,
    MemorySessionStore,
    Session,
    SessionStore,
    SqliteSessionStore,
    token_from_cookie,
)

# Increment 1 name for the in-memory store.
SessionStore = MemorySessionStore  # type: ignore[misc]  # noqa: F811
