"""Phase D (D01-D04) integration tests: versioned adapter, mesh/HDRI/IBL semantics,
aligned MapSceneFrame consumption without hidden fallbacks, and service boundaries.

Covers both deterministic unit/mock tests (always run in CI) and opt-in GPU
hardware tests (`@engine_required`) verified across C07 candidate, pinned
control 98040910, and public 1.53.1 limited lanes.
"""

from __future__ import annotations

import base64
import hashlib
import json
import shutil
import importlib.util
import io
import os
import struct
import sys
import types
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "tests"))
sys.path.insert(0, str(REPO / "src-tauri" / "src"))

from _engine_gate import engine_required  # noqa: E402

SERVICE = REPO / "src-tauri" / "src" / "studio_render.py"
BRYCE_DEM = REPO / "assets" / "tif" / "Bryce_Canyon_1024.tif"
FUJI_DEM = REPO / "assets" / "tif" / "Mount_Fuji_30m.tif"
LUX_DEM = REPO / "assets" / "tif" / "luxembourg_dem.tif"
LUX_RAIL = REPO / "assets" / "gpkg" / "luxembourg_rail.gpkg"

# Roadmap evidence panel swatches for Luxembourg rail legend (6 rows)
LUX_LEGEND_SWATCHES = (
    ("main", (230, 159, 0)),
    ("industrial", (86, 180, 233)),
    ("branch", (0, 158, 115)),
    ("tourism", (0, 114, 178)),
    ("test", (213, 94, 0)),
    ("siding", (240, 228, 66)),
)


def test_d04_acceptance_marker_is_published_after_the_writer_closes(tmp_path, monkeypatch):
    root = tmp_path / "D04"
    root.mkdir()
    monkeypatch.setenv("STUDIO_D_RUN", str(tmp_path))
    monkeypatch.setattr(sys, "path", list(sys.path))
    path = REPO / "scripts" / "phase-d" / "barrier_service.py"
    spec = importlib.util.spec_from_file_location("phase_d_barrier", path)
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    assert (root / "worker.pid").read_text() == str(os.getpid())
    worker.original = lambda _self, request: request["id"]
    hold, accepted = root / "hold", root / "accepted"
    hold.touch()
    observed = []

    def interrupt_write(file, text, encoding):
        with file.open("w", encoding=encoding) as stream:
            stream.write(text)
            stream.flush()
            observed.append(accepted.exists())

    def release(_seconds):
        # A Rust reader can consume and unlink the advertised file immediately.
        assert accepted.read_text(encoding="ascii") == "17"
        hold.unlink()
        accepted.unlink()

    monkeypatch.setattr(Path, "write_text", interrupt_write)
    monkeypatch.setattr(worker, "time", types.SimpleNamespace(monotonic=lambda: 0, sleep=release))
    assert worker.render(None, {"id": 17}) == 17
    assert observed == [False]
    assert [p.name for p in root.iterdir()] == ["worker.pid"]


def _capture(name, data):
    if root := os.environ.get("STUDIO_D_CAPTURE_DIR"):
        dest = Path(root) / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(data, Path):
            shutil.copyfile(data, dest)
        elif isinstance(data, np.ndarray):
            Image.fromarray(data.astype(np.uint8)).save(dest)
        else:
            dest.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _inventory(reply, directory):
    declared = [Path(f) for f in reply["producedFiles"]]
    actual = sorted(directory.iterdir())
    assert sorted(declared) == actual
    return {"files": [p.name for p in actual], "planes": reply["planeMetadata"],
            "frame": reply["frameMetadata"], "mesh": reply["meshReport"]}


def _load_service():
    spec = importlib.util.spec_from_file_location("studio_render_phase_d", SERVICE)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def _decode_png_b64(b64: str) -> np.ndarray:
    with Image.open(io.BytesIO(base64.b64decode(b64))) as im:
        return np.asarray(im.convert("RGB"), dtype=np.uint8)


def _write_rgbe_hdr(path: Path, rgb: np.ndarray) -> None:
    arr = np.asarray(rgb, dtype=np.float32)
    h, w, _ = arr.shape
    peak = arr.max(axis=-1)
    rgbe = np.zeros((h, w, 4), dtype=np.uint8)
    nonzero = peak > 1e-32
    if nonzero.any():
        _, exp = np.frexp(peak[nonzero])
        scale = np.exp2(8 - exp)[..., None]
        rgbe[nonzero, :3] = np.clip(arr[nonzero] * scale, 0, 255).astype(np.uint8)
        rgbe[nonzero, 3] = (exp + 128).astype(np.uint8)
    header = b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n" + f"-Y {h} +X {w}\n".encode("ascii")
    path.write_bytes(header + rgbe.tobytes())


def _make_stub_renderer(sr, tmp_path: Path):
    r = object.__new__(sr.StudioRenderer)
    r.f3d = types.SimpleNamespace(__version__="1.53.1")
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
    r._scratch_session = sr._OwnedScratchSession(scratch_root=tmp_path / "scratch")
    r.sky_path = r._scratch_session.dir / "studio-sky.hdr"
    sr.write_sky_hdr(r.sky_path)
    r._aether_lut = None
    r._overlay_rgba_cache = {}
    r._overlay_rgba_limit = 2
    r._overlay_byte_limit = 32 * 1024 * 1024
    r.size = None
    return r


# =============================================================================
# D01: Versioned Adapter Selection & No Private-Symbol Fallback on Unrecognized
# =============================================================================


def test_d01_adapter_refuses_private_symbols_on_unrecognized_build(monkeypatch):
    sr = _load_service()
    fake_f3d = types.SimpleNamespace(
        __version__="0.99.0-foreign",
        _forge3d=types.SimpleNamespace(__contracts__=()),
        MapScene=type("FakeMapScene", (), {}),
    )
    adapter = sr.StudioEngineAdapter(fake_f3d)
    assert adapter.profile == "forge3d.adapter.v1/unrecognized"
    assert not adapter.is_recognized
    assert not adapter.is_supported_full

    # render_scene MUST call scene.render() directly without importing private
    # `_shared_terrain_render_context`.
    called = {"render": 0}

    class _FakeScene:
        def render(self):
            called["render"] += 1

    adapter.render_scene(_FakeScene(), taa=True)
    assert called["render"] == 1

    # composite_labels MUST refuse private `_composite_native_label_layers`
    # when `composite_label_layers` is absent on an unrecognized build.
    rgb = np.zeros((16, 16, 3), dtype=np.uint8)
    layer = types.SimpleNamespace(layer_id="lbl-1")
    with pytest.raises(sr.StructuredRenderError) as exc_info:
        adapter.composite_labels(rgb, layer, {}, {})
    assert exc_info.value.code == "capability_unsupported"


# =============================================================================
# D02: Camera Validation, Explicit Null/Omitted FOV, HDRI & IBL Guards
# =============================================================================


def test_d02_orbit_for_meshes_validates_camera_and_resolves_null_or_omitted_fov():
    sr = _load_service()
    # Explicit null and omitted FOV both resolve to 45.0°
    cam_null = {"phiDeg": 135.0, "thetaDeg": 35.0, "fovDeg": None}
    cam_omit = {"phiDeg": 135.0, "thetaDeg": 35.0}
    o_null = sr.orbit_for_meshes(cam_null, [0.0, 0.0, 0.0], 1000.0, [0.1, 400000.0])
    o_omit = sr.orbit_for_meshes(cam_omit, [0.0, 0.0, 0.0], 1000.0, [0.1, 400000.0])
    assert o_null["fov_deg"] == pytest.approx(45.0)
    assert o_omit["fov_deg"] == pytest.approx(45.0)
    assert o_null["eye"] == o_omit["eye"]

    # Invalid FOV (0, negative, >=180, NaN), bad theta, bad radius, near >= far fail with camera_invalid
    bad_cases = [
        ({"phiDeg": 90.0, "thetaDeg": 45.0, "fovDeg": 0.0}, [0, 0, 0], 100.0, [0.1, 1000.0]),
        ({"phiDeg": 90.0, "thetaDeg": 45.0, "fovDeg": 180.0}, [0, 0, 0], 100.0, [0.1, 1000.0]),
        ({"phiDeg": 90.0, "thetaDeg": 45.0, "fovDeg": float("nan")}, [0, 0, 0], 100.0, [0.1, 1000.0]),
        ({"phiDeg": 90.0, "thetaDeg": 0.0, "fovDeg": 45.0}, [0, 0, 0], 100.0, [0.1, 1000.0]),
        ({"phiDeg": 90.0, "thetaDeg": 45.0, "fovDeg": 45.0}, [0, 0, 0], 0.0, [0.1, 1000.0]),
        ({"phiDeg": 90.0, "thetaDeg": 45.0, "fovDeg": 45.0}, [0, 0, 0], 100.0, [100.0, 50.0]),
        ({"phiDeg": float("inf"), "thetaDeg": 45.0, "fovDeg": 45.0}, [0, 0, 0], 100.0, [0.1, 1000.0]),
    ]
    for cam, tgt, rad, clip in bad_cases:
        with pytest.raises(sr.StructuredRenderError) as exc_info:
            sr.orbit_for_meshes(cam, tgt, rad, clip)
        assert exc_info.value.code == "camera_invalid"


def test_d02_missing_or_corrupt_hdri_and_invalid_ibl_fail_before_writes(tmp_path):
    sr = _load_service()
    r = _make_stub_renderer(sr, tmp_path)
    out_dir = tmp_path / "exports"
    out_dir.mkdir()
    try:
        # 1. Negative IBL intensity rejected with ibl_invalid
        with pytest.raises(sr.StructuredRenderError) as exc_info:
            r.render(
                {
                    "width": 64,
                    "height": 64,
                    "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
                    "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                    "iblIntensity": -0.5,
                    "quality": {"mode": "final"},
                    "output": str(out_dir / "bad_ibl.png"),
                }
            )
        assert exc_info.value.code == "ibl_invalid"

        # 2. Missing HDRI file rejected with hdr_invalid_or_missing (no silent fallback)
        with pytest.raises(sr.StructuredRenderError) as exc_info:
            r._mapscene_still(
                64,
                64,
                {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
                {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                str(tmp_path / "does-not-exist.hdr"),
                str(tmp_path / "out.png"),
            )
        assert exc_info.value.code == "hdr_invalid_or_missing"

        # 3. Corrupt non-HDR file rejected with hdr_invalid_or_missing
        bad_hdr = tmp_path / "corrupt.hdr"
        bad_hdr.write_bytes(b"NOT_A_RADIANCE_FILE")
        with pytest.raises(sr.StructuredRenderError) as exc_info:
            r._mapscene_still(
                64,
                64,
                {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
                {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                str(bad_hdr),
                str(tmp_path / "out.png"),
            )
        assert exc_info.value.code == "hdr_invalid_or_missing"

        assert list(out_dir.iterdir()) == []
    finally:
        r.close()


# =============================================================================
# D03: Aligned MapSceneFrame Consumption, OIDN Linearity, & Fault Injection
# =============================================================================


class _FakeProjection:
    def __init__(self, width: int, height: int):
        self.size = (width, height)
        self.params = types.SimpleNamespace(
            project_terrain_points=lambda pts, shared_frame=True: [(width / 2.0, height / 2.0, 0.5) for _ in pts],
            clip=[0.1, 400000.0],
        )

    def project_points(self, pts):
        return self.params.project_terrain_points(pts, shared_frame=True)


class _FakeMapSceneFrame:
    version = "forge3d.mapscene.frame/1"

    def __init__(self, width: int, height: int, planes: dict[str, np.ndarray], *, with_projection: bool = True):
        self.width = width
        self.height = height
        self.size = (width, height)
        self.render_id = 42
        self.released = False
        self.beauty = np.full((height, width, 4), [80, 120, 160, 255], dtype=np.uint8)
        self._planes = dict(planes)
        self._projection = _FakeProjection(width, height) if with_projection else None

    def has_plane(self, name: str) -> bool:
        return name in self._planes

    def plane(self, name: str) -> np.ndarray:
        return self._planes[name]

    @property
    def projection(self):
        if self._projection is None:
            raise KeyError("no projection")
        return self._projection

    def release(self):
        self.released = True


def test_d03_extract_frame_bundle_prefers_mapscene_frame_and_releases_after_render(tmp_path):
    sr = _load_service()
    r = _make_stub_renderer(sr, tmp_path)
    out_dir = tmp_path / "exports"
    out_dir.mkdir()
    try:
        W, H = 96, 64
        albedo = np.full((H, W, 3), 0.4, dtype=np.float32)
        normal = np.zeros((H, W, 3), dtype=np.float32)
        normal[..., 2] = 1.0
        depth = np.zeros((H, W), dtype=np.float32)
        depth[8:40, 8:56] = 0.35

        fake_frame = _FakeMapSceneFrame(W, H, {"albedo": albedo, "normal": normal, "depth": depth})
        released_flag = {"called": False}

        class _FakeScene:
            recipe = {}

            def __init__(self):
                self.last_frame = fake_frame
                self.last_aov_frame = None
                self.last_terrain_params = None

            def release_frame(self):
                released_flag["called"] = True
                self.last_frame.release()
                self.last_frame = None

        scene_box = {}

        def _fake_still(w, h, camera, sun, env, outp, **kw):
            sc = _FakeScene()
            scene_box["scene"] = sc
            return np.full((h, w, 3), 0.5, dtype=np.float32), sc, None

        r._mapscene_still = _fake_still
        r.sky_settings = lambda *a, **kw: None
        r.sun_visibility_settings = lambda *a, **kw: None
        r.water = lambda *a, **kw: (None, None)
        r.fog_settings = lambda *a, **kw: None

        out_png = out_dir / "aligned.png"
        reply = r.render(
            {
                "width": W,
                "height": H,
                "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
                "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                "quality": {
                    "mode": "final",
                    "shadows": False,
                    "aov": {"albedo": True, "normal": True, "depth": True},
                    "denoise": False,
                },
                "output": str(out_png),
            }
        )
        assert released_flag["called"] is True, "MapScene.release_frame() must run in finally"
        assert reply["frameMetadata"]["source"] == "mapscene_frame"
        assert reply["frameMetadata"]["version"] == "forge3d.mapscene.frame/1"
        assert reply["frameMetadata"]["renderId"] == 42
        assert set(reply["planeMetadata"].keys()) == {"albedo", "normal", "depth"}
        assert reply["planeMetadata"]["depth"]["foregroundPixels"] == 32 * 48
        # Verify exact declared output files and exact dimensions
        produced = sorted(p.name for p in out_dir.iterdir())
        assert produced == ["aligned.png", "aligned_albedo.png", "aligned_depth.png", "aligned_normal.png"]
        for name in produced:
            with Image.open(out_dir / name) as im:
                assert im.size == (W, H), f"{name} dimension mismatch"
    finally:
        r.close()


def test_d03_oidn_receives_linearized_beauty_and_current_frame_planes(tmp_path, monkeypatch):
    sr = _load_service()
    r = _make_stub_renderer(sr, tmp_path)
    out_dir = tmp_path / "exports"
    out_dir.mkdir()
    try:
        W, H = 64, 64
        albedo = np.full((H, W, 3), [0.25, 0.50, 0.75], dtype=np.float32)
        normal = np.zeros((H, W, 3), dtype=np.float32)
        normal[..., 1] = 1.0
        depth = np.full((H, W), 0.5, dtype=np.float32)

        fake_frame = _FakeMapSceneFrame(W, H, {"albedo": albedo, "normal": normal, "depth": depth})
        # Specific non-linear sRGB beauty value 128/255 ≈ 0.50196 -> linear ≈ 0.21586
        fake_frame.beauty[:, :, :3] = [128, 64, 192]

        class _FakeScene:
            recipe = {}

            def __init__(self):
                self.last_frame = fake_frame
                self.last_aov_frame = None
                self.last_terrain_params = None

            def release_frame(self):
                self.last_frame.release()
                self.last_frame = None

        r._mapscene_still = lambda w, h, *a, **kw: (np.zeros((h, w, 3), dtype=np.float32), _FakeScene(), None)
        r.sky_settings = lambda *a, **kw: None
        r.sun_visibility_settings = lambda *a, **kw: None
        r.water = lambda *a, **kw: (None, None)
        r.fog_settings = lambda *a, **kw: None

        captured = {}

        def _fake_oidn(b, a, n, hdr=False, quality="high"):
            captured["beauty"] = np.array(b, copy=True)
            captured["albedo"] = np.array(a, copy=True)
            captured["normal"] = np.array(n, copy=True)
            captured["hdr"] = hdr
            return b

        fake_mod = types.SimpleNamespace(oidn_available=lambda: True, oidn_denoise=_fake_oidn)
        monkeypatch.setitem(sys.modules, "forge3d.denoise_oidn", fake_mod)

        out_png = out_dir / "denoised_only.png"
        reply = r.render(
            {
                "width": W,
                "height": H,
                "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
                "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                "quality": {
                    "mode": "final",
                    "shadows": False,
                    "aov": {"albedo": False, "normal": False, "depth": False},
                    "denoise": True,
                },
                "output": str(out_png),
            }
        )
        expected_linear = sr.srgb_to_linear(np.array([128, 64, 192], dtype=np.float32) / 255.0)
        assert np.allclose(captured["beauty"][0, 0], expected_linear, atol=1e-5)
        assert np.allclose(captured["albedo"], albedo, atol=1e-6)
        assert np.allclose(captured["normal"], normal, atol=1e-6)
        assert reply["oidnTrace"]["applied"] is True
        assert reply["oidnTrace"]["inputColorSpace"] == "linear_srgb_eotf"
        # Denoise alone must produce ZERO undeclared AOV PNGs
        assert sorted(p.name for p in out_dir.iterdir()) == ["denoised_only.png"]
    finally:
        r.close()


def test_d03_fault_injection_exact_error_codes_and_zero_orphan_files(tmp_path, monkeypatch):
    sr = _load_service()
    r = _make_stub_renderer(sr, tmp_path)
    out_dir = tmp_path / "exports"
    out_dir.mkdir()
    W, H = 64, 64
    base_req = {
        "width": W,
        "height": H,
        "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
        "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
    }
    r.sky_settings = lambda *a, **kw: None
    r.sun_visibility_settings = lambda *a, **kw: None
    r.water = lambda *a, **kw: (None, None)
    r.fog_settings = lambda *a, **kw: None

    failures = []
    def _run_with_scene(scene_obj, extra_req):
        r._mapscene_still = lambda w, h, *a, **kw: (np.full((h, w, 3), 0.5, dtype=np.float32), scene_obj, None)
        req = {**base_req, **extra_req, "output": str(out_dir / "fault.png")}
        with pytest.raises(sr.StructuredRenderError) as exc_info:
            r.render(req)
        assert list(out_dir.iterdir()) == [], "Fault must leave zero orphan output files"
        failures.append({"code": exc_info.value.code, "message": str(exc_info.value), "files": []})
        _capture("D03/failure-receipts.json", failures)
        return exc_info.value.code

    try:
        good_albedo = np.full((H, W, 3), 0.5, dtype=np.float32)
        good_normal = np.zeros((H, W, 3), dtype=np.float32)
        good_normal[..., 2] = 1.0
        good_depth = np.full((H, W), 0.4, dtype=np.float32)

        # 1. File-only engine (no last_frame, no last_aov_frame, no last_terrain_params)
        file_only = types.SimpleNamespace(recipe={}, last_frame=None, last_aov_frame=None, last_terrain_params=None)
        assert (
            _run_with_scene(
                file_only,
                {"quality": {"mode": "final", "aov": {"depth": True}}, "cartography": []},
            )
            == "aov_unavailable"
        )
        assert (
            _run_with_scene(
                file_only,
                {
                    "quality": {"mode": "final", "aov": {}},
                    "cartography": [{"id": "p1", "type": "plate", "visible": True, "name": "Plate"}],
                },
            )
            == "plate_depth_unavailable"
        )
        assert (
            _run_with_scene(
                file_only,
                {
                    "quality": {"mode": "final", "aov": {}},
                    "cartography": [{"id": "v1", "type": "vector", "visible": True, "path": "x.gpkg"}],
                },
            )
            == "projection_unavailable"
        )

        # 2. No OIDN -> denoise_unavailable
        monkeypatch.setitem(
            sys.modules,
            "forge3d.denoise_oidn",
            types.SimpleNamespace(oidn_available=lambda: False, oidn_denoise=lambda *a, **kw: None),
        )
        ok_frame = _FakeMapSceneFrame(W, H, {"albedo": good_albedo, "normal": good_normal, "depth": good_depth})
        assert (
            _run_with_scene(
                types.SimpleNamespace(recipe={}, last_frame=ok_frame, release_frame=ok_frame.release),
                {"quality": {"mode": "final", "aov": {}, "denoise": True}},
            )
            == "denoise_unavailable"
        )

        # 3. Corrupt normal (NaN) -> corrupt_aov_plane
        nan_normal = good_normal.copy()
        nan_normal[4, 4, 0] = float("nan")
        corrupt_frame = _FakeMapSceneFrame(W, H, {"albedo": good_albedo, "normal": nan_normal, "depth": good_depth})
        assert (
            _run_with_scene(
                types.SimpleNamespace(recipe={}, last_frame=corrupt_frame, release_frame=corrupt_frame.release),
                {"quality": {"mode": "final", "aov": {"normal": True}}},
            )
            == "corrupt_aov_plane"
        )

        # 4. Missing depth for visible plate -> plate_depth_unavailable
        no_depth_frame = _FakeMapSceneFrame(W, H, {"albedo": good_albedo})
        assert (
            _run_with_scene(
                types.SimpleNamespace(recipe={}, last_frame=no_depth_frame, release_frame=no_depth_frame.release),
                {
                    "quality": {"mode": "final", "aov": {}},
                    "cartography": [{"id": "p1", "type": "plate", "visible": True, "name": "Plate"}],
                },
            )
            == "plate_depth_unavailable"
        )

        # 5. Mismatched plane dimensions -> aov_dimension_mismatch
        wrong_dim_depth = np.full((H // 2, W // 2), 0.5, dtype=np.float32)
        mismatch_frame = _FakeMapSceneFrame(W, H, {"depth": wrong_dim_depth})
        assert (
            _run_with_scene(
                types.SimpleNamespace(recipe={}, last_frame=mismatch_frame, release_frame=mismatch_frame.release),
                {"quality": {"mode": "final", "aov": {"depth": True}}},
            )
            == "aov_dimension_mismatch"
        )

        # 6. Missing projection -> projection_unavailable
        no_proj_frame = _FakeMapSceneFrame(W, H, {"depth": good_depth}, with_projection=False)
        assert (
            _run_with_scene(
                types.SimpleNamespace(recipe={}, last_frame=no_proj_frame, release_frame=no_proj_frame.release),
                {
                    "quality": {"mode": "final", "aov": {}},
                    "cartography": [{"id": "v1", "type": "vector", "visible": True, "path": "x.gpkg"}],
                },
            )
            == "projection_unavailable"
        )
    finally:
        r.close()


def test_d03_rolled_resampling_uses_bilinear_for_beauty_albedo_and_nearest_for_depth_normal(tmp_path):
    """D03: Verify exact rolled resampling filters: BILINEAR for beauty/albedo, NEAREST for depth/normal."""
    sr = _load_service()
    r = _make_stub_renderer(sr, tmp_path)
    out_dir = tmp_path / "rolled_resample"
    out_dir.mkdir()
    try:
        W, H = 96, 64

        def _fake_still(w, h, camera, sun, env, outp, **kw):
            # Sharp vertical step edge at x = w // 2 on the oversized rolled sensor
            beauty = np.zeros((h, w, 3), dtype=np.float32)
            beauty[:, w // 2 :, :] = 1.0
            albedo = np.zeros((h, w, 3), dtype=np.float32)
            albedo[:, w // 2 :, :] = 1.0
            depth = np.zeros((h, w), dtype=np.float32)
            depth[:, w // 2 :] = 1.0
            normal = np.zeros((h, w, 3), dtype=np.float32)
            # Two discrete unit normals: (-1, 0, 0) -> RGB (0, 128, 128) and (+1, 0, 0) -> RGB (255, 128, 128)
            normal[:, : w // 2, 0] = -1.0
            normal[:, w // 2 :, 0] = 1.0
            frame = _FakeMapSceneFrame(w, h, {"albedo": albedo, "normal": normal, "depth": depth})
            sc = types.SimpleNamespace(
                recipe={},
                last_frame=frame,
                last_aov_frame=None,
                last_terrain_params=None,
                release_frame=frame.release,
            )
            return beauty, sc, None

        r._mapscene_still = _fake_still
        r.sky_settings = lambda *a, **kw: None
        r.sun_visibility_settings = lambda *a, **kw: None
        r.water = lambda *a, **kw: (None, None)
        r.fog_settings = lambda *a, **kw: None

        out_png = out_dir / "rolled.png"
        reply = r.render(
            {
                "width": W,
                "height": H,
                "camera": {
                    "phiDeg": 90.0,
                    "thetaDeg": 45.0,
                    "radius": 500.0,
                    "target": [0, 0, 0],
                    "fovDeg": 45.0,
                    "rollDeg": 15.0,
                },
                "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                "quality": {
                    "mode": "final",
                    "shadows": False,
                    "aov": {"albedo": True, "normal": True, "depth": True},
                    "denoise": False,
                },
                "output": str(out_png),
            }
        )
        assert reply["frameMetadata"]["rolled"] is True

        with Image.open(out_dir / "rolled_depth.png") as im:
            assert im.size == (W, H)
            depth_vals = set(int(v) for v in np.unique(np.asarray(im.convert("L"))))
        assert depth_vals == {0, 255}, f"depth must use NEAREST (no blended grays), got {sorted(depth_vals)}"

        with Image.open(out_dir / "rolled_normal.png") as im:
            assert im.size == (W, H)
            norm_arr = np.asarray(im.convert("RGB")).reshape(-1, 3)
            norm_triplets = {tuple(int(c) for c in row) for row in np.unique(norm_arr, axis=0)}
        assert len(norm_triplets) == 2, f"normal must use NEAREST (only 2 exact triplets), got {norm_triplets}"

        with Image.open(out_dir / "rolled_albedo.png") as im:
            assert im.size == (W, H)
            albedo_vals = set(int(v) for v in np.unique(np.asarray(im.convert("RGB"))))
        intermediate_albedo = [v for v in albedo_vals if 5 < v < 250]
        assert len(intermediate_albedo) >= 3, f"albedo must use BILINEAR along rolled edge, got {sorted(albedo_vals)}"

        with Image.open(out_dir / "rolled.png") as im:
            assert im.size == (W, H)
            beauty_vals = set(int(v) for v in np.unique(np.asarray(im.convert("RGB"))))
        intermediate_beauty = [v for v in beauty_vals if 5 < v < 250]
        assert len(intermediate_beauty) >= 3, f"beauty must use BILINEAR along rolled edge, got {sorted(beauty_vals)}"
    finally:
        r.close()


# =============================================================================
# GPU Hardware Integration Suite (D02 & D03) — Executed on Candidate & Control
# =============================================================================


@engine_required
def test_d02_live_two_meshes_and_hdri_ibl_and_same_path_change(tmp_path):
    from test_gltf_import import _write_material_glb

    sr = _load_service()
    glb = tmp_path / "obj.glb"
    _write_material_glb(glb)
    renderer = sr.StudioRenderer(str(FUJI_DEM), z_scale=1.0)
    try:
        # Check adapter is one of the two supported full adapters
        assert renderer._engine_adapter().is_supported_full, renderer._engine_adapter().identity_summary()

        # 1. Two visible meshes + omitted FOV + null FOV
        import json

        base_entry = json.loads((REPO / "tests" / "fixtures" / "mesh-handoff.json").read_text())[0]
        m1 = {**base_entry, "objectId": "mesh-a", "name": "Mesh A", "path": str(glb)}
        t2 = list(base_entry["transform"])
        t2[3] = float(t2[3]) + 4500.0
        m2 = {**base_entry, "objectId": "mesh-b", "name": "Mesh B", "path": str(glb), "transform": t2}

        if captures := os.environ.get("STUDIO_D_CAPTURES"):
            pair = json.loads((Path(captures) / "parent-meshes.json").read_text())
            m1, m2 = ({**entry, "path": str(glb)} for entry in pair)

        cam_omit = {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 24000.0, "target": [0.0, 0.0, 0.0]}
        sun = {"azimuthDeg": 315.0, "elevationDeg": 30.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}
        rep_two = renderer.render(
            {
                "width": 256,
                "height": 256,
                "camera": cam_omit,
                "sun": sun,
                "exposure": 1.35,
                "quality": {"shadows": True},
                "meshes": [m1, m2],
            }
        )
        assert rep_two["meshReport"]["renderedIds"] == [m1["objectId"], m2["objectId"]]
        assert rep_two["meshReport"]["meshesRendered"] == 2

        # Remove each subject independently. Compare the changed pixels with
        # the projected GLB centre using the actual shell world matrices.
        from test_studio_mesh_composite import _projected_centre
        image = _decode_png_b64(rep_two["png"]).astype(np.int32)
        projections = []
        for subject, other in [(m1, m2), (m2, m1)]:
            alone = renderer.render({"width": 256, "height": 256,
                "camera": {**cam_omit, "fovDeg": None}, "sun": sun, "exposure": 1.35,
                "quality": {"shadows": True}, "meshes": [other]})
            assert alone["meshReport"]["renderedIds"] == [other["objectId"]]
            diff = np.abs(image - _decode_png_b64(alone["png"]).astype(np.int32)).sum(axis=2)
            ys, xs = np.nonzero(diff > 8)
            assert len(xs) > 20, (subject, len(xs))
            centroid = [float(xs.mean()), float(ys.mean())]
            expected = _projected_centre(glb, {**cam_omit, "fovDeg": 45.0}, 256, 256, entry=subject)
            assert np.allclose(centroid, expected, atol=7), (centroid, expected, subject)
            projections.append({"id": subject["objectId"], "expected": expected.tolist(),
                                "observed": centroid, "changed": len(xs)})
        _capture("D02/glb-projections.json", projections)
        _capture("D02/two-meshes.png", image)

        # Final export with missing/node-scoped mesh fails honestly with zero files
        fail_out = tmp_path / "fail_mesh.png"
        m_node = {**m1, "objectId": "mesh-node", "name": "NodeScoped", "node": "SubNode"}
        with pytest.raises(sr.StructuredRenderError) as exc_info:
            renderer.render(
                {
                    "width": 128,
                    "height": 128,
                    "camera": {**cam_omit, "fovDeg": None},
                    "sun": sun,
                    "exposure": 1.35,
                    "quality": {"mode": "final", "shadows": False},
                    "meshes": [m1, m_node],
                    "output": str(fail_out),
                }
            )
        assert exc_info.value.code == "mesh_missing_or_failed"
        assert not fail_out.exists()

        # 2. Build contract terrain/sky masks from aligned depth plane at this exact pose (D02)
        mask_dir = tmp_path / "contract_mask"
        mask_dir.mkdir()
        mask_out = mask_dir / "mask.png"
        renderer.render(
            {
                "width": 256,
                "height": 256,
                "camera": {**cam_omit, "fovDeg": 45.0},
                "sun": sun,
                "exposure": 1.35,
                "quality": {"mode": "final", "shadows": False, "sky": True, "aov": {"depth": True}},
                "output": str(mask_out),
            }
        )
        with Image.open(mask_dir / "mask_depth.png") as dim:
            depth_u8 = np.asarray(dim.convert("L"))
        terrain_mask = depth_u8 > 0
        sky_mask = depth_u8 == 0
        assert int(terrain_mask.sum()) > 2000, f"expected >2000 terrain mask px, got {int(terrain_mask.sum())}"
        assert int(sky_mask.sum()) > 2000, f"expected >2000 sky mask px, got {int(sky_mask.sum())}"

        def _masked_changed_px(a: np.ndarray, b: np.ndarray, mask: np.ndarray, thresh: int = 8) -> int:
            l1 = np.abs(a.astype(np.int32) - b.astype(np.int32)).sum(axis=2)
            return int((l1[mask] > thresh).sum())

        def _masked_mean_l1(a: np.ndarray, b: np.ndarray, mask: np.ndarray) -> float:
            l1 = np.abs(a.astype(np.int32) - b.astype(np.int32)).sum(axis=2)
            return float(l1[mask].mean())

        # 3. Contract-mask comparisons: analytic sky, env with sky off, HDRI backdrop vs IBL 1->0->1, same-path HDR change
        hdr_path = tmp_path / "dynamic_env.hdr"
        _write_rgbe_hdr(hdr_path, np.full((32, 64, 3), [10.0, 4.5, 0.5], dtype=np.float32))
        orig_stat = hdr_path.stat()

        base_lit = {
            "width": 256,
            "height": 256,
            "camera": {**cam_omit, "fovDeg": 45.0},
            "sun": sun,
            "exposure": 1.35,
            "quality": {"shadows": False, "sky": True},
        }
        img_analytic = _decode_png_b64(renderer.render(base_lit)["png"])
        img_sky_off = _decode_png_b64(
            renderer.render(
                {**base_lit, "environment": str(hdr_path), "iblIntensity": 1.0, "quality": {"shadows": False, "sky": False}}
            )["png"]
        )
        img_sky_off_no_ibl = _decode_png_b64(
            renderer.render(
                {**base_lit, "environment": str(hdr_path), "iblIntensity": 0.0, "quality": {"shadows": False, "sky": False}}
            )["png"]
        )
        img_ibl_1 = _decode_png_b64(
            renderer.render({**base_lit, "environment": str(hdr_path), "iblIntensity": 1.0, "environmentBackgroundIntensity": 0.7})["png"]
        )
        img_ibl_0 = _decode_png_b64(
            renderer.render({**base_lit, "environment": str(hdr_path), "iblIntensity": 0.0, "environmentBackgroundIntensity": 0.7})["png"]
        )
        img_ibl_1_again = _decode_png_b64(
            renderer.render({**base_lit, "environment": str(hdr_path), "iblIntensity": 1.0, "environmentBackgroundIntensity": 0.7})["png"]
        )

        # IBL 1 -> 0 -> 1 must move >1,000 TERRAIN pixels while keeping SKY/HDRI backdrop invariant!
        terrain_1_to_0 = _masked_changed_px(img_ibl_1, img_ibl_0, terrain_mask)
        terrain_0_to_1 = _masked_changed_px(img_ibl_0, img_ibl_1_again, terrain_mask)
        sky_ibl_drift = _masked_mean_l1(img_ibl_1, img_ibl_0, sky_mask)
        terrain_roundtrip_drift = _masked_mean_l1(img_ibl_1, img_ibl_1_again, terrain_mask)
        assert terrain_1_to_0 > 1000, f"IBL 1->0 changed only {terrain_1_to_0} terrain px"
        assert terrain_0_to_1 > 1000, f"IBL 0->1 changed only {terrain_0_to_1} terrain px"
        assert sky_ibl_drift < 3.0, f"IBL intensity leaked into HDRI sky backdrop (mean L1={sky_ibl_drift:.2f})"
        assert terrain_roundtrip_drift < 1.5, f"IBL 1->0->1 did not restore terrain lighting (mean L1={terrain_roundtrip_drift:.2f})"

        # Analytic sky vs HDRI sky differs materially on the sky mask
        sky_analytic_vs_hdri = _masked_changed_px(img_analytic, img_ibl_1, sky_mask)
        assert sky_analytic_vs_hdri > 1000, f"Analytic sky vs HDRI changed only {sky_analytic_vs_hdri} sky px"

        # Environment with sky off: sky mask cleared/dark while terrain still receives HDRI IBL
        sky_on_vs_off = _masked_changed_px(img_sky_off, img_ibl_1, sky_mask)
        terrain_sky_off_ibl = _masked_changed_px(img_sky_off, img_sky_off_no_ibl, terrain_mask)
        assert sky_on_vs_off > 1000, f"sky=False vs sky=True changed only {sky_on_vs_off} sky px"
        assert terrain_sky_off_ibl > 1000, f"sky=False still-lit HDRI IBL changed only {terrain_sky_off_ibl} terrain px"

        # Overwrite same HDR path with cool low-luminance blue radiance, preserving file size and mtime
        _write_rgbe_hdr(hdr_path, np.full((32, 64, 3), [0.05, 0.25, 0.9], dtype=np.float32))
        os.utime(hdr_path, ns=(orig_stat.st_atime_ns, orig_stat.st_mtime_ns))
        img_hdr_changed = _decode_png_b64(
            renderer.render({**base_lit, "environment": str(hdr_path), "iblIntensity": 1.0, "environmentBackgroundIntensity": 0.7})["png"]
        )
        terrain_hdr_swap = _masked_changed_px(img_ibl_1, img_hdr_changed, terrain_mask)
        sky_hdr_swap = _masked_changed_px(img_ibl_1, img_hdr_changed, sky_mask)
        assert terrain_hdr_swap > 1000, f"Same-path HDR byte change moved only {terrain_hdr_swap} terrain px"
        assert sky_hdr_swap > 1000, f"Same-path HDR byte change moved only {sky_hdr_swap} sky px"

        _capture("D02/lighting.json", {"onToOff": terrain_1_to_0, "offToOn": terrain_0_to_1,
            "skyDrift": sky_ibl_drift, "roundtripDrift": terrain_roundtrip_drift,
            "analyticVsHdri": sky_analytic_vs_hdri, "skyOnVsOff": sky_on_vs_off,
            "skyOffIbl": terrain_sky_off_ibl, "hdrSwapTerrain": terrain_hdr_swap,
            "hdrSwapSky": sky_hdr_swap})
        for label, pixels in [("analytic", img_analytic), ("sky-off", img_sky_off),
                              ("ibl-one", img_ibl_1), ("ibl-zero", img_ibl_0),
                              ("ibl-restored", img_ibl_1_again), ("hdr-swap", img_hdr_changed),
                              ("terrain-mask", terrain_mask * 255)]:
            _capture(f"D02/{label}.png", pixels)

        # Consume real shell captures generated from the saved editor project.
        # The integration runner requires this lane for both engines.
        if captures:
            poses = json.loads((Path(captures) / "poses.json").read_text())
            images = {}
            for name, request in poses.items():
                request["environment"] = str(hdr_path)
                path = tmp_path / (name + ".png")
                request["output"] = None if name == "preview" else str(path)
                reply = renderer.render(request)
                images[name] = _decode_png_b64(reply["png"]).astype(np.int32)
                if request["output"]:
                    assert np.array_equal(images[name], np.asarray(Image.open(path).convert("RGB")))
                _capture(f"D02/{name}.png", images[name])
                _capture(f"D02/{name}.json", request)
            for name in ("preview", "reopened", "keyed"):
                assert np.abs(images["still"] - images[name]).mean() < 1.0, name
            assert (np.abs(images["still"] - images["animated"]).sum(axis=2) > 8).sum() > 1000
    finally:
        renderer.close()


@engine_required
def test_d03_live_eight_aov_combos_roll_plate_and_luxembourg_legend(tmp_path):
    sr = _load_service()
    renderer = sr.StudioRenderer(str(BRYCE_DEM), z_scale=1.0)
    try:
        W, H = 128, 96
        base_cam = {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 6000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}
        sun = {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}

        unrolled_depth_arr = None

        # 1. All 8 AOV combinations (albedo, normal, depth) + pixel-level validation
        for idx in range(8):
            a = bool(idx & 1)
            n = bool(idx & 2)
            d = bool(idx & 4)
            combo_dir = tmp_path / f"aov_{idx}"
            combo_dir.mkdir()
            target = combo_dir / "still.png"
            rep = renderer.render(
                {
                    "width": W,
                    "height": H,
                    "camera": base_cam,
                    "sun": sun,
                    "exposure": 1.35,
                    "quality": {"mode": "final", "shadows": False, "aov": {"albedo": a, "normal": n, "depth": d}, "denoise": False},
                    "output": str(target),
                }
            )
            expected = ["still.png"]
            if a:
                expected.append("still_albedo.png")
            if n:
                expected.append("still_normal.png")
            if d:
                expected.append("still_depth.png")
            _capture(f"D03/aov-{idx}/inventory.json", _inventory(rep, combo_dir))
            for file in combo_dir.iterdir():
                _capture(f"D03/aov-{idx}/{file.name}", file)
            actual = sorted(p.name for p in combo_dir.iterdir())
            assert actual == sorted(expected), f"combo {idx}: {actual} != {expected}"
            for fname in actual:
                with Image.open(combo_dir / fname) as im:
                    assert im.size == (W, H), f"{fname} size {im.size} != {(W, H)}"

            # Full AOV combo (idx == 7): verify foreground/background separation, depth orientation, and spatial variance
            if idx == 7:
                with Image.open(combo_dir / "still_depth.png") as im:
                    depth_arr = np.asarray(im.convert("L"))
                with Image.open(combo_dir / "still_albedo.png") as im:
                    albedo_arr = np.asarray(im.convert("RGB"))
                with Image.open(combo_dir / "still_normal.png") as im:
                    normal_arr = np.asarray(im.convert("RGB"))
                unrolled_depth_arr = depth_arr.copy()

                fg = depth_arr > 0
                bg = depth_arr == 0
                assert int(fg.sum()) > 2000, f"depth foreground too small: {int(fg.sum())}"
                assert int(bg.sum()) > 500, f"depth sky/background too small: {int(bg.sum())}"
                # Depth orientation: sky sits in the upper rows (mean y of bg < mean y of fg),
                # and closer foreground terrain at the bottom of the frame has smaller depth than upper horizon terrain!
                ys, _ = np.indices((H, W))
                mean_y_bg = float(ys[bg].mean())
                mean_y_fg = float(ys[fg].mean())
                assert mean_y_bg < mean_y_fg, f"depth vertically inverted: bg mean_y={mean_y_bg:.1f} >= fg mean_y={mean_y_fg:.1f}"

                fg_ys = np.where(fg)[0]
                mid_y = int(np.median(fg_ys))
                upper_fg = fg & (ys < mid_y)
                lower_fg = fg & (ys > mid_y)
                upper_mean_depth = float(depth_arr[upper_fg].mean())
                lower_mean_depth = float(depth_arr[lower_fg].mean())
                assert upper_mean_depth > lower_mean_depth * 1.15, (
                    f"depth orientation wrong (far upper must exceed near lower by >15%): "
                    f"upper={upper_mean_depth:.2f}, lower={lower_mean_depth:.2f}"
                )
                # Verify metadata foreground count agrees closely with exported depth PNG
                meta_fg = rep["planeMetadata"]["depth"]["foregroundPixels"]
                assert meta_fg > 2000 and abs(meta_fg - int(fg.sum())) < int(fg.sum()) * 0.05

                # Albedo must separate terrain foreground from background sky, and normal must carry spatial detail
                assert float(albedo_arr[fg].mean()) > 20.0 and float(albedo_arr[bg].mean()) < 5.0, (
                    f"albedo foreground/background mismatch: fg={albedo_arr[fg].mean():.1f}, bg={albedo_arr[bg].mean():.1f}"
                )
                assert float(normal_arr[fg].std()) > 5.0, "normal AOV lacks spatial detail"

        # 2. Rolled frame with AOVs + separate plate publication: verify rotation & mask alignment
        roll_dir = tmp_path / "rolled"
        roll_dir.mkdir()
        roll_target = roll_dir / "rolled.png"
        roll_reply = renderer.render(
            {
                "width": W,
                "height": H,
                "camera": {**base_cam, "rollDeg": 15.0},
                "sun": sun,
                "exposure": 1.35,
                "quality": {"mode": "final", "shadows": False, "aov": {"albedo": True, "normal": True, "depth": True}, "denoise": False},
                "cartography": [{"id": "p1", "type": "plate", "visible": True, "name": "Rolled Plate", "title": "Rolled"}],
                "output": str(roll_target),
            }
        )
        _capture("D03/rolled/inventory.json", _inventory(roll_reply, roll_dir))
        for file in roll_dir.iterdir():
            _capture(f"D03/rolled/{file.name}", file)
        assert roll_reply["plate"] is True
        assert roll_reply["plateSkippedFor"] is None
        assert roll_reply["frameMetadata"]["rolled"] is True
        assert sorted(p.name for p in roll_dir.iterdir()) == [
            "rolled.png",
            "rolled_albedo.png",
            "rolled_depth.png",
            "rolled_normal.png",
            "rolled_plate.png",
        ]
        for fname in ("rolled.png", "rolled_albedo.png", "rolled_depth.png", "rolled_normal.png"):
            with Image.open(roll_dir / fname) as im:
                assert im.size == (W, H)
        with Image.open(roll_dir / "rolled_plate.png") as pim:
            assert pim.size[0] >= W and pim.size[1] >= H and pim.size != (W, H), (
                f"rolled_plate.png must be a separate titled cartographic canvas, got {pim.size}"
            )
        with Image.open(roll_dir / "rolled_depth.png") as im:
            rolled_depth = np.asarray(im.convert("L"))
        assert unrolled_depth_arr is not None
        rolled_fg = rolled_depth > 0
        unrolled_fg = unrolled_depth_arr > 0
        assert int((rolled_fg ^ unrolled_fg).sum()) > 200, (
            "rolled depth foreground silhouette did not rotate relative to unrolled depth"
        )
        # Rolled depth foreground mask must align with rolled normal non-background mask
        with Image.open(roll_dir / "rolled_normal.png") as im:
            rolled_norm = np.asarray(im.convert("RGB"))
        # Background normal is flat neutral (128,128,255) or (0,0,0) depending on encoder; verify high spatial variance inside rolled_fg
        assert int(rolled_fg.sum()) > 2000
        assert float(rolled_norm[rolled_fg].std()) > 5.0

        # 3. Hidden plate produces NO _plate.png and NO _depth.png
        hidden_dir = tmp_path / "hidden_plate"
        hidden_dir.mkdir()
        hidden_reply = renderer.render(
            {
                "width": W,
                "height": H,
                "camera": base_cam,
                "sun": sun,
                "exposure": 1.35,
                "quality": {"mode": "final", "shadows": False, "aov": {"albedo": False, "normal": False, "depth": False}},
                "cartography": [{"id": "p1", "type": "plate", "visible": False, "name": "Hidden"}],
                "output": str(hidden_dir / "hidden.png"),
            }
        )
        assert hidden_reply["plate"] is False
        assert sorted(p.name for p in hidden_dir.iterdir()) == ["hidden.png"]
    finally:
        renderer.close()

    # 4. Luxembourg rail legend swatches verified against roadmap evidence panel
    lux = sr.StudioRenderer(str(LUX_DEM), z_scale=1.0)
    try:
        lux_dir = tmp_path / "lux"
        lux_dir.mkdir()
        lux_cam = {"phiDeg": 270.0, "thetaDeg": 42.0, "radius": 30000.0, "target": [0.0, 0.0, 0.0], "fovDeg": 45.0}
        lux_sun = {"azimuthDeg": 270.0, "elevationDeg": 32.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]}
        lux_reply = lux.render(
            {
                "width": 512,
                "height": 512,
                "camera": lux_cam,
                "sun": lux_sun,
                "exposure": 1.35,
                "quality": {"mode": "final", "shadows": True},
                "cartography": [
                    {"id": "r1", "name": "Relief", "visible": True, "type": "relief"},
                    {
                        "id": "v1",
                        "name": "Rail",
                        "visible": True,
                        "type": "vector",
                        "path": str(LUX_RAIL),
                        "colour": [0.9, 0.29, 0.1, 1.0],
                        "widthPx": 2.0,
                        "legendField": "usage",
                    },
                    {
                        "id": "p1",
                        "name": "Map plate",
                        "visible": True,
                        "type": "plate",
                        "title": "Luxembourg rail network",
                        "caption": "Usage classes",
                        "northArrow": True,
                        "scaleBar": True,
                        "legend": True,
                    },
                ],
                "output": str(lux_dir / "lux.png"),
            }
        )
        assert lux_reply["plate"] is True
        assert lux_reply["plateSkippedFor"] is None
        with Image.open(lux_dir / "lux_plate.png") as im:
            plate_arr = np.asarray(im.convert("RGB"), dtype=np.int32)
        for row_idx, (label, target_rgb) in enumerate(LUX_LEGEND_SWATCHES):
            y = 72 + 60 * row_idx
            crop = plate_arr[y - 4 : y + 18, 0:60]
            _capture(f"D03/legend/{row_idx}-{label}.png", crop)
            dist = np.abs(crop - np.array(target_rgb, dtype=np.int32)).sum(axis=2)
            hits = int((dist < 40).sum())
            assert hits >= 30, f"Luxembourg legend swatch {row_idx} ({label}) matched only {hits} px (< 30)"
    finally:
        lux.close()
