"""Measure real raster decode, reuse and eviction in both renderer policies."""
import gc
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import weakref
import zipfile

import numpy as np
import rasterio
from rasterio.transform import from_origin

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src-tauri/src"))
import studio_render as service  # noqa: E402


def sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def make_fixture(path, size, seed):
    with rasterio.open(
        path, "w", driver="GTiff", width=size, height=size, count=3,
        dtype="uint8", transform=from_origin(500, 3000, 1, 1), crs="EPSG:3857",
        tiled=True, compress="deflate",
    ) as f:
        x = np.arange(size, dtype=np.uint16)
        for channel in (1, 2, 3):
            f.write(((x[:, None] * channel + x + seed) % 253).astype(np.uint8), channel)


def exercise(dem, fixtures, large, low_ram):
    renderer = service.StudioRenderer(str(dem), low_ram=low_ram)
    try:
        log = []
        limit, budget = (1, 32 * 1024**2) if low_ram else (4, 256 * 1024**2)
        assert renderer._overlay_rgba_limit == limit
        assert renderer._overlay_byte_limit == budget
        cache = renderer._overlay_rgba_cache

        def decode(path, kind, opacity=1.0):
            before = [Path(k[0]).name for k in cache]
            start = time.perf_counter_ns()
            drape = renderer.drape_spec({"path": str(path), "opacity": opacity, "preserveColors": True})
            ms = (time.perf_counter_ns()-start) / 1e6
            assert drape["strength"] == opacity
            rgba = drape["rgba"]
            retained = sum(value[0].nbytes for value in cache.values())
            assert len(cache) <= limit and retained <= budget
            log.append(dict(name=path.name, kind=kind, latencyMs=ms, bytes=rgba.nbytes,
                            digest=hashlib.sha256(rgba).hexdigest(), before=before,
                            after=[Path(key[0]).name for key in cache], retainedBytes=retained))
            return rgba

        cold = decode(fixtures[0], "cold")
        assert cold is decode(fixtures[0], "warm", 0.3)
        released = weakref.ref(cold)
        del cold
        for path in fixtures[1:limit]:
            decode(path, "fill")
        assert len(cache) == limit and released() is not None
        decode(fixtures[limit], "count-eviction")
        gc.collect()
        assert released() is None
        assert log[-1]["after"] == [p.name for p in fixtures[1:limit + 1]]
        again = decode(fixtures[0], "evicted-reread")
        assert log[-1]["digest"] == log[0]["digest"]
        del again
        first = decode(large, "over-eco-limit")
        assert first.nbytes == 3072 * 3072 * 4 > 32 * 1024**2
        assert low_ram == (len(cache) == 0)
        second = decode(large, "over-eco-limit-again", 0.6)
        assert (first is not second) == low_ram and log[-1]["digest"] == log[-2]["digest"]
        assert bool(cache) != low_ram
        del first, second
        final = decode(fixtures[0], "resume")
        assert final is decode(fixtures[0], "warm-after-eviction")
        return {"lowRam": low_ram, "maxEntries": limit, "maxBytes": budget, "samples": log}
    finally:
        renderer.close()


def main(out):
    import forge3d

    out.mkdir(parents=True, exist_ok=False)
    wheel = Path(os.environ["FORGE3D_VERIFY_WHEEL"])
    wheel_sha = sha(wheel)
    assert wheel_sha == "0fb1c6277dffa33381e84f2be58897c0a3792b1a5a3c328079bfba2341f9389b"
    site = Path(forge3d.__file__).resolve().parents[1]
    with zipfile.ZipFile(wheel) as z:
        native = {n: hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist() if n.endswith(".pyd")}
        assert native and all(sha(site / name) == digest for name, digest in native.items())
    dem = ROOT / "docs/vp18-fixtures/west.tif"
    fixtures = [out / f"overlay-{i}.tif" for i in range(5)]
    for i, path in enumerate(fixtures):
        make_fixture(path, 256, 57*i)
    large = out / "large.tif"
    make_fixture(large, 3072, 9)
    hashes = {p.name: sha(p) for p in [dem, *fixtures, large]}
    policies = [exercise(dem, fixtures, large, low) for low in (False, True)]
    assert hashes == {p.name: sha(p) for p in [dem, *fixtures, large]}
    report = dict(passed=True, wheelSha256=wheel_sha, native=native, serviceSha256=sha(Path(service.__file__)),
                  inputs=hashes, policies=policies)
    (out / "cache-measurements.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print("Both renderer policies passed", [len(p["samples"]) for p in policies])


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions to qualify a release")
    main(Path(sys.argv[1]).resolve())
