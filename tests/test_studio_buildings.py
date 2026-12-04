"""Phase 20.2: building footprints through the engine's own `BuildingLayer`.

Studio registers the footprint file and the layer; the engine anchors the
heights to the DEM and draws the buildings inside the MapScene recipe. The
Solid viewport cannot draw them, so the layer is Rendered only.

The suite is self-contained: it loads `studio_render.py` by path (the shell's
embedded renderer is not an importable package module) and shares the engine
gate the other rendering suites use.
"""

from __future__ import annotations

import base64
import importlib.util
import io
import json
import sys
from pathlib import Path

import numpy as np
import pytest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "tests"))
# The service imports sibling helpers (studio_cog) by plain module name.
sys.path.insert(0, str(REPO / "src-tauri" / "src"))

from _engine_gate import engine_required  # noqa: E402

SERVICE = REPO / "src-tauri" / "src" / "studio_render.py"


def load_service():
    spec = importlib.util.spec_from_file_location("studio_render_buildings", SERVICE)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def _buildings_document(height: float = 80.0, crs: str | None = None) -> dict:
    """Two footprints inside the Mount Fuji DEM's bounds (EPSG:4326)."""
    document = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"height": height, "building:material": "concrete"},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [
                            [138.700, 35.320],
                            [138.715, 35.320],
                            [138.715, 35.335],
                            [138.700, 35.335],
                            [138.700, 35.320],
                        ]
                    ],
                },
            },
            {
                "type": "Feature",
                "properties": {"height": height / 2.0},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [
                            [138.745, 35.360],
                            [138.755, 35.360],
                            [138.755, 35.370],
                            [138.745, 35.370],
                            [138.745, 35.360],
                        ]
                    ],
                },
            },
        ],
    }
    if crs is not None:
        document["crs"] = {"type": "name", "properties": {"name": crs}}
    return document


def _still_request(path: str, visible: bool = True) -> dict:
    return {
        "width": 64,
        "height": 64,
        "camera": {"phiDeg": 37.0, "thetaDeg": 42.0, "radius": 24000.0,
                   "target": [0.0, 0.0, 0.0], "fovDeg": 45.0},
        "sun": {"azimuthDeg": 315.0, "elevationDeg": 30.0,
                "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
        "cartography": [
            {"id": "campus", "name": "Campus", "visible": visible,
             "type": "buildings", "path": path},
        ],
    }


def _capture_recipe(monkeypatch, service):
    """Replace the GPU call with a capture of what the still hands it."""
    from types import SimpleNamespace

    captured = {}

    def capture(self, *args, **kwargs):
        captured["layers"] = kwargs.get("recipe_layers")
        captured["projection"] = kwargs.get("need_projection")
        frame = np.full((64, 64, 3), 0.5, dtype=np.float32)
        return frame, SimpleNamespace(last_aov_frame=None, recipe=None), None

    monkeypatch.setattr(service.StudioRenderer, "_mapscene_still", capture)
    return captured


def _projected_ground(service, renderer, params, lon: float, lat: float) -> tuple[float, float]:
    """Where a lon/lat on the terrain lands, through the engine's own camera.

    `project_terrain_points` is the same call the vector drape uses: no second
    projection lives in the tests or in the studio.
    """
    west, south, east, north = (float(value) for value in renderer.dem_bounds)
    u = (lon - west) / (east - west)
    v = (north - lat) / (north - south)
    z = float(service._sample_height(renderer.heights, u, v))
    value = params.project_terrain_points([[u, v, z, 0.0]], shared_frame=True)
    assert value and value[0] is not None, "the engine could not project the footprint"
    return float(value[0][0]), float(value[0][1])


def _render_reply(service, renderer, request):
    """One still through the service; returns the reply and decoded frame."""
    from PIL import Image

    reply = renderer.render(request)
    image = np.asarray(
        Image.open(io.BytesIO(base64.b64decode(reply["png"]))).convert("RGB"), dtype=np.int32
    )
    return reply, image


def test_a_buildings_file_must_be_on_the_dems_crs(tmp_path):
    """The polygon rule, one layer over: reproject before rendering."""
    service = load_service()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document(crs="EPSG:32633")), encoding="utf-8")

    with pytest.raises(RuntimeError, match="32633"):
        service.building_recipe_layers(
            [{"type": "buildings", "name": "Campus", "path": str(path)}], "EPSG:4326"
        )

    # A layer without a source cannot render; say so instead of handing the
    # engine an empty layer.
    with pytest.raises(RuntimeError, match="no source"):
        service.building_recipe_layers(
            [{"type": "buildings", "name": "Campus", "path": ""}], "EPSG:4326"
        )


def test_a_buildings_layer_becomes_the_engines_own_layer(tmp_path):
    """The engine's layer, with the studio's id and the file's path."""
    service = load_service()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document()), encoding="utf-8")

    layers = service.building_recipe_layers(
        [
            {"id": "campus", "type": "buildings", "name": "Campus", "path": str(path)},
            {"id": "rail", "type": "vector", "name": "Rail", "path": str(path)},
        ],
        "EPSG:4326",
    )
    assert len(layers) == 1, "only the buildings layer is handed to the engine"
    layer = layers[0]
    assert layer.layer_id == "campus", "the stable id, not the editable name"
    assert layer.source == {"path": str(path), "source_format": "geojson"}
    assert layer.geometry_count == 2, "the parsed features are handed over, not re-read"


def test_an_engine_without_the_building_layer_says_so(tmp_path, monkeypatch):
    """An older engine must fail with a message the panel can act on."""
    import forge3d as f3d

    service = load_service()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document()), encoding="utf-8")

    monkeypatch.delattr(f3d, "MapSceneBuildingLayer")
    with pytest.raises(RuntimeError, match="MapSceneBuildingLayer"):
        service.building_recipe_layers(
            [{"id": "campus", "type": "buildings", "name": "Campus", "path": str(path)}],
            "EPSG:4326",
        )


def test_the_still_hands_the_building_layer_to_the_recipe(tmp_path, monkeypatch):
    """The real render() path, not just the helper, builds the recipe layer.

    The GPU test below proves pixels move; this proves the hand-off without a
    GPU, so a regression that stops calling `building_recipe_layers` cannot
    hide behind a skipped adapter.
    """
    service = load_service()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document()), encoding="utf-8")
    renderer = service.StudioRenderer(str(REPO / "assets" / "tif" / "Mount_Fuji_30m.tif"))
    captured = _capture_recipe(monkeypatch, service)

    reply = renderer.render(_still_request(str(path)))

    assert reply["renderPath"] == "mapscene"
    layers = captured["layers"]
    assert len(layers) == 1, "the still handed the engine no building layer"
    assert layers[0].layer_id == "campus"
    assert layers[0].source["path"] == str(path)
    # Buildings are the engine's own geometry: they need no 2D projection
    # parameters, unlike the vector/label/graticule overlays.
    assert captured["projection"] is False


def test_a_hidden_building_layer_is_not_handed_to_the_engine(tmp_path, monkeypatch):
    """The eye filters the stack before the engine layer is built."""
    service = load_service()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document()), encoding="utf-8")
    renderer = service.StudioRenderer(str(REPO / "assets" / "tif" / "Mount_Fuji_30m.tif"))
    captured = _capture_recipe(monkeypatch, service)

    renderer.render(_still_request(str(path), visible=False))
    assert captured["layers"] == [], "a hidden buildings layer still reached the recipe"


CITYJSON = {
    "type": "CityJSON",
    "version": "1.1",
    "CityObjects": {"b1": {"type": "Building"}},
    "vertices": [],
}
POINT = {"type": "Feature", "properties": {}, "geometry": {"type": "Point", "coordinates": [138.7, 35.3]}}


@pytest.mark.parametrize("name, text, reason", [
    ("city.city.json", json.dumps(CITYJSON), "cannot draw CityJSON"),
    # The content decides, not the name: CityJSON is often saved as .json.
    ("city.json", json.dumps(CITYJSON), "cannot draw CityJSON"),
    ("empty.geojson", json.dumps({"type": "FeatureCollection", "features": []}), "no polygon footprints"),
    ("points.geojson", json.dumps({"type": "FeatureCollection", "features": [POINT]}), "no polygon footprints"),
    ("list.json", "[]", "not a GeoJSON FeatureCollection"),
    ("broken.geojson", "{", "is not GeoJSON"),
])
def test_a_file_the_engine_cannot_build_from_is_refused(tmp_path, name, text, reason):
    """Each of these used to reach the engine and fail the whole still."""
    service = load_service()
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")

    with pytest.raises(RuntimeError, match=reason):
        service.building_recipe_layers(
            [{"id": "city", "type": "buildings", "name": "City", "path": str(path)}], "EPSG:4326"
        )


def test_only_the_polygons_of_a_mixed_file_reach_the_engine(tmp_path):
    service = load_service()
    path = tmp_path / "mixed.geojson"
    document = _buildings_document()
    document["features"].append(POINT)
    path.write_text(json.dumps(document), encoding="utf-8")

    assert len(service.read_building_features(str(path), "EPSG:4326")) == 2


def _preflight(tmp_path, buildings: Path) -> dict:
    """Run the shell's embedded preview script the way `run_vector_preview` does."""
    import re
    import shutil
    import subprocess

    rust = (REPO / "src-tauri" / "src" / "forge3d.rs").read_text(encoding="utf-8")
    script = re.search(r'VECTOR_PREVIEW_SCRIPT: &str = r#"(.*?)"#;', rust, re.S).group(1)
    folder = tmp_path / "prepared"
    folder.mkdir()
    (folder / "preview.py").write_text(script, encoding="utf-8")
    for module in ("studio_render.py", "studio_cog.py"):
        shutil.copy(REPO / "src-tauri" / "src" / module, folder)
    dem = REPO / "assets" / "tif" / "Mount_Fuji_30m.tif"
    result = subprocess.run(
        [sys.executable, str(folder / "preview.py"), "buildings", str(dem), str(buildings)],
        capture_output=True, text=True, timeout=60, check=True,
    )
    return json.loads(result.stdout)


def test_the_shell_checks_a_buildings_file_with_the_stills_reader(tmp_path):
    """The viewport cannot draw the layer, so a bad file must be refused when
    it is added, with the same reason the still would give."""
    good = tmp_path / "campus.geojson"
    good.write_text(json.dumps(_buildings_document()), encoding="utf-8")
    assert _preflight(tmp_path, good) == {"ok": True, "kind": "buildings", "count": 2}


def test_the_shell_reports_why_a_buildings_file_is_refused(tmp_path):
    foreign = tmp_path / "campus.geojson"
    foreign.write_text(json.dumps(_buildings_document(crs="EPSG:32633")), encoding="utf-8")
    reply = _preflight(tmp_path, foreign)
    assert reply["ok"] is False
    assert "EPSG:32633" in reply["detail"] and "EPSG:4326" in reply["detail"]


def test_the_building_layer_is_built_once_per_file_version(tmp_path, monkeypatch):
    """A 10 MB footprint file must not be parsed on every preview frame."""
    import os

    import forge3d as f3d

    service = load_service()
    service._BUILDING_LAYER_CACHE.clear()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document()), encoding="utf-8")

    calls: list[str] = []
    original = f3d.MapSceneBuildingLayer.from_geojson.__func__

    def counting(cls, source, **options):
        calls.append(str(source))
        return original(cls, source, **options)

    monkeypatch.setattr(f3d.MapSceneBuildingLayer, "from_geojson", classmethod(counting))
    layer = {"id": "campus", "type": "buildings", "name": "Campus", "path": str(path)}

    first = service.building_recipe_layers([layer], "EPSG:4326")
    second = service.building_recipe_layers([layer], "EPSG:4326")
    assert first[0] is second[0], "the cached engine layer must be reused"
    assert len(calls) == 1, f"the file was parsed {len(calls)} times"

    # A changed file is a new layer; the cache must not serve the old one.
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))
    service.building_recipe_layers([layer], "EPSG:4326")
    assert len(calls) == 2, "a touched file must be rebuilt"


def test_the_building_layer_cache_evicts_the_least_recently_used(tmp_path, monkeypatch):
    """A stack walked in order must not evict the layer it just used."""
    import forge3d as f3d

    service = load_service()
    service._BUILDING_LAYER_CACHE.clear()
    monkeypatch.setattr(service, "_BUILDING_LAYER_LIMIT", 2)
    paths = []
    for name in ("a", "b", "c"):
        path = tmp_path / f"{name}.geojson"
        path.write_text(json.dumps(_buildings_document()), encoding="utf-8")
        paths.append(path)

    calls: list[str] = []
    original = f3d.MapSceneBuildingLayer.from_geojson.__func__

    def counting(cls, source, **options):
        calls.append(str(source))
        return original(cls, source, **options)

    monkeypatch.setattr(f3d.MapSceneBuildingLayer, "from_geojson", classmethod(counting))

    def layer(path):
        return {"id": path.stem, "type": "buildings", "name": path.stem, "path": str(path)}

    service.building_recipe_layers([layer(paths[0])], "EPSG:4326")
    service.building_recipe_layers([layer(paths[1])], "EPSG:4326")
    service.building_recipe_layers([layer(paths[0])], "EPSG:4326")  # a is now newest
    service.building_recipe_layers([layer(paths[2])], "EPSG:4326")  # evicts b
    assert len(calls) == 3

    service.building_recipe_layers([layer(paths[0])], "EPSG:4326")
    assert len(calls) == 3, "the recently used layer was evicted"
    service.building_recipe_layers([layer(paths[1])], "EPSG:4326")
    assert len(calls) == 4, "the least recently used layer should have been rebuilt"


@engine_required
def test_the_buildings_layer_reaches_the_still(tmp_path, monkeypatch):
    """Footprints on the Fuji DEM move real samples through the recipe."""
    service = load_service()
    path = tmp_path / "campus.geojson"
    path.write_text(json.dumps(_buildings_document(height=120.0)), encoding="utf-8")
    renderer = service.StudioRenderer(str(REPO / "assets" / "tif" / "Mount_Fuji_30m.tif"))

    base = {
        "width": 512,
        "height": 512,
        "camera": {"phiDeg": 37.0, "thetaDeg": 42.0, "radius": 24000.0,
                   "target": [0.0, 0.0, 0.0], "fovDeg": 45.0},
        "sun": {"azimuthDeg": 315.0, "elevationDeg": 30.0,
                "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
        "exposure": 1.35,
        "cartography": [{"id": "relief", "name": "Terrain relief", "visible": True, "type": "relief"}],
        "quality": {"shadows": True},
    }
    with_buildings = {
        **base,
        "cartography": [
            *base["cartography"],
            {"id": "campus", "name": "Campus", "visible": True, "type": "buildings",
             "path": str(path)},
        ],
    }

    captured = {}
    original = service.StudioRenderer._mapscene_still

    def capture(self, *args, **kwargs):
        frame, scene, params = original(self, *args, **kwargs)
        if params is None:
            # Buildings need no 2D overlay, so the still does not retain the
            # projection. Ask the engine's own compiler for it: the assertion
            # must not grow a second camera model.
            from forge3d.map_scene import _build_mapscene_terrain_params

            params = _build_mapscene_terrain_params(
                scene.recipe,
                self.heights,
                (int(args[0]), int(args[1])),
                projection_only=True,
            )
        captured["params"] = params
        return frame, scene, params

    monkeypatch.setattr(service.StudioRenderer, "_mapscene_still", capture)

    _reply_base, image_base = _render_reply(service, renderer, base)
    _reply, image = _render_reply(service, renderer, with_buildings)

    diff = np.abs(image_base.astype(np.int64) - image.astype(np.int64)).sum(axis=2)
    changed = int((diff > 8).sum())
    # Measured on the RTX 5060 with two footprints (120 m and 60 m) on the
    # 22 km Fuji DEM: 1,298 of 262,144 (0.50%) with the pinned 1.49.0 and
    # 1,964 (0.75%) with 1.53. The floor covers both; zero means the layer
    # never reached the recipe.
    assert changed > 500, f"the buildings layer moved only {changed} samples"

    # A hidden layer is not handed to the engine: the frame is the base frame.
    hidden = {
        **with_buildings,
        "cartography": [
            base["cartography"][0],
            {**with_buildings["cartography"][1], "visible": False},
        ],
    }
    _reply_hidden, image_hidden = _render_reply(service, renderer, hidden)
    assert np.array_equal(image_hidden, image_base), "a hidden buildings layer still rendered"

    # The engine must use the footprint height, not draw a flat cut-out: the
    # same geometry at 20 m cannot produce the 120 m frame's pixels.
    short_path = tmp_path / "short.geojson"
    short_path.write_text(json.dumps(_buildings_document(height=20.0)), encoding="utf-8")
    short = {
        **with_buildings,
        "cartography": [
            base["cartography"][0],
            {**with_buildings["cartography"][1], "id": "short", "path": str(short_path)},
        ],
    }
    _reply_short, image_short = _render_reply(service, renderer, short)
    tall_mask = diff > 8
    short_mask = np.abs(image_base.astype(np.int64) - image_short.astype(np.int64)).sum(axis=2) > 8
    height_moved = int((tall_mask != short_mask).sum())
    # 382 samples with the pinned 1.49.0, 206 with 1.53; a flat footprint
    # gives exactly 0, so the floor catches that, not an adapter's count.
    assert height_moved > 50, (
        f"20 m and 120 m footprints differ in only {height_moved} samples; "
        "a flat footprint would give 0"
    )

    # A file drawn in the wrong frame would flood the frame (or vanish). The
    # changed samples must stay a bounded region of the image.
    rows = np.flatnonzero(tall_mask.any(axis=1))
    cols = np.flatnonzero(tall_mask.any(axis=0))
    assert rows.size and cols.size
    assert rows[-1] - rows[0] < image.shape[0] * 0.9
    assert cols[-1] - cols[0] < image.shape[1] * 0.9

    # And where it lands: the first footprint's centre, projected through the
    # engine's own camera, must be a changed pixel. A layer drawn at the wrong
    # frame or the wrong scale fails here even when it moves samples.
    params = captured["params"]
    assert params is not None, "the still returned no terrain projection"
    px, py = _projected_ground(service, renderer, params, 138.7075, 35.3275)
    column, row = int(round(px)), int(round(py))
    window = tall_mask[
        max(0, row - 6) : row + 7, max(0, column - 6) : column + 7
    ]
    assert window.any(), (
        f"the footprint's projected centre ({px:.0f}, {py:.0f}) did not change; "
        "the layer is not where the camera says it is"
    )
