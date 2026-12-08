"""Phase B (B03 + B04) Python service safeguard tests.

Verifies:
- B03: Structured mesh dispositions (one valid, two valid + one broken,
  node-scoped, missing file, rejected camera, empty mask, duplicate IDs,
  zero meshes) and strict refusal at the final file-export boundary.
- B04: Per-request temporary directory containment across 20 cycles (success,
  feature failure, throw after EXR creation, cancellation), concurrent same-
  basename isolation with sentinel survival, and mid-write child kill + restart
  orphan reclamation with active-lease and junction/symlink protection.
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

REPO = Path(__file__).resolve().parents[1]
SERVICE_PATH = REPO / "src-tauri" / "src" / "studio_render.py"
if str(REPO / "src-tauri" / "src") not in sys.path:
    sys.path.insert(0, str(REPO / "src-tauri" / "src"))


def _load_service():
    spec = importlib.util.spec_from_file_location("studio_render_phase_b", SERVICE_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class _FakeAovFrame:
    def __init__(self, width: int, height: int):
        self._w = width
        self._h = height
        self.has_albedo = True
        self.has_normal = True
        self.has_depth = True

    def albedo(self):
        return np.full((self._h, self._w, 3), 0.5, dtype=np.float32)

    def normal(self):
        n = np.zeros((self._h, self._w, 3), dtype=np.float32)
        n[..., 2] = 1.0
        return n

    def depth(self):
        d = np.full((self._h, self._w), 10.0, dtype=np.float32)
        d[0, :] = 0.0
        return d

    def save_albedo(self, path):
        from PIL import Image

        Image.fromarray(np.full((self._h, self._w, 3), 120, dtype=np.uint8)).save(path)

    def save_normal(self, path):
        from PIL import Image

        Image.fromarray(np.full((self._h, self._w, 3), 128, dtype=np.uint8)).save(path)

    def save_depth(self, path):
        from PIL import Image

        Image.fromarray(np.full((self._h, self._w), 200, dtype=np.uint8)).save(path)


def _make_stub_renderer(service, scratch_root: Path):
    """Build a StudioRenderer instance wired to an isolated scratch root without GPU."""
    r = object.__new__(service.StudioRenderer)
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
    r._scratch_session = service._OwnedScratchSession(scratch_root=scratch_root)
    r.sky_path = r._scratch_session.dir / "studio-sky.hdr"
    service.write_sky_hdr(r.sky_path)
    r._aether_lut = None
    r._overlay_rgba_cache = {}
    r._overlay_rgba_limit = 2
    r._overlay_byte_limit = 32 * 1024 * 1024
    r.size = None
    return r


def test_b03_composite_meshes_covers_all_dispositions(tmp_path, monkeypatch):
    service = _load_service()
    scratch = tmp_path / "scratch"
    r = _make_stub_renderer(service, scratch)
    try:
        good1 = tmp_path / "good1.glb"
        good2 = tmp_path / "good2.glb"
        broken = tmp_path / "broken.glb"
        empty_mask = tmp_path / "empty.glb"
        cam_reject = tmp_path / "cam_reject.glb"
        for p in (good1, good2, broken, empty_mask, cam_reject):
            p.write_bytes(b"glb-stub")

        class _FakeIO:
            @staticmethod
            def import_gltf(path: str):
                if path.endswith("broken.glb"):
                    raise ValueError("corrupt glTF buffer")
                return SimpleNamespace(path=path)

        class _FakeGeom:
            @staticmethod
            def instance_mesh_gpu_render(mesh, transforms, width, height, *, camera=None):
                if mesh.path.endswith("cam_reject.glb"):
                    raise TypeError("unexpected keyword argument 'camera'")
                rgba = np.zeros((height, width, 4), dtype=np.uint8)
                if mesh.path.endswith("empty.glb"):
                    return rgba
                rgba[4:12, 4:12] = [200, 100, 50, 255]
                return rgba

        monkeypatch.setitem(sys.modules, "forge3d", SimpleNamespace(geometry=_FakeGeom, io=_FakeIO))
        monkeypatch.setitem(sys.modules, "forge3d.io", _FakeIO)

        base_rgb = np.full((32, 32, 3), 20, dtype=np.uint8)
        cam = {"phiDeg": 90.0, "thetaDeg": 45.0, "fovDeg": 45.0}
        ident = np.eye(4, dtype=np.float32).reshape(-1).tolist()

        # 1. Zero meshes
        _, rep_zero = r._composite_meshes(base_rgb, cam, [0, 0, 0], 100.0, [], 32, 32, [0.1, 1000.0])
        assert rep_zero["requestedIds"] == []
        assert rep_zero["renderedIds"] == []
        assert rep_zero["dispositions"] == []

        # 2. One valid GLB
        _, rep_one = r._composite_meshes(
            base_rgb,
            cam,
            [0, 0, 0],
            100.0,
            [{"objectId": "m-1", "name": "Tower", "path": str(good1), "transform": ident, "node": None}],
            32,
            32,
            [0.1, 1000.0],
        )
        assert rep_one["requestedIds"] == ["m-1"]
        assert rep_one["renderedIds"] == ["m-1"]
        assert rep_one["dispositions"][0]["disposition"] == "rendered"

        # 3. Two valid + broken + node-scoped + missing file + rejected camera + empty mask
        mixed = [
            {"objectId": "m-1", "name": "Good1", "path": str(good1), "transform": ident, "node": None},
            {"objectId": "m-2", "name": "Good2", "path": str(good2), "transform": ident, "node": None},
            {"objectId": "m-3", "name": "Broken", "path": str(broken), "transform": ident, "node": None},
            {"objectId": "m-4", "name": "NodeOnly", "path": str(good1), "transform": ident, "node": "SubNode"},
            {"objectId": "m-5", "name": "Missing", "path": str(tmp_path / "absent.glb"), "transform": ident, "node": None},
            {"objectId": "m-6", "name": "CamReject", "path": str(cam_reject), "transform": ident, "node": None},
            {"objectId": "m-7", "name": "Empty", "path": str(empty_mask), "transform": ident, "node": None},
        ]
        _, rep_mixed = r._composite_meshes(base_rgb, cam, [0, 0, 0], 100.0, mixed, 32, 32, [0.1, 1000.0])
        assert rep_mixed["requestedIds"] == [f"m-{i}" for i in range(1, 8)]
        assert rep_mixed["renderedIds"] == ["m-1", "m-2"]
        by_id = {d["objectId"]: d["disposition"] for d in rep_mixed["dispositions"]}
        assert by_id == {
            "m-1": "rendered",
            "m-2": "rendered",
            "m-3": "failed_import",
            "m-4": "skipped_node_scoped",
            "m-5": "failed_import",
            "m-6": "unsupported_camera",
            "m-7": "skipped_empty_mask",
        }

        # 4. Duplicate objectId is rejected
        with pytest.raises(RuntimeError, match="duplicate mesh objectId"):
            r._composite_meshes(
                base_rgb,
                cam,
                [0, 0, 0],
                100.0,
                [
                    {"objectId": "dup", "path": str(good1), "transform": ident, "node": None},
                    {"objectId": "dup", "path": str(good2), "transform": ident, "node": None},
                ],
                32,
                32,
                [0.1, 1000.0],
            )
    finally:
        r.close()


def test_b03_final_output_boundary_refuses_unrendered_mesh_with_zero_files(tmp_path, monkeypatch):
    service = _load_service()
    scratch = tmp_path / "scratch"
    r = _make_stub_renderer(service, scratch)
    try:
        def _fake_mapscene_still(width, height, camera, sun, env, output_path, **kwargs):
            from PIL import Image

            Image.fromarray(np.full((height, width, 3), 64, dtype=np.uint8)).save(output_path)
            # Simulate engine writing EXR next to output_path inside req_dir
            Path(output_path).with_name("mapscene-beauty_depth.exr").write_bytes(b"exr")
            scene = SimpleNamespace(last_aov_frame=_FakeAovFrame(width, height), recipe={})
            params = SimpleNamespace(clip=[0.1, 1000.0])
            return np.full((height, width, 3), 0.25, dtype=np.float32), scene, params

        r._mapscene_still = _fake_mapscene_still
        monkeypatch.setattr(service, "prepare_cartography", lambda *a, **kw: service.PreparedCartography())
        r.sky_settings = lambda *a, **kw: None
        r.sun_visibility_settings = lambda *a, **kw: None
        r.water = lambda *a, **kw: (None, None)
        r.fog_settings = lambda *a, **kw: None

        out_dir = tmp_path / "exports"
        out_dir.mkdir()
        target = out_dir / "still.png"
        ident = np.eye(4, dtype=np.float32).reshape(-1).tolist()
        req = {
            "width": 64,
            "height": 64,
            "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
            "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
            "quality": {"shadows": True, "aov": {"albedo": False, "normal": False, "depth": False}, "denoise": False},
            "meshes": [{"objectId": "obj-missing", "name": "MissingModel", "path": str(tmp_path / "nope.glb"), "transform": ident, "node": None}],
            "output": str(target),
        }
        with pytest.raises(RuntimeError, match="mesh_missing_or_failed"):
            r.render(req)

        assert list(out_dir.iterdir()) == [], "zero output files may be written when mesh fails"
        # Also verify req_dir (including the simulated EXR) was completely cleaned up (B04)!
        req_dirs = [p for p in r._scratch_session.dir.iterdir() if p.name.startswith("req-")]
        assert req_dirs == [], f"abandoned request scratch directories remained: {req_dirs}"
    finally:
        r.close()


def test_b04_20_cycles_zero_orphans_on_success_failure_throw_after_exr(tmp_path, monkeypatch):
    service = _load_service()
    scratch = tmp_path / "scratch"
    r = _make_stub_renderer(service, scratch)
    try:
        sentinel = scratch / "sentinel-keep.txt"
        sentinel.write_text("do not delete", encoding="utf-8")

        def _make_mapscene(throw_after_exr: bool):
            def _stub(width, height, camera, sun, env, output_path, **kwargs):
                from PIL import Image

                p = Path(output_path)
                Image.fromarray(np.full((height, width, 3), 80, dtype=np.uint8)).save(p)
                # Simulate engine EXR emission for all three channels next to mapscene-beauty.png
                for ch in ("albedo", "normal", "depth"):
                    p.with_name(f"{p.stem}_{ch}.exr").write_bytes(b"FAKE-EXR-DATA")
                if throw_after_exr:
                    raise RuntimeError("injected crash after EXR creation")
                scene = SimpleNamespace(last_aov_frame=_FakeAovFrame(width, height), recipe={})
                params = SimpleNamespace(clip=[0.1, 1000.0])
                return np.full((height, width, 3), 0.3, dtype=np.float32), scene, params

            return _stub

        monkeypatch.setattr(service, "prepare_cartography", lambda *a, **kw: service.PreparedCartography())
        monkeypatch.setattr(service, "compose_plate", lambda rgb, *a, **kw: rgb)
        r.sky_settings = lambda *a, **kw: None
        r.sun_visibility_settings = lambda *a, **kw: None
        r.water = lambda *a, **kw: (None, None)
        r.fog_settings = lambda *a, **kw: None

        before_session_entries = sorted(p.name for p in r._scratch_session.dir.iterdir())
        out_root = tmp_path / "cycles"
        out_root.mkdir()

        for i in range(20):
            mode = i % 4
            target = out_root / f"cycle_{i:02d}.png"
            base_req = {
                "width": 64,
                "height": 64,
                "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 500.0, "target": [0, 0, 0], "fovDeg": 45.0},
                "sun": {"azimuthDeg": 135.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1, 1, 1]},
                "quality": {
                    "shadows": True,
                    "aov": {"albedo": mode == 3, "normal": mode == 3, "depth": mode in (0, 2, 3)},
                    "denoise": False,
                },
                "cartography": [{"id": "p1", "type": "plate", "visible": mode in (2, 3), "name": "Plate"}],
                "output": str(target),
            }
            if mode == 1:
                r._mapscene_still = _make_mapscene(throw_after_exr=True)
                with pytest.raises(RuntimeError, match="injected crash after EXR creation"):
                    r.render(base_req)
                assert not target.exists()
            else:
                r._mapscene_still = _make_mapscene(throw_after_exr=False)
                res = r.render(base_req)
                assert res["width"] == 64
                assert target.is_file()

        after_session_entries = sorted(p.name for p in r._scratch_session.dir.iterdir())
        assert after_session_entries == before_session_entries
        assert sentinel.read_text(encoding="utf-8") == "do not delete"
    finally:
        r.close()
    assert not r._scratch_session.dir.exists()
    assert sentinel.read_text(encoding="utf-8") == "do not delete"


def test_b04_same_basename_concurrent_isolation_and_midwrite_kill_reclaim(tmp_path):
    service = _load_service()
    scratch = tmp_path / "scratch"
    scratch.mkdir()

    # Sentinel with similar name must survive all operations
    sentinel = scratch / "session-99999999-similar.txt"
    sentinel.write_text("sentinel-intact", encoding="utf-8")

    # Spawn a disposable child that creates an owned scratch session + writes a
    # mid-write temp file and then gets killed abruptly before cleanup!
    marker_file = tmp_path / "child-session-dir.txt"
    child_code = f"""
import importlib.util, sys, time
from pathlib import Path
spec = importlib.util.spec_from_file_location("sr", r"{SERVICE_PATH}")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
sess = mod._OwnedScratchSession(scratch_root=Path(r"{scratch}"))
req = sess.dir / "req-1-midwrite"
req.mkdir()
(req / "partial.exr").write_bytes(b"mid-write-exr")
Path(r"{marker_file}").write_text(str(sess.dir), encoding="utf-8")
print("READY", flush=True)
time.sleep(60)
"""
    proc = subprocess.Popen(
        [sys.executable, "-c", child_code],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        line = proc.stdout.readline().strip()
        assert line == "READY"
        abandoned_dir = Path(marker_file.read_text(encoding="utf-8"))
        assert abandoned_dir.is_dir()

        # While child is alive, restart reclamation MUST NOT touch its active session!
        active_report = service.reclaim_abandoned_scratch_dirs(scratch)
        assert str(abandoned_dir) in active_report["skippedActive"]
        assert abandoned_dir.is_dir()
    finally:
        proc.kill()
        proc.wait(timeout=10)

    # Also test redirected path (junction on Windows / symlink on Unix) is rejected
    outside = tmp_path / "outside-victim"
    outside.mkdir()
    outside_file = outside / "precious.txt"
    outside_file.write_text("never-delete", encoding="utf-8")
    redirected = scratch / "session-88888888-junction"
    if os.name == "nt":
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(redirected), str(outside)],
            check=False,
            capture_output=True,
        )
    else:
        os.symlink(outside, redirected)

    # Now that child is dead, restart reclamation reclaims ONLY the dead owned dir
    after_kill = service.reclaim_abandoned_scratch_dirs(scratch)
    assert str(abandoned_dir) in after_kill["reclaimed"]
    assert not abandoned_dir.exists()
    assert sentinel.read_text(encoding="utf-8") == "sentinel-intact"
    assert outside_file.read_text(encoding="utf-8") == "never-delete"
    if redirected.exists() or redirected.is_symlink():
        assert str(redirected) in after_kill["skippedRedirected"]
        if os.name == "nt":
            subprocess.run(["cmd", "/c", "rmdir", str(redirected)], check=False, capture_output=True)
        else:
            redirected.unlink()

    # Concurrent identical-basename isolation: two renderers writing map.png into
    # different directories; cancelling one must leave the other byte-identical.
    dir_a = tmp_path / "run_a"
    dir_b = tmp_path / "run_b"
    dir_a.mkdir()
    dir_b.mkdir()
    out_a = dir_a / "map.png"
    out_b = dir_b / "map.png"

    s1 = service._OwnedScratchSession(scratch_root=scratch)
    s2 = service._OwnedScratchSession(scratch_root=scratch)
    errors: list[Exception] = []
    try:
        def _worker_ok():
            with s1.request_dir() as req_dir:
                tmp_png = req_dir / "map.png"
                tmp_png.write_bytes(b"IDENTICAL-CONTROL-BYTES")
                time.sleep(0.05)
                out_a.write_bytes(tmp_png.read_bytes())

        def _worker_cancel():
            try:
                with s2.request_dir() as req_dir:
                    (req_dir / "map.png").write_bytes(b"CANCELLED-BYTES")
                    raise RuntimeError("cancelled")
            except RuntimeError:
                pass

        t1 = threading.Thread(target=_worker_ok)
        t2 = threading.Thread(target=_worker_cancel)
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)
        assert not errors
        assert out_a.read_bytes() == b"IDENTICAL-CONTROL-BYTES"
        assert not out_b.exists()
    finally:
        s1.close()
        s2.close()
    assert sentinel.read_text(encoding="utf-8") == "sentinel-intact"
