"""Run Phase E against a single source snapshot and its verified packages."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import e01_matrix
import e02_payloads
import e04_install_lifecycle

REPO = Path(__file__).resolve().parents[2]
MAIN_REPO = REPO.parents[1] if REPO.parent.name == ".worktrees" else REPO
MAIN_REPO = Path(os.environ.get("FORGE3D_STUDIO_QUALIFICATION_ROOT", MAIN_REPO)).resolve()
REQUIREMENTS = ("E01", "E02", "E03", "E04", "E05")
QUALIFICATION_SCOPES = (
    "tests", "scripts", "samples", "docs/vp18-fixtures", ".github/workflows/studio-tauri.yml",
)
FIELD_SHELL = (MAIN_REPO / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z"
               / "field-control/replay/target/release/forge3d-studio-shell.exe")


def load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def snapshot() -> dict[str, Any]:
    raw = subprocess.check_output(["node", "--input-type=module", "-e",
        "import {snapshotPackagingSources} from './scripts/package-windows-inputs.mjs';"
        "console.log(JSON.stringify(await snapshotPackagingSources(process.cwd())));"], cwd=REPO)
    files = subprocess.check_output(
        ["git", "ls-files", "-co", "--exclude-standard", "-z", "--", *QUALIFICATION_SCOPES], cwd=REPO,
    )
    checks = {}
    for name in sorted(set(files.decode("utf-8").split("\0")) - {""}):
        path = REPO / name
        checks[name] = e02_payloads.sha256_file(path) if path.is_file() else None
    return {"product": json.loads(raw), "qualificationSources": checks}


def verify_packages(pkg: Path, extract: Path, evidence: Path, expected_source: str) -> dict[str, Any]:
    info = load(pkg / "provenance.json")
    payload = load(evidence)
    if info["sourceFingerprint"] != expected_source or payload["sourceFingerprint"] != expected_source:
        raise ValueError("Package source fingerprint differs from the qualification source")
    if payload["shellSha256"] != info["shellSha256"] or payload["shellsMatchByteForByte"] is not True:
        raise ValueError("Package shell identity differs from archive verification")
    embedded = payload.get("embeddedFrontendHashes")
    if not embedded or embedded != info.get("embeddedFrontend"):
        raise ValueError("Verified embedded frontend manifest is required")
    if {item["variant"] for item in payload["variants"]} != {"Standard", "Offline"}:
        raise ValueError("Both verified editions are required")
    for item in payload["variants"]:
        setup = pkg / item["filename"]
        if setup.stat().st_size != item["bytes"] or e02_payloads.sha256_file(setup) != item["setupSha256"]:
            raise ValueError(f"Changed installer {setup}")
        for name, file in item["files"].items():
            path = extract / item["variant"] / name
            if path.stat().st_size != file["bytes"] or e02_payloads.sha256_file(path) != file["sha256"]:
                raise ValueError(f"Changed extracted file {path}")
    return {"packageDir": str(pkg), "extractDir": str(extract), "payloadReport": str(evidence),
            "sourceFingerprint": expected_source, "shellSha256": info["shellSha256"], "installers": info["installers"]}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--only", default=",".join(REQUIREMENTS))
    parser.add_argument("--out", type=Path)
    parser.add_argument("--existing-pkg", type=Path)
    parser.add_argument("--existing-extract", type=Path)
    parser.add_argument("--existing-payload-report", type=Path)
    parser.add_argument("--vm-receipts", type=Path)
    parser.add_argument("--reader-evidence", type=Path)
    parser.add_argument("--desktop-python", type=Path, help="Interpreter for the packaged E03 and E05 desktop runs")
    parser.add_argument("--desktop-scratch", type=Path, help="Directory for wheel staging and native-renderer scratch")
    parser.add_argument("--field-shell", type=Path, default=FIELD_SHELL)
    parser.add_argument("--field", type=Path)
    parser.add_argument("--e05-seconds", type=int, default=30)
    parser.add_argument("--e05-runs", type=int, default=5)
    parser.add_argument("--e05-starts", type=int, default=10)
    args = parser.parse_args()
    selected = {s.strip().upper() for s in args.only.split(",")}
    if not selected or selected - set(REQUIREMENTS):
        parser.error("--only accepts E01,E02,E03,E04,E05")
    desktop_python = args.desktop_python.resolve() if args.desktop_python else e01_matrix.OIDN_VENV_PY
    desktop_scratch = args.desktop_scratch.resolve() if args.desktop_scratch else None
    if desktop_scratch is not None:
        desktop_scratch.mkdir(parents=True, exist_ok=True)
    run_id = "run-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out = args.out.resolve() if args.out else REPO / "output/phase-e" / run_id
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        parser.error("Choose an empty output directory for a new qualification run")
    before = snapshot()
    write(out / "inputs-before.json", before)
    source = before["product"]["sourceFingerprint"]
    ledger: dict[str, Any] = {"runId": run_id, "repo": str(REPO), "sourceFingerprint": source,
        "selected": [item for item in REQUIREMENTS if item in selected], "results": {}, "passed": False}
    results = ledger["results"]

    def emit() -> None:
        write(out / "phase-e-ledger.json", ledger)
        rows = [f"# Phase E qualification for {run_id}", "", f"Source fingerprint `{source}`", "",
                f"Full Phase E acceptance **{'passed' if ledger['passed'] else 'incomplete'}**", "",
                "| Requirement | Result | Evidence |", "|---|---|---|"]
        for item in REQUIREMENTS:
            entry = results.get(item)
            status = ("Passed" if entry.get("passed") else "Incomplete") if entry else "Unmeasured"
            summary = out / item / f"{item.lower()}-summary.json"
            evidence = f"[Summary]({item}/{summary.name})" if summary.is_file() else ""
            blocker = entry.get("blocker", "") if entry else ""
            rows.append(f"| {item} | {status} | {evidence} {blocker} |")
        (out / "PHASE_E_QUALIFICATION_REPORT.md").write_text("\n".join(rows) + "\n", encoding="utf-8")

    def lane(req: str, run: Callable[[], dict[str, Any]]) -> None:
        try:
            results[req] = run()
        except Exception as error:
            results[req] = {"passed": False, "blocker": f"{type(error).__name__} {str(error).splitlines()[0][:300]}"}
        lane_dir = out / req
        lane_dir.mkdir(parents=True, exist_ok=True)
        write(lane_dir / f"{req.lower()}-summary.json", results[req])
        emit()

    emit()
    if "E01" in selected:
        lane("E01", lambda: e01_matrix.run_e01(out / "E01"))

    pkg = args.existing_pkg.resolve() if args.existing_pkg else out / "E02" / "packages"
    extract = args.existing_extract.resolve() if args.existing_extract else pkg.parent / "extracted"
    payload = args.existing_payload_report.resolve() if args.existing_payload_report else pkg.parent / "payload-verification.json"
    if "E02" in selected:
        lane("E02", lambda: e02_payloads.run_e02(out / "E02", existing_pkg_dir=args.existing_pkg))
        extract = out / "E02" / "extracted"
        payload = out / "E02" / "payload-verification.json"
    packages: dict[str, Any] | None = None
    package_error = None
    if selected & {"E03", "E04", "E05"}:
        try:
            packages = verify_packages(pkg, extract, payload, source)
            ledger["packages"] = packages
        except (OSError, ValueError, KeyError) as error:
            package_error = str(error)

    def desktop_lane(req: str) -> dict[str, Any]:
        if not packages:
            return {"passed": False, "blocker": f"Verified current packages required. {package_error}"}
        with tempfile.TemporaryDirectory(prefix=f"phase-{req.lower()}-", dir=desktop_scratch) as temp:
            wheel_root = Path(temp)
            python = desktop_python
            if not python.is_file():
                return {"passed": False, "blocker": f"Desktop qualification interpreter is unavailable at {python}"}
            candidate = e01_matrix.EXPECTED_WHEELS["c07-candidate"][0]
            control = e01_matrix.EXPECTED_WHEELS["pinned-control-98040910"][0]
            candidate_dir = e01_matrix.extract_wheel(candidate, wheel_root / "candidate")
            env = dict(os.environ, FORGE3D_STUDIO_PYTHON=str(python), PYTHONPATH=str(candidate_dir),
                       FORGE3D_VERIFY_WHEEL=str(candidate), FORGE3D_NO_BOOTSTRAP="1", PYTHONNOUSERSITE="1",
                       PYTHONDONTWRITEBYTECODE="1")
            if desktop_scratch is not None:
                env["FORGE3D_EVIDENCE_SCRATCH"] = str(wheel_root)
            lane_dir = out / req
            if req == "E03":
                control_dir = e01_matrix.extract_wheel(control, wheel_root / "control")
                command = ["node", "scripts/phase-e/e03_parity.mjs", "--package-dir", str(pkg), "--extract-dir", str(extract),
                           "--payload-report", str(payload), "--python", str(python), "--wheel-dir", str(candidate_dir),
                           "--verify-wheel", str(candidate), "--control-wheel-dir", str(control_dir),
                           "--control-verify-wheel", str(control), "--out", str(lane_dir)]
                if args.field_shell.is_file():
                    command.extend(["--field-shell", str(args.field_shell.resolve())])
                if args.field:
                    command.extend(["--field", str(args.field.resolve())])
            else:
                command = ["node", "scripts/phase-e/e05_perf_a11y.mjs", "--exe", str(extract / "Offline/forge3d-studio-shell.exe"),
                           "--out", str(lane_dir), "--run-seconds", str(args.e05_seconds), "--runs-per-lane", str(args.e05_runs),
                           "--start-samples", str(args.e05_starts)]
                if args.reader_evidence:
                    command.extend(["--reader-evidence", str(args.reader_evidence.resolve())])
            log = out / f"{req}-runner.log"
            with log.open("wb") as stream:
                # The E03 watchdog covers the serial parity matrix and all viewport procedures.
                timeout = 28_800 if req == "E03" else 14_400
                proc = subprocess.run(command, cwd=REPO, env=env, stdout=stream, stderr=subprocess.STDOUT, timeout=timeout)
            result_path = lane_dir / f"{req.lower()}-summary.json"
            result = load(result_path) if result_path.is_file() else {"blocker": f"No summary written. See {log.name}."}
            return {**result, "exitCode": proc.returncode, "passed": proc.returncode == 0 and result.get("passed") is True}

    if "E03" in selected:
        lane("E03", lambda: desktop_lane("E03"))
    if "E04" in selected:
        lane("E04", lambda: e04_install_lifecycle.run_e04(out / "E04", package_dir=pkg, vm_receipts=args.vm_receipts)
             if packages else {"passed": False, "blocker": f"Verified current packages required. {package_error}"})
    if "E05" in selected:
        lane("E05", lambda: desktop_lane("E05"))
    after = snapshot()
    write(out / "inputs-after.json", after)
    packages_still_match = bool(packages)
    if packages:
        try:
            packages_still_match = packages == verify_packages(pkg, extract, payload, source)
        except (OSError, ValueError, KeyError):
            packages_still_match = False
    ledger["sourceStable"] = before == after
    ledger["packagesStable"] = packages_still_match
    ledger["passed"] = (ledger["sourceStable"] and packages_still_match and selected == set(REQUIREMENTS)
                        and all(results[item].get("passed") is True for item in REQUIREMENTS))
    emit()
    print(f"[Phase E] passed={ledger['passed']} · {out}", flush=True)
    return 0 if ledger["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
