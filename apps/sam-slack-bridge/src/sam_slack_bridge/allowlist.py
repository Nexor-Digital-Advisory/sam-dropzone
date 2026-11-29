"""Channel/workspace allowlist for the SAM Slack bridge.

Only (team_id, channel_id) pairs explicitly listed here will have their
app_mention events handed off to WorkItemIntake. Anything else is logged
and skipped - never processed, never replied to.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable, NamedTuple, Tuple, Union


class AllowedChannel(NamedTuple):
    team_id: str
    channel_id: str


class Allowlist:
    """An explicit, config-driven set of (team_id, channel_id) pairs."""

    def __init__(self, pairs: Iterable[AllowedChannel]):
        self._pairs = frozenset(pairs)

    @classmethod
    def from_pairs(cls, pairs: Iterable[Tuple[str, str]]) -> "Allowlist":
        """Build an Allowlist from an iterable of (team_id, channel_id) tuples."""
        return cls(AllowedChannel(team_id=team_id, channel_id=channel_id) for team_id, channel_id in pairs)

    @classmethod
    def from_file(cls, path: Union[str, Path]) -> "Allowlist":
        """Load the allowlist from a JSON file.

        The file must contain a list of objects shaped like:
            {"team_id": "T0123456", "channel_id": "C0123456"}
        """
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return cls(
            AllowedChannel(team_id=entry["team_id"], channel_id=entry["channel_id"])
            for entry in data
        )

    def is_allowed(self, team_id: str, channel_id: str) -> bool:
        return AllowedChannel(team_id=team_id, channel_id=channel_id) in self._pairs

    def __len__(self) -> int:
        return len(self._pairs)
