"""Regenerate contracts/portal/v1/contract-manifest.v1.json from committed files.

Run from anywhere: python3 tests/portal-data/regenerate_contract_manifest.py
The manifest is deterministic; it records no timestamp.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = ROOT / "contracts" / "portal" / "v1"
CONTRACT = CONTRACT_DIR / "portal-contract.v1.json"
MANIFEST = CONTRACT_DIR / "contract-manifest.v1.json"
MOCK_RESPONSES = CONTRACT_DIR / "mock-responses.v1.json"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def entry(path: Path) -> dict:
    return {
        "path": path.relative_to(ROOT).as_posix(),
        "bytes": path.stat().st_size,
        "sha256": sha256(path),
    }


def main() -> int:
    contract = json.loads(CONTRACT.read_text(encoding="utf-8"))
    fixtures = sorted(CONTRACT_DIR.glob("fixtures/*/*.json"))
    expectations = CONTRACT_DIR / "fixtures" / "expectations.v1.json"
    manifest = {
        "contract_version": contract["x-sam"]["contract_version"],
        "status": contract["x-sam"]["status"],
        "source_reference": contract["x-sam"]["source_reference"],
        "hash_basis": "sha256 of committed file bytes",
        "consumers": [item["path"] for item in contract["x-sam"]["consumers"]],
        "contract": entry(CONTRACT),
        "expectations": entry(expectations),
        "mock_responses": entry(MOCK_RESPONSES),
        "fixtures": [entry(path) for path in fixtures],
    }
    MANIFEST.write_text(json.dumps(manifest, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    print(f"Wrote {MANIFEST.relative_to(ROOT)} with {len(fixtures)} fixtures.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
