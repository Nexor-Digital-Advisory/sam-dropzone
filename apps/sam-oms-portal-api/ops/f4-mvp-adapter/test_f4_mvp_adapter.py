"""Tests for the F4 adapter lease-runner operations (stdlib unittest; no docker, no database, synthetic values).
Run: python3 -I -m unittest discover -s . -t . -p 'test_f4_mvp_adapter.py'"""
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import unittest

HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


W, A = load("sam_f4_mvp_worker"), load("sam_f4_mvp_api")
RUNNER = (HERE / "009_controller_runner.sql").read_text(encoding="utf-8")
NEW = {"job_claim_start", "job_checkpoint"}
BASELINE_OPS_SHA256 = "42db71d619cc11cfa5b6f5023f271d4fbdfa53dd8fa422c725857f5648d9393a"      # installed worker OPS
BASELINE_ROLE_OPS_SHA256 = "f3afadbc58faec336d46afc1c5ad4bcbe5fe19ef6e93bd78672dd68d6f04d918"  # installed (api == worker)
LEASE, ATT, EV = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"
TOKEN = "ab" * 32


def ops_digest(ops):
    return hashlib.sha256(json.dumps({k: [v[0], [(n, kk, ("REQ" if d is W.REQ else d)) for n, kk, d in v[1]], v[2]]
                                      for k, v in ops.items()}, sort_keys=True).encode()).hexdigest()


def role_digest(role_ops):
    return hashlib.sha256(json.dumps({k: sorted(v) for k, v in role_ops.items()}, sort_keys=True).encode()).hexdigest()


def runner_signature(name):
    m = re.search(r"CREATE FUNCTION oms\." + name + r"\((.*?)\)\s+RETURNS", RUNNER, re.S)
    out = []
    for p in re.split(r",\s*(?=p_)", " ".join(m.group(1).split())):
        dm = re.match(r"(p_\w+) (.+?)(?: DEFAULT (.+))?$", p)
        out.append((dm.group(1)[2:], dm.group(2), dm.group(3)))
    return out


def claim(**over):
    p = {"idempotency_key": "samctl.v1:job_claim_start:oms010:0001", "lease_id": LEASE, "fence": 1,
         "start_token": TOKEN, "host_instance_id": "claude-code-vps-prod:oms010"}
    p.update(over)
    return p


def checkpoint(**over):
    p = {"idempotency_key": "samctl.v1:job_checkpoint:oms010:0001", "lease_id": LEASE, "fence": 1, "generation": 1,
         "attempt_id": ATT, "phase": "started", "last_safe_step": "bundle verified", "evidence_ids": []}
    p.update(over)
    return p


class AdapterLeaseOpsTests(unittest.TestCase):
    def test_existing_operations_unchanged(self):
        self.assertEqual(ops_digest({k: v for k, v in W.OPS.items() if k not in NEW}), BASELINE_OPS_SHA256)
        base = {k: (set(v) - NEW) for k, v in W.ROLE_OPS.items()}
        self.assertEqual(role_digest(base), BASELINE_ROLE_OPS_SHA256)
        self.assertEqual({k: set(v) for k, v in W.ROLE_OPS.items()}, {k: set(v) for k, v in A.ROLE_OPS.items()})
        self.assertEqual(A.READ_ONLY, {"get_task_status", "get_merge_dispatch_state", "hash_manifest"})

    def test_only_cc_gets_runner_ops(self):
        self.assertTrue(NEW <= W.ROLE_OPS["cc"])
        self.assertFalse(NEW & W.ROLE_OPS["codex"])
        self.assertFalse(NEW & W.ROLE_OPS["merge"])
        for op in NEW:
            with self.assertRaises(W.Reject):
                W.validate("codex", op, claim() if op == "job_claim_start" else checkpoint())

    def test_signatures_match_deployed_runner(self):
        casts = {"text": "text", "uuid": "uuid", "bigint": "bigint", "integer": "integer", "uuid[]": "uuid[]"}
        for op in sorted(NEW):
            sig = runner_signature(op)
            sql, spec, rows = W.OPS[op]
            self.assertFalse(rows)
            self.assertEqual([n for n, _, _ in spec], [n for n, _, _ in sig], op)
            self.assertEqual(re.findall(r"%s::([a-z\[\]]+)", sql), [casts[t] for _, t, _ in sig], op)
            self.assertEqual(re.findall(r"\boms\.\w+\(", sql), ["oms." + op + "("])
            for (n, _, d), (_, _, sd) in zip(spec, sig):          # REQ where SQL has no default, except the documented one
                if sd is None and (op, n) != ("job_checkpoint", "native_session_ref"):
                    self.assertIs(d, W.REQ, (op, n))
        # native_session_ref has no SQL default but accepts NULL (the OMS-009 smoke passes NULL for non-paused
        # checkpoints); the worker only sends NULL for parameters declared with a None default, so it is optional here.
        self.assertIn(("native_session_ref", "text", None), W.OPS["job_checkpoint"][1])
        self.assertEqual(runner_signature("job_checkpoint")[-1][2], "''::text")
        self.assertEqual(W.OPS["job_checkpoint"][1][-1], ("summary", "text", ""))

    def test_validation(self):
        args = W.validate("cc", "job_claim_start", claim())
        self.assertEqual(args, [claim()[k] for k in ("idempotency_key", "lease_id", "fence", "start_token", "host_instance_id")])
        for bad in (claim(start_token="AB" * 32), claim(start_token="ab" * 31), claim(start_token=None),
                    claim(host_instance_id="short"), claim(host_instance_id="bad id with spaces!!"),
                    claim(fence=True), claim(fence="1"), claim(lease_id="x"), claim(extra=1),
                    {k: v for k, v in claim().items() if k != "start_token"}):
            with self.assertRaises(W.Reject, msg=bad):
                W.validate("cc", "job_claim_start", bad)
        self.assertEqual(W.validate("cc", "job_checkpoint", checkpoint(evidence_ids=[EV]))[8], [EV])
        self.assertIsNone(W.validate("cc", "job_checkpoint", checkpoint())[7])         # native_session_ref NULL default
        self.assertEqual(W.validate("cc", "job_checkpoint", checkpoint())[9], "")       # summary default ''
        for bad in (checkpoint(evidence_ids=[EV, EV]), checkpoint(evidence_ids=["x"]), checkpoint(evidence_ids=[EV] * 51),
                    checkpoint(evidence_ids=None), checkpoint(evidence_ids=EV), checkpoint(generation=True),
                    checkpoint(attempt_id=None), {k: v for k, v in checkpoint().items() if k != "phase"}):
            with self.assertRaises(W.Reject, msg=bad):
                W.validate("cc", "job_checkpoint", bad)

    def test_api_request_gate(self):
        for op in NEW:
            req = A.parse_request(json.dumps({"operation": op, "params": {}}).encode(), "cc")
            self.assertEqual(req["operation"], op)
            with self.assertRaises(A.Fail):
                A.parse_request(json.dumps({"operation": op, "params": {}}).encode(), "codex")
            self.assertNotIn(op, A.READ_ONLY)                    # mutations: timeouts are reported uncertain


if __name__ == "__main__":
    unittest.main()
