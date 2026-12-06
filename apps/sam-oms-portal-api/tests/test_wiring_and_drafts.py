import json
import os
from pathlib import Path

import pytest

from sam_oms_portal_api.__main__ import build

ROOT = Path(__file__).resolve().parents[1]


def test_build_wires_without_connecting_and_drops_password(tmp_path):
    env = {"SAM_PORTAL_DB_HOST": "172.18.0.2", "SAM_PORTAL_DB_USER": "sam_login_portal_reader",
           "SAM_PORTAL_SESSION_DB": str(tmp_path / "sessions.db"),
           "SAM_PORTAL_SOCKET": str(tmp_path / "api.sock"), "SAM_PORTAL_DB_PASSWORD": "pw"}
    server, sessions = build(env)
    try:
        assert "SAM_PORTAL_DB_PASSWORD" not in env
        assert os.path.exists(tmp_path / "api.sock")
    finally:
        server.server_close()
    assert not os.path.exists(tmp_path / "api.sock")


def test_build_requires_injected_password(tmp_path):
    env = {"SAM_PORTAL_DB_HOST": "172.18.0.2", "SAM_PORTAL_DB_USER": "sam_login_portal_reader",
           "SAM_PORTAL_SESSION_DB": str(tmp_path / "s.db"), "SAM_PORTAL_SOCKET": str(tmp_path / "a.sock")}
    with pytest.raises(Exception):
        build(env)


def test_policy_draft_has_placeholders_only():
    policy = json.loads((ROOT / "deploy" / "portal-api.policy.example.json").read_text())
    assert set(policy) == {"_comment", "project_id", "secrets", "command"}
    assert list(policy["secrets"]) == ["SAM_PORTAL_DB_PASSWORD"]
    assert all(v.startswith("<") and v.endswith(">") for v in policy["secrets"].values())
    assert policy["project_id"].startswith("<")
    assert policy["command"][-1] == "portal-api"


def test_unit_draft_is_private_and_documents_the_blocker():
    unit = (ROOT / "deploy" / "sam-portal-api.service.example").read_text()
    assert "SAM_PORTAL_DB_HOST=172.18.0.2" in unit and "localhost:5432" in unit and "DEPLOYMENT BLOCKER" in unit
    assert "0.0.0.0" not in unit
    for directive in ("NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", "UMask=0077",
                      "EnvironmentFile=/run/sam-secrets/portal-api.env", "IPAddressDeny=any"):
        assert directive in unit
    assert "/home/" not in unit


def test_requirements_pin_psycopg3_for_venv_only():
    req = (ROOT / "requirements.txt").read_text()
    assert "psycopg[binary]>=3.1,<3.3" in req and "Never apt/pip global" in req
