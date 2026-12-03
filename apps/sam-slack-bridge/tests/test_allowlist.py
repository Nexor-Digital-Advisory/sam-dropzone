import json

from sam_slack_bridge.allowlist import Allowlist


def test_allowed_pair_is_allowed():
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    assert allowlist.is_allowed(team_id="T111", channel_id="C111") is True


def test_unlisted_pair_is_not_allowed():
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    assert allowlist.is_allowed(team_id="T111", channel_id="C999") is False
    assert allowlist.is_allowed(team_id="T999", channel_id="C111") is False


def test_same_channel_id_different_team_is_not_allowed():
    allowlist = Allowlist.from_pairs([("T111", "C111")])
    assert allowlist.is_allowed(team_id="T222", channel_id="C111") is False


def test_from_file_loads_pairs(tmp_path):
    path = tmp_path / "allowlist.json"
    path.write_text(
        json.dumps(
            [
                {"team_id": "T111", "channel_id": "C111"},
                {"team_id": "T222", "channel_id": "C222"},
            ]
        ),
        encoding="utf-8",
    )
    allowlist = Allowlist.from_file(path)
    assert len(allowlist) == 2
    assert allowlist.is_allowed(team_id="T111", channel_id="C111") is True
    assert allowlist.is_allowed(team_id="T222", channel_id="C222") is True
    assert allowlist.is_allowed(team_id="T333", channel_id="C333") is False


def test_from_file_ignores_unknown_extra_keys(tmp_path):
    path = tmp_path / "allowlist.json"
    path.write_text(
        json.dumps(
            [{"team_id": "T111", "channel_id": "C111", "_comment": "example"}]
        ),
        encoding="utf-8",
    )
    allowlist = Allowlist.from_file(path)
    assert allowlist.is_allowed(team_id="T111", channel_id="C111") is True
