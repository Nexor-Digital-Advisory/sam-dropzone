"""Static and stubbed checks for infra/slack/sam-bridge. Nothing here runs
setpriv, the secret launcher, systemd, or touches /opt, /etc or /run:
privileged calls are replaced with recorders."""

import ast
import importlib.util
import json
import re
from pathlib import Path

import pytest

from sam_slack_bridge.allowlist import Allowlist
from sam_slack_bridge.controller_server import parse_peer_policy
from sam_slack_bridge.pipeline_processor import CONTROL_CLIENT_ARGV, parse_controller_policy

INFRA = Path(__file__).resolve().parents[3] / "infra" / "slack" / "sam-bridge"
LAUNCHER = "/usr/local/libexec/sam-secrets-launch.py"
FAKE_BOT = "xoxb-test-fake-bot-token"  # obviously fake; never a real credential
FAKE_APP = "xapp-test-fake-app-token"  # obviously fake; never a real credential


def load_wrapper(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), INFRA / "libexec" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def all_files():
    return [p for p in INFRA.rglob("*") if p.is_file() and "__pycache__" not in p.parts and p.suffix in {".py", ".md", ".json", ".example", ".template", ".service", ".txt"}]


# ---------------------------------------------------------------- no secrets / real ids


def test_no_tokens_passwords_or_real_slack_ids_in_artifacts():
    token = re.compile(r"xox[abposr]-[0-9A-Za-z-]{6,}|xapp-[0-9A-Za-z-]{6,}")
    # Real Slack ids contain digits; this keeps words like CONTROLLER out.
    slack_id = re.compile(r"\b[TCUGW](?=[A-Z0-9]*[0-9])[A-Z0-9]{8,}\b")
    smoke_helper = INFRA / "sbin" / "sam-slack-smoke"
    smoke_ids = {"T0CC59YMXH9", "C0CC5A7KDUK", "U0CCF7SAG3W"}  # fixed smoke team/channel/human
    for path in all_files():
        text = path.read_text()
        assert not token.search(text), path
        assert "PGPASSWORD=" not in text, path
        found = set(slack_id.findall(text))
        if path == smoke_helper:
            assert found == smoke_ids, found
        else:
            assert not found, path


# ---------------------------------------------------------------- secret policies


def policy(name):
    return json.loads((INFRA / "secret-policies" / f"{name}.json.example").read_text())


def test_secret_policies_follow_launcher_schema_and_separate_secrets():
    controller = policy("sam-slack-intake-controller")
    bridge = policy("sam-slack-bridge")
    for data in (controller, bridge):
        assert set(data) == {"project_id", "secrets", "command"}
        assert data["command"][:2] == ["/usr/bin/python3", "-I"]
        assert all(part.startswith("/") or part == "-I" for part in data["command"])
        wrapper = Path(data["command"][2])
        assert wrapper.parent == Path("/opt/sam/slack-bridge/libexec")
        assert (INFRA / "libexec" / wrapper.name).is_file()

    # Non-secret identifiers (project / secret UUIDs), never secret values.
    assert controller["project_id"] == "116c93f6-9011-4236-b891-b505004e8e3b"
    assert controller["secrets"] == {"PGPASSWORD": "b93fcfa2-2320-4383-aeba-b50e0130c68b"}
    assert bridge["project_id"] == "c38899f8-3573-4b82-9f87-b5060130ec26"
    assert bridge["secrets"] == {
        "SLACK_BOT_TOKEN": "cbc83681-be5a-44f1-b7a7-b51100100824",
        "SLACK_APP_TOKEN": "a6b9bcb4-cc8d-49de-a44f-b51100106219",
    }
    assert controller["project_id"] != bridge["project_id"]
    assert not set(controller["secrets"].values()) & set(bridge["secrets"].values())


# ---------------------------------------------------------------- systemd units


def unit_directives(text):
    """Non-comment, non-blank lines, stripped (comments may mention [Install])."""
    return [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith(("#", ";"))
    ]


@pytest.mark.parametrize(
    "unit, policy_name, task_label",
    [
        ("sam-slack-intake-controller", "sam-slack-intake-controller", "SAM-SLACK-INTAKE-CONTROLLER"),
        ("sam-slack-bridge", "sam-slack-bridge", "SAM-SLACK-BRIDGE"),
    ],
)
def test_units_use_launcher_and_cannot_be_enabled(unit, policy_name, task_label):
    lines = unit_directives((INFRA / "systemd" / f"{unit}.service").read_text())
    sections = [line for line in lines if line.startswith("[") and line.endswith("]")]
    assert sections == ["[Unit]", "[Service]"]
    assert not any(line.startswith(("WantedBy=", "RequiredBy=", "Alias=", "Also=")) for line in lines)
    exec_lines = [line for line in lines if line.startswith("ExecStart=")]
    assert exec_lines == [f"ExecStart={LAUNCHER} {policy_name} {task_label}"]
    assert re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", task_label)
    assert not any(line.startswith(("Environment=", "EnvironmentFile=")) for line in lines)


def test_controller_unit_owns_the_runtime_dir():
    text = (INFRA / "systemd" / "sam-slack-intake-controller.service").read_text()
    assert "RuntimeDirectory=sam-slack-intake" in text


# ---------------------------------------------------------------- config templates


def test_allowlist_is_deny_all():
    assert len(Allowlist.from_file(INFRA / "config" / "allowlist.deny-all.json")) == 0


def test_unfilled_templates_fail_closed():
    with pytest.raises(ValueError):
        parse_peer_policy((INFRA / "config" / "peer-policy.template.json").read_bytes())
    with pytest.raises(ValueError):
        parse_controller_policy((INFRA / "config" / "controller-policy.template.json").read_bytes())
    template = json.loads((INFRA / "config" / "controller-policy.template.json").read_text())
    assert template["allowed_senders"] == []


# ---------------------------------------------------------------- wrappers


@pytest.mark.parametrize("path", sorted((INFRA / "libexec").glob("*.py")), ids=lambda p: p.name)
def test_wrappers_parse_and_never_use_a_shell(path):
    source = path.read_text()
    ast.parse(source)
    assert "shell=True" not in source
    assert "os.system" not in source
    assert "print(os.environ" not in source


def test_wrapper_paths_agree():
    controller = load_wrapper("sam-slack-intake-controller")
    launch = load_wrapper("sam-slack-bridge-launch")
    run = load_wrapper("sam-slack-bridge-run")
    assert controller.SOCKET == launch.SOCKET == "/run/sam-slack-intake/intake.sock"
    assert controller.SRC == launch.SRC == run.SRC == "/opt/sam/slack-bridge/src"
    assert controller.BRIDGE_ACCOUNT == launch.BRIDGE_ACCOUNT == run.BRIDGE_ACCOUNT == "sam-slack-bridge"
    assert launch.STAGE2 == "/opt/sam/slack-bridge/libexec/sam-slack-bridge-run.py"
    assert CONTROL_CLIENT_ARGV[0] == "/usr/bin/python3"


def test_bridge_reads_nothing_under_root_only_etc_sam():
    # /etc/sam is root:root 0700; the bridge user can't traverse it.
    launch = load_wrapper("sam-slack-bridge-launch")
    controller = load_wrapper("sam-slack-intake-controller")
    assert launch.ALLOWLIST == "/opt/sam/slack-bridge/config/allowlist.json"
    bridge_paths = [launch.ALLOWLIST, launch.STATE_DIR, launch.SOCKET, launch.SRC, launch.VENV_PYTHON]
    assert not any(path.startswith("/etc/sam") for path in bridge_paths)
    assert controller.PEER_POLICY.startswith("/etc/sam/slack-bridge/")
    assert controller.CONTROLLER_POLICY.startswith("/etc/sam/slack-bridge/")


class Exec(Exception):
    pass


def stub_launch(monkeypatch, env):
    launch = load_wrapper("sam-slack-bridge-launch")
    calls = {}

    def fake_execve(path, argv, new_env):
        calls.update(path=path, argv=argv, env=new_env)
        raise Exec()

    monkeypatch.setattr(launch.os, "geteuid", lambda: 0)
    monkeypatch.setattr(launch.os, "chdir", lambda path: None)
    monkeypatch.setattr(launch.os, "execve", fake_execve)
    monkeypatch.setattr(launch, "require_root_owned", lambda path: None)
    monkeypatch.setattr(launch, "check_state_dir", lambda uid, gid: None)
    monkeypatch.setattr(launch, "bridge_identity", lambda: (64001, 64001))
    for key in ("SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "PGPASSWORD"):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    return launch, calls


def test_bridge_launch_drops_to_bridge_ids_and_keeps_tokens_out_of_argv(monkeypatch):
    launch, calls = stub_launch(monkeypatch, {"SLACK_BOT_TOKEN": FAKE_BOT, "SLACK_APP_TOKEN": FAKE_APP})

    with pytest.raises(Exec):
        launch.main()

    assert calls["path"] == "/usr/bin/setpriv"
    assert calls["argv"] == [
        "/usr/bin/setpriv",
        "--reuid=64001",
        "--regid=64001",
        "--clear-groups",
        "--no-new-privs",
        "--inh-caps=-all",
        "--bounding-set=-all",
        "--",
        "/opt/sam/slack-bridge/venv/bin/python3",
        "-I",
        "/opt/sam/slack-bridge/libexec/sam-slack-bridge-run.py",
    ]
    assert not any(FAKE_BOT in a or FAKE_APP in a for a in calls["argv"])
    assert calls["env"]["SLACK_BOT_TOKEN"] == FAKE_BOT
    assert calls["env"]["SAM_SLACK_BRIDGE_ALLOWLIST_PATH"] == "/opt/sam/slack-bridge/config/allowlist.json"
    assert set(calls["env"]) == {
        "PATH", "LANG", "HOME", "USER", "LOGNAME", "SLACK_BOT_TOKEN", "SLACK_APP_TOKEN",
        "SAM_SLACK_BRIDGE_ALLOWLIST_PATH", "SAM_SLACK_BRIDGE_CONTROLLER_SOCKET", "SAM_SLACK_BRIDGE_OUTBOX_DB_PATH",
    }


@pytest.mark.parametrize(
    "env",
    [
        {},
        {"SLACK_BOT_TOKEN": FAKE_APP, "SLACK_APP_TOKEN": FAKE_BOT},
        {"SLACK_BOT_TOKEN": FAKE_BOT, "SLACK_APP_TOKEN": FAKE_APP, "PGPASSWORD": "fake-pg"},
    ],
)
def test_bridge_launch_refuses_missing_wrong_or_extra_secrets(monkeypatch, capsys, env):
    launch, calls = stub_launch(monkeypatch, env)
    with pytest.raises(SystemExit):
        launch.main()
    assert calls == {}
    err = capsys.readouterr().err
    assert FAKE_BOT not in err and FAKE_APP not in err and "fake-pg" not in err


def test_bridge_launch_refuses_non_root(monkeypatch):
    launch, calls = stub_launch(monkeypatch, {"SLACK_BOT_TOKEN": FAKE_BOT, "SLACK_APP_TOKEN": FAKE_APP})
    monkeypatch.setattr(launch.os, "geteuid", lambda: 1000)
    with pytest.raises(SystemExit):
        launch.main()
    assert calls == {}


def test_controller_wrapper_requires_root_and_pgpassword(monkeypatch):
    controller = load_wrapper("sam-slack-intake-controller")
    monkeypatch.delenv("PGPASSWORD", raising=False)
    monkeypatch.setattr(controller.os, "geteuid", lambda: 0)
    with pytest.raises(SystemExit):
        controller.main()
    monkeypatch.setattr(controller.os, "geteuid", lambda: 1000)
    monkeypatch.setenv("PGPASSWORD", "fake-pg")
    with pytest.raises(SystemExit):
        controller.main()


def test_bridge_stage2_refuses_wrong_identity(monkeypatch):
    run = load_wrapper("sam-slack-bridge-run")

    class Account:
        pw_uid = 64001
        pw_gid = 64001

    monkeypatch.setattr(run.pwd, "getpwnam", lambda name: Account)
    monkeypatch.setattr(run.os, "getresuid", lambda: (0, 0, 0))
    monkeypatch.setattr(run.os, "getresgid", lambda: (64001, 64001, 64001))
    with pytest.raises(SystemExit):
        run.main()
