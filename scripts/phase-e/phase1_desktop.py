"""Run P14 and the uninstrumented P03 controls on a verified private desktop.

The native check requires an idle interactive Windows session, pywin32 and
NumPy in the harness interpreter. Its mouse input is restricted to Studio.
"""
import argparse
import os
from pathlib import Path
import sys
import tempfile

from e01_matrix import EXPECTED_WHEELS, C07_NATIVE_SHA256, OIDN_VENV_PY, extract_wheel, run_cmd, sha256_file
from run_e_evidence import load, snapshot, verify_packages, write


def execute(e02, out, native_python, checks):
    out.mkdir(parents=True, exist_ok=False)
    before = snapshot()
    source = before["product"]["sourceFingerprint"]
    extracted = e02 / "extracted"
    shell = extracted / "Offline/forge3d-studio-shell.exe"

    def verify():
        result = verify_packages(e02 / "packages", extracted, e02 / "payload-verification.json", source)
        if sha256_file(shell) != result["shellSha256"]:
            raise ValueError("Selected shell differs from the verified package")
        return result

    wheel, expected = EXPECTED_WHEELS["c07-candidate"]
    if sha256_file(wheel) != expected:
        raise ValueError("Changed candidate wheel")
    summary = {"packages": verify(), "wheel": expected, "runs": {}, "passed": False}
    selected = checks or ["diagnostic_faults", "native_motion"]
    receipt = out / "phase1-desktop.json"
    write(receipt, summary)
    with tempfile.TemporaryDirectory(prefix="studio-controls-") as directory:
        root = extract_wheel(wheel, Path(directory) / "engine")
        if sha256_file(root / "forge3d/_forge3d.pyd") != C07_NATIVE_SHA256:
            raise ValueError("Wrong native extension")
        env = dict(os.environ, FORGE3D_VERIFY_WHEEL=str(wheel), PYTHONPATH=str(root),
                   FORGE3D_STUDIO_PYTHON=str(OIDN_VENV_PY), PYTHONDONTWRITEBYTECODE="1",
                   PYTHONNOUSERSITE="1", FORGE3D_NO_BOOTSTRAP="1")
        for key in dict.fromkeys(selected):
            folder = out / key
            cmd = ["node", f"scripts/phase-e/{key}.mjs", "--exe", str(shell), "--out", str(folder)]
            native = key == "native_motion"
            if native:
                cmd.extend(["--python", str(native_python)])
            print(f"Running {key}", flush=True)
            result = run_cmd(cmd, env=env, log_path=out / f"{key}.log", timeout=3600)
            summary["runs"][key] = result
            write(receipt, summary)
            path = folder / ("native.json" if native else "faults.json")
            if path.is_file():
                report = load(path)
                result["reportSha256"] = sha256_file(path)
                result["passed"] &= (report["sha256" if native else "shellSha256"] == summary["packages"]["shellSha256"]
                                     and report["passed" if native else "complete"] is True)
            else:
                result["passed"] = False
            write(receipt, summary)
            print(f"{key} passed={result['passed']}", flush=True)
    summary["unchanged"] = before == snapshot() and verify() == summary["packages"] and sha256_file(wheel) == expected
    summary["passed"] = summary["unchanged"] and all(row["passed"] for row in summary["runs"].values())
    write(receipt, summary)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--e02", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--native-python", type=Path, default=Path(sys.executable))
    parser.add_argument("--check", action="append", choices=("diagnostic_faults", "native_motion"))
    args = parser.parse_args()
    data = execute(args.e02.resolve(), args.out.resolve(), args.native_python.resolve(), args.check)
    raise SystemExit(0 if data["passed"] else 1)
