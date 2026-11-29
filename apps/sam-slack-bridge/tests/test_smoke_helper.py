"""Offline tests for infra/slack/sam-bridge/sbin/sam-slack-smoke.

Paths are tmp dirs laid out like production (owned by the test user
instead of root); systemctl/systemd-run/journalctl are a recorder. Nothing
touches systemd, /etc, /opt, Slack or OMS.
"""

import importlib.machinery
import importlib.util
import json
import os
import re
import socket
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from sam_slack_bridge.intake import build_intake_request
from sam_slack_bridge.outbox import IntakeOutbox

INFRA = Path(__file__).resolve().parents[3] / "infra" / "slack" / "sam-bridge"
HELPER = INFRA / "sbin" / "sam-slack-smoke"
UID = os.geteuid()
GID = os.getegid()
# The authorized F4 technical-test scope (not secret).
SCOPE = {
    "workspace_id": "78ef26f0-c058-4db0-aa72-8fc375f92e14",
    "project_id": "99192779-30ae-4f22-b431-01aee167f0b4",
    "executor_deployment_id": "2ebf7342-d271-4fa1-b5d1-e753242e0823",
    "authority_ref": "F4-INF-06D:technical-test-pipeline:https://app.notion.com/p/424d2390f5088128b436dbb091c56558",
}
OTHER_SCOPE = {
    "workspace_id": "78ef26f0-c058-4db0-aa72-8fc375f92e14",
    "project_id": "11111111-2222-4333-8444-555555555555",
    "executor_deployment_id": "2ebf7342-d271-4fa1-b5d1-e753242e0823",
    "authority_ref": "OTHER-PROJECT:not-authorized",
}


def load_helper():
    name = "sam_slack_smoke_under_test"
    loader = importlib.machinery.SourceFileLoader(name, str(HELPER))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module  # dataclasses needs the module registered
    loader.exec_module(module)
    return module


smoke = load_helper()


class FakeSystem:
    def __init__(self):
        self.t = 1_800_000_000.0
        self.calls = []
        self.state = {smoke.CONTROLLER_UNIT: "active", smoke.BRIDGE_UNIT: "active"}
        self.enabled = {smoke.CONTROLLER_UNIT: "static", smoke.BRIDGE_UNIT: "static"}
        self.fail = set()
        self.journal = {}

    def now(self):
        return self.t

    def run(self, argv, timeout=120.0):
        argv = list(argv)
        self.calls.append(argv)
        ok = lambda out="": subprocess.CompletedProcess(argv, 0, out, "")
        bad = lambda: subprocess.CompletedProcess(argv, 1, "", "")
        if argv[0] == smoke.SYSTEMCTL:
            verb, unit = argv[1], argv[-1]
            if verb == "is-active":
                s = self.state.get(unit, "inactive")
                return subprocess.CompletedProcess(argv, 0 if s == "active" else 3, s + "\n", "")
            if verb == "is-enabled":
                return ok(self.enabled.get(unit, "") + "\n")
            if verb == "restart":
                return bad() if ("restart", unit) in self.fail else ok()
            if verb == "stop":
                return subprocess.CompletedProcess(argv, 5, "", "") if "stop-timer" in self.fail else ok()
            return ok()
        if argv[0] == smoke.SYSTEMD_RUN:
            return bad() if "systemd-run" in self.fail else ok()
        if argv[0] == smoke.JOURNALCTL:
            return ok(self.journal.get(argv[2], ""))
        raise AssertionError(f"unexpected command {argv[0]}")

    def restarts(self):
        return [c[2] for c in self.calls if c[0] == smoke.SYSTEMCTL and c[1] == "restart"]


def mkdir(path, mode):
    path.mkdir(parents=True, exist_ok=True)
    os.chown(path, UID, GID)
    os.chmod(path, mode)
    return path


def write(path, obj, mode):
    path.write_text(json.dumps(obj, indent=2) + "\n")
    os.chown(path, UID, GID)
    os.chmod(path, mode)


@pytest.fixture
def env(tmp_path):
    if UID == 0:
        pytest.skip("layout tests run as a non-root user")
    os.chmod(tmp_path, 0o755)
    opt_config = mkdir(tmp_path / "opt" / "config", 0o755)
    etc_bridge = mkdir(tmp_path / "etc" / "slack-bridge", 0o700)
    etc_adr = mkdir(tmp_path / "etc" / "adr006", 0o700)
    var = mkdir(tmp_path / "var", 0o700)
    run = mkdir(tmp_path / "run", 0o750)
    os.chmod(run, 0o2750)
    write(opt_config / "allowlist.json", [], 0o640)
    write(etc_bridge / "controller-policy.json",
          {"schema": smoke.POLICY_SCHEMA, "allowed_senders": [], "scope": SCOPE}, 0o600)
    write(etc_adr / "controller-scope.json",
          {**SCOPE, "reviewer_deployment_id": "00000000-0000-4000-8000-000000000004"}, 0o600)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.bind(str(run / "intake.sock"))
    sock.close()
    os.chmod(run / "intake.sock", 0o660)
    outbox = var / "outbox.sqlite3"
    IntakeOutbox(outbox)
    cfg = smoke.Config(
        allowlist=str(opt_config / "allowlist.json"),
        controller_policy=str(etc_bridge / "controller-policy.json"),
        client_scope=str(etc_adr / "controller-scope.json"),
        outbox=str(outbox),
        run_dir=str(run),
        state_dir=str(tmp_path / "root-state"),
        root_uid=UID,
        root_gid=GID,
        bridge_gid=GID,
    )
    return cfg, FakeSystem()


def read(path):
    return json.loads(Path(path).read_text())


def mode(path):
    return stat.S_IMODE(os.lstat(path).st_mode)


def lines_of(fn, *args):
    out = []
    fn(*args, out=out.append)
    return out


# ---------------------------------------------------------------- precheck


def test_precheck_passes_on_deny_all(env):
    cfg, system = env
    out = lines_of(smoke.precheck, cfg, system)
    assert "allowlist=deny-all" in out[0] and "allowed_senders=0" in out[0]
    assert out[1] == "window=none"


@pytest.mark.parametrize(
    "breakage",
    [
        lambda cfg, s: write(Path(cfg.allowlist), [{"team_id": "T1", "channel_id": "C1"}], 0o640),
        lambda cfg, s: write(Path(cfg.controller_policy),
                             {"schema": smoke.POLICY_SCHEMA, "allowed_senders": [{"x": 1}], "scope": SCOPE}, 0o600),
        lambda cfg, s: write(Path(cfg.controller_policy),
                             {"schema": smoke.POLICY_SCHEMA, "allowed_senders": [],
                              "scope": {**SCOPE, "project_id": "00000000-0000-4000-8000-00000000000f"}}, 0o600),
        lambda cfg, s: os.chmod(cfg.allowlist, 0o644),
        lambda cfg, s: os.chmod(cfg.controller_policy, 0o640),
        lambda cfg, s: os.chmod(cfg.run_dir, 0o750),
        lambda cfg, s: s.enabled.__setitem__(smoke.BRIDGE_UNIT, "enabled"),
        lambda cfg, s: s.state.__setitem__(smoke.CONTROLLER_UNIT, "failed"),
    ],
    ids=["allowlist-open", "senders-open", "scope-mismatch", "allowlist-mode", "policy-mode",
         "rundir-mode", "unit-enabled", "unit-inactive"],
)
def test_precheck_refuses_anything_but_clean_deny_all(env, breakage):
    cfg, system = env
    breakage(cfg, system)
    with pytest.raises(smoke.SmokeError):
        smoke.precheck(cfg, system, out=lambda line: None)


def test_precheck_refuses_symlinked_allowlist(env, tmp_path):
    cfg, system = env
    real = tmp_path / "elsewhere.json"
    write(real, [], 0o640)
    os.unlink(cfg.allowlist)
    os.symlink(real, cfg.allowlist)
    with pytest.raises(smoke.SmokeError):
        smoke.precheck(cfg, system, out=lambda line: None)


def drift_both_scopes(cfg, scope):
    write(Path(cfg.controller_policy), {"schema": smoke.POLICY_SCHEMA, "allowed_senders": [], "scope": scope}, 0o600)
    write(Path(cfg.client_scope), {**scope, "reviewer_deployment_id": "00000000-0000-4000-8000-000000000004"}, 0o600)


def test_authorized_scope_constant_is_f4():
    assert smoke.AUTHORIZED_SCOPE == SCOPE


def test_precheck_and_enable_refuse_when_both_scope_files_drift_together(env):
    cfg, system = env
    drift_both_scopes(cfg, OTHER_SCOPE)  # policy and client scope agree, but not F4

    with pytest.raises(smoke.SmokeError, match="authorized F4"):
        smoke.precheck(cfg, system, out=lambda line: None)
    with pytest.raises(smoke.SmokeError, match="authorized F4"):
        smoke.enable(cfg, system, out=lambda line: None)

    assert not os.path.exists(cfg.window_file)
    assert read(cfg.allowlist) == []
    assert read(cfg.controller_policy)["allowed_senders"] == []
    assert system.restarts() == []
    assert not any(c[0] == smoke.SYSTEMD_RUN for c in system.calls)


def test_precheck_refuses_client_scope_drift_alone(env):
    cfg, system = env
    write(Path(cfg.client_scope), OTHER_SCOPE, 0o600)
    with pytest.raises(smoke.SmokeError, match="client scope"):
        smoke.precheck(cfg, system, out=lambda line: None)


# ---------------------------------------------------------------- enable


def test_enable_opens_exactly_the_fixed_window(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)

    assert read(cfg.allowlist) == [{"team_id": "T0CC59YMXH9", "channel_id": "C0CC5A7KDUK"}]
    assert mode(cfg.allowlist) == 0o640
    policy = read(cfg.controller_policy)
    assert policy["allowed_senders"] == [
        {"team_id": "T0CC59YMXH9", "channel_id": "C0CC5A7KDUK", "user_id": "U0CCF7SAG3W"}
    ]
    assert policy["scope"] == SCOPE
    assert mode(cfg.controller_policy) == 0o600

    state = read(cfg.window_file)
    assert state == {"status": "open", "opened_at": system.t, "deadline": system.t + 600, "timer_scheduled": True}
    assert mode(cfg.state_dir) == 0o700 and mode(cfg.window_file) == 0o600
    assert read(cfg.backup("allowlist.json.bak")) == []
    assert read(cfg.backup("controller-policy.json.bak"))["allowed_senders"] == []
    assert mode(cfg.backup("controller-policy.json.bak")) == 0o600

    timer = [c for c in system.calls if c[0] == smoke.SYSTEMD_RUN]
    assert timer == [[
        smoke.SYSTEMD_RUN, "--unit=sam-slack-smoke-restore", "--on-active=600",
        "--timer-property=AccuracySec=1s",
        "--description=SAM Slack smoke window deadline (restore deny-all)",
        "/usr/bin/python3", "-I", "/usr/local/sbin/sam-slack-smoke", "restore",
    ]]
    assert system.calls.index(timer[0]) < min(
        i for i, c in enumerate(system.calls) if c[:2] == [smoke.SYSTEMCTL, "restart"]
    )
    assert system.restarts() == [smoke.CONTROLLER_UNIT, smoke.BRIDGE_UNIT]


def test_enable_is_one_shot(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    smoke.restore(cfg, system, out=lambda line: None)
    with pytest.raises(smoke.SmokeError, match="already used"):
        smoke.enable(cfg, system, out=lambda line: None)
    assert read(cfg.allowlist) == []


def test_enable_refuses_when_not_deny_all_and_changes_nothing(env):
    cfg, system = env
    write(Path(cfg.allowlist), [{"team_id": "T1", "channel_id": "C1"}], 0o640)
    with pytest.raises(smoke.SmokeError):
        smoke.enable(cfg, system, out=lambda line: None)
    assert not os.path.exists(cfg.window_file)
    assert system.restarts() == []


@pytest.mark.parametrize("failure", [("restart", smoke.BRIDGE_UNIT), ("restart", smoke.CONTROLLER_UNIT), "systemd-run"])
def test_enable_failure_restores_deny_all(env, failure):
    cfg, system = env
    system.fail.add(failure)
    with pytest.raises(smoke.SmokeError):
        smoke.enable(cfg, system, out=lambda line: None)
    system.fail.clear()  # the restore inside enable may itself have hit the same failure
    smoke.restore(cfg, system, out=lambda line: None)

    assert read(cfg.allowlist) == []
    assert read(cfg.controller_policy)["allowed_senders"] == []
    assert read(cfg.controller_policy)["scope"] == SCOPE
    assert read(cfg.window_file)["status"] == "restored"
    stop = [smoke.SYSTEMCTL, "stop", "--no-block", "sam-slack-smoke-restore.timer"]
    if failure == "systemd-run":
        assert stop not in system.calls  # no timer was ever scheduled
    else:
        assert stop in system.calls


def test_enable_failure_attempts_restore_immediately(env):
    cfg, system = env
    system.fail.add("systemd-run")
    with pytest.raises(smoke.SmokeError):
        smoke.enable(cfg, system, out=lambda line: None)
    # systemd-run failed before any policy change; the inline restore succeeded.
    assert read(cfg.allowlist) == []
    assert read(cfg.controller_policy)["allowed_senders"] == []
    assert read(cfg.window_file)["status"] == "restored"


# ---------------------------------------------------------------- restore


def test_restore_is_idempotent_and_bridge_first(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    system.calls.clear()

    smoke.restore(cfg, system, out=lambda line: None)
    smoke.restore(cfg, system, out=lambda line: None)

    assert read(cfg.allowlist) == [] and mode(cfg.allowlist) == 0o640
    policy = read(cfg.controller_policy)
    assert policy["allowed_senders"] == [] and policy["scope"] == SCOPE and mode(cfg.controller_policy) == 0o600
    assert system.restarts()[:2] == [smoke.BRIDGE_UNIT, smoke.CONTROLLER_UNIT]
    assert read(cfg.window_file)["status"] == "restored"


def test_restore_puts_back_the_exact_pre_window_policy_when_scope_changed(env):
    cfg, system = env
    original = Path(cfg.controller_policy).read_bytes()
    smoke.enable(cfg, system, out=lambda line: None)
    # Someone changes the scope (and keeps the smoke sender) during the window.
    write(Path(cfg.controller_policy),
          {"schema": smoke.POLICY_SCHEMA, "allowed_senders": smoke.SMOKE_SENDERS, "scope": OTHER_SCOPE}, 0o600)

    smoke.restore(cfg, system, out=lambda line: None)

    assert Path(cfg.controller_policy).read_bytes() == original
    assert read(cfg.controller_policy)["scope"] == SCOPE
    st = os.lstat(cfg.controller_policy)
    assert (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (UID, GID, 0o600)
    assert read(cfg.window_file)["status"] == "restored"


def test_restore_refuses_a_tampered_backup_and_stays_failed(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    write(Path(cfg.backup("controller-policy.json.bak")),
          {"schema": smoke.POLICY_SCHEMA, "allowed_senders": [], "scope": OTHER_SCOPE}, 0o600)
    out = []
    with pytest.raises(smoke.SmokeError):
        smoke.restore(cfg, system, out=out.append)
    assert read(cfg.window_file)["status"] == "restore_failed"
    assert any("controller policy" in line for line in out)
    # Still closed on both sides, even though the backup was refused.
    assert read(cfg.allowlist) == []
    assert read(cfg.controller_policy)["allowed_senders"] == []
    assert read(cfg.controller_policy)["scope"] == SCOPE  # untouched, not taken from the bad backup


def test_timer_cancel_failure_is_reported_and_not_claimed(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    system.fail.add("stop-timer")
    out = []

    with pytest.raises(smoke.SmokeError):
        smoke.restore(cfg, system, out=out.append)

    state = read(cfg.window_file)
    assert state["status"] == "restore_failed"
    assert not state.get("timer_cancelled")
    assert any("cancel timer" in line and "NOT confirmed cancelled" in line for line in out)
    assert not any("timer=cancelled" in line for line in out)
    # Deny-all is still applied even though the timer could not be stopped.
    assert read(cfg.allowlist) == []
    assert read(cfg.controller_policy)["allowed_senders"] == []

    system.fail.clear()
    retry = lines_of(smoke.restore, cfg, system)
    assert "timer=cancelled" in retry[-1]
    assert read(cfg.window_file)["status"] == "restored"
    assert read(cfg.window_file)["timer_cancelled"] is True


def test_second_restore_does_not_try_to_cancel_again(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    smoke.restore(cfg, system, out=lambda line: None)
    stop = [smoke.SYSTEMCTL, "stop", "--no-block", "sam-slack-smoke-restore.timer"]
    assert system.calls.count(stop) == 1

    out = lines_of(smoke.restore, cfg, system)

    assert system.calls.count(stop) == 1
    assert "timer=already-cancelled" in out[-1]


def test_restore_without_window_is_safe(env):
    cfg, system = env
    smoke.restore(cfg, system, out=lambda line: None)
    assert read(cfg.allowlist) == []
    assert not os.path.exists(cfg.window_file)


def test_restore_reports_failure_but_still_tries_every_step(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    system.fail.add(("restart", smoke.BRIDGE_UNIT))
    out = []
    with pytest.raises(smoke.SmokeError):
        smoke.restore(cfg, system, out=out.append)
    assert read(cfg.allowlist) == []  # written even though the restart failed
    assert read(cfg.controller_policy)["allowed_senders"] == []
    assert any("bridge allowlist" in line for line in out)
    assert read(cfg.window_file)["status"] == "restore_failed"

    # A later status retries the restore once the failure is gone.
    system.fail.clear()
    status_out = lines_of(smoke.status, cfg, system)
    assert status_out[0].startswith("deadline passed or earlier restore failed")
    assert read(cfg.window_file)["status"] == "restored"


# ---------------------------------------------------------------- status


def test_status_prints_counts_only(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    request = build_intake_request(
        event={"user": "U0CCF7SAG3W", "channel": "C0CC5A7KDUK", "ts": "1800000001.000100",
               "event_ts": "1800000001.000100",
               "text": "<@UBOT> Create task\nTitle: Slack bridge smoke test\nAcceptance: secret-ish words"},
        event_id="Ev1", team_id="T0CC59YMXH9",
    )
    IntakeOutbox(cfg.outbox).enqueue(request, now=system.t + 5)
    system.journal[smoke.BRIDGE_UNIT] = (
        "Stored app_mention request_id=r1 event_id=Ev1 user_id=U0CCF7SAG3W channel_id=C0CC5A7KDUK for delivery\n"
        "oops leaked xoxb-should-never-print Title: Slack bridge smoke test\n"
        "Slack reply sent for request_id=r1 status=created channel_id=C0CC5A7KDUK\n"
    )
    system.journal[smoke.CONTROLLER_UNIT] = "create_pipeline_task confirmed for request_id=r1 work_item_id=w assignment_id=a\n"
    system.t += 30

    out = "\n".join(lines_of(smoke.status, cfg, system))

    assert "window=open" in out and "remaining_s=570" in out
    assert "bridge_allowlist_entries=1" in out and "controller_allowed_senders=1" in out
    assert "outbox_rows_since_window=1" in out
    assert f"request_id={request.request_id} status=pending" in out
    assert "stored=1" in out and "reply_sent=1" in out and "leak_lines=1" in out
    assert "confirmed=1" in out and "not_confirmed=0" in out
    assert "xoxb-" not in out
    assert "Slack bridge smoke test" not in out and "secret-ish" not in out


def test_status_after_deadline_restores(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    system.t += 601
    out = lines_of(smoke.status, cfg, system)
    assert out[0].startswith("deadline passed")
    assert read(cfg.allowlist) == []
    assert read(cfg.controller_policy)["allowed_senders"] == []
    assert any(line.startswith("window=restored") for line in out)


def test_status_flags_unreadable_journal(env):
    cfg, system = env
    smoke.enable(cfg, system, out=lambda line: None)
    original = system.run

    def failing_journal(argv, timeout=120.0):
        if argv[0] == smoke.JOURNALCTL:
            return subprocess.CompletedProcess(argv, 1, "", "")
        return original(argv, timeout)

    system.run = failing_journal
    out = "\n".join(lines_of(smoke.status, cfg, system))
    assert "UNREADABLE" in out


# ---------------------------------------------------------------- CLI and source


@pytest.mark.parametrize("argv", [[], ["enable", "now"], ["ENABLE"], ["--help"], ["restore;id"]])
def test_main_rejects_anything_but_the_four_subcommands(argv, capsys):
    assert smoke.main(argv) == 2


def test_main_requires_root(monkeypatch):
    monkeypatch.setattr(smoke.os, "geteuid", lambda: 1000)
    assert smoke.main(["precheck"]) == 2


def test_helper_source_has_no_writes_to_oms_slack_or_shell():
    source = HELPER.read_text()
    assert source.startswith("#!/usr/bin/python3 -I\n")
    assert smoke.SUBCOMMANDS == ("precheck", "enable", "status", "restore")
    assert smoke.WINDOW_SECONDS == 600
    for forbidden in ("INSERT", "UPDATE", "DELETE", "DROP", "chat_postMessage", "slack_sdk", "urllib",
                      "shell=True", "os.system", "sam-oms-control-client", "PGPASSWORD="):
        assert forbidden not in source, forbidden
    assert "mode=ro" in source


def test_sudoers_example_allows_exactly_four_fixed_commands():
    text = (INFRA / "sudoers" / "sam-slack-smoke.example").read_text()
    body = " ".join(l for l in text.splitlines() if l.strip() and not l.lstrip().startswith("#")).replace("\\", " ")
    commands = re.findall(r"/usr/local/sbin/sam-slack-smoke (\w+)", body)
    assert commands == ["precheck", "enable", "status", "restore"]
    assert "*" not in body and "ALL=(ALL)" not in body
    assert re.search(r"^sam-ops ALL=\(root\) NOPASSWD: SAM_SLACK_SMOKE$", text, re.M)
    assert "env_reset" in text and "!setenv" in text
