"""Phase A04 conformance test: verifies Python & Rust schema readers agree on all fixtures."""

from __future__ import annotations

import importlib.util
import json
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CONTRACT_DIR = REPO / "contracts" / "renderer-contract" / "v1"
FIXTURES_DIR = CONTRACT_DIR / "fixtures"


def _load_python_validator():
    spec = importlib.util.spec_from_file_location(
        "renderer_contract_python_validator",
        CONTRACT_DIR / "python_validator.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_python_and_rust_contract_readers_agree_on_every_fixture():
    validator = _load_python_validator()
    py_decisions = {}
    for path in sorted(FIXTURES_DIR.rglob("*.json")):
        rel = path.relative_to(FIXTURES_DIR).as_posix()
        py_decisions[rel] = validator.validate_file(path)

    assert len(py_decisions) >= 55

    proc = subprocess.run(
        [
            "cargo",
            "run",
            "-q",
            "-p",
            "studio-core",
            "--example",
            "validate_contract",
            "--",
            str(FIXTURES_DIR),
        ],
        cwd=str(REPO),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    raw_rust = json.loads(proc.stdout)
    root_posix = FIXTURES_DIR.resolve().as_posix().rstrip("/")
    rust_decisions = {}
    for k, v in raw_rust.items():
        kp = Path(k).resolve().as_posix()
        rel = kp[len(root_posix) + 1 :] if kp.startswith(root_posix + "/") else k.replace("\\", "/")
        rust_decisions[rel] = v

    assert set(py_decisions.keys()) == set(rust_decisions.keys())
    for rel, py_dec in py_decisions.items():
        assert py_dec == rust_decisions[rel], f"Reader mismatch on {rel}: py={py_dec} vs rs={rust_decisions[rel]}"
        expected_valid = rel.startswith("valid/")
        assert py_dec["valid"] is expected_valid, f"Unexpected validity on {rel}: {py_dec}"
