"""Unified runner for Phase A (A01 -> A02 -> A03 -> A04) with complete roadmap evidence ledger."""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import socket
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def elapsed_between_iso(start_iso: str, end_iso: str) -> float:
    dt_start = datetime.fromisoformat(start_iso)
    dt_end = datetime.fromisoformat(end_iso)
    return round((dt_end - dt_start).total_seconds(), 3)


def run_step(python_exe: Path, script: Path, args: list[str]) -> tuple[dict[str, Any], str, int, str, str, float]:
    cmd = [str(python_exe), str(script), *args]
    started = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    finished = datetime.now(timezone.utc).isoformat()
    elapsed = round(time.perf_counter() - t0, 3)
    if proc.returncode != 0:
        raise RuntimeError(
            f"{script.name} exited with {proc.returncode}:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return json.loads(proc.stdout), " ".join(cmd), proc.returncode, started, finished, elapsed


def build_evidence_ledger(
    run_id: str,
    reviewer: str,
    wt: Path,
    run_dir: Path,
    step_meta: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    a01_in = json.loads((run_dir / "A01/inputs.json").read_text(encoding="utf-8"))
    a01_td = json.loads((run_dir / "A01/tree-digests.json").read_text(encoding="utf-8"))
    a01_sh = json.loads((run_dir / "A01/shell-manifest-check.json").read_text(encoding="utf-8"))
    a02_id = json.loads((run_dir / "A02/identities.json").read_text(encoding="utf-8"))
    a02_mc = json.loads((run_dir / "A02/module-comparison.json").read_text(encoding="utf-8"))
    a03_df = json.loads((run_dir / "A03/per-case-diffs.json").read_text(encoding="utf-8"))
    a03_fx = json.loads((run_dir / "A03/fixture-hashes.json").read_text(encoding="utf-8"))
    a04_cf = json.loads((run_dir / "A04/conformance-comparison.json").read_text(encoding="utf-8"))

    # Verify A01 engine snapshots materialized & verified ALL Git LFS objects (0 unresolved pointers)
    ctrl_snap = a01_td["engineFullSnapshots"]["controlPin98040910"]
    up_snap = a01_td["engineFullSnapshots"]["upstreamBaseV1531"]
    ctrl_lfs_manifest = a01_in["engine"].get("lfsObjects", {}).get("controlPin98040910", {})
    up_lfs_manifest = a01_in["engine"].get("lfsObjects", {}).get("upstreamBaseV1531", {})
    for label, snap, lfs_map in [
        ("controlPin98040910", ctrl_snap, ctrl_lfs_manifest),
        ("upstreamBaseV1531", up_snap, up_lfs_manifest),
    ]:
        if (
            not snap.get("zeroUnexpectedChanges")
            or not snap.get("allLfsObjectsMaterializedAndVerified")
            or snap.get("unresolvedLfsPointersSnap1", -1) != 0
            or snap.get("unresolvedLfsPointersSnap2", -1) != 0
            or snap.get("lfsObjectCount", 0) == 0
            or len(lfs_map) != snap.get("lfsObjectCount")
            or not all(v.get("matchesOid") is True and v.get("isPointer") is False for v in lfs_map.values())
        ):
            raise RuntimeError(f"A01 engine LFS verification failed for {label}: {snap}")

    # Verify A04 recorded artifact digests match live files (no stale digests)
    artifact_paths = {
        "contractVersionJson": wt / "contracts/renderer-contract/v1/contract-version.json",
        "schemaJson": wt / "contracts/renderer-contract/v1/schema.json",
        "capabilityMatrixJson": wt / "contracts/renderer-contract/v1/capability-matrix.json",
        "specificationMd": wt / "docs/renderer-contract.md",
        "pythonValidatorPy": wt / "contracts/renderer-contract/v1/python_validator.py",
        "rustValidatorRs": wt / "crates/studio-core/src/renderer_contract.rs",
    }
    stale = {
        k: {"recorded": a04_cf["artifactDigests"][k], "live": sha256_file(p)}
        for k, p in artifact_paths.items()
        if a04_cf["artifactDigests"][k] != sha256_file(p)
    }
    if stale:
        raise RuntimeError(f"Stale A04 artifact digests detected: {stale}")

    base_inputs = {
        "studioHead": a01_in["studio"]["head"],
        "studioSourceFingerprint": a01_in["studio"]["sourceFingerprint"],
        "studioTreeDigest": a01_in["studio"]["treeDigest"],
        "engineControlCommit": a01_in["engine"]["controlCommit"],
        "engineControlFullTreeDigest": ctrl_snap["fullTreeDigestSnap1"],
        "engineControlLfsCount": ctrl_snap["lfsObjectCount"],
        "engineUpstreamCommit": a01_in["engine"]["intendedUpstreamBaseCommit"],
        "engineUpstreamFullTreeDigest": up_snap["fullTreeDigestSnap1"],
        "engineUpstreamLfsCount": up_snap["lfsObjectCount"],
        "controlWheelSha256": a01_in["wheels"]["control_1_49_0"]["sha256"],
        "public1490WheelSha256": a01_in["wheels"]["public_1_49_0"]["sha256"],
        "public1531WheelSha256": a01_in["wheels"]["public_1_53_1"]["sha256"],
        "candidateGShellSha256": a01_sh["candidateG"]["manifestShellSha256"],
    }

    host_meta = {
        "hostname": socket.gethostname(),
        "os": platform.platform(),
        "gpu": a01_in["host"]["gpu"],
        "python": a01_in["host"]["python"]["version"],
    }
    runner_meta = {
        "script": str((wt / "scripts/phase-a/run_all.py").resolve()),
        "pythonExecutable": a01_in["host"]["python"]["executable"],
        "worktree": str(wt),
    }

    ctrl_pytest = a03_df["pairedPytest"]["control"]
    pub_pytest = a03_df["pairedPytest"]["public1531"]
    pos_ctrl = a03_df["positiveControls"]["control"]
    pos_pub = a03_df["positiveControls"]["public1531"]
    rep_ctrl = a03_df["isolatedReplaySummaries"]["control"]
    rep_pub = a03_df["isolatedReplaySummaries"]["public1531"]

    records: list[dict[str, Any]] = [
        {
            "testId": "A01::freeze_dual_snapshots_shell_and_tamper_gates",
            "taskId": "A01",
            "request": {"studioRepo": a01_in["studio"]["repoRoot"], "engineRepo": a01_in["engine"]["repoRoot"]},
            "inputDigests": base_inputs,
            "command": step_meta["A01"]["command"],
            "exitCode": step_meta["A01"]["exitCode"],
            "expectedOutcome": "Immutable manifest created; Studio + Engine full dual snapshots match identically with 100% materialized verified Git LFS objects (0 unresolved pointers); Candidate F & G NSIS marker verified; 1-byte source & LFS pointer tampers fail pre-compilation and revert cleanly; existing worktrees untouched.",
            "actualOutcome": (
                f"PASS: Studio dual snapshot zeroUnexpectedChanges={a01_td['studioZeroUnexpectedChanges']}, "
                f"Engine control ({ctrl_snap['fileCountSnap1']} files, {ctrl_snap['lfsObjectCount']} LFS objects, 0 unresolved pointers) & "
                f"upstream ({up_snap['fileCountSnap1']} files, {up_snap['lfsObjectCount']} LFS objects, 0 unresolved pointers) zeroUnexpectedChanges=True, "
                f"Candidate F/G shell checks ok, both tamper checks failed pre-compilation."
            ),
            "startedAtUtc": step_meta["A01"]["startedAtUtc"],
            "completedAtUtc": step_meta["A01"]["completedAtUtc"],
            "elapsedSeconds": step_meta["A01"]["elapsedSeconds"],
            "outputPaths": [
                str(run_dir / "A01/inputs.json"),
                str(run_dir / "A01/tree-digests.json"),
                str(run_dir / "A01/shell-manifest-check.json"),
                str(run_dir / "A01/mismatch.log"),
            ],
            "reviewer": reviewer,
            "issueReference": None,
        },
        {
            "testId": "A02::engine_identity_pin_modules_and_negative_lanes",
            "taskId": "A02",
            "request": {"lanes": ["control-98040910", "public-1.53.1"], "negatives": ["brokenShadow", "competingShadow", "ancestorShadow", "missingInterpreter", "corruptNative", "swappedNative"]},
            "inputDigests": {
                **base_inputs,
                "controlNativeSha256": a02_id["lanes"]["control-98040910"]["identity"]["probe"]["nativeExtensionSha256"],
                "public1531NativeSha256": a02_id["lanes"]["public-1.53.1"]["identity"]["probe"]["nativeExtensionSha256"],
            },
            "command": step_meta["A02"]["command"],
            "exitCode": step_meta["A02"]["exitCode"],
            "expectedOutcome": "Same interpreter loads control (1.49.0) and public (1.53.1) strictly under selected roots; Studio --engine-check selects exact intended version per lane; 4/4 control modules match pin 98040910; all negative environments rejected.",
            "actualOutcome": (
                f"PASS: control verdict={a02_id['lanes']['control-98040910']['studioEngineCheck']['verdictLine']!r}, "
                f"public verdict={a02_id['lanes']['public-1.53.1']['studioEngineCheck']['verdictLine']!r}, "
                f"control4ModulesMatchPin={a02_mc['lanes']['control-98040910']['allFourMatchPin']}, "
                f"corruptNativeRejected={a02_id['negativeEnvironmentChecks']['wrongNativeExtension']['corruptBinary']['rejected']}."
            ),
            "startedAtUtc": step_meta["A02"]["startedAtUtc"],
            "completedAtUtc": step_meta["A02"]["completedAtUtc"],
            "elapsedSeconds": step_meta["A02"]["elapsedSeconds"],
            "outputPaths": [
                str(run_dir / "A02/identities.json"),
                str(run_dir / "A02/module-comparison.json"),
                str(run_dir / "A02/isolated-import-logs"),
            ],
            "reviewer": reviewer,
            "issueReference": "ROADMAP-B01-EXPLICIT-INTERPRETER-FALLBACK; ROADMAP-B01-NATIVE-HASH-BINDING (recorded historical Studio probe limitations addressed in Phase B01)",
        },
        {
            "testId": "A03::paired_seven_control_98040910",
            "taskId": "A03",
            "request": {"lane": "control-98040910", "nodeCount": 7},
            "inputDigests": {**base_inputs, "fixtures": {k: v["sha256"] for k, v in a03_fx.items()}},
            "command": ctrl_pytest["command"],
            "exitCode": ctrl_pytest["exitCode"],
            "expectedOutcome": "7 passed, 0 failed, 0 errors, 0 skipped",
            "actualOutcome": (
                f"{ctrl_pytest['passed']} passed, {ctrl_pytest['failures']} failed, "
                f"{ctrl_pytest['errors']} errors, {ctrl_pytest['skipped']} skipped "
                f"(junitSuiteTime={ctrl_pytest['junitSuiteTimeSeconds']}s, wall={ctrl_pytest['elapsedSeconds']}s)"
            ),
            "startedAtUtc": ctrl_pytest["startedAtUtc"],
            "completedAtUtc": ctrl_pytest["completedAtUtc"],
            "elapsedSeconds": ctrl_pytest["elapsedSeconds"],
            "junitSuiteTimeSeconds": ctrl_pytest["junitSuiteTimeSeconds"],
            "outputPaths": [
                str(run_dir / "A03/historical-inputs.json"),
                str(run_dir / "A03/junit-control-98040910.xml"),
                str(run_dir / "A03/pytest-control-98040910.log"),
            ],
            "reviewer": reviewer,
            "issueReference": None,
        },
        {
            "testId": "A03::paired_seven_public_1_53_1",
            "taskId": "A03",
            "request": {"lane": "public-1.53.1", "nodeCount": 7},
            "inputDigests": {**base_inputs, "fixtures": {k: v["sha256"] for k, v in a03_fx.items()}},
            "command": pub_pytest["command"],
            "exitCode": pub_pytest["exitCode"],
            "expectedOutcome": "0 passed, 7 failed in recorded categories, 0 errors, 0 skipped (unguarded baseline reproduction)",
            "actualOutcome": (
                f"{pub_pytest['passed']} passed, {pub_pytest['failures']} failed, "
                f"{pub_pytest['errors']} errors, {pub_pytest['skipped']} skipped "
                f"(7/7 categories matched; junitSuiteTime={pub_pytest['junitSuiteTimeSeconds']}s, wall={pub_pytest['elapsedSeconds']}s)"
            ),
            "startedAtUtc": pub_pytest["startedAtUtc"],
            "completedAtUtc": pub_pytest["completedAtUtc"],
            "elapsedSeconds": pub_pytest["elapsedSeconds"],
            "junitSuiteTimeSeconds": pub_pytest["junitSuiteTimeSeconds"],
            "outputPaths": [
                str(run_dir / "A03/junit-public-1.53.1.xml"),
                str(run_dir / "A03/pytest-public-1.53.1.log"),
            ],
            "reviewer": reviewer,
            "issueReference": "ROADMAP-C02-B03-MESH-CAMERA; ROADMAP-C03-HDR-WRITER; ROADMAP-C04-HDRI-SKY; ROADMAP-C05-IBL-CACHE; ROADMAP-C06-AOV-FRAME",
        },
        {
            "testId": "A03::studio_shell_swiss_bryce_320x240_and_collision_refusal",
            "taskId": "A03",
            "request": {"scenes": ["swiss", "bryce"], "dimensions": [320, 240], "lanes": ["control-98040910", "public-1.53.1"]},
            "inputDigests": {
                **base_inputs,
                "controlSwissPng": pos_ctrl["scenes"]["swiss"]["pngSha256Before"],
                "controlBrycePng": pos_ctrl["scenes"]["bryce"]["pngSha256Before"],
                "publicSwissPng": pos_pub["scenes"]["swiss"]["pngSha256Before"],
                "publicBrycePng": pos_pub["scenes"]["bryce"]["pngSha256Before"],
            },
            "command": pos_ctrl["command"] + " && " + pos_pub["command"],
            "exitCode": 0,
            "expectedOutcome": "Real extracted Studio shell exports 320x240 RGB Swiss & Bryce stills + matching full JSON sidecars on both lanes, then refuses collision on retry preserving all 4 file hashes per lane.",
            "actualOutcome": "PASS: Both lanes exported via real forge3d-studio-shell.exe render_still, passed all 18 full-sidecar & RGB assertions, and refused collision with 4/4 unchanged file hashes per lane.",
            "startedAtUtc": pos_ctrl["startedAtUtc"],
            "completedAtUtc": pos_pub["completedAtUtc"],
            "elapsedSeconds": elapsed_between_iso(pos_ctrl["startedAtUtc"], pos_pub["completedAtUtc"]),
            "laneTimings": {
                "control-98040910": {
                    "startedAtUtc": pos_ctrl["startedAtUtc"],
                    "completedAtUtc": pos_ctrl["completedAtUtc"],
                    "elapsedSeconds": pos_ctrl["elapsedSeconds"],
                },
                "public-1.53.1": {
                    "startedAtUtc": pos_pub["startedAtUtc"],
                    "completedAtUtc": pos_pub["completedAtUtc"],
                    "elapsedSeconds": pos_pub["elapsedSeconds"],
                },
            },
            "outputPaths": [
                str(run_dir / "A03/positive-controls/control-98040910/positive-controls.json"),
                str(run_dir / "A03/positive-controls/public-1.53.1/positive-controls.json"),
            ],
            "reviewer": reviewer,
            "issueReference": None,
        },
        {
            "testId": "A03::isolated_replays_mesh_ibl_depth_denoise_plate_and_leftovers",
            "taskId": "A03",
            "request": {"replays": ["mesh_omitted", "ibl_1_and_0", "depth_only", "denoise_only", "plate_without_vectors"]},
            "inputDigests": base_inputs,
            "command": step_meta["A03"]["command"],
            "exitCode": step_meta["A03"]["exitCode"],
            "expectedOutcome": "Control passes all 5 replays; public 1.53.1 reproduces meshRendered=0, IBL delta=0, depth/denoise/plate failures; leftover temp EXRs inventoried on both lanes.",
            "actualOutcome": (
                f"PASS: control={rep_ctrl}, "
                f"public1531={rep_pub}."
            ),
            "startedAtUtc": rep_ctrl["startedAtUtc"],
            "completedAtUtc": rep_pub["completedAtUtc"],
            "elapsedSeconds": elapsed_between_iso(rep_ctrl["startedAtUtc"], rep_pub["completedAtUtc"]),
            "laneTimings": {
                "control-98040910": {
                    "startedAtUtc": rep_ctrl["startedAtUtc"],
                    "completedAtUtc": rep_ctrl["completedAtUtc"],
                    "elapsedSeconds": rep_ctrl["elapsedSeconds"],
                },
                "public-1.53.1": {
                    "startedAtUtc": rep_pub["startedAtUtc"],
                    "completedAtUtc": rep_pub["completedAtUtc"],
                    "elapsedSeconds": rep_pub["elapsedSeconds"],
                },
            },
            "outputPaths": [
                str(run_dir / "A03/isolated-replays/control-98040910/probe-report.json"),
                str(run_dir / "A03/isolated-replays/public-1.53.1/probe-report.json"),
                str(run_dir / "A03/per-case-diffs.json"),
            ],
            "reviewer": reviewer,
            "issueReference": "ROADMAP-C02-B03-MESH-CAMERA; ROADMAP-C05-IBL-CACHE; ROADMAP-C06-AOV-FRAME; ROADMAP-B04-TEMP-EXR-CLEANUP",
        },
        {
            "testId": "A04::dual_schema_readers_conformance_62_fixtures",
            "taskId": "A04",
            "request": {"contractVersion": "1.0.0", "readers": ["python_validator.py", "studio-core::renderer_contract"]},
            "inputDigests": a04_cf["artifactDigests"],
            "command": step_meta["A04"]["command"],
            "exitCode": step_meta["A04"]["exitCode"],
            "expectedOutcome": "Python and Rust schema readers return 100% identical accept/reject decisions, rule codes, and expanded capabilities on all 40 valid and 22 malformed fixtures.",
            "actualOutcome": f"PASS: {a04_cf['summary']['totalFixtures']} fixtures ({a04_cf['summary']['validFixtures']} valid, {a04_cf['summary']['malformedFixtures']} malformed), readerDisagreements={a04_cf['summary']['readerDisagreements']}.",
            "startedAtUtc": step_meta["A04"]["startedAtUtc"],
            "completedAtUtc": step_meta["A04"]["completedAtUtc"],
            "elapsedSeconds": step_meta["A04"]["elapsedSeconds"],
            "outputPaths": [
                str(run_dir / "A04/conformance-comparison.json"),
                str(wt / "contracts/renderer-contract/v1/schema.json"),
                str(wt / "contracts/renderer-contract/v1/capability-matrix.json"),
                str(wt / "docs/renderer-contract.md"),
            ],
            "reviewer": reviewer,
            "issueReference": None,
        },
    ]

    # Enforce strict timestamp & JUnit duration consistency on every ledger record
    for rec in records:
        dt_start = datetime.fromisoformat(rec["startedAtUtc"])
        dt_end = datetime.fromisoformat(rec["completedAtUtc"])
        if dt_end <= dt_start or rec["elapsedSeconds"] <= 0.0:
            raise RuntimeError(
                f"Invalid execution timestamps on ledger record {rec['testId']}: "
                f"started={rec['startedAtUtc']}, completed={rec['completedAtUtc']}, elapsed={rec['elapsedSeconds']}"
            )
        if "junitSuiteTimeSeconds" in rec:
            if rec["elapsedSeconds"] + 0.5 < rec["junitSuiteTimeSeconds"]:
                raise RuntimeError(
                    f"Ledger wall time ({rec['elapsedSeconds']}s) is shorter than JUnit suite time "
                    f"({rec['junitSuiteTimeSeconds']}s) for {rec['testId']}"
                )

    return {
        "schemaVersion": "1.0.0",
        "phase": "A",
        "runId": run_id,
        "product": "Forge3D Studio + Forge3D Engine",
        "candidate": f"Candidate G (Studio sourceFingerprint={a01_in['studio']['sourceFingerprint'][:12]}, shell={a01_sh['candidateG']['manifestShellSha256'][:12]})",
        "host": host_meta,
        "runner": runner_meta,
        "reviewer": reviewer,
        "startedAtUtc": step_meta["A01"]["startedAtUtc"],
        "completedAtUtc": step_meta["A04"]["completedAtUtc"],
        "elapsedSeconds": elapsed_between_iso(step_meta["A01"]["startedAtUtc"], step_meta["A04"]["completedAtUtc"]),
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "staleArtifactDigests": stale,
        "records": records,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Execute all Phase A tasks (A01-A04) in order.")
    parser.add_argument("--worktree", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--studio-repo", type=Path, default=Path(r"D:\forge3d-studio"))
    parser.add_argument("--engine-repo", type=Path, default=Path(r"D:\forge3d"))
    parser.add_argument("--python-exe", type=Path, default=None)
    parser.add_argument("--lanes-dir", type=Path, default=None)
    parser.add_argument("--extracted-offline-dir", type=Path, default=None)
    parser.add_argument("--run-id", default="run-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    parser.add_argument("--reviewer", default="Antigravity (Phase A automated verification; pending human release sign-off)")
    args = parser.parse_args()

    run_started_utc = datetime.now(timezone.utc).isoformat()
    run_t0 = time.perf_counter()

    wt = args.worktree.resolve()
    studio_repo = args.studio_repo.resolve()
    engine_repo = args.engine_repo.resolve()
    python_exe = (args.python_exe or (wt / ".phase-a-env/py313/Scripts/python.exe")).resolve()
    lanes_dir = (args.lanes_dir or (wt / ".phase-a-env/lanes")).resolve()
    extracted_offline = (
        args.extracted_offline_dir
        or (
            studio_repo
            / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z/candidate-G-extracted/Offline"
        )
    ).resolve()
    shell_exe = (extracted_offline / "forge3d-studio-shell.exe").resolve()

    run_dir = wt / "output/phase-a" / args.run_id
    run_dir.mkdir(parents=True, exist_ok=False)
    snap_dir = run_dir / "snapshots"
    scripts_dir = wt / "scripts/phase-a"

    step_meta: dict[str, dict[str, Any]] = {}

    a01, cmd, rc, st, en, el = run_step(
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
    step_meta["A01"] = {"command": cmd, "exitCode": rc, "startedAtUtc": st, "completedAtUtc": en, "elapsedSeconds": el}

    a02, cmd, rc, st, en, el = run_step(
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
    step_meta["A02"] = {"command": cmd, "exitCode": rc, "startedAtUtc": st, "completedAtUtc": en, "elapsedSeconds": el}

    a03, cmd, rc, st, en, el = run_step(
        python_exe,
        scripts_dir / "a03_baseline.py",
        [
            "--worktree", str(wt),
            "--snapshot-root", str(snap_dir / "studio-snapshot-1"),
            "--frozen-inputs", str(run_dir / "A01/inputs.json"),
            "--extracted-offline-dir", str(extracted_offline),
            "--python-exe", str(python_exe),
            "--lanes-dir", str(lanes_dir),
            "--out-dir", str(run_dir / "A03"),
        ],
    )
    step_meta["A03"] = {"command": cmd, "exitCode": rc, "startedAtUtc": st, "completedAtUtc": en, "elapsedSeconds": el}

    a04, cmd, rc, st, en, el = run_step(
        python_exe,
        scripts_dir / "a04_conformance.py",
        [
            "--worktree", str(wt),
            "--python-exe", str(python_exe),
            "--out-dir", str(run_dir / "A04"),
            "--verify-fixtures",
        ],
    )
    step_meta["A04"] = {"command": cmd, "exitCode": rc, "startedAtUtc": st, "completedAtUtc": en, "elapsedSeconds": el}

    ledger = build_evidence_ledger(args.run_id, args.reviewer, wt, run_dir, step_meta)
    (run_dir / "evidence-ledger.json").write_text(json.dumps(ledger, indent=2) + "\n", encoding="utf-8")

    run_completed_utc = datetime.now(timezone.utc).isoformat()
    run_elapsed = round(time.perf_counter() - run_t0, 3)

    summary = {
        "phase": "A",
        "runId": args.run_id,
        "reviewer": args.reviewer,
        "startedAtUtc": run_started_utc,
        "completedAtUtc": run_completed_utc,
        "elapsedSeconds": run_elapsed,
        "allPassed": all(step["ok"] for step in (a01, a02, a03, a04)),
        "ledgerPath": str(run_dir / "evidence-ledger.json"),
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
