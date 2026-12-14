"""Use the production renderer and actual decoded raster data for both policies."""
from pathlib import Path
import base64
import io
import json
import re
import subprocess
import sys
import time

import numpy as np
import pytest
import rasterio
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src-tauri/src"))
import studio_render as service  # noqa: E402


def make_classes(path, width=32, height=32):
    with rasterio.open(
        path, "w", driver="GTiff", width=width, height=height, tiled=True,
        count=1, dtype="uint8", compress="deflate",
        transform=rasterio.transform.from_origin(400000, 4100000, 1, 1),
        crs="EPSG:32612",
    ) as dataset:
        for i, (_, window) in enumerate(dataset.block_windows(1)):
            data = np.full((int(window.height), int(window.width)), 1 + i % 2, dtype="uint8")
            dataset.write(data, 1, window=window)
    return {"path": str(path), "opacity": 0.4}


@pytest.mark.parametrize(("width", "height", "limit", "expected"), [
    (128, 512, 1024, (256, 1024)),
    (512, 128, 1024, (1024, 256)),
    (320, 480, 2048, (1365, 2048)),
    (240, 240, 1024, (1024, 1024)),
])
def test_preview_drape_caps_both_axes_before_decoding(tmp_path, width, height, limit, expected):
    source = (ROOT / "src-tauri/src/forge3d.rs").read_text(encoding="utf-8")
    script = re.search(r'const RASTER_PREVIEW_SCRIPT: &str = r#"(.*?)"#;', source, re.S)
    assert script
    data = make_classes(tmp_path / "portrait.tif", width, height)
    process = subprocess.run(
        [sys.executable, "-c", script[1], data["path"], str(limit)],
        check=True, capture_output=True, text=True, timeout=60,
    )
    result = json.loads(process.stdout)
    assert result["ok"], result
    with Image.open(io.BytesIO(base64.b64decode(result["png"], validate=True))) as png:
        print(width, height, "limit", limit, "decoded", png.size)
        assert png.size == expected
        assert png.mode == "RGBA"
        assert png.getpixel((0, 0)) == (1, 1, 1, 255)
        assert png.getchannel("A").getextrema() == (255, 255)


@pytest.mark.parametrize(("low_ram", "count", "mib"), [(False, 4, 256), (True, 1, 32)])
def test_real_overlay_count_eviction_reuse_and_file_change(tmp_path, monkeypatch, low_ram, count, mib):
    monkeypatch.setenv("FORGE3D_STUDIO_SCRATCH_DIR", str(tmp_path / "scratch"))
    r = service.StudioRenderer(str(ROOT / "docs/vp18-fixtures/west.tif"), low_ram=low_ram)
    try:
        assert (r._overlay_rgba_limit, r._overlay_byte_limit) == (count, mib * 1024**2)
        sources = [make_classes(tmp_path / f"class-{i}.tif") for i in range(count + 1)]
        for index, source in enumerate(sources):
            started = time.perf_counter()
            cold = r.drape_spec(source)
            decoded = time.perf_counter()
            warm = r.drape_spec({**source, "opacity": 0.7})
            done = time.perf_counter()
            assert np.shares_memory(cold["rgba"], warm["rgba"])
            assert cold["strength"] == 0.4 and warm["strength"] == 0.7
            assert list(r._overlay_rgba_cache) == [
                r.overlay_key(s) for s in sources[max(0, index - count + 1):index + 1]
            ]
            print("overlay", low_ram, index, "decode-ms", (decoded-started)*1000,
                  "hit-ms", (done-decoded)*1000, "bytes", sum(v[0].nbytes for v in r._overlay_rgba_cache.values()))
        assert r.overlay_key(sources[0]) not in r._overlay_rgba_cache
        make_classes(Path(source["path"]), width=64, height=64)
        assert r.drape_spec(source)["rgba"].shape[:2] == (64, 64)
        assert r.drape_spec({**source, "despeckle": True})["rgba"].shape[:2] == (64, 64)
        assert len(r._overlay_rgba_cache) <= count
    finally:
        r.close()


def test_eco_exact_byte_boundary_and_oversize_retains_only_legend(tmp_path, monkeypatch):
    monkeypatch.setenv("FORGE3D_STUDIO_SCRATCH_DIR", str(tmp_path / "scratch"))
    r = service.StudioRenderer(str(ROOT / "docs/vp18-fixtures/west.tif"), low_ram=True)
    try:
        for delta in (-1, 0, 1):
            source = make_classes(tmp_path / f"boundary-{delta}.tif", 4096, 2048+delta)
            started = time.perf_counter()
            frame = r.drape_spec(source)
            elapsed = time.perf_counter()-started
            pixels = frame["rgba"]
            assert pixels.nbytes == 4096 * (2048+delta) * 4
            assert r.overlay_classes(source) == [1, 2]
            cached = sum(v[0].nbytes for v in r._overlay_rgba_cache.values())
            assert cached == (pixels.nbytes if delta <= 0 else 0)
            print("eco boundary", delta, "bytes", pixels.nbytes, "retained", cached,
                  "decode and eviction ms", elapsed*1000)
        assert r.overlay_classes({"path": str(tmp_path / "absent.tif")}) == []
    finally:
        r.close()
