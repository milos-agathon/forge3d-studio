"""Phase A03: Lock the seven failing cases and positive controls.

Reproduces the original unguarded baseline on the frozen Studio snapshot (from A01)
using the exact same isolated Python interpreter across both lanes:
  - control-98040910 (custom pin 1.49.0)
  - public-1.53.1 (PyPI 1.53.1)

Covers all three A03 DoD requirements:
  1. Paired execution of the exact 7 pytest node IDs with JUnit XML output.
     Requires 7 collected, 0 skipped, 0 collection errors per lane; 7/7 passed
     on control and 7/7 failed in their recorded categories on public 1.53.1.
  2. Positive controls: Swiss Alps and Bryce Canyon stills at 320x240 on both lanes.
     Decodes RGB, verifies matching JSON request and dimensions, retries the exact
     same paths, requires collision refusal and 4 unchanged file hashes per lane.
  3. Isolated diagnostic replays (mesh omitted, IBL 1 and 0, depth only, denoise
     only, plate without vectors) in isolated temporary roots per lane, retaining
     native reports, pixel arrays (.npy + control .png), output inventories,
     per-case diffs, and post-run leftover inventories.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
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
    "test_serialized_handoff_mesh_reaches_the_still": ("meshesRendered", "mesh_omitted"),
    "test_off_aim_handoff_mesh_tracks_the_requested_fov": ("meshesRendered", "mesh_omitted"),
    "test_an_explicit_null_fov_renders_with_the_fallback": ("meshesRendered", "mesh_omitted"),
    "test_shared_hdr_writer_reproduces_the_canonical_environment_bytes": ("write_hdr", "missing_hdr_writer"),
    "test_hdri_owns_the_sky_and_keeps_the_backdrop_intensity": ("hdri", "unsupported_hdri_sky_model"),
    "test_the_toon_viz_ibl_off_reaches_pixels": ("1000", "ibl_intensity_ignored"),
    "test_the_vector_attribute_legend_reaches_the_plate": ("in-memory frame", "missing_retained_aov_frame"),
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

SWISS_BRYCE_WORKER = r"""
import base64, hashlib, io, json, os, pathlib, sys, tempfile, uuid
import numpy as np
from PIL import Image

snapshot_root = pathlib.Path(sys.argv[1]).resolve()
out_root = pathlib.Path(sys.argv[2]).resolve()
lane_name = sys.argv[3]
out_root.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(snapshot_root / "src-tauri" / "src"))
import importlib.util
spec = importlib.util.spec_from_file_location("studio_render_service", snapshot_root / "src-tauri" / "src" / "studio_render.py")
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)
import forge3d

def sha256_file(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()

def publish_exclusive_still(renderer, request: dict, dest_png: pathlib.Path, dest_json: pathlib.Path):
    # Enforce Studio's exclusive destination preflight (commands.rs::validate_destination)
    for target in (dest_png, dest_json):
        if target.exists() or target.is_symlink():
            raise FileExistsError(f"Output already exists: {target}")

    staging = dest_png.parent / f".forge-export-{uuid.uuid4().hex}"
    staging.mkdir(parents=True, exist_ok=False)
    try:
        staged_png = staging / dest_png.name
        staged_json = staging / dest_json.name
        req_with_out = {**request, "output": str(staged_png)}
        reply = renderer.render(req_with_out)
        sidecar = {
            "schemaVersion": "1.0.0",
            "lane": lane_name,
            "engineVersion": getattr(forge3d, "__version__", None),
            "engineFile": getattr(forge3d, "__file__", None),
            "width": reply["width"],
            "height": reply["height"],
            "renderPath": reply.get("renderPath"),
            "temporal": reply.get("temporal"),
            "request": request,
        }
        staged_json.write_text(json.dumps(sidecar, indent=2) + "\n", encoding="utf-8")
        # Exclusive publish via os.link (mirrors StillOutput::publish_with)
        os.link(staged_json, dest_json)
        try:
            os.link(staged_png, dest_png)
        except Exception:
            raise
        return reply
    finally:
        for child in staging.iterdir():
            try:
                child.unlink()
            except OSError:
                pass
        try:
            staging.rmdir()
        except OSError:
            pass

scenes = [
    {
        "id": "swiss",
        "dem": str(snapshot_root / "assets/tif/switzerland_dem.tif"),
        "request": {
            "width": 320,
            "height": 240,
            "zScale": 1.0,
            "camera": {"phiDeg": 135.0, "thetaDeg": 45.0, "rollDeg": 0.0, "fovDeg": 45.0},
            "sun": {"azimuthDeg": 315.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
            "exposure": 1.35,
            "iblIntensity": 1.0,
            "environment": None,
            "environmentBackgroundIntensity": 1.0,
            "quality": {
                "shadows": True,
                "sky": True,
                "skyModel": "hosek",
                "aov": {"albedo": False, "normal": False, "depth": False},
                "denoise": False,
            },
            "cartography": [],
            "meshes": [],
        },
    },
    {
        "id": "bryce",
        "dem": str(snapshot_root / "assets/tif/Bryce_Canyon_1024.tif"),
        "request": {
            "width": 320,
            "height": 240,
            "zScale": 1.0,
            "camera": {"phiDeg": 135.0, "thetaDeg": 45.0, "rollDeg": 0.0, "fovDeg": 45.0},
            "sun": {"azimuthDeg": 315.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
            "exposure": 1.35,
            "iblIntensity": 1.0,
            "environment": None,
            "environmentBackgroundIntensity": 1.0,
            "quality": {
                "shadows": True,
                "sky": True,
                "skyModel": "hosek",
                "aov": {"albedo": False, "normal": False, "depth": False},
                "denoise": False,
            },
            "cartography": [
                {
                    "id": "bryce-naip",
                    "type": "imagery",
                    "visible": True,
                    "path": str(snapshot_root / "assets/tif/Bryce_Canyon_naip.tif"),
                    "opacity": 0.82,
                    "preserveColors": True,
                    "despeckle": False,
                }
            ],
            "meshes": [],
        },
    },
]

temp_root = out_root / "_temp"
temp_root.mkdir(parents=True, exist_ok=True)
tempfile.tempdir = str(temp_root)

results = {"lane": lane_name, "scenes": {}}
for scene in scenes:
    sid = scene["id"]
    renderer = service.StudioRenderer(scene["dem"], z_scale=1.0)
    dest_png = out_root / f"{sid}-still.png"
    dest_json = out_root / f"{sid}-still.json"
    reply = publish_exclusive_still(renderer, scene["request"], dest_png, dest_json)

    # Decode RGB and verify dimensions + JSON request match
    with Image.open(dest_png) as img:
        mode = img.mode
        size = list(img.size)
        rgb = np.asarray(img.convert("RGB"), dtype=np.uint8)
    assert size == [320, 240], f"{sid}: unexpected PNG size {size}"
    assert rgb.shape == (240, 320, 3), f"{sid}: unexpected RGB shape {rgb.shape}"
    sidecar = json.loads(dest_json.read_text(encoding="utf-8"))
    assert sidecar["width"] == 320 and sidecar["height"] == 240
    assert sidecar["request"]["width"] == 320 and sidecar["request"]["height"] == 240

    png_sha_before = sha256_file(dest_png)
    json_sha_before = sha256_file(dest_json)

    # Retry exact same paths -> must refuse collision and leave hashes untouched
    collision_refused = False
    collision_error = None
    try:
        publish_exclusive_still(renderer, scene["request"], dest_png, dest_json)
    except FileExistsError as exc:
        collision_refused = True
        collision_error = str(exc)

    png_sha_after = sha256_file(dest_png)
    json_sha_after = sha256_file(dest_json)
    assert collision_refused, f"{sid}: collision was NOT refused!"
    assert png_sha_before == png_sha_after, f"{sid}: PNG hash changed on collision!"
    assert json_sha_before == json_sha_after, f"{sid}: JSON hash changed on collision!"

    np.save(out_root / f"{sid}-rgb.npy", rgb)
    results["scenes"][sid] = {
        "pngPath": str(dest_png),
        "jsonPath": str(dest_json),
        "rgbNpyPath": str(out_root / f"{sid}-rgb.npy"),
        "pngMode": mode,
        "dimensions": size,
        "rgbMean": [round(float(x), 3) for x in rgb.mean(axis=(0, 1))],
        "rgbStd": round(float(rgb.std()), 3),
        "pngSha256Before": png_sha_before,
        "pngSha256After": png_sha_after,
        "jsonSha256Before": json_sha_before,
        "jsonSha256After": json_sha_after,
        "collisionRefused": collision_refused,
        "collisionError": collision_error,
        "allHashesUnchanged": (png_sha_before == png_sha_after and json_sha_before == json_sha_after),
    }

(out_root / "positive-controls.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
print(json.dumps(results))
"""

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

# Instrument MapScene in-process (no edits to installed code)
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
}

# Separate clearly-labeled diagnostic override on 1.53.1 (matches engine-audit/probe.py)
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
report["cases"]["depth_only"] = depth_res

# 4. Denoise only
denoise_res, _ = run_case("denoise-only", {"quality": {**base_req["quality"], "denoise": True}})
report["cases"]["denoise_only"] = denoise_res

# 5. Plate without vectors
plate_res, _ = run_case(
    "plate-without-vectors",
    {"cartography": base_req["cartography"] + [{"type": "plate", "visible": True, "title": "Audit", "legend": False, "id": "plate", "name": "Plate"}]},
)
report["cases"]["plate_without_vectors"] = plate_res

# Record post-run leftovers in isolated temporary root
# Remove only the test fixture GLB we wrote before scanning renderer leftovers
glb.unlink(missing_ok=True)
leftovers = list_inventory(temp_root)
leftover_exrs = [item for item in leftovers if item["relativePath"].lower().endswith(".exr")]
report["postRunTempInventory"] = {
    "totalFileCount": len(leftovers),
    "totalBytes": sum(i["bytes"] for i in leftovers),
    "exrFileCount": len(leftover_exrs),
    "exrTotalBytes": sum(i["bytes"] for i in leftover_exrs),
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


def make_lane_env(lane_root: Path) -> dict[str, str]:
    env = os.environ.copy()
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
    totals = {"tests": 0, "failures": 0, "errors": 0, "skipped": 0}
    for suite in suites:
        totals["tests"] += int(suite.attrib.get("tests", 0))
        totals["failures"] += int(suite.attrib.get("failures", 0))
        totals["errors"] += int(suite.attrib.get("errors", 0))
        totals["skipped"] += int(suite.attrib.get("skipped", 0))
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
    return {"totals": totals, "cases": cases}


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
    if basetemp.exists():
        shutil.rmtree(basetemp)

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
    proc = subprocess.run(
        cmd,
        cwd=str(snapshot_root),
        env=make_lane_env(lane_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=300,
    )
    log_path.write_text(
        f"cmd: {' '.join(cmd)}\nexit: {proc.returncode}\n--- stdout ---\n{proc.stdout}\n--- stderr ---\n{proc.stderr}\n",
        encoding="utf-8",
    )
    shutil.rmtree(basetemp, ignore_errors=True)
    parsed = parse_junit(junit_path)
    return {
        "lane": lane_name,
        "exitCode": proc.returncode,
        "junitXml": str(junit_path.name),
        "logFile": str(log_path.name),
        **parsed,
    }


def run_worker(
    python_exe: Path,
    lane_root: Path,
    script: str,
    worker_args: list[str],
    log_path: Path,
) -> dict[str, Any]:
    proc = subprocess.run(
        [str(python_exe), "-c", script, *worker_args],
        env=make_lane_env(lane_root),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=300,
    )
    log_path.write_text(
        f"exit: {proc.returncode}\n--- stdout ---\n{proc.stdout}\n--- stderr ---\n{proc.stderr}\n",
        encoding="utf-8",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Worker failed (exit {proc.returncode}), see {log_path}:\n{proc.stderr[-1000:]}")
    for line in reversed(proc.stdout.splitlines()):
        if line.strip().startswith("{"):
            return json.loads(line.strip())
    raise RuntimeError(f"Worker produced no JSON summary, see {log_path}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase A03: Lock the seven failing cases and positive controls.")
    parser.add_argument("--snapshot-root", type=Path, required=True)
    parser.add_argument("--python-exe", type=Path, required=True)
    parser.add_argument("--lanes-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    snapshot_root = args.snapshot_root.resolve()
    python_exe = args.python_exe.resolve()
    lanes_dir = args.lanes_dir.resolve()
    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    control_root = lanes_dir / "control-98040910"
    public_root = lanes_dir / "public-1.53.1"

    # Record fixture hashes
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

    # Assert exact A03 DoD #1 counts and failure categories
    ct = ctrl_pytest["totals"]
    pt = pub_pytest["totals"]
    if not (ct["tests"] == 7 and ct["passed"] == 7 and ct["failures"] == 0 and ct["errors"] == 0 and ct["skipped"] == 0):
        raise RuntimeError(f"Control lane did not pass 7/7 with 0 skips/errors: {ct}")
    if not (pt["tests"] == 7 and pt["passed"] == 0 and pt["failures"] == 7 and pt["errors"] == 0 and pt["skipped"] == 0):
        raise RuntimeError(f"Public 1.53.1 lane did not fail 7/7 with 0 skips/errors: {pt}")

    category_checks = {}
    for tc in pub_pytest["cases"]:
        name = tc["name"]
        needle, category = EXPECTED_1531_FAILURE_PATTERNS[name]
        matched = tc["status"] == "failed" and tc["detail"] is not None and (needle.lower() in tc["detail"].lower())
        category_checks[name] = {"expectedCategory": category, "needle": needle, "matched": matched}
        if not matched:
            raise RuntimeError(f"Public 1.53.1 failure category mismatch for {name}: {tc['detail']}")

    # 2. Positive controls: Swiss & Bryce 320x240 + collision refusal on both lanes
    pos_ctrl_dir = out_dir / "positive-controls" / "control-98040910"
    pos_pub_dir = out_dir / "positive-controls" / "public-1.53.1"
    pos_ctrl = run_worker(
        python_exe, control_root, SWISS_BRYCE_WORKER,
        [str(snapshot_root), str(pos_ctrl_dir), "control-98040910"],
        out_dir / "positive-controls-control-98040910.log",
    )
    pos_pub = run_worker(
        python_exe, public_root, SWISS_BRYCE_WORKER,
        [str(snapshot_root), str(pos_pub_dir), "public-1.53.1"],
        out_dir / "positive-controls-public-1.53.1.log",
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

    # 4. Compute cross-lane per-case diffs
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

    per_case_diffs = {
        "schemaVersion": "1.0.0",
        "taskId": "A03",
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "pairedPytest": {
            "control": ctrl_pytest["totals"],
            "public1531": pub_pytest["totals"],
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
        "controlPytest": ct,
        "public1531Pytest": pt,
        "allSevenFailureCategoriesMatched": True,
        "swissBryceCollisionProtectedBothLanes": True,
        "replayControl": rep_ctrl_summary,
        "replayPublic1531": rep_pub_summary,
        "outDir": str(out_dir),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
