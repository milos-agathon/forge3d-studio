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
if str(REPO / "tests") not in sys.path:
    sys.path.insert(0, str(REPO / "tests"))

from _engine_gate import engine_required  # noqa: E402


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
                return SimpleNamespace(path=path, positions=np.zeros((1, 3)))

        class _FakeGeom:
            @staticmethod
            def primitive_mesh(kind, **_options):
                return SimpleNamespace(path="empty.glb", positions=np.zeros((1, 3)))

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
            # A built-in shape that draws nothing is only out of frame.
            {"objectId": "m-8", "name": "Off camera", "path": "primitive:cube", "transform": ident, "node": None},
            {"objectId": "m-9", "name": "Unknown", "path": "primitive:torus", "transform": ident, "node": None},
        ]
        _, rep_mixed = r._composite_meshes(base_rgb, cam, [0, 0, 0], 100.0, mixed, 32, 32, [0.1, 1000.0])
        assert rep_mixed["requestedIds"] == [f"m-{i}" for i in range(1, 10)]
        assert rep_mixed["renderedIds"] == ["m-1", "m-2", "m-8"]
        by_id = {d["objectId"]: d["disposition"] for d in rep_mixed["dispositions"]}
        assert by_id == {
            "m-1": "rendered",
            "m-2": "rendered",
            "m-3": "failed_import",
            "m-4": "skipped_node_scoped",
            "m-5": "failed_import",
            "m-6": "unsupported_camera",
            "m-7": "skipped_empty_mask",
            "m-8": "rendered",
            "m-9": "failed_import",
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
            def project_terrain_points(*args, **kwargs):
                raise AssertionError("The missing mesh must fail before projection")

            params = SimpleNamespace(
                clip=[0.1, 1000.0],
                project_terrain_points=project_terrain_points,
            )
            scene = SimpleNamespace(
                last_aov_frame=_FakeAovFrame(width, height),
                last_terrain_params=params,
                recipe={},
            )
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
        with pytest.raises(service.StructuredRenderError, match="mesh_missing_or_failed") as exc_info:
            r.render(req)

        exc = exc_info.value
        assert exc.code == "mesh_missing_or_failed"
        assert exc.mesh_report is not None
        assert exc.mesh_report["requestedIds"] == ["obj-missing"]
        assert exc.mesh_report["renderedIds"] == []
        assert exc.mesh_report["dispositions"][0]["objectId"] == "obj-missing"
        assert exc.mesh_report["dispositions"][0]["disposition"] == "failed_import"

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
                if mode == 3 and i == 3:
                    # Check each member separately with a pre-existing file.
                    # A collision must leave the entire stage untouched, and
                    # the MapScene request's temporary EXRs must be removed.
                    outputs = [Path(p) for p in res["producedFiles"]]
                    assert len(outputs) == 5
                    for j, member in enumerate(outputs):
                        staging = tmp_path / f"collision-{j}"
                        staging.mkdir()
                        foreign = staging / member.name
                        foreign.write_bytes(b"untouched")
                        with pytest.raises(FileExistsError):
                            r.render({**base_req,"output":str(staging / target.name)})
                        assert list(staging.iterdir()) == [foreign]
                        assert foreign.read_bytes() == b"untouched"
                        assert sorted(p.name for p in r._scratch_session.dir.iterdir()) == before_session_entries

        after_session_entries = sorted(p.name for p in r._scratch_session.dir.iterdir())
        assert after_session_entries == before_session_entries
        assert sentinel.read_text(encoding="utf-8") == "do not delete"
    finally:
        r.close()
    assert not r._scratch_session.dir.exists()
    assert sentinel.read_text(encoding="utf-8") == "do not delete"


def test_staging_disk_full_preserves_foreign_files_at_every_write(tmp_path, monkeypatch):
    service = _load_service()
    files = {tmp_path / name: b"data" for name in ("albedo.png","normal.png","depth.png","plate.png","still.png")}
    original_open = Path.open
    sentinel = tmp_path / "existing.png"
    sentinel.write_bytes(b"untouched")
    for failing in files:
        def faulty_open(path, mode="r", *args, **kwargs):
            stream = original_open(path, mode, *args, **kwargs)
            if mode == "xb" and path == failing:
                def short_write(data):
                    raise OSError(28, "No space left on device")
                stream.write = short_write
            return stream
        monkeypatch.setattr(Path,"open",faulty_open)
        with pytest.raises(OSError,match="No space"):
            service._write_output_set(files)
        assert list(tmp_path.iterdir()) == [sentinel]
        assert sentinel.read_bytes() == b"untouched"


def test_b04_failed_cleanup_keeps_the_owner_marker(tmp_path, monkeypatch):
    service = _load_service()
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    session = scratch / "session-99999999-interrupted"
    session.mkdir()
    marker = session / service._SCRATCH_OWNER_MARKER
    marker.write_text(json.dumps({"owner": service._SCRATCH_OWNER_TAG, "pid": 99999999}), encoding="utf-8")
    request = session / "req-in-progress"
    request.mkdir()
    locked = request / "depth.exr"
    locked.write_bytes(b"request workspace")

    unlink = Path.unlink
    iterdir = Path.iterdir

    def deny_locked_file(path, *args, **kwargs):
        if path == locked:
            raise PermissionError("injected Windows sharing violation")
        return unlink(path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", deny_locked_file)
        patch.setattr(Path, "iterdir", lambda path: iter(sorted(iterdir(path))))
        patch.setattr(service, "_is_pid_alive", lambda _pid: False)
        patch.setattr(service.time, "sleep", lambda _seconds: None)
        first = service.reclaim_abandoned_scratch_dirs(scratch)
        assert first["warnings"] and not first["reclaimed"]
        assert marker.is_file()
        assert locked.is_file()

    monkeypatch.setattr(service, "_is_pid_alive", lambda _pid: False)
    second = service.reclaim_abandoned_scratch_dirs(scratch)
    assert second["reclaimed"] == [str(session)]
    assert not session.exists()


def test_b04_midwrite_kill_and_restart_reclamation(tmp_path):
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


@engine_required
def test_b04_same_basename_concurrent_isolation_and_midwrite_kill_reclaim(tmp_path):
    """Concurrent identical-basename isolation with REAL StudioRenderer renders:
    render a control Bryce_Canyon still first, then launch two concurrent
    child renderers writing identical basename `map.png` into dir_a and dir_b
    under the same scratch root. Kill dir_b strictly while dir_a is actively
    writing; dir_a MUST finish byte-identical to the control, and similarly
    named sentinels MUST survive.
    """
    service = _load_service()
    scratch = tmp_path / "scratch"
    scratch.mkdir()
    sentinel = scratch / "session-99999999-similar.txt"
    sentinel.write_text("sentinel-intact", encoding="utf-8")
    dem = REPO / "assets" / "tif" / "Bryce_Canyon_1024.tif"
    assert dem.is_file(), f"missing DEM fixture: {dem}"
    ctrl_dir = tmp_path / "control"
    dir_a = tmp_path / "run_a"
    dir_b = tmp_path / "run_b"
    for d in (ctrl_dir, dir_a, dir_b):
        d.mkdir()
    ctrl_png = ctrl_dir / "map.png"
    out_a = dir_a / "map.png"
    out_b = dir_b / "map.png"
    similar_out_sentinel = dir_a / "map_sentinel.png"
    similar_out_sentinel.write_bytes(b"SENTINEL-OUT-KEEP")
    similar_scratch_sentinel = scratch / "map.png.sentinel"
    similar_scratch_sentinel.write_bytes(b"SENTINEL-SCRATCH-KEEP")

    render_req_json = json.dumps(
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
            "sun": {
                "azimuthDeg": 135.0,
                "elevationDeg": 35.0,
                "intensity": 3.0,
                "color": [1.0, 0.97, 0.92],
            },
            "exposure": 1.35,
            "quality": {
                "shadows": False,
                "aov": {"albedo": False, "normal": False, "depth": False},
                "denoise": False,
            },
        }
    )

    release_a_flag = tmp_path / "release_a.flag"
    worker = [sys.executable, str(REPO / "scripts/phase-b/write_worker.py"), str(dem), str(scratch), str(release_a_flag)]
    # 1. Control render
    ctrl_proc = subprocess.run(
        [*worker, str(ctrl_png), render_req_json, "control"],
        capture_output=True,
        text=True,
        timeout=120,
        check=True,
    )
    assert "DONE" in ctrl_proc.stdout
    ctrl_bytes = ctrl_png.read_bytes()
    assert len(ctrl_bytes) > 500

    # 2. Launch two concurrent real renders with identical basename `map.png`,
    #    cancelling proc_b strictly WHILE proc_a is actively writing dir_a/map.png!
    proc_a = subprocess.Popen(
        [*worker, str(out_a), render_req_json, "survivor"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    proc_b = subprocess.Popen(
        [*worker, str(out_b), render_req_json, "cancel"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        started_a = proc_a.stdout.readline().strip()
        started_b = proc_b.stdout.readline().strip()
        assert started_a.startswith("STARTED ")
        assert started_b.startswith("STARTED ")
        # Wait until BOTH processes are actively mid-write on their respective map.png files
        write_start_a_line = proc_a.stdout.readline().strip()
        write_start_b_line = proc_b.stdout.readline().strip()
        assert write_start_a_line.startswith("WRITING_START "), write_start_a_line
        assert write_start_b_line.startswith("WRITING_START "), write_start_b_line
        t_a_start_ns = int(write_start_a_line.split(" ", 1)[1])
        for path in (out_a, out_b):
            assert 0 < path.stat().st_size < len(ctrl_bytes), f"expected a partial write in {path}"
        # Hold briefly so both processes are unambiguously mid-write, then kill proc_b
        time.sleep(0.05)
        t_kill_b_ns = time.time_ns()
        proc_b.kill()
        proc_b.wait(timeout=10)
        assert proc_b.returncode != 0 and 0 < out_b.stat().st_size < len(ctrl_bytes)
        time.sleep(0.05)
        # Release proc_a to finish writing the second half of dir_a/map.png
        release_a_flag.write_text("go", encoding="utf-8")
        rest_a, err_a = proc_a.communicate(timeout=120)
        assert proc_a.returncode == 0, f"proc_a failed: {err_a}"
        assert "DONE" in rest_a
        end_line = next(ln for ln in rest_a.splitlines() if ln.startswith("WRITING_END "))
        t_a_end_ns = int(end_line.split(" ", 1)[1])
        assert t_a_start_ns < t_kill_b_ns < t_a_end_ns, (
            f"expected cancellation strictly during active write: start={t_a_start_ns}, kill={t_kill_b_ns}, end={t_a_end_ns}"
        )
    finally:
        for p in (proc_a, proc_b):
            if p.poll() is None:
                p.kill()
                p.wait(timeout=10)

    assert out_a.read_bytes() == ctrl_bytes, "surviving concurrent render drifted from control"
    assert similar_out_sentinel.read_bytes() == b"SENTINEL-OUT-KEEP"
    assert similar_scratch_sentinel.read_bytes() == b"SENTINEL-SCRATCH-KEEP"
    assert sentinel.read_text(encoding="utf-8") == "sentinel-intact"

    # Reclaim process B's abandoned scratch session; sentinels must survive
    reclaim_b = service.reclaim_abandoned_scratch_dirs(scratch)
    assert len(reclaim_b["reclaimed"]) >= 1 or not Path(started_b.split(" ", 1)[1]).exists()
    assert similar_scratch_sentinel.read_bytes() == b"SENTINEL-SCRATCH-KEEP"
    assert sentinel.read_text(encoding="utf-8") == "sentinel-intact"
