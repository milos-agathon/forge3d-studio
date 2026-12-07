"""Unified runner for Phase A (A01 -> A02 -> A03 -> A04)."""

from __future__ import annotations

import argparse
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path


def run_step(python_exe: Path, script: Path, args: list[str]) -> dict:
    proc = subprocess.run(
        [str(python_exe), str(script), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"{script.name} exited with {proc.returncode}:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(description="Execute all Phase A tasks (A01-A04) in order.")
    parser.add_argument("--worktree", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--studio-repo", type=Path, default=Path(r"D:\forge3d-studio"))
    parser.add_argument("--engine-repo", type=Path, default=Path(r"D:\forge3d"))
    parser.add_argument("--python-exe", type=Path, default=None)
    parser.add_argument("--lanes-dir", type=Path, default=None)
    parser.add_argument("--shell-exe", type=Path, default=None)
    parser.add_argument("--run-id", default="run-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    args = parser.parse_args()

    wt = args.worktree.resolve()
    studio_repo = args.studio_repo.resolve()
    engine_repo = args.engine_repo.resolve()
    python_exe = (args.python_exe or (wt / ".phase-a-env/py313/Scripts/python.exe")).resolve()
    lanes_dir = (args.lanes_dir or (wt / ".phase-a-env/lanes")).resolve()
    shell_exe = (
        args.shell_exe
        or (
            studio_repo
            / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z/candidate-F-extracted/Offline/forge3d-studio-shell.exe"
        )
    ).resolve()

    run_dir = wt / "output/phase-a" / args.run_id
    snap_dir = wt / ".phase-a-env/snapshots"
    scripts_dir = wt / "scripts/phase-a"

    a01 = run_step(
        python_exe,
        scripts_dir / "a01_freeze.py",
        [
            "--studio-repo", str(studio_repo),
            "--engine-repo", str(engine_repo),
            "--python-exe", str(python_exe),
            "--out-dir", str(run_dir / "A01"),
            "--snapshot-dir", str(snap_dir),
        ],
    )
    a02 = run_step(
        python_exe,
        scripts_dir / "a02_identity.py",
        [
            "--studio-repo", str(studio_repo),
            "--engine-repo", str(engine_repo),
            "--python-exe", str(python_exe),
            "--lanes-dir", str(lanes_dir),
            "--shell-exe", str(shell_exe),
            "--out-dir", str(run_dir / "A02"),
        ],
    )
    a03 = run_step(
        python_exe,
        scripts_dir / "a03_baseline.py",
        [
            "--snapshot-root", str(snap_dir / "studio-snapshot-1"),
            "--python-exe", str(python_exe),
            "--lanes-dir", str(lanes_dir),
            "--out-dir", str(run_dir / "A03"),
        ],
    )
    a04 = run_step(
        python_exe,
        scripts_dir / "a04_conformance.py",
        [
            "--worktree", str(wt),
            "--python-exe", str(python_exe),
            "--out-dir", str(run_dir / "A04"),
        ],
    )

    summary = {
        "phase": "A",
        "runId": args.run_id,
        "completedAtUtc": datetime.now(timezone.utc).isoformat(),
        "allPassed": all(step["ok"] for step in (a01, a02, a03, a04)),
        "A01": a01,
        "A02": a02,
        "A03": a03,
        "A04": a04,
    }
    (run_dir / "phase-a-summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
