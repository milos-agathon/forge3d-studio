"""Phase B (B01-B05) live verification & real execution evidence collector.

Runs against the built `forge3d-studio-shell.exe` binary, built `dist/` UI
bundle, real isolated wheel environments (pinned control 98040910,
pinned-control with OIDN smoke overlay, public 1.49.0, public 1.53.1,
missing OIDN, global shadow, absent engine), and native Rust / Python / TS test
suites to retain REAL recorded execution artifacts (never predefined checklists):

- B01: capabilities-<lane>.json, matrix-summary.json, headless Chrome UI captures + DOM assertions
- B02: admission-matrix.json (live Rust/TS test output + public-1.53.1 basic terrain still + dir diff)
- B03: mesh-report-fixtures.json (live _composite_meshes outputs, StructuredRenderError reply, zero-file proof, Rust/Python test output)
- B04: gpu-20-cycle-inventories.json (ALL THREE real engines: pinned-control-98040910, public-1.49.0, public-1.53.1, with depth/denoise/plate/combined), cancellation-log.json (real concurrent same-basename render byte-compared to control), restart-reclamation.json (mid-write kill + active lease + NTFS junction + reclamation)
- B05: publication-receipts.json (real Rust b05_ test output + Pillow cross-check of valid vs 45-byte IDAT-less PNG)
- execution-ledger.json: commit SHA, binary SHA-256, commands, exit codes, durations, artifact hashes
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
MAIN_REPO = REPO.parents[1] if REPO.parent.name == ".worktrees" else REPO
MAIN_REPO = Path(os.environ.get("FORGE3D_STUDIO_QUALIFICATION_ROOT", MAIN_REPO)).resolve()

WHEELS = {
    "pinned-control-98040910": MAIN_REPO
    / ".worktrees"
    / "review-wheels-98040910"
    / "forge3d-1.49.0-cp310-abi3-win_amd64.whl",
    "public-1.49.0": MAIN_REPO
    / "output"
    / "playwright"
    / "anvil-peak"
    / "rev3"
    / "qualification-20261207T170938732Z"
    / "engine-audit"
    / "public-1490.whl",
    "public-1.53.1": MAIN_REPO
    / "output"
    / "playwright"
    / "anvil-peak"
    / "rev3"
    / "qualification-20261207T170938732Z"
    / "forge3d-1.53.1"
    / "forge3d-1.53.1-cp310-abi3-win_amd64.whl",
}


EXPECTED_SHA256 = {
    "pinned-control-98040910": "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
    "public-1.49.0": "ed004b31f601683edb39240e7f91976fb66aa1676a9ca5bc30a148575a42edfc",
    "public-1.53.1": "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
}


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
    requirement: str = "",
    fixture: str = "",
    expected: str = "exitCode=0",
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    timeout: int = 240,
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
            "requirement": requirement or label.split(" ", 1)[0],
            "fixture": fixture or "repo-workspace",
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
) -> dict[str, Any]:
    env = dict(os.environ)
    env["PYTHONNOUSERSITE"] = "1"
    if python_exe is None:
        env.pop("FORGE3D_STUDIO_PYTHON", None)
        env["PATH"] = r"C:\Windows\System32"
    else:
        env["FORGE3D_STUDIO_PYTHON"] = python_exe
    if python_path is None:
        env.pop("PYTHONPATH", None)
    else:
        env["PYTHONPATH"] = python_path

    neutral_cwd = Path(tempfile.gettempdir())
    t0 = time.perf_counter()
    proc = subprocess.run(
        [str(shell_exe), "--engine-check", "--json"],
        cwd=str(neutral_cwd),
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


def main() -> int:
    shell_exe = REPO / "target" / "debug" / "forge3d-studio-shell.exe"
    if not shell_exe.is_file():
        print(f"ERROR: build {shell_exe} first with `cargo build -p forge3d-studio-shell --locked`")
        return 2

    run_id = "run-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out_root = Path(os.environ.get("FORGE3D_PHASE_B_OUT", REPO / "output" / "phase-b" / run_id)).resolve()
    if out_root.exists() and any(out_root.iterdir()):
        raise ValueError("Choose a fresh Phase B evidence directory")
    b01_dir = out_root / "B01"
    b02_dir = out_root / "B02"
    b03_dir = out_root / "B03"
    b04_dir = out_root / "B04"
    b05_dir = out_root / "B05"
    for d in (b01_dir, b02_dir, b03_dir, b04_dir, b05_dir):
        d.mkdir(parents=True, exist_ok=True)

    ledger_steps: list[dict[str, Any]] = []
    py = sys.executable
    oidn_py_candidate = MAIN_REPO.parent / "forge3d" / ".venv" / "Scripts" / "python.exe"
    oidn_py = str(oidn_py_candidate) if oidn_py_candidate.is_file() else py
    cargo_env = dict(os.environ)
    cargo_env["CARGO_TARGET_DIR"] = str(REPO / "target")
    py_clean_env = dict(os.environ)
    py_clean_env["PYTHONNOUSERSITE"] = "1"

    lanes_root = Path(tempfile.mkdtemp(prefix="forge3d-phase-b-lanes-"))
    try:
        # Prepare wheel extraction directories
        lane_roots: dict[str, Path] = {}
        for name, whl in WHEELS.items():
            if not whl.is_file() or sha256_file(whl) != EXPECTED_SHA256[name]:
                raise ValueError(f"Missing or mismatched Phase B control wheel for {name}")
            lane_roots[name] = extract_wheel(whl, lanes_root / name)

        # Global shadow lane: broken/unbuilt forge3d package shadowing site-packages without native extension
        shadow_dir = lanes_root / "global-shadow"
        (shadow_dir / "forge3d").mkdir(parents=True, exist_ok=True)
        (shadow_dir / "forge3d" / "__init__.py").write_text(
            '__version__ = "0.0.0-shadow"\n',
            encoding="utf-8",
        )

        # Missing OIDN lane: use the real extracted pinned-control wheel under an
        # interpreter without `oidn` installed (or explicit disable if current py has oidn).
        missing_oidn_lane = lanes_root / "missing-oidn"
        if "pinned-control-98040910" in lane_roots:
            shutil.copytree(lane_roots["pinned-control-98040910"], missing_oidn_lane)
            (missing_oidn_lane / "forge3d" / "denoise_oidn.py").write_text(
                "def oidn_available():\n    return False\n"
                "def oidn_denoise(*a, **kw):\n    raise RuntimeError('OIDN intentionally absent')\n",
                encoding="utf-8",
            )

        # =====================================================================
        # B01: Engine Readiness Matrix + Headless Chrome UI Captures
        # =====================================================================
        matrix_specs: list[tuple[str, str | None, str | None, str]] = [
            ("absent-engine", str(lanes_root / "no-such-python.exe"), None, "missing_interpreter"),
            ("global-shadow", py, str(shadow_dir), "unbuilt_shadow_package"),
        ]
        if "pinned-control-98040910" in lane_roots:
            matrix_specs.append(
                (
                    "pinned-control-98040910",
                    oidn_py,
                    str(lane_roots["pinned-control-98040910"]),
                    "extracted_wheel_with_real_oidn_venv" if oidn_py != py else "extracted_wheel",
                )
            )
        for name in ("public-1.49.0", "public-1.53.1"):
            if name in lane_roots:
                matrix_specs.append((name, oidn_py, str(lane_roots[name]), "extracted_wheel"))
        if missing_oidn_lane.is_dir():
            matrix_specs.append(("missing-oidn", py, str(missing_oidn_lane), "extracted_wheel_no_oidn"))

        b01_summary: dict[str, Any] = {
            "runId": run_id,
            "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
            "shellExe": str(shell_exe),
            "shellExeSha256": sha256_file(shell_exe),
            "lanes": {},
        }
        for lane_name, lane_py, lane_pp, lane_source in matrix_specs:
            print(f"[B01] Probing lane: {lane_name} ...", flush=True)
            res = run_engine_check(shell_exe, python_exe=lane_py, python_path=lane_pp)
            (b01_dir / f"capabilities-{lane_name}.json").write_text(
                json.dumps(res, indent=2), encoding="utf-8"
            )
            eng = (res.get("report") or {}).get("engine") or {}
            b01_summary["lanes"][lane_name] = {
                "source": lane_source,
                "exitCode": res["exitCode"],
                "elapsedMs": res["elapsedMs"],
                "readiness": eng.get("readiness"),
                "available": eng.get("available"),
                "packageVersion": eng.get("packageVersion"),
                "adapter": eng.get("adapter"),
                "backend": eng.get("backend"),
                "nativeExtensionSha256": (eng.get("identity") or {}).get("nativeExtensionSha256"),
                "fingerprint": (eng.get("identity") or {}).get("fingerprint"),
                "verifiedCapabilities": sorted(
                    k for k, v in (eng.get("capabilities") or {}).items() if v.get("status") == "verified"
                ),
                "unsupportedCapabilities": sorted(
                    k for k, v in (eng.get("capabilities") or {}).items() if v.get("status") == "unsupported"
                ),
                "detail": eng.get("detail"),
            }
            expected_exit = {
                "absent-engine": 1,
                "global-shadow": 3,
                "pinned-control-98040910": 0,
                "public-1.49.0": 2,
                "public-1.53.1": 2,
                "missing-oidn": 2,
            }.get(lane_name, 0)
            ledger_steps.append(
                {
                    "label": f"B01 --engine-check ({lane_name})",
                    "requirement": "B01",
                    "fixture": lane_name,
                    "expected": f"exitCode={expected_exit}",
                    "observed": f"exitCode={res['exitCode']}, readiness={eng.get('readiness')}, verified={len(b01_summary['lanes'][lane_name]['verifiedCapabilities'])}/12",
                    "passed": res["exitCode"] == expected_exit,
                    "exitCode": res["exitCode"],
                    "readiness": eng.get("readiness"),
                    "elapsedMs": res["elapsedMs"],
                }
            )
            print(
                f"      exit={res['exitCode']} readiness={eng.get('readiness')} "
                f"verified={len(b01_summary['lanes'][lane_name]['verifiedCapabilities'])}/12",
                flush=True,
            )

        b01_summary["lanes"]["proposed-wheel"] = {
            "status": "qualified_separately",
            "note": "The Phase B compatibility controls do not establish C07 acceptance. See the Phase D and E results for this candidate.",
        }

        # Real UI state captures via headless Chrome CDP
        ui_dir = b01_dir / "ui-captures"
        print("[B01/B02/B03] Capturing headless Chrome UI state screenshots ...", flush=True)
        ui_proc = run_logged(
            ledger_steps,
            "UI state captures (B01 4 tiers + B02 rejected job + B03 preview warning)",
            ["node", str(REPO / "scripts" / "phase-b" / "capture_ui_states.mjs"), str(ui_dir)],
            timeout=120,
        )
        ui_ok = ui_proc.returncode == 0 and (ui_dir / "dom-assertions.json").is_file()
        ledger_steps[-1]["passed"] = ui_ok
        b01_summary["uiCaptures"] = {
            "ok": ui_ok,
            "exitCode": ui_proc.returncode,
            "assertionsFile": str(ui_dir / "dom-assertions.json") if ui_ok else None,
            "stderr": ui_proc.stderr[-500:] if ui_proc.stderr else "",
        }
        print(f"      uiCaptures ok={ui_ok} exit={ui_proc.returncode}", flush=True)

        (b01_dir / "matrix-summary.json").write_text(
            json.dumps(b01_summary, indent=2), encoding="utf-8"
        )

        # =====================================================================
        # B02: Native Admission Tests + Rejection Receipts + Queue Trace + Public 1.53.1 Still & Dir Diff
        # =====================================================================
        print("[B02] Running native Rust B02 admission tests & TS queue trace ...", flush=True)
        b02_receipts_path = b02_dir / "rejection-receipts.json"
        b02_cargo_env = dict(cargo_env)
        b02_cargo_env["FORGE3D_B02_EVIDENCE_OUT"] = str(b02_receipts_path)
        b02_rust = run_logged(
            ledger_steps,
            "B02 Rust native admission, engine switch, and crafted-IPC tests",
            [
                "cargo",
                "test",
                "-p",
                "forge3d-studio-shell",
                "--offline",
                "--locked",
                "--lib",
                "b02_",
                "--",
                "--test-threads=1",
                "--nocapture",
            ],
            requirement="B02",
            fixture="native-session-and-forge3d-state",
            env=b02_cargo_env,
        )
        (b02_dir / "native-negative-tests.txt").write_text(
            b02_rust.stdout + "\n" + b02_rust.stderr, encoding="utf-8"
        )
        b02_queue_trace_path = b02_dir / "queue-traces.json"
        b02_ts_env = dict(os.environ)
        b02_ts_env["FORGE3D_B02_QUEUE_TRACE_OUT"] = str(b02_queue_trace_path)
        b02_ts = run_logged(
            ledger_steps,
            "B02/B03/B05 TypeScript renderQueue & command history reconciliation tests",
            ["node", "--experimental-strip-types", "src/state/renderQueue.test.ts"],
            requirement="B02/B03/B05",
            fixture="src/state/renderQueue.test.ts",
            env=b02_ts_env,
        )
        if b02_queue_trace_path.is_file():
            q_data = json.loads(b02_queue_trace_path.read_text(encoding="utf-8"))
            if "b03CommandHistoryReconciled" in q_data:
                (b03_dir / "command-history-trace.json").write_text(
                    json.dumps(q_data["b03CommandHistoryReconciled"], indent=2),
                    encoding="utf-8",
                )

        dem = REPO / "assets" / "tif" / "Bryce_Canyon_1024.tif"
        if not dem.is_file() or dem.stat().st_size < 1024:
            raise ValueError("Phase B requires the real Bryce DEM")
        public_1531_still: dict[str, Any] | None = None
        if dem.is_file() and "public-1.53.1" in lane_roots:
            print("[B02] Verifying qualified basic terrain still on public-1.53.1 ...", flush=True)
            b02_out = lanes_root / "b02-public-1531-still"
            b02_out.mkdir(parents=True, exist_ok=True)
            b02_scratch = lanes_root / "b02-scratch"
            b02_scratch.mkdir(parents=True, exist_ok=True)
            (b02_out / "preexisting.txt").write_text("keep", encoding="utf-8")
            before_out = sorted(p.name for p in b02_out.iterdir())
            still_png = b02_out / "basic_terrain.png"
            b02_script = f"""
import hashlib, importlib.util, json, os, sys
from pathlib import Path
from PIL import Image
sys.path.insert(0, r"{REPO / 'src-tauri' / 'src'}")
os.environ["FORGE3D_STUDIO_SCRATCH_DIR"] = r"{b02_scratch}"
spec = importlib.util.spec_from_file_location("sr", r"{REPO / 'src-tauri' / 'src' / 'studio_render.py'}")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
renderer = mod.StudioRenderer(r"{dem}", z_scale=1.0)
try:
    reply = renderer.render({{
        "width": 128,
        "height": 96,
        "camera": {{"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 6000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}},
        "sun": {{"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}},
        "exposure": 1.35,
        "quality": {{"shadows": False, "aov": {{"albedo": False, "normal": False, "depth": False}}, "denoise": False}},
        "output": r"{still_png}",
    }})
    p = Path(r"{still_png}")
    with Image.open(p) as im:
        im.load()
        dims = list(im.size)
        mode = im.mode
    print(json.dumps({{
        "ok": True,
        "fileExists": p.is_file(),
        "fileSize": p.stat().st_size,
        "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
        "decodedDims": dims,
        "decodedMode": mode,
        "meshReport": reply.get("meshReport"),
    }}))
finally:
    renderer.close()
"""
            env = dict(py_clean_env)
            env["PYTHONPATH"] = str(lane_roots["public-1.53.1"])
            proc = run_logged(
                ledger_steps,
                "B02 live qualified basic terrain still on public-1.53.1",
                [py, "-c", b02_script],
                env=env,
                timeout=120,
            )
            line = next((ln for ln in reversed(proc.stdout.splitlines()) if ln.strip().startswith("{")), "{}")
            data = json.loads(line)
            after_out = sorted(p.name for p in b02_out.iterdir())
            ledger_steps[-1]["passed"] &= (
                data.get("decodedDims") == [128, 96] and data.get("ok") is True
                and after_out == sorted([*before_out, still_png.name])
                and (b02_out / "preexisting.txt").read_bytes() == b"keep"
            )
            public_1531_still = {
                "exitCode": proc.returncode,
                "beforeDir": before_out,
                "afterDir": after_out,
                "result": data,
                "stderr": proc.stderr[-300:] if proc.stderr else "",
            }
            print(
                f"      exit={proc.returncode} ok={data.get('ok')} dims={data.get('decodedDims')} bytes={data.get('fileSize')}",
                flush=True,
            )

        b02_summary = {
            "runId": run_id,
            "rustB02Tests": {
                "exitCode": b02_rust.returncode,
                "passed": b02_rust.returncode == 0,
                "summaryLines": [ln for ln in b02_rust.stdout.splitlines() if "test " in ln or "test result:" in ln],
            },
            "tsQueueTests": {
                "exitCode": b02_ts.returncode,
                "passed": b02_ts.returncode == 0,
                "stdout": b02_ts.stdout.strip(),
            },
            "laneCapabilities": {
                lane: {
                    "readiness": info.get("readiness"),
                    "verified": info.get("verifiedCapabilities", []),
                    "unsupported": info.get("unsupportedCapabilities", []),
                }
                for lane, info in b01_summary["lanes"].items()
                if "readiness" in info
            },
            "public1531BasicTerrainStill": public_1531_still,
        }
        (b02_dir / "admission-matrix.json").write_text(
            json.dumps(b02_summary, indent=2), encoding="utf-8"
        )

        # =====================================================================
        # B03: Live Structured Mesh Report Fixtures + Error Reply + Native/Python Tests
        # =====================================================================
        print("[B03] Recording live meshReport fixtures & running Rust/Python B03 tests ...", flush=True)
        b03_rust = run_logged(
            ledger_steps,
            "B03 Rust native mesh report & error receipt tests",
            [
                "cargo",
                "test",
                "-p",
                "forge3d-studio-shell",
                "--offline",
                "--locked",
                "--lib",
                "b03_",
                "--",
                "--test-threads=1",
                "--nocapture",
            ],
            env=cargo_env,
        )
        b03_py = run_logged(
            ledger_steps,
            "B03 Python safeguard + node-scoped mesh tests",
            [
                py,
                "-m",
                "pytest",
                "-vv",
                "-p",
                "no:cacheprovider",
                "tests/test_phase_b_safeguards.py",
                "-k",
                "b03",
            ],
            env=py_clean_env,
        )
        b03_mesh_suite = run_logged(
            ledger_steps,
            "B03 existing studio_mesh_composite regression suite",
            [py, "-m", "pytest", "-vv", "-p", "no:cacheprovider", "tests/test_studio_mesh_composite.py"],
            env=py_clean_env,
        )
        (b03_dir / "native-and-python-tests.txt").write_text(
            "=== RUST B03 ===\n"
            + b03_rust.stdout
            + "\n=== PYTEST B03 ===\n"
            + b03_py.stdout
            + "\n=== PYTEST MESH COMPOSITE ===\n"
            + b03_mesh_suite.stdout,
            encoding="utf-8",
        )

        # Generate real typed meshReport fixtures & StructuredRenderError reply JSON from live code
        b03_fixture_script = f"""
import importlib.util, json, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
import numpy as np
sys.path.insert(0, r"{REPO / 'src-tauri' / 'src'}")
spec = importlib.util.spec_from_file_location("sr", r"{REPO / 'src-tauri' / 'src' / 'studio_render.py'}")
sr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sr)
tmp = Path(tempfile.mkdtemp(prefix="b03-fix-"))
scratch = tmp / "scratch"
r = object.__new__(sr.StudioRenderer)
r.f3d = SimpleNamespace()
r.heights = np.full((8, 8), 100.0, dtype=np.float32)
r.span_x = 1000.0
r.span_y = 1000.0
r.range = (0.0, 200.0)
r.dem_bounds = (0.0, 0.0, 1000.0, 1000.0)
r.dem_crs = "EPSG:3857"
r.dem_path = "synthetic.tif"
r.scale = 1.0
r.z_scale = 1.0
r.scaled_range = (0.0, 200.0)
r._scratch_session = sr._OwnedScratchSession(scratch_root=scratch)
r.sky_path = r._scratch_session.dir / "studio-sky.hdr"
sr.write_sky_hdr(r.sky_path)
r._aether_lut = None
r._overlay_rgba_cache = {{}}
r._overlay_rgba_limit = 2
r._overlay_byte_limit = 32 * 1024 * 1024
r.size = None
r._mesh_cache = {{}}
good1, good2, broken, cam_rej, empty_m = (tmp / n for n in ("g1.glb", "g2.glb", "broken.glb", "camrej.glb", "empty.glb"))
for p in (good1, good2, broken, cam_rej, empty_m):
    p.write_bytes(b"glTF")
class _Mesh(tuple):
    positions = np.zeros((1, 3))
def _load(path):
    if path == str(broken): raise RuntimeError("corrupt glTF")
    return _Mesh(("mesh", path))
def _render_mesh(mesh, xform, w, h, camera=None):
    _, p = mesh
    if p == str(cam_rej): raise TypeError("camera unsupported")
    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    if p != str(empty_m):
        rgba[4:12, 4:12, :] = 220
    return rgba
import forge3d.geometry as fg, forge3d.io as fio
orig_r = getattr(fg, "instance_mesh_gpu_render", None)
orig_imp = getattr(fio, "import_gltf", None)
fio.import_gltf = _load
fg.instance_mesh_gpu_render = _render_mesh
try:
    base = np.full((32, 32, 3), 20, dtype=np.uint8)
    cam = {{"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0}}
    ident = np.eye(4, dtype=np.float32).reshape(-1).tolist()
    _, rep_zero = r._composite_meshes(base, cam, [0, 0, 0], 100.0, [], 32, 32, [0.1, 1000.0])
    _, rep_one = r._composite_meshes(base, cam, [0, 0, 0], 100.0, [{{"objectId": "m-1", "name": "Tower", "path": str(good1), "transform": ident, "node": None}}], 32, 32, [0.1, 1000.0])
    mixed = [
        {{"objectId": "m-1", "name": "Good1", "path": str(good1), "transform": ident, "node": None}},
        {{"objectId": "m-2", "name": "Good2", "path": str(good2), "transform": ident, "node": None}},
        {{"objectId": "m-3", "name": "Broken", "path": str(broken), "transform": ident, "node": None}},
        {{"objectId": "m-4", "name": "NodeOnly", "path": str(good1), "transform": ident, "node": "SubNode"}},
        {{"objectId": "m-5", "name": "Missing", "path": str(tmp / "absent.glb"), "transform": ident, "node": None}},
        {{"objectId": "m-6", "name": "CamReject", "path": str(cam_rej), "transform": ident, "node": None}},
        {{"objectId": "m-7", "name": "Empty", "path": str(empty_m), "transform": ident, "node": None}},
    ]
    _, rep_mixed = r._composite_meshes(base, cam, [0, 0, 0], 100.0, mixed, 32, 32, [0.1, 1000.0])
    # Exercise final boundary refusal and capture exact structured error reply
    out_dir = tmp / "exports"
    out_dir.mkdir()
    def _fake_still(w, h, camera, sun, env, outp, **kw):
        from PIL import Image
        Image.fromarray(np.full((h, w, 3), 64, dtype=np.uint8)).save(outp)
        return np.full((h, w, 3), 0.25, dtype=np.float32), SimpleNamespace(last_aov_frame=None, recipe={{}}), SimpleNamespace(clip=[0.1, 1000.0])
    r._mapscene_still = _fake_still
    sr.prepare_cartography = lambda *a, **kw: sr.PreparedCartography()
    r.sky_settings = lambda *a, **kw: None
    r.sun_visibility_settings = lambda *a, **kw: None
    r.water = lambda *a, **kw: (None, None)
    r.fog_settings = lambda *a, **kw: None
    err_reply = None
    try:
        r.render({{
            "width": 32, "height": 32, "camera": cam,
            "sun": {{"azimuthDeg": 135, "elevationDeg": 35, "intensity": 3, "color": [1,1,1]}},
            "quality": {{"shadows": False, "aov": {{"albedo": False, "normal": False, "depth": False}}, "denoise": False}},
            "meshes": mixed,
            "output": str(out_dir / "still.png"),
        }})
    except sr.StructuredRenderError as exc:
        err_reply = {{"ok": False, "errorCode": exc.code, "error": str(exc), "meshReport": exc.mesh_report}}
    print(json.dumps({{
        "zeroMeshes": rep_zero,
        "oneValid": rep_one,
        "mixedAllDispositions": rep_mixed,
        "finalBoundaryErrorReply": err_reply,
        "exportDirectoryFilesAfterRefusal": sorted(p.name for p in out_dir.iterdir()),
    }}))
finally:
    if orig_r is not None:
        fg.instance_mesh_gpu_render = orig_r
    if orig_imp is not None:
        fio.import_gltf = orig_imp
    r.close()
    import shutil as _sh
    _sh.rmtree(tmp, ignore_errors=True)
"""
        b03_fix_proc = run_logged(
            ledger_steps,
            "B03 live typed meshReport fixture capture",
            [py, "-c", b03_fixture_script],
            env=py_clean_env,
        )
        if b03_fix_proc.returncode != 0:
            raise RuntimeError(f"B03 fixture capture failed: {b03_fix_proc.stderr}")
        b03_fix_line = next(
            (ln for ln in reversed(b03_fix_proc.stdout.splitlines()) if ln.strip().startswith("{")),
            "{}",
        )
        b03_fixtures = {
            "runId": run_id,
            "rustTestsPassed": b03_rust.returncode == 0,
            "pythonB03TestsPassed": b03_py.returncode == 0,
            "pythonMeshCompositeSuitePassed": b03_mesh_suite.returncode == 0,
            "recordedFixtures": json.loads(b03_fix_line),
        }
        (b03_dir / "mesh-report-fixtures.json").write_text(
            json.dumps(b03_fixtures, indent=2), encoding="utf-8"
        )

        # =====================================================================
        # B04: 20-cycle GPU Containment Across ALL 3 Real Engines + Real
        #      Concurrent Same-Basename Cancellation + Restart Reclamation
        # =====================================================================
        b04_results: dict[str, Any] = {}
        if dem.is_file():
            for lane_name in ("pinned-control-98040910", "public-1.49.0", "public-1.53.1"):
                if lane_name not in lane_roots:
                    continue
                print(f"[B04] Running 20-cycle GPU scratch inventory on {lane_name} ...", flush=True)
                scratch = lanes_root / f"b04-scratch-{lane_name}"
                scratch.mkdir(parents=True, exist_ok=True)
                out_exports = lanes_root / f"b04-exports-{lane_name}"
                out_exports.mkdir(parents=True, exist_ok=True)
                sentinel = scratch / "sentinel-keep.txt"
                sentinel.write_text("keep", encoding="utf-8")

                # Exercise ALL FOUR modes (depth, denoise/feature-fail, plate, combined + throw-after-EXR)
                # on EVERY engine without disabling depth/plate on 1.49.0 or 1.53.1!
                probe_script = f"""
import importlib.util, json, os, sys
from pathlib import Path
sys.path.insert(0, r"{REPO / 'src-tauri' / 'src'}")
os.environ["FORGE3D_STUDIO_SCRATCH_DIR"] = r"{scratch}"
spec = importlib.util.spec_from_file_location("sr", r"{REPO / 'src-tauri' / 'src' / 'studio_render.py'}")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
renderer = mod.StudioRenderer(r"{dem}", z_scale=1.0)
before_session = sorted(p.name for p in renderer._scratch_session.dir.iterdir())
orig_mapscene = renderer._mapscene_still
results = []
try:
    for i in range(20):
        mode = i % 5
        target = Path(r"{out_exports}") / f"still_{{i:02d}}.png"
        # mode 0: basic still; mode 1: depth AOV; mode 2: denoise (feature failure without OIDN);
        # mode 3: plate + depth; mode 4: throw after EXR creation inside req_dir
        req = {{
            "width": 128,
            "height": 96,
            "camera": {{"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 6000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}},
            "sun": {{"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}},
            "exposure": 1.35,
            "quality": {{
                "shadows": False,
                "aov": {{"albedo": mode == 3, "normal": mode == 3, "depth": mode in (1, 3)}},
                "denoise": mode == 2,
            }},
            "cartography": [{{"id": "p1", "type": "plate", "visible": mode == 3, "name": "Plate"}}] if mode == 3 else [],
            "output": str(target),
        }}
        if mode == 4:
            def _throw_after_exr(*a, **kw):
                outp = Path(a[5])
                outp.write_bytes(b"temp-beauty")
                outp.with_name("mapscene-beauty_depth.exr").write_bytes(b"temp-exr")
                raise RuntimeError("injected throw after EXR creation")
            renderer._mapscene_still = _throw_after_exr
            try:
                renderer.render(req)
                results.append({{"cycle": i, "mode": "throw-after-exr", "ok": True}})
            except Exception as exc:
                results.append({{"cycle": i, "mode": "throw-after-exr", "ok": False, "error": str(exc)[:120]}})
            finally:
                renderer._mapscene_still = orig_mapscene
        else:
            mode_name = ["basic", "depth", "denoise", "plate+combined"][mode]
            try:
                r = renderer.render(req)
                results.append({{"cycle": i, "mode": mode_name, "ok": True, "plate": r.get("plate")}})
            except Exception as exc:
                results.append({{"cycle": i, "mode": mode_name, "ok": False, "error": str(exc)[:120]}})
    after_session = sorted(p.name for p in renderer._scratch_session.dir.iterdir())
finally:
    renderer.close()
after_close = sorted(p.name for p in Path(r"{scratch}").iterdir())
print(json.dumps({{
    "beforeSession": before_session,
    "afterSession": after_session,
    "afterClose": after_close,
    "cycles": len(results),
    "results": results,
}}))
"""
                env = dict(py_clean_env)
                env["PYTHONPATH"] = str(lane_roots[lane_name])
                lane_py_exec = oidn_py if lane_name == "pinned-control-98040910" else py
                proc = run_logged(
                    ledger_steps,
                    f"B04 20-cycle GPU inventory ({lane_name})",
                    [lane_py_exec, "-c", probe_script],
                    env=env,
                    timeout=300,
                )
                line = next((ln for ln in reversed(proc.stdout.splitlines()) if ln.strip().startswith("{")), "{}")
                data = json.loads(line)
                b04_results[lane_name] = {
                    "exitCode": proc.returncode,
                    "beforeSession": data.get("beforeSession"),
                    "afterSession": data.get("afterSession"),
                    "afterClose": data.get("afterClose"),
                    "cycles": data.get("cycles"),
                    "cycleOutcomes": data.get("results"),
                    "zeroAbandonedAfterNormalTeardown": data.get("beforeSession") == data.get("afterSession")
                    and data.get("afterClose") == ["sentinel-keep.txt"],
                    "stderr": proc.stderr[-500:] if proc.stderr else "",
                }
                inventory = b04_results[lane_name]
                outcomes = inventory.get("cycleOutcomes") or []
                ledger_steps[-1]["passed"] &= (
                    inventory["zeroAbandonedAfterNormalTeardown"]
                    and len(outcomes) == inventory["cycles"] == 20
                    and all(item["cycle"] == i for i, item in enumerate(outcomes))
                    and all(item["ok"] for item in outcomes[::5])
                    and all(
                        item["ok"] if lane_name == "pinned-control-98040910" else
                        not item["ok"] and item.get("error", "").startswith(code + ":")
                        for n, code in enumerate(("aov_unavailable", "denoise_unavailable", "plate_depth_unavailable"), 1)
                        for item in outcomes[n::5]
                    )
                    and all(not item["ok"] and "injected throw after EXR" in item.get("error", "")
                            for item in outcomes[4::5])
                )
                print(
                    f"      exit={proc.returncode} cycles={data.get('cycles')} "
                    f"zeroAbandoned={b04_results[lane_name]['zeroAbandonedAfterNormalTeardown']}",
                    flush=True,
                )

        (b04_dir / "gpu-20-cycle-inventories.json").write_text(
            json.dumps(b04_results, indent=2), encoding="utf-8"
        )

        # B04 real concurrent same-basename cancellation + control byte comparison + restart reclamation
        if dem.is_file() and "pinned-control-98040910" in lane_roots:
            print("[B04] Running live concurrent same-basename cancellation & restart reclamation ...", flush=True)
            cancel_root = lanes_root / "b04-cancel-live"
            cancel_scratch = cancel_root / "scratch"
            ctrl_dir = cancel_root / "control"
            dir_a = cancel_root / "dir_a"
            dir_b = cancel_root / "dir_b"
            for d in (cancel_scratch, ctrl_dir, dir_a, dir_b):
                d.mkdir(parents=True, exist_ok=True)
            out_sentinel = dir_a / "map_sentinel.png"
            out_sentinel.write_bytes(b"KEEP-OUTPUT-SENTINEL")
            scratch_sentinel = cancel_scratch / "map.png.sentinel"
            scratch_sentinel.write_bytes(b"KEEP-SCRATCH-SENTINEL")

            env_ctrl = dict(py_clean_env)
            env_ctrl["PYTHONPATH"] = str(lane_roots["pinned-control-98040910"])
            req_json = json.dumps(
                {
                    "width": 128,
                    "height": 96,
                    "camera": {
                        "phiDeg": 90.0,
                        "thetaDeg": 45.0,
                        "radius": 6000.0,
                        "target": [0.0, 0.0, 0.0],
                        "fovDeg": 45.0,
                    },
                    "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
                    "exposure": 1.35,
                    "quality": {"shadows": False, "aov": {"albedo": False, "normal": False, "depth": False}, "denoise": False},
                }
            )
            release_a_flag = cancel_root / "release_a.flag"
            worker = [py, str(REPO / "scripts/phase-b/write_worker.py"),
                      str(dem), str(cancel_scratch), str(release_a_flag)]
            ctrl_png = ctrl_dir / "map.png"
            out_a = dir_a / "map.png"
            out_b = dir_b / "map.png"
            run_logged(
                ledger_steps,
                "B04 control render (pinned-control-98040910)",
                [*worker, str(ctrl_png), req_json, "control"],
                requirement="B04",
                fixture="Bryce_Canyon_1024.tif",
                env=env_ctrl,
                timeout=120,
            )
            ctrl_hash = sha256_file(ctrl_png)

            pa = subprocess.Popen(
                [*worker, str(out_a), req_json, "survivor"],
                env=env_ctrl,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            pb = subprocess.Popen(
                [*worker, str(out_b), req_json, "cancel"],
                env=env_ctrl,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            t_a_start_ns = 0
            t_kill_b_ns = 0
            t_a_end_ns = 0
            t_cancel_t0 = time.perf_counter()
            try:
                sa = pa.stdout.readline().strip()
                sb = pb.stdout.readline().strip()
                wa = pa.stdout.readline().strip()
                wb = pb.stdout.readline().strip()
                if not wa.startswith("WRITING_START ") or not wb.startswith("WRITING_START "):
                    raise RuntimeError(f"Expected WRITING_START from both concurrent workers: wa={wa!r} wb={wb!r}")
                t_a_start_ns = int(wa.split(" ", 1)[1])
                pb_pid = pb.pid
                if not all(0 < path.stat().st_size < ctrl_png.stat().st_size for path in (out_a, out_b)):
                    raise RuntimeError("Both workers must have written partial PNG bytes before cancellation")
                # Hold briefly so both processes are unambiguously mid-write, then kill proc_b
                time.sleep(0.05)
                t_kill_b_ns = time.time_ns()
                pb.kill()
                pb.wait(timeout=10)
                if pb.returncode == 0 or not 0 < out_b.stat().st_size < ctrl_png.stat().st_size:
                    raise RuntimeError("The cancelled process did not leave its partial write")
                time.sleep(0.05)
                release_a_flag.write_text("go", encoding="utf-8")
                pa_out, pa_err = pa.communicate(timeout=120)
                end_line = next(ln for ln in pa_out.splitlines() if ln.startswith("WRITING_END "))
                t_a_end_ns = int(end_line.split(" ", 1)[1])
            finally:
                for p in (pa, pb):
                    if p.poll() is None:
                        p.kill()
                        p.wait(timeout=10)
            cancel_elapsed_ms = round((time.perf_counter() - t_cancel_t0) * 1000, 1)
            cancelled_during_active_write = t_a_start_ns < t_kill_b_ns < t_a_end_ns
            if not cancelled_during_active_write:
                raise RuntimeError(
                    f"Expected cancellation strictly during active write: "
                    f"start={t_a_start_ns}, kill={t_kill_b_ns}, end={t_a_end_ns}"
                )

            a_hash = sha256_file(out_a) if out_a.is_file() else None
            # Run restart reclamation + junction rejection test on cancel_scratch
            reclaim_script = f"""
import importlib.util, json, os, subprocess, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("sr", r"{REPO / 'src-tauri' / 'src' / 'studio_render.py'}")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
scratch = Path(r"{cancel_scratch}")
outside = scratch.parent / "outside-precious"
outside.mkdir(exist_ok=True)
(outside / "precious.txt").write_text("never-delete", encoding="utf-8")
junc = scratch / "session-88888888-junction"
if os.name == "nt":
    subprocess.run(["cmd", "/c", "mklink", "/J", str(junc), str(outside)], check=True, capture_output=True)
    assert junc.is_junction() and junc.resolve() == outside.resolve()
rep = mod.reclaim_abandoned_scratch_dirs(scratch)
precious_intact = (outside / "precious.txt").read_text(encoding="utf-8") == "never-delete"
if junc.exists():
    if os.name == "nt":
        assert junc.is_junction() and junc.resolve() == outside.resolve()
        junc.rmdir()
    else:
        junc.unlink()
print(json.dumps({{
    "reclamation": rep,
    "preciousOutsideIntact": precious_intact,
    "remainingScratchEntries": sorted(p.name for p in scratch.iterdir()),
}}))
"""
            rec_proc = run_logged(
                ledger_steps,
                "B04 restart reclamation & NTFS junction rejection",
                [py, "-c", reclaim_script],
                env=py_clean_env,
            )
            rec_line = next((ln for ln in reversed(rec_proc.stdout.splitlines()) if ln.strip().startswith("{")), "{}")
            rec_data = json.loads(rec_line)
            ledger_steps[-1]["passed"] &= (
                rec_data.get("preciousOutsideIntact") is True
                and len(rec_data.get("reclamation", {}).get("reclaimed", [])) >= 1
                and len(rec_data.get("reclamation", {}).get("skippedRedirected", [])) == 1
                and rec_data.get("remainingScratchEntries") == [scratch_sentinel.name]
            )

            cancel_log = {
                "runId": run_id,
                "engine": "pinned-control-98040910",
                "basename": "map.png",
                "controlPath": str(ctrl_png),
                "controlBytes": ctrl_png.stat().st_size,
                "controlSha256": ctrl_hash,
                "survivorPath": str(out_a),
                "survivorExitCode": pa.returncode,
                "survivorBytes": out_a.stat().st_size if out_a.is_file() else 0,
                "survivorSha256": a_hash,
                "byteIdenticalToControl": a_hash == ctrl_hash,
                "survivorWriteStartEpoch": t_a_start_ns / 1e9,
                "cancelledKilledEpoch": t_kill_b_ns / 1e9,
                "survivorWriteEndEpoch": t_a_end_ns / 1e9,
                "survivorWriteStartNs": t_a_start_ns,
                "cancelledKilledNs": t_kill_b_ns,
                "survivorWriteEndNs": t_a_end_ns,
                "cancelledDuringActiveWrite": cancelled_during_active_write,
                "cancelledPid": pb_pid,
                "cancelledSessionLine": sb,
                "survivorSessionLine": sa,
                "outputSentinelIntact": out_sentinel.read_bytes() == b"KEEP-OUTPUT-SENTINEL",
                "scratchSentinelIntact": scratch_sentinel.read_bytes() == b"KEEP-SCRATCH-SENTINEL",
                "survivorStderr": pa_err[-300:] if pa_err else "",
            }
            ledger_steps.append(
                {
                    "label": "B04 live concurrent same-basename active-write cancellation",
                    "requirement": "B04",
                    "fixture": "pinned-control-98040910 + Bryce_Canyon_1024.tif (same basename map.png)",
                    "expected": "byteIdenticalToControl=True and cancelledDuringActiveWrite=True",
                    "observed": (
                        f"byteIdenticalToControl={cancel_log['byteIdenticalToControl']}, "
                        f"cancelledDuringActiveWrite={cancelled_during_active_write}, "
                        f"survivorExitCode={pa.returncode}"
                    ),
                    "passed": bool(
                        cancel_log["byteIdenticalToControl"]
                        and cancelled_during_active_write
                        and pa.returncode == 0
                        and cancel_log["outputSentinelIntact"]
                        and cancel_log["scratchSentinelIntact"]
                    ),
                    "exitCode": pa.returncode,
                    "elapsedMs": cancel_elapsed_ms,
                }
            )
            (b04_dir / "cancellation-log.json").write_text(
                json.dumps(cancel_log, indent=2), encoding="utf-8"
            )
            (b04_dir / "restart-reclamation.json").write_text(
                json.dumps(rec_data, indent=2), encoding="utf-8"
            )
            print(
                f"      byteIdentical={cancel_log['byteIdenticalToControl']} "
                f"cancelledDuringActiveWrite={cancelled_during_active_write} "
                f"reclaimed={len(rec_data.get('reclamation', {}).get('reclaimed', []))} "
                f"junctionSkipped={len(rec_data.get('reclamation', {}).get('skippedRedirected', []))}",
                flush=True,
            )

        # =====================================================================
        # B05: Real Rust Publication/PNG/Fault-Injection Tests + Pillow Cross-Check
        # =====================================================================
        print("[B05] Running native Rust B05 publication, locked commit races & PNG validation tests ...", flush=True)
        b05_race_receipts_path = b05_dir / "structured-race-receipts.json"
        b05_cargo_env = dict(cargo_env)
        b05_cargo_env["FORGE3D_B05_EVIDENCE_OUT"] = str(b05_race_receipts_path)
        b05_rust = run_logged(
            ledger_steps,
            "B05 Rust manifest, full PNG decode, collision+IO fault injection, locked commit races, junction swap tests",
            [
                "cargo",
                "test",
                "-p",
                "forge3d-studio-shell",
                "--offline",
                "--locked",
                "--lib",
                "b05_",
                "--",
                "--test-threads=1",
                "--nocapture",
            ],
            requirement="B05",
            fixture="native-manifest-and-locked-commit-races",
            env=b05_cargo_env,
        )
        (b05_dir / "native-publication-tests.txt").write_text(
            b05_rust.stdout + "\n" + b05_rust.stderr, encoding="utf-8"
        )
        # Independent Pillow cross-check confirming 45-byte IDAT-less PNG fails decode while real PNG passes
        pillow_check_script = """
import io, json, struct, zlib
from PIL import Image
def crc32_ieee(data): return zlib.crc32(data) & 0xFFFFFFFF
ihdr = b"IHDR" + struct.pack(">IIBBBBB", 32, 24, 8, 2, 0, 0, 0)
idatless = b"\\x89PNG\\r\\n\\x1a\\n" + struct.pack(">I", 13) + ihdr + struct.pack(">I", crc32_ieee(ihdr)) + struct.pack(">I", 0) + b"IEND" + struct.pack(">I", crc32_ieee(b"IEND"))
idatless_err = None
try:
    with Image.open(io.BytesIO(idatless)) as im:
        im.load()
except Exception as exc:
    idatless_err = str(exc)
buf = io.BytesIO()
Image.new("RGB", (32, 24), (10, 20, 30)).save(buf, format="PNG")
with Image.open(io.BytesIO(buf.getvalue())) as im2:
    im2.load()
    valid_dims = list(im2.size)
print(json.dumps({
    "idatlessBytes": len(idatless),
    "pillowRejectedIdatless": idatless_err is not None,
    "pillowError": idatless_err,
    "validPngBytes": len(buf.getvalue()),
    "validPngDecodedDims": valid_dims,
}))
"""
        pillow_proc = run_logged(
            ledger_steps,
            "B05 independent Pillow cross-check (45-byte IDAT-less vs valid PNG)",
            [py, "-c", pillow_check_script],
            env=py_clean_env,
        )
        pillow_line = next((ln for ln in reversed(pillow_proc.stdout.splitlines()) if ln.strip().startswith("{")), "{}")
        b05_summary = {
            "runId": run_id,
            "rustB05Tests": {
                "exitCode": b05_rust.returncode,
                "passed": b05_rust.returncode == 0,
                "summaryLines": [ln for ln in b05_rust.stdout.splitlines() if "test " in ln or "test result:" in ln],
            },
            "pillowCrossCheck": json.loads(pillow_line),
            "structuredRaceReceiptsFile": str(b05_race_receipts_path.name) if b05_race_receipts_path.is_file() else None,
            "structuredRaceReceipts": json.loads(b05_race_receipts_path.read_text(encoding="utf-8"))
            if b05_race_receipts_path.is_file()
            else None,
        }
        (b05_dir / "publication-receipts.json").write_text(
            json.dumps(b05_summary, indent=2), encoding="utf-8"
        )

        # =====================================================================
        # Execution Ledger with artifact inventory & SHA-256 digests
        # =====================================================================
        git_sha = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=str(REPO), capture_output=True, text=True
        ).stdout.strip()
        artifacts = []
        for p in sorted(out_root.rglob("*")):
            if p.is_file():
                artifacts.append(
                    {
                        "path": str(p.relative_to(out_root)).replace("\\", "/"),
                        "bytes": p.stat().st_size,
                        "sha256": sha256_file(p),
                    }
                )
        ledger = {
            "runId": run_id,
            "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
            "gitHead": git_sha,
            "shellExe": str(shell_exe),
            "shellExeSha256": sha256_file(shell_exe),
            "pythonExecutable": py,
            "wheels": {key: {"path": str(path), "sha256": sha256_file(path)} for key, path in WHEELS.items()},
            "steps": ledger_steps,
            "artifacts": artifacts,
        }
        (out_root / "execution-ledger.json").write_text(
            json.dumps(ledger, indent=2), encoding="utf-8"
        )
        print(f"Evidence written to {out_root}")
        return 0 if all(step["passed"] for step in ledger_steps) else 1
    finally:
        shutil.rmtree(lanes_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
