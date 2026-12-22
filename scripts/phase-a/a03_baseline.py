"""Phase A03: Lock the seven failing cases and positive controls.

Reproduces the original unguarded baseline on the frozen Studio snapshot (from A01)
using the exact same isolated Python interpreter across both lanes:
  - control-98040910 (custom pin 1.49.0)
  - public-1.53.1 (PyPI 1.53.1)

Covers all three A03 DoD requirements:
  1. Paired execution of the exact 7 pytest node IDs with JUnit XML output.
     Requires 7 collected, 0 skipped, 0 collection errors per lane; 7/7 passed
     on control and 7/7 failed in their recorded categories on public 1.53.1.
  2. Positive controls through Studio's ACTUAL extracted `forge3d-studio-shell.exe`
     (`commands.rs::render_still`, `OutputManifest`, `StillOutput`, `still_sidecar`):
     Swiss Alps and Bryce Canyon stills at 320x240 on both lanes. Independently
     decodes RGB, verifies FULL Studio JSON sidecar request/scene fields and
     dimensions, retries exact same paths through Studio's `render_still`, and
     requires collision refusal plus 4 unchanged file hashes per lane.
  3. Isolated diagnostic replays (mesh omitted, IBL 1 and 0, depth only, denoise
     only, plate without vectors) in isolated temporary roots per lane, retaining
     native reports, pixel arrays (.npy + control .png), output inventories,
     per-case diffs, and post-run leftover inventories.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import subprocess
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


SEVEN_NODE_IDS = [
    "tests/test_studio_mesh_composite.py::test_serialized_handoff_mesh_reaches_the_still",
    "tests/test_studio_mesh_composite.py::test_off_aim_handoff_mesh_tracks_the_requested_fov",
    "tests/test_studio_mesh_composite.py::test_an_explicit_null_fov_renders_with_the_fallback",
    "tests/test_studio_render_service.py::test_shared_hdr_writer_reproduces_the_canonical_environment_bytes",
    "tests/test_studio_render_service.py::test_hdri_owns_the_sky_and_keeps_the_backdrop_intensity",
    "tests/test_studio_render_service.py::test_the_toon_viz_ibl_off_reaches_pixels",
    "tests/test_studio_render_service.py::test_the_vector_attribute_legend_reaches_the_plate",
]

EXPECTED_1531_FAILURE_PATTERNS = {
    "test_serialized_handoff_mesh_reaches_the_still": ("meshesRendered", "mesh_omitted", "ROADMAP-C02-B03-MESH-CAMERA"),
    "test_off_aim_handoff_mesh_tracks_the_requested_fov": ("meshesRendered", "mesh_omitted", "ROADMAP-C02-B03-MESH-CAMERA"),
    "test_an_explicit_null_fov_renders_with_the_fallback": ("meshesRendered", "mesh_omitted", "ROADMAP-C02-B03-MESH-CAMERA"),
    "test_shared_hdr_writer_reproduces_the_canonical_environment_bytes": ("write_hdr", "missing_hdr_writer", "ROADMAP-C03-HDR-WRITER"),
    "test_hdri_owns_the_sky_and_keeps_the_backdrop_intensity": ("hosek-wilkie", "unsupported_hdri_sky_model", "ROADMAP-C04-HDRI-SKY"),
    "test_the_toon_viz_ibl_off_reaches_pixels": ("1000", "ibl_intensity_ignored", "ROADMAP-C05-IBL-CACHE"),
    "test_the_vector_attribute_legend_reaches_the_plate": ("in-memory frame", "missing_retained_aov_frame", "ROADMAP-C06-AOV-FRAME"),
}

FIXTURE_PATHS = [
    "assets/tif/switzerland_dem.tif",
    "assets/tif/Bryce_Canyon_1024.tif",
    "assets/tif/Bryce_Canyon_naip.tif",
    "assets/tif/Mount_Fuji_30m.tif",
    "assets/tif/luxembourg_dem.tif",
    "assets/gpkg/luxembourg_rail.gpkg",
    "tests/fixtures/mesh-handoff.json",
]

ISOLATED_REPLAY_WORKER = r"""
import base64, copy, hashlib, io, json, pathlib, sys, tempfile
import numpy as np
from PIL import Image

snapshot_root = pathlib.Path(sys.argv[1]).resolve()
out_root = pathlib.Path(sys.argv[2]).resolve()
lane_name = sys.argv[3]
out_root.mkdir(parents=True, exist_ok=True)
temp_root = out_root / "isolated-temp"
temp_root.mkdir(parents=True, exist_ok=True)
arrays_dir = out_root / "arrays"
arrays_dir.mkdir(parents=True, exist_ok=True)
images_dir = out_root / "images"
images_dir.mkdir(parents=True, exist_ok=True)

tempfile.tempdir = str(temp_root)

sys.path.insert(0, str(snapshot_root / "tests"))
sys.path.insert(0, str(snapshot_root / "src-tauri" / "src"))

import forge3d as f3d
import forge3d.map_scene as ms
import test_studio_render_service as tsrs
import test_studio_mesh_composite as tsmc
from test_gltf_import import _write_material_glb

def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()

def sha256_file(p: pathlib.Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()

def decode_rgb(reply: dict) -> np.ndarray:
    return np.asarray(
        Image.open(io.BytesIO(base64.b64decode(reply["png"]))).convert("RGB"),
        dtype=np.uint8,
    )

def save_frame(tag: str, rgb: np.ndarray) -> dict:
    png_path = images_dir / f"{tag}.png"
    npy_path = arrays_dir / f"{tag}.npy"
    Image.fromarray(rgb).save(png_path)
    np.save(npy_path, rgb)
    return {
        "png": str(png_path.relative_to(out_root)),
        "npy": str(npy_path.relative_to(out_root)),
        "shape": list(rgb.shape),
        "rgbSha256": sha256_bytes(rgb.tobytes()),
        "pngSha256": sha256_file(png_path),
    }

def list_inventory(root: pathlib.Path) -> list[dict]:
    items = []
    for p in sorted(root.rglob("*")):
        if p.is_file():
            items.append({
                "relativePath": p.relative_to(root).as_posix(),
                "bytes": p.stat().st_size,
                "sha256": sha256_file(p),
            })
    return items

native_events = []
orig_write_aovs = ms._write_mapscene_aovs
def tracked_write_aovs(*args, **kwargs):
    paths = orig_write_aovs(*args, **kwargs)
    if paths:
        native_events.append({
            "event": "write_mapscene_aovs",
            "aovFrameType": type(kwargs.get("aov_frame")).__name__,
            "files": {k: {"path": str(v), "bytes": pathlib.Path(v).stat().st_size if pathlib.Path(v).exists() else None} for k, v in paths.items()},
        })
    return paths
ms._write_mapscene_aovs = tracked_write_aovs

orig_render = ms.MapScene.render
def tracked_render(self, *args, **kwargs):
    out = orig_render(self, *args, **kwargs)
    if self.recipe.output.aovs:
        native_events.append({
            "event": "mapscene_render_done",
            "requestedAovs": list(self.recipe.output.aovs),
            "retainedLastAovFrame": getattr(self, "last_aov_frame", None) is not None,
            "retainedLastTerrainParams": getattr(self, "last_terrain_params", None) is not None,
        })
    return out
ms.MapScene.render = tracked_render

service = tsrs.load_service()
fuji_dem = snapshot_root / "assets" / "tif" / "Mount_Fuji_30m.tif"
renderer = service.StudioRenderer(str(fuji_dem), z_scale=1.0)

report = {
    "lane": lane_name,
    "engineVersion": getattr(f3d, "__version__", None),
    "engineFile": getattr(f3d, "__file__", None),
    "isolatedTempRoot": str(temp_root),
    "cases": {},
}

# 1. Mesh omitted replay (256x256 Fuji with serialized GLB handoff)
glb = temp_root / "quad.glb"
_write_material_glb(glb)
mesh_camera = {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 24000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}
mesh_base_req = {
    "width": 256,
    "height": 256,
    "camera": dict(mesh_camera),
    "sun": {"azimuthDeg": 315.0, "elevationDeg": 30.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
    "exposure": 1.35,
    "quality": {"shadows": True},
}
native_events.clear()
mesh_base_reply = renderer.render(dict(mesh_base_req))
mesh_base_rgb = decode_rgb(mesh_base_reply)
mesh_with_reply = renderer.render(dict(mesh_base_req, meshes=tsmc._handoff_meshes(glb)))
mesh_with_rgb = decode_rgb(mesh_with_reply)
mesh_delta = np.abs(mesh_with_rgb.astype(np.int64) - mesh_base_rgb.astype(np.int64)).sum(axis=2)
changed_gt8 = int((mesh_delta > 8).sum())
expected_centre = tsmc._projected_centre(glb, mesh_camera, 256, 256)
observed_centre = None
if changed_gt8 > 0:
    ys, xs = np.nonzero(mesh_delta > 8)
    observed_centre = [round(float(xs.mean()), 3), round(float(ys.mean()), 3)]
report["cases"]["mesh_omitted"] = {
    "ok": True,
    "meshReport": mesh_with_reply.get("meshReport"),
    "changedPixelsGt8": changed_gt8,
    "changedPixelsGt0": int((mesh_delta > 0).sum()),
    "expectedProjectedCentroid": [round(float(x), 3) for x in expected_centre],
    "observedCentroid": observed_centre,
    "baselineArtifact": save_frame("mesh-baseline", mesh_base_rgb),
    "withMeshArtifact": save_frame("mesh-with-glb", mesh_with_rgb),
    "nativeEvents": list(native_events),
    "issueReference": "ROADMAP-C02-B03-MESH-CAMERA" if mesh_with_reply.get("meshReport", {}).get("meshesRendered", 0) == 0 else None,
}

# 2. IBL 1 and 0 replay (512x512 Fuji)
base_req = tsrs._base_request()
def run_case(name: str, changes: dict):
    native_events.clear()
    req = copy.deepcopy(base_req)
    req.update(changes)
    try:
        reply, im = tsrs._render_reply(service, renderer, req)
        rgb_u8 = np.asarray(im, dtype=np.uint8)
        art = save_frame(name, rgb_u8)
        return {
            "ok": True,
            "plate": reply.get("plate"),
            "plateSkippedFor": reply.get("plateSkippedFor"),
            "renderPath": reply.get("renderPath"),
            "temporal": reply.get("temporal"),
            "artifact": art,
            "nativeEvents": list(native_events),
        }, rgb_u8
    except Exception as exc:
        return {
            "ok": False,
            "errorType": type(exc).__name__,
            "errorMessage": str(exc),
            "nativeEvents": list(native_events),
        }, None

ibl1_res, ibl1_rgb = run_case("ibl-1", {"iblIntensity": 1.0})
ibl0_res, ibl0_rgb = run_case("ibl-0", {"iblIntensity": 0.0})
ibl_diff = {}
if ibl1_rgb is not None and ibl0_rgb is not None:
    d = np.abs(ibl1_rgb.astype(np.int64) - ibl0_rgb.astype(np.int64)).sum(axis=2)
    ibl_diff = {
        "changedPixelsGt8": int((d > 8).sum()),
        "changedPixelsGt0": int((d > 0).sum()),
        "maxPixelDelta": int(d.max()),
    }
report["cases"]["ibl_1_and_0"] = {
    "ibl1": ibl1_res,
    "ibl0": ibl0_res,
    "diffIbl1VsIbl0": ibl_diff,
    "issueReference": "ROADMAP-C05-IBL-CACHE" if ibl_diff.get("changedPixelsGt8", 0) == 0 else None,
}

if getattr(f3d, "__version__", None) == "1.53.1":
    original_env = ms._TerrainRenderResources.env_maps
    def force_zero(self, hdr_path):
        return self._f3d.IBL.from_hdr(hdr_path, intensity=0.0)
    ms._TerrainRenderResources.env_maps = force_zero
    try:
        diag_res, diag_rgb = run_case("ibl-0-diagnostic-override", {"iblIntensity": 0.0})
    finally:
        ms._TerrainRenderResources.env_maps = original_env
    diag_diff = {}
    if ibl1_rgb is not None and diag_rgb is not None:
        d = np.abs(ibl1_rgb.astype(np.int64) - diag_rgb.astype(np.int64)).sum(axis=2)
        diag_diff = {
            "changedPixelsGt8": int((d > 8).sum()),
            "changedPixelsGt0": int((d > 0).sum()),
        }
    report["cases"]["ibl_1_and_0"]["diagnosticOverride1531Only"] = {
        "note": "Diagnostic-only process override; establishes causal contribution, not a fix.",
        "result": diag_res,
        "diffVsIbl1": diag_diff,
    }

# 3. Depth only
depth_res, _ = run_case("depth-only", {"quality": {**base_req["quality"], "aov": {"depth": True}}})
depth_res["issueReference"] = None if depth_res["ok"] else "ROADMAP-C06-AOV-FRAME"
report["cases"]["depth_only"] = depth_res

# 4. Denoise only
denoise_res, _ = run_case("denoise-only", {"quality": {**base_req["quality"], "denoise": True}})
denoise_res["issueReference"] = None if denoise_res["ok"] else "ROADMAP-C06-AOV-FRAME"
report["cases"]["denoise_only"] = denoise_res

# 5. Plate without vectors
plate_res, _ = run_case(
    "plate-without-vectors",
    {"cartography": base_req["cartography"] + [{"type": "plate", "visible": True, "title": "Audit", "legend": False, "id": "plate", "name": "Plate"}]},
)
plate_res["issueReference"] = None if plate_res["ok"] else "ROADMAP-C06-AOV-FRAME"
report["cases"]["plate_without_vectors"] = plate_res

glb.unlink(missing_ok=True)
leftovers = list_inventory(temp_root)
leftover_exrs = [item for item in leftovers if item["relativePath"].lower().endswith(".exr")]
report["postRunTempInventory"] = {
    "totalFileCount": len(leftovers),
    "totalBytes": sum(i["bytes"] for i in leftovers),
    "exrFileCount": len(leftover_exrs),
    "exrTotalBytes": sum(i["bytes"] for i in leftover_exrs),
    "issueReference": "ROADMAP-B04-TEMP-EXR-CLEANUP" if len(leftover_exrs) > 0 else None,
    "files": leftovers,
}
report["outputInventory"] = list_inventory(out_root)

(out_root / "probe-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print(json.dumps({
    "lane": lane_name,
    "meshRendered": report["cases"]["mesh_omitted"]["meshReport"]["meshesRendered"],
    "iblChangedGt8": ibl_diff.get("changedPixelsGt8"),
    "depthOnlyOk": depth_res["ok"],
    "denoiseOnlyOk": denoise_res["ok"],
    "plateWithoutVectorsOk": plate_res["ok"],
    "leftoverExrCount": len(leftover_exrs),
    "leftoverExrBytes": sum(i["bytes"] for i in leftover_exrs),
}))
"""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def check_historical_files(roots: dict[str, Path], pins: dict[str, str]) -> dict[str, str]:
    """The unguarded build includes local changes. Its commit alone is insufficient."""
    actual = {}
    for key, expected in pins.items():
        group, _, name = key.partition("/")
        directory = roots[group].resolve()
        source = (directory / name).resolve()
        if not source.is_relative_to(directory) or not source.is_file():
            raise ValueError(f"Historical input missing or outside its lane: {key}")
        actual[key] = sha256_file(source)
        if actual[key] != expected:
            raise ValueError(f"Historical input differs from the frozen baseline: {key}")
    return actual


def historical_inputs(roots: dict[str, Path], python_exe: Path, frozen_inputs: Path) -> dict[str, Any]:
    import a01_freeze

    baseline = Path(__file__).with_name("unguarded-baseline.json")
    pins = json.loads(baseline.read_bytes())
    frozen = json.loads(frozen_inputs.read_bytes())
    for name in ("head", "sourceFingerprint"):
        if frozen["studio"][name] != pins[name]:
            raise ValueError(f"Historical input has an unexpected {name}")
    result = a01_freeze.verify_tree_against_manifest(roots["snapshot"], frozen)
    if not result["ok"]:
        raise ValueError(f"Historical input failed the A01 verification: {result['failures']}")
    return {
        "head": pins["head"],
        "sourceFingerprint": result["sourceFingerprint"],
        "treeDigest": result["treeDigest"],
        "frozenInputsSha256": sha256_file(frozen_inputs),
        "baselineSha256": sha256_file(baseline),
        "interpreter": str(python_exe),
        "interpreterSha256": sha256_file(python_exe),
        "files": check_historical_files(roots, pins["files"]),
    }


def make_lane_env(lane_root: Path) -> dict[str, str]:
    env = os.environ.copy()
    env.pop("FORGE3D_VERIFY_WHEEL", None)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONNOUSERSITE"] = "1"
    env["FORGE3D_NO_BOOTSTRAP"] = "1"
    env["FORGE3D_TESSELLA_REQUIRED_GPU"] = "1"
    env["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    env["PYTHONPATH"] = str(lane_root)
    return env


def parse_junit(junit_path: Path) -> dict[str, Any]:
    tree = ET.parse(junit_path)
    root = tree.getroot()
    suites = [root] if root.tag == "testsuite" else list(root.findall("testsuite"))
    cases: list[dict[str, Any]] = []
    totals: dict[str, Any] = {"tests": 0, "failures": 0, "errors": 0, "skipped": 0, "junitSuiteTimeSeconds": 0.0}
    for suite in suites:
        totals["tests"] += int(suite.attrib.get("tests", 0))
        totals["failures"] += int(suite.attrib.get("failures", 0))
        totals["errors"] += int(suite.attrib.get("errors", 0))
        totals["skipped"] += int(suite.attrib.get("skipped", 0))
        totals["junitSuiteTimeSeconds"] = round(
            totals["junitSuiteTimeSeconds"] + float(suite.attrib.get("time", 0.0)), 3
        )
        for tc in suite.findall("testcase"):
            failure = tc.find("failure")
            error = tc.find("error")
            skipped = tc.find("skipped")
            status = "passed"
            detail = None
            if failure is not None:
                status = "failed"
                detail = (failure.attrib.get("message", "") + "\n" + (failure.text or "")).strip()
            elif error is not None:
                status = "error"
                detail = (error.attrib.get("message", "") + "\n" + (error.text or "")).strip()
            elif skipped is not None:
                status = "skipped"
                detail = skipped.attrib.get("message", "")
            cases.append({
                "classname": tc.attrib.get("classname", ""),
                "name": tc.attrib.get("name", ""),
                "time": float(tc.attrib.get("time", 0.0)),
                "status": status,
                "detail": detail,
            })
    totals["passed"] = totals["tests"] - totals["failures"] - totals["errors"] - totals["skipped"]
    totals["junitCaseTimeSumSeconds"] = round(sum(c["time"] for c in cases), 3)
    return {"totals": totals, "cases": cases}


def verify_seven(result: dict[str, Any], *, negative: bool) -> dict[str, Any]:
    """Bind the baseline to the frozen nodes, process result and observed failure causes."""
    totals = result["totals"]
    expected = dict(tests=7, passed=0 if negative else 7, failures=7 if negative else 0, errors=0, skipped=0)
    if result["exitCode"] != int(negative) or any(totals[k] != v for k, v in expected.items()):
        raise RuntimeError(f"Unexpected historical suite result, exit {result['exitCode']}, {totals}")

    cases = result["cases"]
    nodes = []
    for case in cases:
        module = case["classname"].removeprefix("tests.")
        nodes.append(f"tests/{module}.py::{case['name']}")
    if sorted(nodes) != sorted(SEVEN_NODE_IDS):
        raise RuntimeError(f"Missing, extra or duplicated historical test identity in {nodes}")

    checks = {}
    for case in cases:
        name, detail = case["name"], case["detail"]
        if not negative:
            if case["status"] != "passed" or detail is not None:
                raise RuntimeError(f"Unexpected historical control failure for {name}")
            continue
        needle, category, issue = EXPECTED_1531_FAILURE_PATTERNS[name]
        # Tracebacks include test names and source text. Require the actual exception or
        # assertion too, so e.g. 'hdri' in a test name cannot excuse a crashed worker.
        cause = {
            "mesh_omitted": "assert 0 == 1",
            "missing_hdr_writer": "ImportError: cannot import name 'write_hdr' from 'forge3d.io'",
            "unsupported_hdri_sky_model": "ValueError: model must be one of",
            "ibl_intensity_ignored": "IBL off moved only 0 samples",
            "missing_retained_aov_frame": "RuntimeError: This Forge3D MapScene does not expose the in-memory frame",
        }[category]
        if case["status"] != "failed" or not detail or needle not in detail or cause not in detail:
            raise RuntimeError(f"Public 1.53.1 failure category mismatch for {name}: {detail}")
        checks[name] = dict(expectedCategory=category, needle=needle, cause=cause,
                            issueReference=issue, matched=True)
    return checks


def run_paired_pytest(
    python_exe: Path,
    snapshot_root: Path,
    lane_name: str,
    lane_root: Path,
    out_dir: Path,
) -> dict[str, Any]:
    junit_path = out_dir / f"junit-{lane_name}.xml"
    log_path = out_dir / f"pytest-{lane_name}.log"
    basetemp = out_dir / f"_pytest-tmp-{lane_name}"
    if basetemp.exists() or junit_path.exists() or log_path.exists():
        raise FileExistsError(f"Use a fresh baseline evidence directory for {lane_name}")

    cmd = [
        str(python_exe),
        "-m",
        "pytest",
        "-vv",
        "-p",
        "no:cacheprovider",
        f"--basetemp={basetemp}",
        f"--junitxml={junit_path}",
        *SEVEN_NODE_IDS,
    ]
    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()
    proc = subprocess.run(
        cmd,
        cwd=str(snapshot_root),
        env=make_lane_env(lane_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=300,
    )
    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)
    log_path.write_text(
        f"cmd: {' '.join(cmd)}\nstartedAtUtc: {started_at_utc}\ncompletedAtUtc: {completed_at_utc}\nelapsedSeconds: {elapsed_seconds}\nexit: {proc.returncode}\n--- stdout ---\n{proc.stdout}\n--- stderr ---\n{proc.stderr}\n",
        encoding="utf-8",
    )
    parsed = parse_junit(junit_path)
    return {
        "lane": lane_name,
        "command": " ".join(cmd),
        "exitCode": proc.returncode,
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "junitXml": str(junit_path.name),
        "junitSha256": sha256_file(junit_path),
        "logSha256": sha256_file(log_path),
        "logFile": str(log_path.name),
        **parsed,
    }


def verify_studio_sidecar_and_decode_rgb(
    scene_id: str,
    scene_rec: dict[str, Any],
    out_dir: Path,
) -> dict[str, Any]:
    """Independently decode Studio-exported PNG as RGB and verify ALL fields of
    Studio's `still_sidecar()` JSON against the actual project request settings."""
    import numpy as np
    from PIL import Image

    png_path = Path(scene_rec["pngPath"])
    json_path = Path(scene_rec["jsonPath"])
    with Image.open(png_path) as img:
        mode = img.mode
        size = list(img.size)
        rgb = np.asarray(img.convert("RGB"), dtype=np.uint8)

    assert size == [320, 240], f"{scene_id}: expected 320x240 PNG, got {size}"
    assert rgb.shape == (240, 320, 3), f"{scene_id}: expected RGB (240,320,3), got {rgb.shape}"
    assert float(rgb.std()) > 1.0, f"{scene_id}: decoded RGB image appears blank/constant"

    sidecar = json.loads(json_path.read_text(encoding="utf-8"))
    req_render = scene_rec["requestedRenderSettings"]

    def _approx(a: float, b: float, tol: float = 1e-4) -> bool:
        return math.isfinite(float(a)) and math.isfinite(float(b)) and abs(float(a) - float(b)) <= tol

    checks = {
        "dimensionsMatch320x240": sidecar.get("width") == 320 and sidecar.get("height") == 240,
        "rendererIsMapscene": sidecar.get("renderer") == "forge3d.mapscene.render",
        "revisionMatchesSession": sidecar.get("revision") == scene_rec["revision"],
        "handoffKeyPresent": isinstance(sidecar.get("handoffKey"), str) and len(sidecar["handoffKey"]) > 0,
        "outputKeyStripped": "output" not in sidecar and "id" not in sidecar,
        "frameMsPositive": isinstance(sidecar.get("frameMs"), (int, float)) and sidecar["frameMs"] > 0,
        "exposureMatchesRequest": _approx(sidecar["exposure"], req_render["exposure"]),
        "iblIntensityMatchesRequest": _approx(sidecar["iblIntensity"], req_render["iblIntensity"]),
        "environmentNull": sidecar.get("environment") is None,
        "envBgIntensityMatchesRequest": _approx(
            sidecar["environmentBackgroundIntensity"], req_render["environmentBackgroundIntensity"]
        ),
        "shadowsMatchesRequest": sidecar.get("shadows") is req_render["shadows"],
        "zScalePositiveFinite": isinstance(sidecar.get("zScale"), (int, float)) and math.isfinite(sidecar["zScale"]) and sidecar["zScale"] > 0,
        "cameraFieldsFinite": (
            isinstance(sidecar.get("camera"), dict)
            and all(math.isfinite(float(sidecar["camera"][k])) for k in ("fovDeg", "phiDeg", "thetaDeg", "radius", "rollDeg"))
            and isinstance(sidecar["camera"].get("target"), list)
            and len(sidecar["camera"]["target"]) == 3
            and all(math.isfinite(float(v)) for v in sidecar["camera"]["target"])
        ),
        "sunFieldsFinite": (
            isinstance(sidecar.get("sun"), dict)
            and all(math.isfinite(float(sidecar["sun"][k])) for k in ("azimuthDeg", "elevationDeg", "intensity"))
            and isinstance(sidecar["sun"].get("color"), list)
            and len(sidecar["sun"]["color"]) == 3
        ),
        "qualitySkyMatchesRequest": (
            sidecar["quality"]["sky"] is req_render["sky"]
            and sidecar["quality"]["skyModel"] == req_render["skyModel"]
            and _approx(sidecar["quality"]["skyTurbidity"], req_render["skyTurbidity"])
            and _approx(sidecar["quality"]["skyGroundAlbedo"], req_render["skyGroundAlbedo"])
            and _approx(sidecar["quality"]["skyExposure"], req_render["skyExposure"])
        ),
        "qualityAovAndDenoiseOff": (
            sidecar["quality"]["aov"] == {"albedo": False, "normal": False, "depth": False}
            and sidecar["quality"]["denoise"] is False
            and sidecar["stillAov"] == {"albedo": False, "normal": False, "depth": False}
            and sidecar["stillDenoise"] is False
        ),
        "meshesEmpty": sidecar.get("meshes") == [],
        "cartographyMatchesStarter": (
            any(l.get("type") == "relief" for l in sidecar.get("cartography", []))
            and (
                scene_id != "bryce"
                or any(
                    l.get("type") == "imagery" and "Bryce_Canyon_naip.tif" in str(l.get("path", ""))
                    for l in sidecar.get("cartography", [])
                )
            )
        ),
        "collisionRefusedByStudioShell": scene_rec["collisionRefusedByStudioShell"] is True,
        "allHashesUnchanged": (
            scene_rec["pngSha256Before"] == scene_rec["pngSha256After"] == sha256_file(png_path)
            and scene_rec["jsonSha256Before"] == scene_rec["jsonSha256After"] == sha256_file(json_path)
        ),
    }
    failed_checks = [k for k, v in checks.items() if not v]
    if failed_checks:
        raise RuntimeError(f"Sidecar/RGB verification failed for {scene_id}: {failed_checks}")

    npy_path = out_dir / f"{scene_id}-rgb.npy"
    np.save(npy_path, rgb)
    return {
        "pngPath": str(png_path),
        "jsonPath": str(json_path),
        "rgbNpyPath": str(npy_path),
        "pngMode": mode,
        "dimensions": size,
        "rgbMean": [round(float(x), 3) for x in rgb.mean(axis=(0, 1))],
        "rgbStd": round(float(rgb.std()), 3),
        "pngSha256Before": scene_rec["pngSha256Before"],
        "pngSha256After": scene_rec["pngSha256After"],
        "jsonSha256Before": scene_rec["jsonSha256Before"],
        "jsonSha256After": scene_rec["jsonSha256After"],
        "collisionRefusedByStudioShell": True,
        "collisionError": scene_rec["collisionError"],
        "allHashesUnchanged": True,
        "sidecarVerificationChecks": checks,
    }


def run_studio_positive_controls(
    worktree_root: Path,
    extracted_offline_dir: Path,
    python_exe: Path,
    lane_root: Path,
    expected_version: str,
    lane_name: str,
    out_dir: Path,
    log_path: Path,
) -> dict[str, Any]:
    driver = worktree_root / "scripts" / "phase-a" / "a03_studio_stills.mjs"
    cmd = [
        "node",
        str(driver),
        str(extracted_offline_dir),
        str(python_exe),
        str(lane_root),
        expected_version,
        lane_name,
        str(out_dir),
    ]
    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()
    proc = subprocess.run(
        cmd,
        cwd=str(worktree_root),
        env=make_lane_env(lane_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=300,
    )
    log_path.write_text(
        f"cmd: {' '.join(cmd)}\nstartedAtUtc: {started_at_utc}\nexit: {proc.returncode}\n--- stdout ---\n{proc.stdout}\n--- stderr ---\n{proc.stderr}\n",
        encoding="utf-8",
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Studio shell positive-control driver failed for {lane_name} (exit {proc.returncode}), "
            f"see {log_path}:\n{proc.stderr[-1500:]}"
        )
    raw = json.loads((out_dir / "studio-stills-report.json").read_text(encoding="utf-8"))
    verified_scenes = {
        sid: verify_studio_sidecar_and_decode_rgb(sid, raw["scenes"][sid], out_dir)
        for sid in ("swiss", "bryce")
    }
    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)
    summary = {
        "lane": lane_name,
        "command": " ".join(cmd),
        "exitCode": proc.returncode,
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "shellSourcePath": raw["shellSourcePath"],
        "shellSha256": raw["shellSha256"],
        "engineProbeFromStudio": raw["engineProbeFromStudio"],
        "scenes": verified_scenes,
    }
    (out_dir / "positive-controls.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return summary


def run_worker(
    python_exe: Path,
    lane_root: Path,
    script: str,
    worker_args: list[str],
    log_path: Path,
) -> dict[str, Any]:
    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()
    proc = subprocess.run(
        [str(python_exe), "-c", script, *worker_args],
        env=make_lane_env(lane_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=300,
    )
    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)
    log_path.write_text(
        f"startedAtUtc: {started_at_utc}\ncompletedAtUtc: {completed_at_utc}\nelapsedSeconds: {elapsed_seconds}\nexit: {proc.returncode}\n--- stdout ---\n{proc.stdout}\n--- stderr ---\n{proc.stderr}\n",
        encoding="utf-8",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Worker failed (exit {proc.returncode}), see {log_path}:\n{proc.stderr[-1000:]}")
    for line in reversed(proc.stdout.splitlines()):
        if line.strip().startswith("{"):
            res = json.loads(line.strip())
            res["startedAtUtc"] = started_at_utc
            res["completedAtUtc"] = completed_at_utc
            res["elapsedSeconds"] = elapsed_seconds
            return res
    raise RuntimeError(f"Worker produced no JSON summary, see {log_path}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase A03: Lock the seven failing cases and positive controls.")
    parser.add_argument("--worktree", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--snapshot-root", type=Path, required=True)
    parser.add_argument("--frozen-inputs", type=Path, required=True, help="The unguarded A01 inputs.json")
    parser.add_argument("--extracted-offline-dir", type=Path, required=True)
    parser.add_argument("--python-exe", type=Path, required=True)
    parser.add_argument("--lanes-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()

    worktree_root = args.worktree.resolve()
    snapshot_root = args.snapshot_root.resolve()
    extracted_offline_dir = args.extracted_offline_dir.resolve()
    python_exe = args.python_exe.resolve()
    lanes_dir = args.lanes_dir.resolve()
    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if any(out_dir.iterdir()):
        raise FileExistsError(f"Use a fresh baseline evidence directory, {out_dir} is not empty")

    control_root = lanes_dir / "control-98040910"
    public_root = lanes_dir / "public-1.53.1"

    roots = {"snapshot": snapshot_root, "offline": extracted_offline_dir,
             "control": control_root, "public": public_root}
    before = historical_inputs(roots, python_exe, args.frozen_inputs)
    proof = out_dir / "historical-inputs.json"
    proof.write_text(json.dumps({"before": before}, indent=2) + "\n", encoding="utf-8")

    fixture_hashes = {}
    for rel in FIXTURE_PATHS:
        p = snapshot_root / rel
        fixture_hashes[rel] = {
            "bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        }
    (out_dir / "fixture-hashes.json").write_text(json.dumps(fixture_hashes, indent=2) + "\n", encoding="utf-8")

    # 1. Paired 7-case pytest runs
    ctrl_pytest = run_paired_pytest(python_exe, snapshot_root, "control-98040910", control_root, out_dir)
    pub_pytest = run_paired_pytest(python_exe, snapshot_root, "public-1.53.1", public_root, out_dir)

    ct = ctrl_pytest["totals"]
    pt = pub_pytest["totals"]
    verify_seven(ctrl_pytest, negative=False)
    category_checks = verify_seven(pub_pytest, negative=True)

    # 2. Positive controls through Studio's ACTUAL extracted shell binary on BOTH lanes
    pos_ctrl_dir = out_dir / "positive-controls" / "control-98040910"
    pos_pub_dir = out_dir / "positive-controls" / "public-1.53.1"
    pos_ctrl = run_studio_positive_controls(
        worktree_root, extracted_offline_dir, python_exe, control_root, "1.49.0", "control-98040910",
        pos_ctrl_dir, out_dir / "positive-controls-control-98040910.log",
    )
    pos_pub = run_studio_positive_controls(
        worktree_root, extracted_offline_dir, python_exe, public_root, "1.53.1", "public-1.53.1",
        pos_pub_dir, out_dir / "positive-controls-public-1.53.1.log",
    )

    # 3. Isolated diagnostic replays on both lanes
    rep_ctrl_dir = out_dir / "isolated-replays" / "control-98040910"
    rep_pub_dir = out_dir / "isolated-replays" / "public-1.53.1"
    rep_ctrl_summary = run_worker(
        python_exe, control_root, ISOLATED_REPLAY_WORKER,
        [str(snapshot_root), str(rep_ctrl_dir), "control-98040910"],
        out_dir / "isolated-replay-control-98040910.log",
    )
    rep_pub_summary = run_worker(
        python_exe, public_root, ISOLATED_REPLAY_WORKER,
        [str(snapshot_root), str(rep_pub_dir), "public-1.53.1"],
        out_dir / "isolated-replay-public-1.53.1.log",
    )

    # 4. Cross-lane pixel diffs
    import numpy as np
    cross_diffs: dict[str, Any] = {}
    for sid in ("swiss", "bryce"):
        a = np.load(pos_ctrl_dir / f"{sid}-rgb.npy").astype(np.int64)
        b = np.load(pos_pub_dir / f"{sid}-rgb.npy").astype(np.int64)
        d = np.abs(a - b).sum(axis=2)
        cross_diffs[f"positive_control_{sid}_320x240"] = {
            "controlPngSha256": pos_ctrl["scenes"][sid]["pngSha256Before"],
            "public1531PngSha256": pos_pub["scenes"][sid]["pngSha256Before"],
            "changedPixelsGt8": int((d > 8).sum()),
            "changedPixelsGt0": int((d > 0).sum()),
            "maxChannelSumDelta": int(d.max()),
        }

    rep_ctrl_full = json.loads((rep_ctrl_dir / "probe-report.json").read_text(encoding="utf-8"))
    rep_pub_full = json.loads((rep_pub_dir / "probe-report.json").read_text(encoding="utf-8"))
    for tag in ("mesh-baseline", "mesh-with-glb", "ibl-1", "ibl-0"):
        pa = rep_ctrl_dir / "arrays" / f"{tag}.npy"
        pb = rep_pub_dir / "arrays" / f"{tag}.npy"
        if pa.is_file() and pb.is_file():
            a = np.load(pa).astype(np.int64)
            b = np.load(pb).astype(np.int64)
            d = np.abs(a - b).sum(axis=2)
            cross_diffs[f"replay_{tag}_control_vs_1531"] = {
                "changedPixelsGt8": int((d > 8).sum()),
                "changedPixelsGt0": int((d > 0).sum()),
                "maxChannelSumDelta": int(d.max()),
            }

    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)

    after = historical_inputs(roots, python_exe, args.frozen_inputs)
    proof.write_text(json.dumps({"before": before, "after": after}, indent=2) + "\n", encoding="utf-8")
    if before != after:
        raise RuntimeError("Historical inputs changed during the paired run")

    per_case_diffs = {
        "historicalInputsSha256": sha256_file(proof),
        "schemaVersion": "1.0.0",
        "taskId": "A03",
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "generatedAtUtc": completed_at_utc,
        "pairedPytest": {
            "control": {
                **ctrl_pytest["totals"],
                "exitCode": ctrl_pytest["exitCode"],
                "command": ctrl_pytest["command"],
                "startedAtUtc": ctrl_pytest["startedAtUtc"],
                "completedAtUtc": ctrl_pytest["completedAtUtc"],
                "elapsedSeconds": ctrl_pytest["elapsedSeconds"],
            },
            "public1531": {
                **pub_pytest["totals"],
                "exitCode": pub_pytest["exitCode"],
                "command": pub_pytest["command"],
                "startedAtUtc": pub_pytest["startedAtUtc"],
                "completedAtUtc": pub_pytest["completedAtUtc"],
                "elapsedSeconds": pub_pytest["elapsedSeconds"],
            },
            "public1531FailureCategories": category_checks,
        },
        "positiveControls": {
            "control": pos_ctrl,
            "public1531": pos_pub,
        },
        "isolatedReplaySummaries": {
            "control": rep_ctrl_summary,
            "public1531": rep_pub_summary,
        },
        "leftoverComparison": {
            "control": rep_ctrl_full["postRunTempInventory"],
            "public1531": rep_pub_full["postRunTempInventory"],
        },
        "crossLanePixelDiffs": cross_diffs,
    }
    (out_dir / "per-case-diffs.json").write_text(json.dumps(per_case_diffs, indent=2) + "\n", encoding="utf-8")

    print(json.dumps({
        "task": "A03",
        "ok": True,
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "controlPytest": ct,
        "public1531Pytest": pt,
        "allSevenFailureCategoriesMatched": True,
        "swissBryceViaRealStudioShellBothLanes": True,
        "swissBryceFullSidecarAndCollisionVerified": True,
        "replayControl": rep_ctrl_summary,
        "replayPublic1531": rep_pub_summary,
        "outDir": str(out_dir),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
