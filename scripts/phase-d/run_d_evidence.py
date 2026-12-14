"""Phase D (D01-D04) live GPU integration verification & evidence collector.

Exercises the real built `forge3d-studio-shell.exe`, real isolated engine lanes
(C07 candidate wheel, C07 candidate without OIDN, pinned control 98040910,
public 1.53.1 limited, falsely compatible candidate, mismatched native binary,
shadowed package, missing optional viewer, absent explicit interpreter, and
system fallback), real GPU rendering, real OpenImageDenoise, and native Rust /
Python / TypeScript suites.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

REPO = Path(__file__).resolve().parents[2]
MAIN_REPO = REPO.parents[1] if REPO.parent.name == ".worktrees" else REPO
MAIN_REPO = Path(os.environ.get("FORGE3D_STUDIO_QUALIFICATION_ROOT", MAIN_REPO)).resolve()

EXPECTED_WHEEL_DIGESTS = {
    "c07-candidate": (
        Path(r"D:\forge3d\cache\phase-c-envs\wheels\c07r2\forge3d-1.53.1-cp310-abi3-win_amd64.whl"),
        "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb",
    ),
    "pinned-control-98040910": (
        MAIN_REPO / ".worktrees" / "review-wheels-98040910" / "forge3d-1.49.0-cp310-abi3-win_amd64.whl",
        "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
    ),
    "public-1.53.1": (
        MAIN_REPO
        / "output"
        / "playwright"
        / "anvil-peak"
        / "rev3"
        / "qualification-20261207T170938732Z"
        / "forge3d-1.53.1"
        / "forge3d-1.53.1-cp310-abi3-win_amd64.whl",
        "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
    ),
}
C07_NATIVE_SHA256 = "a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526"
CANDIDATE_CLEAN_ENV_PY = Path(r"D:\forge3d\cache\phase-c-envs\candidate-c07r2\Scripts\python.exe")
OIDN_VENV_PY = Path(r"D:\forge3d\.venv\Scripts\python.exe")

SEVEN_MANDATORY_CASES = [
    "tests/test_studio_mesh_composite.py::test_serialized_handoff_mesh_reaches_the_still",
    "tests/test_studio_mesh_composite.py::test_off_aim_handoff_mesh_tracks_the_requested_fov",
    "tests/test_studio_mesh_composite.py::test_an_explicit_null_fov_renders_with_the_fallback",
    "tests/test_studio_render_service.py::test_shared_hdr_writer_reproduces_the_canonical_environment_bytes",
    "tests/test_studio_render_service.py::test_hdri_owns_the_sky_and_keeps_the_backdrop_intensity",
    "tests/test_studio_render_service.py::test_the_toon_viz_ibl_off_reaches_pixels",
    "tests/test_studio_render_service.py::test_the_vector_attribute_legend_reaches_the_plate",
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def extract_wheel(wheel_path: Path, dest: Path) -> Path:
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(wheel_path) as zf:
        zf.extractall(dest)
    return dest


def run_logged(
    ledger: list[dict[str, Any]],
    label: str,
    cmd: list[str],
    *,
    requirement: str,
    fixture: str,
    expected: str = "exitCode=0",
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: int = 600,
) -> subprocess.CompletedProcess[str]:
    t0 = time.perf_counter()
    proc = subprocess.run(
        cmd,
        cwd=str(cwd or REPO),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    ledger.append(
        {
            "label": label,
            "requirement": requirement,
            "fixture": fixture,
            "expected": expected,
            "observed": f"exitCode={proc.returncode}",
            "passed": proc.returncode == 0,
            "cmd": cmd,
            "exitCode": proc.returncode,
            "elapsedMs": elapsed_ms,
        }
    )
    return proc


def run_engine_check(
    shell_exe: Path,
    *,
    python_exe: str | None,
    python_path: str | None,
    extra_env: dict[str, str] | None = None,
    extra_args: list[str] | None = None,
    cwd: str | None = None,
) -> dict[str, Any]:
    env = dict(os.environ)
    env["PYTHONNOUSERSITE"] = "1"
    env["FORGE3D_NO_BOOTSTRAP"] = "1"
    env.pop("FORGE3D_VERIFY_WHEEL", None)
    if python_exe is None:
        env.pop("FORGE3D_STUDIO_PYTHON", None)
        env["PATH"] = r"C:\Windows\System32"
    else:
        env["FORGE3D_STUDIO_PYTHON"] = python_exe
    if python_path is None:
        env.pop("PYTHONPATH", None)
    else:
        env["PYTHONPATH"] = python_path
    if extra_env:
        env.update(extra_env)

    # Use a neutral directory outside D:\forge3d so current_dir().ancestors()
    # never accidentally discovers a sibling source checkout.
    neutral_cwd = cwd or str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "Temp")
    if not Path(neutral_cwd).is_dir():
        neutral_cwd = tempfile.gettempdir()

    t0 = time.perf_counter()
    proc = subprocess.run(
        [str(shell_exe), "--engine-check", "--json", *(extra_args or [])],
        cwd=neutral_cwd,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    try:
        parsed = json.loads(proc.stdout)
    except Exception:
        parsed = {"parseError": True, "rawStdout": proc.stdout, "rawStderr": proc.stderr}
    return {
        "exitCode": proc.returncode,
        "elapsedMs": elapsed_ms,
        "report": parsed,
        "stderr": proc.stderr.strip(),
    }


def check_path_without_viewer(shell_exe: Path, interpreter: str, package: Path, dest: Path):
    """Keep the real wheel intact and force its viewer resolver to report absence."""
    missing = dest / "absent-viewer.exe"
    assert not missing.exists()
    result = run_engine_check(
        shell_exe, python_exe=None, python_path=str(package),
        extra_env={
            "PATH": os.pathsep.join([str(Path(interpreter).parent), r"C:\Windows\System32"]),
            "FORGE3D_VIEWER_BINARY": str(missing),
        },
        extra_args=["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS["c07-candidate"][0])],
    )
    report = result["report"]
    engine = report.get("engine") or {}
    found = any(c.get("candidate") in ("PATH python", "PATH python3") and c.get("available")
                for c in report.get("candidatesTried", []))
    passed = (result["exitCode"] == 0 and found and engine.get("available") is True
              and engine.get("viewerBinary") is None
              and engine.get("adapterProfile") == "forge3d.adapter.v1/candidate-mapscene-frame"
              and (report.get("wheelVerification") or {}).get("verified") is True)
    resolved = (engine.get("identity") or {}).get("pythonExecutable")
    passed = passed and bool(resolved) and Path(resolved).is_absolute() and Path(engine["python"]) == Path(resolved)
    result.update(passed=passed, missingViewer=str(missing), shellSha256=sha256_file(shell_exe))
    (dest / "probe-path-without-viewer.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    return {"label": "D01 PATH discovery without optional viewer", "requirement": "D01",
            "fixture": "path-without-viewer", "expected": "verified C07, absent viewer",
            "observed": f"PATH={found}, viewer={engine.get('viewerBinary')}",
            "passed": passed, "elapsedMs": result["elapsedMs"], "exitCode": result["exitCode"]}


def main() -> int:
    shell_exe = REPO / "target" / "debug" / "forge3d-studio-shell.exe"
    if not shell_exe.is_file():
        print(f"ERROR: build {shell_exe} first with `cargo build -p forge3d-studio-shell --locked`")
        return 2

    run_id = "run-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out_root = Path(os.environ.get("FORGE3D_PHASE_D_OUT", REPO / "output" / "phase-d" / run_id)).resolve()
    if out_root.exists() and any(out_root.iterdir()):
        raise ValueError("Phase D requires a fresh evidence directory")
    d01_dir = out_root / "D01"
    d02_dir = out_root / "D02"
    d03_dir = out_root / "D03"
    d04_dir = out_root / "D04"
    for d in (d01_dir, d02_dir, d03_dir, d04_dir):
        d.mkdir(parents=True, exist_ok=True)

    ledger: list[dict[str, Any]] = []
    cargo_env = dict(os.environ)
    cargo_env["CARGO_TARGET_DIR"] = str(REPO / "target")
    oidn_py = str(OIDN_VENV_PY) if OIDN_VENV_PY.is_file() else sys.executable

    lanes_root = Path(tempfile.mkdtemp(prefix="forge3d-phase-d-lanes-"))
    try:
        # 1. Verify wheel digests against C07 and roadmap evidence table
        wheel_verification: dict[str, Any] = {}
        extracted: dict[str, Path] = {}
        for name, (whl_path, expected_sha) in EXPECTED_WHEEL_DIGESTS.items():
            assert whl_path.is_file(), f"Missing wheel {whl_path}"
            actual_sha = sha256_file(whl_path)
            assert actual_sha == expected_sha, f"{name} SHA-256 mismatch: {actual_sha} != {expected_sha}"
            dest = extract_wheel(whl_path, lanes_root / name)
            extracted[name] = dest
            pyd = dest / "forge3d" / "_forge3d.pyd"
            pyd_sha = sha256_file(pyd) if pyd.is_file() else None
            if name == "c07-candidate":
                assert pyd_sha == C07_NATIVE_SHA256, f"C07 _forge3d.pyd mismatch: {pyd_sha}"
            wheel_verification[name] = {
                "wheelPath": str(whl_path),
                "expectedWheelSha256": expected_sha,
                "actualWheelSha256": actual_sha,
                "wheelMatch": actual_sha == expected_sha,
                "nativePydSha256": pyd_sha,
                "c07NativeMatch": pyd_sha == C07_NATIVE_SHA256,
            }
        (d01_dir / "wheel-digests.json").write_text(json.dumps(wheel_verification, indent=2), encoding="utf-8")

        # 2. Construct negative / edge-case D01 lanes
        # 2a. Shadowed unbuilt package
        shadow_dir = lanes_root / "shadowed-package"
        (shadow_dir / "forge3d").mkdir(parents=True)
        (shadow_dir / "forge3d" / "__init__.py").write_text('__version__ = "1.53.1-shadow"\n', encoding="utf-8")

        # 2b. Mismatched native extension (C07 Python + public 1.53.1 _forge3d.pyd)
        mismatch_dir = lanes_root / "mismatched-native"
        shutil.copytree(extracted["c07-candidate"], mismatch_dir)
        shutil.copy2(
            extracted["public-1.53.1"] / "forge3d" / "_forge3d.pyd",
            mismatch_dir / "forge3d" / "_forge3d.pyd",
        )

        # 2c. Falsely compatible candidate: declares __contracts__ on native, but drops camera parameter
        false_compat_dir = lanes_root / "falsely-compatible"
        shutil.copytree(extracted["c07-candidate"], false_compat_dir)
        geom_py = false_compat_dir / "forge3d" / "geometry.py"
        geom_src = geom_py.read_text(encoding="utf-8")
        geom_py.write_text(
            geom_src
            + "\n\ndef instance_mesh_gpu_render(mesh, transforms, width, height):\n"
            + "    raise TypeError('spoofed candidate lacks camera')\n",
            encoding="utf-8",
        )

        # Viewer discovery and runtime denoising are independent optional dependencies.
        ledger.append(check_path_without_viewer(shell_exe, oidn_py, extracted["c07-candidate"], d01_dir))
        matrix_specs = [
            ("c07-candidate-oidn", oidn_py, str(extracted["c07-candidate"]), 0, "forge3d.adapter.v1/candidate-mapscene-frame", ["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS["c07-candidate"][0])]),
            ("c07-candidate-no-wheel", oidn_py, str(extracted["c07-candidate"]), 3, "forge3d.adapter.v1/unrecognized", None),
            ("c07-candidate-mismatched-wheel", oidn_py, str(extracted["c07-candidate"]), 3, "forge3d.adapter.v1/unrecognized", ["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS["pinned-control-98040910"][0])]),
            ("c07-candidate-clean-no-oidn", str(CANDIDATE_CLEAN_ENV_PY), None, 2, "forge3d.adapter.v1/candidate-mapscene-frame", ["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS["c07-candidate"][0])]),
            ("pinned-control-98040910", oidn_py, str(extracted["pinned-control-98040910"]), 0, "forge3d.adapter.v1/pinned-control", ["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS["pinned-control-98040910"][0])]),
            ("public-1.53.1-limited", oidn_py, str(extracted["public-1.53.1"]), 2, "forge3d.adapter.v1/public-1.53-limited", ["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS["public-1.53.1"][0])]),
            ("falsely-compatible", oidn_py, str(false_compat_dir), 3, "forge3d.adapter.v1/unrecognized", None),
            ("mismatched-native", oidn_py, str(mismatch_dir), 3, "forge3d.adapter.v1/unrecognized", None),
            ("shadowed-package", oidn_py, str(shadow_dir), 3, "forge3d.adapter.v1/unrecognized", None),
            ("absent-explicit-interpreter", str(lanes_root / "missing-python.exe"), None, 1, "forge3d.adapter.v1/unrecognized", None),
            ("system-fallback-missing", None, None, 1, "forge3d.adapter.v1/unrecognized", None),
        ]

        adapter_matrix: dict[str, Any] = {"runId": run_id, "lanes": {}}
        for lane_name, lane_py, lane_pp, expected_exit, expected_adapter, extra_args in matrix_specs:
            print(f"[D01] Probing adapter lane: {lane_name} ...", flush=True)
            res = run_engine_check(
                shell_exe,
                python_exe=lane_py,
                python_path=lane_pp,
                extra_args=extra_args,
            )
            (d01_dir / f"probe-{lane_name}.json").write_text(json.dumps(res, indent=2), encoding="utf-8")
            eng = (res.get("report") or {}).get("engine") or {}
            ident = eng.get("identity") or {}
            wv = (res.get("report") or {}).get("wheelVerification")
            verified_caps = sorted(
                k for k, v in (eng.get("capabilities") or {}).items() if v.get("status") == "verified"
            )
            wheel_ok = True
            if lane_name in ("c07-candidate-no-wheel", "c07-candidate-mismatched-wheel"):
                wheel_ok = (
                    isinstance(wv, dict)
                    and wv.get("verified") is False
                    and eng.get("available") is False
                    and len(verified_caps) == 0
                )
            elif extra_args:
                wheel_ok = isinstance(wv, dict) and wv.get("verified") is True and wv.get("nativeMatch") is True
            if lane_name == "c07-candidate-clean-no-oidn":
                wheel_ok &= "denoise.oidn_runtime" not in verified_caps and eng.get("available") is True
            passed = res["exitCode"] == expected_exit and eng.get("adapterProfile") == expected_adapter and wheel_ok
            adapter_matrix["lanes"][lane_name] = {
                "exitCode": res["exitCode"],
                "expectedExitCode": expected_exit,
                "readiness": eng.get("readiness"),
                "available": eng.get("available"),
                "adapterProfile": eng.get("adapterProfile"),
                "expectedAdapterProfile": expected_adapter,
                "adapterVersion": eng.get("adapterVersion"),
                "viewerBinary": eng.get("viewerBinary"),
                "c07NativeMatch": ident.get("c07NativeMatch"),
                "wheelVerification": wv,
                "nativeContracts": ident.get("nativeContracts"),
                "frameResultVersion": ident.get("frameResultVersion"),
                "verifiedCount": len(verified_caps),
                "verifiedCapabilities": verified_caps,
                "fingerprint": ident.get("fingerprint"),
                "detail": eng.get("detail"),
                "passed": passed,
            }
            ledger.append(
                {
                    "label": f"D01 --engine-check ({lane_name})",
                    "requirement": "D01",
                    "fixture": lane_name,
                    "expected": f"exit={expected_exit}, adapter={expected_adapter}",
                    "observed": f"exit={res['exitCode']}, adapter={eng.get('adapterProfile')}, verified={len(verified_caps)}/12",
                    "passed": passed,
                    "exitCode": res["exitCode"],
                    "elapsedMs": res["elapsedMs"],
                }
            )
        (d01_dir / "adapter-matrix.json").write_text(json.dumps(adapter_matrix, indent=2), encoding="utf-8")

        # Materialize actual editor handoffs before testing the engine lanes.
        cargo_env["STUDIO_D_CAPTURES"] = str(d02_dir)
        # Every admission and publication rehashes the native extension and
        # wheel. Optimize the digest loop without disabling debug assertions.
        cargo_test = ["cargo", "test", "--offline", "--locked",
                      "--config", "profile.test.package.sha2.opt-level=3",
                      "--config", "profile.test.package.digest.opt-level=3"]

        def rust_check(label, test_filter, dest, env, *, live=False):
            proc = run_logged(ledger, label, [
                *cargo_test, "-p", "forge3d-studio-shell",
                "--lib", test_filter, "--", "--test-threads=1", "--nocapture",
                *(["--ignored"] if live else []),
            ], requirement=label[:3], fixture=test_filter, env=env, timeout=5400 if live else 600)
            dest.write_text(proc.stdout + "\n" + proc.stderr, encoding="utf-8")
            ledger[-1]["passed"] &= "test result: ok." in proc.stdout and "running 0 tests" not in proc.stdout
            if not ledger[-1]["passed"]:
                print(f"{label} failed, see {dest}", flush=True)

        rust_check("D02 editor project, hierarchy and keyed handoffs", "d02_",
                   d02_dir / "rust-d02-captures.log", cargo_env)
        for required in ("poses.json", "parent-meshes.json"):
            assert (d02_dir / required).is_file(), required

        # 3. Run the 8 mandatory contract cases + Phase D Python suite on BOTH supported full adapters!
        for adapter_lane, lane_py, lane_pp in [
            ("c07-candidate", oidn_py, str(extracted["c07-candidate"])),
            ("pinned-control-98040910", oidn_py, str(extracted["pinned-control-98040910"])),
        ]:
            print(f"[D01/D02/D03] Running 8 mandatory cases + Phase D GPU suite on {adapter_lane} ...", flush=True)
            env = dict(os.environ)
            env["FORGE3D_NO_BOOTSTRAP"] = "1"
            env["PYTHONNOUSERSITE"] = "1"
            env["FORGE3D_TESSELLA_REQUIRED_GPU"] = "1"
            env["PYTHONPATH"] = lane_pp
            env["STUDIO_D_CAPTURES"] = str(d02_dir)
            env["STUDIO_D_CAPTURE_DIR"] = str(out_root / "adapters" / adapter_lane)
            env["FORGE3D_STUDIO_SCRATCH_DIR"] = str(lanes_root / f"scratch-{adapter_lane}")
            xml_focused = d01_dir / f"focused-8-{adapter_lane}.xml"
            proc_7 = run_logged(
                ledger,
                f"D01 8 mandatory contract fixtures ({adapter_lane})",
                [
                    lane_py,
                    "-m",
                    "pytest",
                    "-vv",
                    "-p",
                    "no:cacheprovider",
                    f"--junitxml={xml_focused}",
                    *SEVEN_MANDATORY_CASES,
                    "tests/test_studio_mesh_composite.py::test_node_scoped_mesh_is_reported_not_silently_rendered",
                ],
                requirement="D01",
                fixture=adapter_lane,
                env=env,
            )
            (d01_dir / f"focused-8-{adapter_lane}.log").write_text(
                proc_7.stdout + "\n" + proc_7.stderr, encoding="utf-8"
            )

            xml_d = d02_dir / f"phase-d-gpu-{adapter_lane}.xml"
            proc_d = run_logged(
                ledger,
                f"D02/D03 Phase D Python integration suite ({adapter_lane})",
                [
                    lane_py,
                    "-m",
                    "pytest",
                    "-vv",
                    "-p",
                    "no:cacheprovider",
                    f"--junitxml={xml_d}",
                    "tests/test_phase_d_integration.py",
                ],
                requirement="D02/D03",
                fixture=adapter_lane,
                env=env,
            )
            (d02_dir / f"phase-d-gpu-{adapter_lane}.log").write_text(
                proc_d.stdout + "\n" + proc_d.stderr, encoding="utf-8"
            )

            for step, xml, minimum in [(ledger[-2], xml_focused, 8), (ledger[-1], xml_d, 9)]:
                suites = list(ET.parse(xml).iter("testsuite"))
                step["tests"] = sum(int(t.get("tests")) for t in suites)
                step["skipped"] = sum(int(t.get("skipped", 0)) for t in suites)
                step["passed"] &= step["tests"] >= minimum and not step["skipped"]

        # 4. Live D03 real-OIDN denoise-alone + plate+denoise + plate-without-vectors + vector-without-plate capture on C07 candidate!
        print("[D03] Running live C07 real-OIDN + plate + vector evidence matrix ...", flush=True)
        d03_script = f"""
import json, os, sys
from pathlib import Path
from PIL import Image
import numpy as np
sys.path.insert(0, r"{REPO / 'src-tauri' / 'src'}")
import studio_render as sr

out_dir = Path(r"{d03_dir / 'live-exports'}")
out_dir.mkdir(parents=True, exist_ok=True)
r = sr.StudioRenderer(r"{REPO / 'assets' / 'tif' / 'Bryce_Canyon_1024.tif'}", z_scale=1.0)
cam = {{"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 6000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}}
sun = {{"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}}
report = {{"adapter": r._engine_adapter().identity_summary(), "cases": {{}}}}
try:
    # Denoise alone
    d_dir = out_dir / "denoise_alone"
    d_dir.mkdir(exist_ok=True)
    rep = r.render({{
        "width": 128, "height": 96, "camera": cam, "sun": sun, "exposure": 1.35,
        "quality": {{"mode": "final", "shadows": False, "aov": {{"albedo": False, "normal": False, "depth": False}}, "denoise": True}},
        "output": str(d_dir / "still.png"),
    }})
    report["cases"]["denoise_alone"] = {{
        "files": sorted(p.name for p in d_dir.iterdir()),
        "oidnTrace": rep.get("oidnTrace"),
        "frameMetadata": rep.get("frameMetadata"),
        "planeMetadata": rep.get("planeMetadata"),
    }}
    # Plate + denoise
    pd_dir = out_dir / "plate_plus_denoise"
    pd_dir.mkdir(exist_ok=True)
    rep = r.render({{
        "width": 128, "height": 96, "camera": cam, "sun": sun, "exposure": 1.35,
        "quality": {{"mode": "final", "shadows": False, "aov": {{"albedo": False, "normal": False, "depth": False}}, "denoise": True}},
        "cartography": [{{"id": "p1", "type": "plate", "visible": True, "name": "Plate", "title": "Denoised Plate"}}],
        "output": str(pd_dir / "still.png"),
    }})
    report["cases"]["plate_plus_denoise"] = {{
        "files": sorted(p.name for p in pd_dir.iterdir()),
        "plate": rep.get("plate"),
        "plateSkippedFor": rep.get("plateSkippedFor"),
        "oidnTrace": rep.get("oidnTrace"),
        "planeMetadata": rep.get("planeMetadata"),
    }}
    # Plate without vectors
    pv_dir = out_dir / "plate_without_vectors"
    pv_dir.mkdir(exist_ok=True)
    rep = r.render({{
        "width": 128, "height": 96, "camera": cam, "sun": sun, "exposure": 1.35,
        "quality": {{"mode": "final", "shadows": False, "aov": {{"albedo": False, "normal": False, "depth": False}}, "denoise": False}},
        "cartography": [{{"id": "p1", "type": "plate", "visible": True, "name": "Plate", "title": "Terrain Only"}}],
        "output": str(pv_dir / "still.png"),
    }})
    report["cases"]["plate_without_vectors"] = {{
        "files": sorted(p.name for p in pv_dir.iterdir()),
        "plate": rep.get("plate"),
        "plateSkippedFor": rep.get("plateSkippedFor"),
    }}
    # Hidden plate (must NOT emit _plate.png)
    hp_dir = out_dir / "hidden_plate"
    hp_dir.mkdir(exist_ok=True)
    rep = r.render({{
        "width": 128, "height": 96, "camera": cam, "sun": sun, "exposure": 1.35,
        "quality": {{"mode": "final", "shadows": False, "aov": {{"albedo": False, "normal": False, "depth": False}}, "denoise": False}},
        "cartography": [{{"id": "p1", "type": "plate", "visible": False, "name": "Plate", "title": "Hidden"}}],
        "output": str(hp_dir / "still.png"),
    }})
    report["cases"]["hidden_plate"] = {{
        "files": sorted(p.name for p in hp_dir.iterdir()),
        "plate": rep.get("plate"),
        "plateSkippedFor": rep.get("plateSkippedFor"),
    }}
finally:
    r.close()

# Vector without plate (Luxembourg)
lux = sr.StudioRenderer(r"{REPO / 'assets' / 'tif' / 'luxembourg_dem.tif'}", z_scale=1.0)
try:
    v_dir = out_dir / "vector_without_plate"
    v_dir.mkdir(exist_ok=True)
    rep = lux.render({{
        "width": 256, "height": 256,
        "camera": {{"phiDeg": 270.0, "thetaDeg": 42.0, "radius": 30000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}},
        "sun": {{"azimuthDeg": 270.0, "elevationDeg": 32.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}},
        "exposure": 1.35,
        "quality": {{"mode": "final", "shadows": False}},
        "cartography": [
            {{"id": "r1", "name": "Relief", "visible": True, "type": "relief"}},
            {{"id": "v1", "name": "Rail", "visible": True, "type": "vector", "path": r"{REPO / 'assets' / 'gpkg' / 'luxembourg_rail.gpkg'}", "colour": [0.9, 0.29, 0.1, 1.0], "widthPx": 2.0, "legendField": "usage"}},
        ],
        "output": str(v_dir / "still.png"),
    }})
    report["cases"]["vector_without_plate"] = {{
        "files": sorted(p.name for p in v_dir.iterdir()),
        "plate": rep.get("plate"),
        "frameMetadata": rep.get("frameMetadata"),
    }}
finally:
    lux.close()
print(json.dumps(report))
"""
        env_c07 = dict(os.environ)
        env_c07["FORGE3D_NO_BOOTSTRAP"] = "1"
        env_c07["PYTHONNOUSERSITE"] = "1"
        env_c07["PYTHONPATH"] = str(extracted["c07-candidate"])
        proc_d03 = run_logged(
            ledger,
            "D03 live C07 real-OIDN, plate+denoise, plate-only, vector-only matrix",
            [oidn_py, "-c", d03_script],
            requirement="D03",
            fixture="c07-candidate+real-oidn",
            env=env_c07,
        )
        (d03_dir / "live-oidn-plate-matrix.json").write_text(proc_d03.stdout, encoding="utf-8")
        (d03_dir / "oidn-stderr.log").write_text(proc_d03.stderr, encoding="utf-8")
        if proc_d03.returncode == 0:
            cases = json.loads(proc_d03.stdout)["cases"]
            for name, case in cases.items():
                plate = name in ("plate_plus_denoise", "plate_without_vectors")
                expected = ["still.png", "still_depth.png", "still_plate.png"] if plate else ["still.png"]
                assert case["files"] == expected, (name, case)
                assert bool(case.get("plate")) == plate and not case.get("plateSkippedFor")
                if name in ("denoise_alone", "plate_plus_denoise"):
                    assert case["oidnTrace"]["applied"]
                    assert case["oidnTrace"]["inputColorSpace"] == "linear_srgb_eotf"


        # 5. Live D01 real-engine upgrade/rollback sequence (pinned control -> C07 -> public 1.53.1 -> pinned control)
        print("[D01] Running real-engine upgrade/rollback verification ...", flush=True)
        upgrade_project = d01_dir / "upgrade-rollback-project.f3d"
        project_sha_before = None
        live_env = dict(cargo_env, FORGE3D_STUDIO_PYTHON=oidn_py, FORGE3D_NO_BOOTSTRAP="1",
                        PYTHONNOUSERSITE="1", STUDIO_D_RUN=str(out_root))
        for executable in {oidn_py, str(CANDIDATE_CLEAN_ENV_PY)}:
            lock = subprocess.run([executable, "-c",
                "import importlib.metadata as m,json,sys; print(json.dumps(dict(executable=sys.executable,prefix=sys.prefix,packages=sorted((d.name,d.version) for d in m.distributions())),indent=2))"],
                capture_output=True, check=True, text=True)
            (d01_dir / ("runtime-oidn.json" if executable == oidn_py else "runtime-clean.json")).write_text(lock.stdout, encoding="utf-8")
        upgrade_steps: list[dict[str, Any]] = []
        for step_name, wheel_key, expected_exit, expected_profile in [
            ("1-pinned-control-baseline", "pinned-control-98040910", 0, "forge3d.adapter.v1/pinned-control"),
            ("2-upgrade-c07-candidate", "c07-candidate", 0, "forge3d.adapter.v1/candidate-mapscene-frame"),
            ("3-downgrade-public-1531", "public-1.53.1", 2, "forge3d.adapter.v1/public-1.53-limited"),
            ("4-rollback-pinned-control", "pinned-control-98040910", 0, "forge3d.adapter.v1/pinned-control"),
        ]:
            probe = run_engine_check(
                shell_exe,
                python_exe=oidn_py,
                python_path=str(extracted[wheel_key]),
                extra_args=["--verify-wheel", str(EXPECTED_WHEEL_DIGESTS[wheel_key][0])],
            )
            eng = (probe.get("report") or {}).get("engine") or {}
            wv = (probe.get("report") or {}).get("wheelVerification") or {}
            profile = d01_dir / step_name
            profile.mkdir()
            stage_env = dict(live_env, PYTHONPATH=str(extracted[wheel_key]),
                FORGE3D_VERIFY_WHEEL=str(EXPECTED_WHEEL_DIGESTS[wheel_key][0]),
                STUDIO_D_PROFILE=str(profile), STUDIO_D_EXPECTED_PROFILE=expected_profile,
                FORGE3D_STUDIO_SCRATCH_DIR=str(profile / "scratch"))
            rust_check("D01 fresh profile " + step_name, "live_profile_roundtrip",
                       profile / "session.log", stage_env, live=True)
            project_sha_now = sha256_file(upgrade_project) if upgrade_project.exists() else None
            if project_sha_before is None:
                project_sha_before = project_sha_now
            step_ok = (
                probe["exitCode"] == expected_exit
                and eng.get("adapterProfile") == expected_profile
                and wv.get("verified") is True
                and project_sha_now is not None and project_sha_now == project_sha_before
                and ledger[-1]["passed"]
            )
            upgrade_steps.append(
                {
                    "step": step_name,
                    "exitCode": probe["exitCode"],
                    "adapterProfile": eng.get("adapterProfile"),
                    "fingerprint": (eng.get("identity") or {}).get("fingerprint"),
                    "wheelVerified": wv.get("verified"),
                    "before": project_sha_before, "after": project_sha_now,
                    "projectSha256Match": project_sha_now == project_sha_before,
                    "passed": step_ok,
                }
            )
        upgrade_all_ok = all(s["passed"] for s in upgrade_steps) and (
            upgrade_steps[0]["fingerprint"] != upgrade_steps[1]["fingerprint"]
            and upgrade_steps[1]["fingerprint"] != upgrade_steps[2]["fingerprint"]
            and upgrade_steps[0]["fingerprint"] == upgrade_steps[3]["fingerprint"]
        )
        (d01_dir / "live-upgrade-rollback.json").write_text(
            json.dumps({"passed": upgrade_all_ok, "steps": upgrade_steps}, indent=2),
            encoding="utf-8",
        )
        ledger.append(
            {
                "label": "D01 live upgrade/rollback (control -> C07 -> limited -> control)",
                "requirement": "D01",
                "fixture": "real-wheels+shell-probe",
                "expected": "all 4 transitions match bound wheels & preserve project bytes",
                "observed": f"passed={upgrade_all_ok}",
                "passed": upgrade_all_ok,
                "exitCode": 0 if upgrade_all_ok else 1,
                "elapsedMs": 0.0,
            }
        )

        # 6. Live D04 real studio_render.py persistent child reuse, hibernate, crash & scratch cleanup!
        print("[D04] Running real studio_render.py live lifecycle & crash recovery probe ...", flush=True)
        d04_live_script = f"""
import json, os, subprocess, sys, tempfile, time
from pathlib import Path

script_path = Path(r"{REPO / 'src-tauri' / 'src' / 'studio_render.py'}")
dem_path = str(Path(r"{REPO / 'assets' / 'tif' / 'Bryce_Canyon_1024.tif'}"))
out_dir = Path(r"{d04_dir / 'live-service'}")
scratch_root = out_dir / "scratch"
out_dir.mkdir(parents=True, exist_ok=True)
scratch_root.mkdir(parents=True, exist_ok=True)

env = dict(os.environ)
env["FORGE3D_STUDIO_SCRATCH_DIR"] = str(scratch_root)
env["FORGE3D_NO_BOOTSTRAP"] = "1"
env["PYTHONNOUSERSITE"] = "1"
env["PYTHONPATH"] = r"{extracted['c07-candidate']}" + os.pathsep + r"{REPO / 'src-tauri' / 'src'}"

def start_service():
    p = subprocess.Popen(
        [sys.executable, "-u", str(script_path)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, env=env,
    )
    p.stdin.write(json.dumps({{"dem": dem_path, "zScale": 1.0, "lowRam": False}}) + "\\n")
    p.stdin.flush()
    while True:
        line = p.stdout.readline()
        if not line:
            raise RuntimeError("studio_render.py exited before ready: " + p.stderr.read())
        msg = json.loads(line)
        if msg.get("event") == "ready":
            return p, msg

def rpc(p, req):
    p.stdin.write(json.dumps(req) + "\\n")
    p.stdin.flush()
    while True:
        line = p.stdout.readline()
        if not line:
            raise RuntimeError("studio_render.py closed unexpectedly")
        msg = json.loads(line)
        if msg.get("id") == req["id"]:
            return msg

cam = {{"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 6000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}}
sun = {{"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}}

# Session 1: preview + still + keyed sequence reuse exact same real studio_render.py PID
p1, ready1 = start_service()
pid1 = p1.pid
r_prev = rpc(p1, {{"id": 1, "width": 96, "height": 64, "camera": cam, "sun": sun, "exposure": 1.35, "quality": {{"mode": "preview", "shadows": False}}}})
assert r_prev.get("ok") is True and len(r_prev.get("png", "")) > 100
still_out = out_dir / "still.png"
r_still = rpc(p1, {{"id": 2, "width": 96, "height": 64, "camera": cam, "sun": sun, "exposure": 1.35, "quality": {{"mode": "final", "shadows": False}}, "output": str(still_out)}})
assert r_still.get("ok") is True and still_out.is_file()
seq_out = out_dir / "frame_0000.png"
r_seq = rpc(p1, {{"id": 3, "width": 96, "height": 64, "camera": cam, "sun": sun, "exposure": 1.35, "quality": {{"mode": "final", "shadows": False}}, "output": str(seq_out)}})
assert r_seq.get("ok") is True and seq_out.is_file()
assert p1.poll() is None and p1.pid == pid1

# Graceful hibernate (`close`): cleans its own scratch dir
p1.stdin.write(json.dumps({{"id": 0, "cmd": "close"}}) + "\\n")
p1.stdin.flush()
p1.wait(timeout=15)
scratch_after_close = [d.name for d in scratch_root.iterdir()]

# Session 2: abrupt kill() simulates crash leaving owned scratch dir; Session 3 reclaims it and renders!
p2, _ = start_service()
pid2 = p2.pid
assert pid2 != pid1
# Verify session scratch dir exists while alive, then hard-kill
alive_scratch = [d.name for d in scratch_root.iterdir() if d.is_dir()]
p2.kill()
p2.wait(timeout=10)
time.sleep(0.1)
scratch_after_crash = [d.name for d in scratch_root.iterdir() if d.is_dir()]
assert len(scratch_after_crash) == 1, f"expected 1 abandoned scratch dir after kill, got {{scratch_after_crash}}"

p3, _ = start_service()
pid3 = p3.pid
recovered_out = out_dir / "recovered.png"
r_rec = rpc(p3, {{"id": 4, "width": 96, "height": 64, "camera": cam, "sun": sun, "exposure": 1.35, "quality": {{"mode": "final", "shadows": False}}, "output": str(recovered_out)}})
assert r_rec.get("ok") is True and recovered_out.is_file()
# Dead session-2 scratch dir must have been reclaimed on session-3 startup!
scratch_during_p3 = [d.name for d in scratch_root.iterdir() if d.is_dir()]
for dead_name in scratch_after_crash:
    assert dead_name not in scratch_during_p3, f"abandoned scratch {{dead_name}} was not reclaimed: {{scratch_during_p3}}"

p3.stdin.write(json.dumps({{"id": 0, "cmd": "close"}}) + "\\n")
p3.stdin.flush()
p3.wait(timeout=15)
scratch_final = [d.name for d in scratch_root.iterdir()]
print(json.dumps({{
    "ok": True,
    "pid1": pid1, "pid2": pid2, "pid3": pid3,
    "reusedSingleChildForPreviewStillSequence": True,
    "scratchAfterClose": scratch_after_close,
    "scratchAfterCrash": scratch_after_crash,
    "scratchDuringRecovery": scratch_during_p3,
    "scratchFinal": scratch_final,
}}))
"""
        proc_d04_live = run_logged(
            ledger,
            "D04 real studio_render.py live reuse, hibernate, crash & scratch cleanup",
            [oidn_py, "-c", d04_live_script],
            requirement="D04",
            fixture="real-studio-render+c07",
            env=env_c07,
        )
        (d04_dir / "live-service-lifecycle.json").write_text(proc_d04_live.stdout, encoding="utf-8")

        matrix_env = dict(live_env, PYTHONPATH=str(extracted["c07-candidate"]),
            FORGE3D_VERIFY_WHEEL=str(EXPECTED_WHEEL_DIGESTS["c07-candidate"][0]),
            FORGE3D_STUDIO_SCRATCH_DIR=str(d04_dir / "matrix-scratch"))
        rust_check("D04 integrated boundary matrix", "live_boundary_matrix",
                   d04_dir / "matrix.log", matrix_env, live=True)
        groups = sorted(d04_dir.glob("boundaries-*.json"))
        events = [event for group in groups for event in json.loads(group.read_text(encoding="utf-8"))]
        ledger[-1]["passed"] &= len(groups) == 9 and len({event["case"] for event in events}) == 63
        (d04_dir / "boundaries.json").write_text(json.dumps(events, indent=2), encoding="utf-8")
        for name, cmd in [("queue", ["node", "--experimental-strip-types", "src/state/renderQueue.test.ts"]),
                          ("core", ["cargo", "test", "--offline", "--locked", "-p", "studio-core", "--lib", "d02_"])]:
            check = run_logged(ledger, "Phase D " + name, cmd, requirement="D04" if name == "queue" else "D02",
                               fixture=name, env=cargo_env)
            (out_root / (name + ".log")).write_text(check.stdout + check.stderr, encoding="utf-8")

        # 7. Run Rust Phase D native test suites (D01, D02, D03, D04)
        print("[D01/D02/D03/D04] Running Rust Phase D suites ...", flush=True)
        for req_tag, filter_str, dest_file in [
            ("D01", "d01_", d01_dir / "rust-d01-tests.txt"),
            ("D02", "d02_", d02_dir / "rust-d02-tests.txt"),
            ("D03", "d03_", d03_dir / "rust-d03-tests.txt"),
            ("D04", "d04_", d04_dir / "rust-d04-tests.txt"),
        ]:
            proc_rs = run_logged(
                ledger,
                f"{req_tag} Rust native tests ({filter_str})",
                [
                    *cargo_test,
                    "-p",
                    "forge3d-studio-shell",
                    "--lib",
                    filter_str,
                    "--",
                    "--test-threads=1",
                    "--nocapture",
                ],
                requirement=req_tag,
                fixture=filter_str,
                env=cargo_env,
            )
            dest_file.write_text(proc_rs.stdout + "\n" + proc_rs.stderr, encoding="utf-8")

        # Write execution ledger with artifact hashes
        artifacts: list[dict[str, Any]] = []
        for p in sorted(out_root.rglob("*")):
            if p.is_file() and p.name != "execution-ledger.json":
                artifacts.append(
                    {
                        "path": p.relative_to(out_root).as_posix(),
                        "bytes": p.stat().st_size,
                        "sha256": sha256_file(p),
                    }
                )
        git_head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(REPO), text=True).strip()
        summary = {
            "runId": run_id,
            "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
            "gitHead": git_head,
            "shellExe": str(shell_exe),
            "shellExeSha256": sha256_file(shell_exe),
            "allPassed": all(step["passed"] for step in ledger),
            "steps": ledger,
            "sources": {str(p.relative_to(REPO)): sha256_file(p) for p in [
                Path(__file__).resolve(), REPO / "tests/test_phase_d_integration.py",
                REPO / "tests/test_studio_mesh_composite.py", REPO / "scripts/phase-d/barrier_service.py",
                REPO / "src-tauri/src/commands/phase_d.rs", REPO / "src-tauri/src/commands.rs",
                REPO / "src-tauri/src/forge3d.rs", REPO / "src-tauri/src/render.rs",
                REPO / "src-tauri/src/studio_render.py", REPO / "src/state/renderQueue.ts",
                REPO / "src/state/session.tsx", REPO / "crates/studio-core/src/workspace.rs"]},
            "artifacts": artifacts,
        }
        (out_root / "execution-ledger.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        print(f"Evidence written to {out_root}")
        print(f"All passed: {summary['allPassed']} ({sum(1 for s in ledger if s['passed'])}/{len(ledger)})")
        return 0 if summary["allPassed"] else 1
    finally:
        shutil.rmtree(lanes_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
