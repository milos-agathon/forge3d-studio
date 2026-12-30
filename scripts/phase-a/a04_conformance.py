"""Phase A04: Materialize golden conformance fixtures and run dual schema readers (Python + Rust).

Pins an example request, valid reply, and explicit error reply for all 10 required
features (ordinary still, mesh, HDRI, non-default IBL, albedo, normal, depth,
denoise, plate, keyed-frame) plus hidden plate, all 6 non-ok reply policies
(unsupported, partial, cancelled, stale, malformed, failed), job receipts, and
comprehensive malformed fixtures.

Runs both independent schema readers (Python `python_validator.py` and Rust
`studio-core --example validate_contract`) over every valid and malformed fixture
and asserts 100% identical (valid, ruleCodes, expandedCapabilities) decisions.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ENGINE_ID_CONTROL = {
    "pythonExecutable": "D:/forge3d-studio/.worktrees/phase-a-baseline/.phase-a-env/py313/Scripts/python.exe",
    "packageVersion": "1.49.0",
    "forge3dFile": "D:/forge3d-studio/.worktrees/phase-a-baseline/.phase-a-env/lanes/control-98040910/forge3d/__init__.py",
    "nativeExtensionPath": "D:/forge3d-studio/.worktrees/phase-a-baseline/.phase-a-env/lanes/control-98040910/forge3d/_forge3d.pyd",
    "nativeExtensionSha256": "2c821c7f9a14dc79cd69faa535309ec43e7e73f1fcd159fec8343c7cb084a3f4",
    "wheelSha256": "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
    "adapter": "NVIDIA GeForce RTX 3070",
    "backend": "Vulkan",
    "driverVersion": "610.60",
    "contractVersion": "1.0.0",
}

ENGINE_ID_PUBLIC_1531 = {
    "pythonExecutable": "D:/forge3d-studio/.worktrees/phase-a-baseline/.phase-a-env/py313/Scripts/python.exe",
    "packageVersion": "1.53.1",
    "forge3dFile": "D:/forge3d-studio/.worktrees/phase-a-baseline/.phase-a-env/lanes/public-1.53.1/forge3d/__init__.py",
    "nativeExtensionPath": "D:/forge3d-studio/.worktrees/phase-a-baseline/.phase-a-env/lanes/public-1.53.1/forge3d/_forge3d.pyd",
    "nativeExtensionSha256": "6b498e32328a039ae4db6153dccda98ba976717c6c28fcf6b7eb4ac094471ff1",
    "wheelSha256": "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
    "adapter": "NVIDIA GeForce RTX 3070",
    "backend": "Vulkan",
    "driverVersion": "610.60",
    "contractVersion": "1.0.0",
}

IDENTITY_4X4 = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
]


def base_request(request_id: str) -> dict[str, Any]:
    return {
        "contractVersion": "1.0.0",
        "messageType": "render_request",
        "requestId": request_id,
        "sessionId": 1,
        "revision": 4,
        "sequence": 12,
        "kind": "still",
        "dem": "assets/tif/Mount_Fuji_30m.tif",
        "width": 512,
        "height": 512,
        "zScale": 1.0,
        "exposure": 1.35,
        "iblIntensity": 1.0,
        "environment": None,
        "environmentBackgroundIntensity": 1.0,
        "camera": {
            "handedness": "right-handed-z-up",
            "coordinateFrame": "mesh:zup:north:dem",
            "units": "metres",
            "phiDeg": 90.0,
            "thetaDeg": 45.0,
            "rollDeg": 0.0,
            "radius": 24000.0,
            "target": [0.0, 0.0, 0.0],
            "fovDeg": 45.0,
            "clip": [10.0, 400000.0],
        },
        "sun": {
            "azimuthDeg": 315.0,
            "elevationDeg": 35.0,
            "intensity": 3.0,
            "color": [1.0, 0.97, 0.92],
        },
        "quality": {
            "mode": "final",
            "shadows": True,
            "sky": True,
            "skyModel": "hosek",
            "skyTurbidity": 2.0,
            "skyGroundAlbedo": 0.3,
            "skyExposure": 0.08,
            "aov": {"albedo": False, "normal": False, "depth": False},
            "denoise": False,
        },
        "cartography": [],
        "meshes": [],
        "keyedFrame": None,
        "output": "C:/exports/still.png",
    }


def base_ok_reply(request_id: str, published: list[str], planes: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    rep = {
        "contractVersion": "1.0.0",
        "messageType": "render_reply",
        "requestId": request_id,
        "sessionId": 1,
        "revision": 4,
        "sequence": 12,
        "status": "ok",
        "engineIdentity": ENGINE_ID_CONTROL,
        "width": 512,
        "height": 512,
        "renderPath": "mapscene",
        "temporal": True,
        "pixelOrigin": "top-left",
        "planes": planes,
        "meshReport": {"requestedIds": [], "renderedIds": [], "dispositions": []},
        "plateProduced": False,
        "plateSkippedFor": None,
        "projectionAvailable": True,
        "publishedFiles": published,
        "error": None,
    }
    rep.update(extra)
    return rep


def beauty_plane(w: int = 512, h: int = 512, path: str = "C:/exports/still.png") -> dict[str, Any]:
    return {
        "channel": "beauty",
        "width": w,
        "height": h,
        "dtype": "uint8",
        "channels": 3,
        "colorSpace": "srgb",
        "pixelOrigin": "top-left",
        "invalidSentinel": None,
        "path": path,
        "sha256": "a" * 64,
    }


def base_error_reply(
    request_id: str,
    status: str,
    code: str,
    message: str,
    missing_caps: list[str] | None = None,
    published: list[str] | None = None,
    retryable: bool = False,
    engine: dict[str, Any] | None = ENGINE_ID_PUBLIC_1531,
) -> dict[str, Any]:
    err: dict[str, Any] = {
        "code": code,
        "message": message,
        "retryable": retryable,
        "remediation": "Select a verified Forge3D build supporting all required capabilities.",
    }
    if missing_caps is not None:
        err["missingCapabilities"] = missing_caps
    return {
        "contractVersion": "1.0.0",
        "messageType": "render_reply",
        "requestId": request_id,
        "sessionId": 1,
        "revision": 4,
        "sequence": 12,
        "status": status,
        "engineIdentity": engine,
        "width": None,
        "height": None,
        "renderPath": None,
        "temporal": None,
        "pixelOrigin": None,
        "planes": [],
        "meshReport": None,
        "plateProduced": None,
        "plateSkippedFor": None,
        "projectionAvailable": None,
        "publishedFiles": published if published is not None else [],
        "error": err,
    }


def build_all_fixtures() -> dict[str, dict[str, Any] | str]:
    files: dict[str, dict[str, Any] | str] = {}

    # --- 10 Required Features + Hidden Plate (request + ok reply + error reply) ---
    # 1. ordinary_still
    r1 = base_request("req-ordinary-still")
    r1["width"], r1["height"] = 320, 240
    r1["expectedCapabilities"] = ["render.terrain_still"]
    files["valid/features/01_ordinary_still.request.json"] = r1
    files["valid/features/01_ordinary_still.reply.ok.json"] = base_ok_reply(
        "req-ordinary-still",
        ["C:/exports/still.png", "C:/exports/still.json"],
        [beauty_plane(320, 240)],
        width=320,
        height=240,
    )
    files["valid/features/01_ordinary_still.reply.error.json"] = base_error_reply(
        "req-ordinary-still",
        "failed",
        "destination_collision",
        "Output already exists: C:/exports/still.png",
        retryable=False,
    )

    # 2. mesh (including explicit null fovDeg fallback)
    r2 = base_request("req-mesh")
    r2["camera"]["fovDeg"] = None
    r2["meshes"] = [
        {"objectId": "obj-hut-01", "path": "C:/assets/hut.glb", "transform": IDENTITY_4X4, "node": None},
        {"objectId": "obj-cube-01", "path": "primitive:cube", "transform": IDENTITY_4X4, "node": None,
         "baseColor": [0.8, 0.1, 0.05]},
    ]
    r2["expectedCapabilities"] = ["frame.terrain_projection", "mesh.camera_projection", "render.terrain_still"]
    files["valid/features/02_mesh.request.json"] = r2
    files["valid/features/02_mesh.reply.ok.json"] = base_ok_reply(
        "req-mesh",
        ["C:/exports/still.png", "C:/exports/still.json"],
        [beauty_plane()],
        meshReport={
            "requestedIds": ["obj-hut-01", "obj-cube-01"],
            "renderedIds": ["obj-hut-01", "obj-cube-01"],
            "dispositions": [
                {"objectId": "obj-hut-01", "disposition": "rendered", "reason": None},
                {"objectId": "obj-cube-01", "disposition": "rendered", "reason": None},
            ],
        },
    )
    files["valid/features/02_mesh.reply.error.json"] = base_error_reply(
        "req-mesh",
        "unsupported",
        "capability_unsupported",
        "Selected Forge3D 1.53.1 does not support caller-controlled mesh camera projection.",
        missing_caps=["mesh.camera_projection"],
    )

    # 3. hdri
    r3 = base_request("req-hdri")
    r3["environment"] = "C:/assets/studio_sky.hdr"
    r3["environmentBackgroundIntensity"] = 0.7
    r3["quality"]["skyModel"] = "hdri"
    r3["expectedCapabilities"] = ["render.terrain_still", "sky.hdri_backdrop"]
    files["valid/features/03_hdri.request.json"] = r3
    files["valid/features/03_hdri.reply.ok.json"] = base_ok_reply(
        "req-hdri", ["C:/exports/still.png", "C:/exports/still.json"], [beauty_plane()]
    )
    files["valid/features/03_hdri.reply.error.json"] = base_error_reply(
        "req-hdri",
        "unsupported",
        "capability_unsupported",
        "Selected Forge3D 1.53.1 rejects SkySettings(model='hdri').",
        missing_caps=["sky.hdri_backdrop"],
    )

    # 4. non_default_ibl (explicit 0.0)
    r4 = base_request("req-non-default-ibl")
    r4["iblIntensity"] = 0.0
    r4["expectedCapabilities"] = ["lighting.ibl_intensity", "render.terrain_still"]
    files["valid/features/04_non_default_ibl.request.json"] = r4
    files["valid/features/04_non_default_ibl.reply.ok.json"] = base_ok_reply(
        "req-non-default-ibl", ["C:/exports/still.png", "C:/exports/still.json"], [beauty_plane()]
    )
    files["valid/features/04_non_default_ibl.reply.error.json"] = base_error_reply(
        "req-non-default-ibl",
        "unsupported",
        "capability_unsupported",
        "Selected Forge3D 1.53.1 ignores non-default IBL intensity across cache reuse.",
        missing_caps=["lighting.ibl_intensity"],
    )

    # 5. aov_albedo
    r5 = base_request("req-aov-albedo")
    r5["quality"]["aov"]["albedo"] = True
    r5["expectedCapabilities"] = ["aov.albedo", "frame.in_memory_aov", "render.terrain_still"]
    files["valid/features/05_aov_albedo.request.json"] = r5
    files["valid/features/05_aov_albedo.reply.ok.json"] = base_ok_reply(
        "req-aov-albedo",
        ["C:/exports/still.png", "C:/exports/still.json", "C:/exports/still_albedo.png"],
        [
            beauty_plane(),
            {"channel": "albedo", "width": 512, "height": 512, "dtype": "float32", "channels": 3, "colorSpace": "linear_rgb", "pixelOrigin": "top-left", "invalidSentinel": None, "path": "C:/exports/still_albedo.png", "sha256": "b" * 64},
        ],
        temporal=False,
    )
    files["valid/features/05_aov_albedo.reply.error.json"] = base_error_reply(
        "req-aov-albedo",
        "unsupported",
        "aov_unavailable",
        "Selected Forge3D 1.53.1 does not retain an in-memory AOV frame for albedo export.",
        missing_caps=["frame.in_memory_aov", "aov.albedo"],
    )

    # 6. aov_normal
    r6 = base_request("req-aov-normal")
    r6["quality"]["aov"]["normal"] = True
    r6["expectedCapabilities"] = ["aov.normal", "frame.in_memory_aov", "render.terrain_still"]
    files["valid/features/06_aov_normal.request.json"] = r6
    files["valid/features/06_aov_normal.reply.ok.json"] = base_ok_reply(
        "req-aov-normal",
        ["C:/exports/still.png", "C:/exports/still.json", "C:/exports/still_normal.png"],
        [
            beauty_plane(),
            {"channel": "normal", "width": 512, "height": 512, "dtype": "float32", "channels": 3, "colorSpace": "world_normal", "pixelOrigin": "top-left", "invalidSentinel": None, "path": "C:/exports/still_normal.png", "sha256": "c" * 64},
        ],
        temporal=False,
    )
    files["valid/features/06_aov_normal.reply.error.json"] = base_error_reply(
        "req-aov-normal",
        "unsupported",
        "aov_unavailable",
        "Selected Forge3D 1.53.1 does not retain an in-memory AOV frame for normal export.",
        missing_caps=["frame.in_memory_aov", "aov.normal"],
    )

    # 7. aov_depth
    r7 = base_request("req-aov-depth")
    r7["quality"]["aov"]["depth"] = True
    r7["expectedCapabilities"] = ["aov.depth", "frame.in_memory_aov", "render.terrain_still"]
    files["valid/features/07_aov_depth.request.json"] = r7
    files["valid/features/07_aov_depth.reply.ok.json"] = base_ok_reply(
        "req-aov-depth",
        ["C:/exports/still.png", "C:/exports/still.json", "C:/exports/still_depth.png"],
        [
            beauty_plane(),
            {"channel": "depth", "width": 512, "height": 512, "dtype": "float32", "channels": 1, "colorSpace": "linear_depth", "pixelOrigin": "top-left", "invalidSentinel": 0.0, "path": "C:/exports/still_depth.png", "sha256": "d" * 64},
        ],
        temporal=False,
    )
    files["valid/features/07_aov_depth.reply.error.json"] = base_error_reply(
        "req-aov-depth",
        "unsupported",
        "aov_unavailable",
        "Selected Forge3D 1.53.1 does not retain an in-memory AOV frame for depth export.",
        missing_caps=["frame.in_memory_aov", "aov.depth"],
    )

    # 8. denoise (all AOV toggles off -> implicitly expands albedo+normal+depth+in_memory_aov+oidn)
    r8 = base_request("req-denoise")
    r8["quality"]["denoise"] = True
    r8["expectedCapabilities"] = [
        "aov.albedo", "aov.depth", "aov.normal", "denoise.oidn_runtime", "frame.in_memory_aov", "render.terrain_still"
    ]
    files["valid/features/08_denoise.request.json"] = r8
    files["valid/features/08_denoise.reply.ok.json"] = base_ok_reply(
        "req-denoise", ["C:/exports/still.png", "C:/exports/still.json"], [beauty_plane()], temporal=False
    )
    files["valid/features/08_denoise.reply.error.json"] = base_error_reply(
        "req-denoise",
        "unsupported",
        "denoise_unavailable",
        "OIDN is present, but Forge3D 1.53.1 cannot supply aligned in-memory albedo/normal/depth AOVs required for denoising.",
        missing_caps=["frame.in_memory_aov", "aov.albedo", "aov.normal", "aov.depth"],
    )

    # 9. plate (visible plate with depth unchecked -> implicitly expands depth + in_memory_aov)
    r9 = base_request("req-plate")
    r9["cartography"] = [{"id": "plate-1", "type": "plate", "visible": True, "title": "Mount Fuji", "legend": False}]
    r9["expectedCapabilities"] = ["aov.depth", "frame.in_memory_aov", "render.terrain_still"]
    files["valid/features/09_plate.request.json"] = r9
    files["valid/features/09_plate.reply.ok.json"] = base_ok_reply(
        "req-plate",
        ["C:/exports/still.png", "C:/exports/still.json", "C:/exports/still_depth.png", "C:/exports/still_plate.png"],
        [
            beauty_plane(),
            {"channel": "depth", "width": 512, "height": 512, "dtype": "float32", "channels": 1, "colorSpace": "linear_depth", "pixelOrigin": "top-left", "invalidSentinel": 0.0, "path": "C:/exports/still_depth.png", "sha256": "d" * 64},
            {"channel": "plate", "width": 512, "height": 512, "dtype": "uint8", "channels": 3, "colorSpace": "srgb", "pixelOrigin": "top-left", "invalidSentinel": None, "path": "C:/exports/still_plate.png", "sha256": "e" * 64},
        ],
        temporal=False,
        plateProduced=True,
    )
    files["valid/features/09_plate.reply.error.json"] = base_error_reply(
        "req-plate",
        "unsupported",
        "plate_depth_unavailable",
        "Visible plate implicitly requires depth AOV, which Forge3D 1.53.1 does not expose in memory.",
        missing_caps=["frame.in_memory_aov", "aov.depth"],
    )

    # 9b. hidden plate (does NOT expand depth)
    r9b = base_request("req-hidden-plate")
    r9b["cartography"] = [{"id": "plate-1", "type": "plate", "visible": False, "title": "Hidden"}]
    r9b["expectedCapabilities"] = ["render.terrain_still"]
    files["valid/features/09b_hidden_plate.request.json"] = r9b

    # Include the plate's overlays and all typed variants of CartographyLayerHandoff.
    stack = base_request("req-layer-stack")
    stack["cartography"] = [
        {"id": "relief", "type": "relief", "visible": True, "name": "Terrain"},
        {"id": "ramp", "type": "elevationRamp", "visible": True,
         "colormap": "terrain", "strength": 0.6, "legend": True},
        {"id": "photo", "type": "imagery", "visible": True, "opacity": 0.5,
         "path": "assets/ortho.tif", "preserveColors": False, "despeckle": True},
        {"id": "roads", "type": "vector", "visible": True, "path": "assets/roads.gpkg",
         "colour": [0.2, 0.4, 0.8, 1.0], "widthPx": 3.0, "legendField": "class"},
        {"id": "area", "type": "polygon", "visible": True,
         "path": "assets/area.gpkg", "colour": [0.2, 0.5, 0.3, 0.75]},
        {"id": "names", "type": "labels", "visible": True, "source": "roads", "field": "name",
         "colour": [0.3, 0.3, 0.2, 1.0], "path": "assets/roads.gpkg", "sizePx": 14.0},
        {"id": "lines", "type": "graticule", "visible": True,
         "intervalDeg": 1.0, "colour": [0.3, 0.3, 0.2, 0.6], "widthPx": 1.0, "labels": False},
        {"id": "page", "type": "plate", "visible": True, "title": "Terrain",
         "caption": "Height in metres", "northArrow": False, "scaleBar": True, "legend": False},
    ]
    stack["expectedCapabilities"] = sorted([*r9["expectedCapabilities"], "frame.terrain_projection"])
    files["valid/features/09c_layer_stack.request.json"] = stack

    # The service composites visible plates even in in-memory previews.
    preview = copy.deepcopy(r9)
    preview.update(kind="preview", requestId="req-preview-plate", output=None)
    preview["quality"]["mode"] = "preview"
    files["valid/features/09d_preview_plate.request.json"] = preview

    # 10. keyed_frame
    r10 = base_request("req-keyed-frame-0005")
    r10["kind"] = "keyed-frame"
    r10["camera"]["rollDeg"] = 12.5
    r10["keyedFrame"] = {"sequenceId": "seq-flyover-01", "frameIndex": 5, "totalFrames": 24, "timeSec": 0.208333}
    r10["output"] = "C:/exports/seq/frame_0005.png"
    r10["expectedCapabilities"] = ["render.keyed_frame", "render.terrain_still"]
    files["valid/features/10_keyed_frame.request.json"] = r10
    files["valid/features/10_keyed_frame.reply.ok.json"] = base_ok_reply(
        "req-keyed-frame-0005",
        ["C:/exports/seq/frame_0005.png"],
        [beauty_plane(512, 512, "C:/exports/seq/frame_0005.png")],
    )
    files["valid/features/10_keyed_frame.reply.error.json"] = base_error_reply(
        "req-keyed-frame-0005",
        "cancelled",
        "cancelled",
        "Sequence cancelled before frame 5 publication.",
        published=[],
        retryable=True,
        engine=ENGINE_ID_CONTROL,
    )

    # --- All 6 Non-OK Policy Replies + Job Receipts ---
    files["valid/policies/reply_unsupported.json"] = base_error_reply(
        "req-pol-1", "unsupported", "capability_unsupported", "HDRI sky unsupported on 1.53.1", missing_caps=["sky.hdri_backdrop"]
    )
    files["valid/policies/reply_partial.json"] = base_error_reply(
        "req-pol-2",
        "partial",
        "publication_io_error",
        "Disk full while linking still.png after still.json was published.",
        published=["C:/exports/still.json"],
        retryable=True,
        engine=ENGINE_ID_CONTROL,
    )
    files["valid/policies/reply_cancelled.json"] = base_error_reply(
        "req-pol-3", "cancelled", "cancelled", "User cancelled render job.", published=[], retryable=True, engine=ENGINE_ID_CONTROL
    )
    files["valid/policies/reply_stale.json"] = base_error_reply(
        "req-pol-4", "stale", "stale_session_or_engine", "Engine binary changed between enqueue and dispatch.", published=[], retryable=True, engine=ENGINE_ID_CONTROL
    )
    files["valid/policies/reply_malformed.json"] = base_error_reply(
        "req-pol-5", "malformed", "malformed_reply", "Renderer returned non-JSON stdout.", published=[], retryable=False, engine=ENGINE_ID_CONTROL
    )
    files["valid/policies/reply_failed.json"] = base_error_reply(
        "req-pol-6", "failed", "mesh_missing_or_failed", "Requested mesh obj-hut-01 could not be imported.", published=[], retryable=False, engine=ENGINE_ID_CONTROL
    )

    files["valid/policies/receipt_ok_still.json"] = {
        "contractVersion": "1.0.0",
        "messageType": "job_receipt",
        "jobId": "job-still-01",
        "requestId": "req-ordinary-still",
        "sessionId": 1,
        "revision": 4,
        "sequence": 12,
        "frameIndex": None,
        "sequenceId": None,
        "kind": "still",
        "status": "ok",
        "engineIdentity": ENGINE_ID_CONTROL,
        "requiredCapabilities": ["render.terrain_still"],
        "expectedFiles": ["C:/exports/still.png", "C:/exports/still.json"],
        "publishedFiles": ["C:/exports/still.png", "C:/exports/still.json"],
        "error": None,
    }
    files["valid/policies/receipt_ok_keyed_frame.json"] = {
        "contractVersion": "1.0.0",
        "messageType": "job_receipt",
        "jobId": "job-seq-01",
        "requestId": "req-keyed-frame-0005",
        "sessionId": 1,
        "revision": 4,
        "sequence": 12,
        "frameIndex": 5,
        "sequenceId": "seq-flyover-01",
        "kind": "keyed-frame",
        "status": "ok",
        "engineIdentity": ENGINE_ID_CONTROL,
        "requiredCapabilities": ["render.keyed_frame", "render.terrain_still"],
        "expectedFiles": ["C:/exports/seq/frame_0005.png"],
        "publishedFiles": ["C:/exports/seq/frame_0005.png"],
        "error": None,
    }
    files["valid/policies/receipt_partial_sequence.json"] = {
        "contractVersion": "1.0.0",
        "messageType": "job_receipt",
        "jobId": "job-seq-02",
        "requestId": "req-keyed-frame-0005",
        "sessionId": 1,
        "revision": 4,
        "sequence": 12,
        "frameIndex": 5,
        "sequenceId": "seq-flyover-01",
        "kind": "keyed-frame",
        "status": "partial",
        "engineIdentity": ENGINE_ID_CONTROL,
        "requiredCapabilities": ["aov.depth", "frame.in_memory_aov", "render.keyed_frame", "render.terrain_still"],
        "expectedFiles": ["C:/exports/seq/frame_0005.png", "C:/exports/seq/frame_0005_depth.png"],
        "publishedFiles": ["C:/exports/seq/frame_0005_depth.png"],
        "error": {
            "code": "destination_collision",
            "message": "Collision on frame_0005.png after depth plane published.",
            "retryable": False,
        },
    }

    # Match the shell's failure reports. A worker cannot describe its own exit.
    for reason, message in (
        ("renderer_crashed", "The renderer exited unexpectedly."),
        ("renderer_busy", "The renderer is busy."),
    ):
        failure = copy.deepcopy(files["valid/policies/receipt_ok_still.json"])
        failure.update(status="failed", publishedFiles=[],
                       error={"code": reason, "message": message, "retryable": True})
        files[f"valid/policies/receipt_{reason}.json"] = failure
    for suffix, sample, committed in (
        ("still", "receipt_ok_still", "C:/exports/still.json"),
        ("keyed", "receipt_partial_sequence", "C:/exports/seq/frame_0005_depth.png"),
    ):
        stopped = copy.deepcopy(files[f"valid/policies/{sample}.json"])
        stopped.update(status="partial", publishedFiles=[committed], error={
            "code": "cancelled", "message": "Stopped after publishing one file.", "retryable": False,
        })
        files[f"valid/policies/receipt_partial_cancel_{suffix}.json"] = stopped

    # --- Malformed / Policy-Violating Fixtures (must be rejected identically by Python & Rust) ---
    files["malformed/01_invalid_json.json"] = "{ not valid json"
    files["malformed/02_not_object.json"] = "[1, 2, 3]"

    m3 = base_request("m3")
    m3["contractVersion"] = "2.0.0"
    files["malformed/03_wrong_contract_version.json"] = m3

    files["malformed/04_unknown_message_type.json"] = {"contractVersion": "1.0.0", "messageType": "unknown"}

    m5 = base_request("m5")
    m5["camera"]["fovDeg"] = 180.0
    files["malformed/05_invalid_fov.json"] = m5

    m6 = base_request("m6")
    m6["camera"]["clip"] = [100.0, 50.0]
    files["malformed/06_invalid_clip_near_ge_far.json"] = m6

    m7 = base_request("m7")
    m7["iblIntensity"] = -0.1
    files["malformed/07_negative_ibl_intensity.json"] = m7

    m8 = base_request("m8")
    m8["meshes"] = [
        {"objectId": "dup-1", "path": "a.glb", "transform": IDENTITY_4X4, "node": None},
        {"objectId": "dup-1", "path": "b.glb", "transform": IDENTITY_4X4, "node": None},
    ]
    files["malformed/08_duplicate_mesh_object_id.json"] = m8

    m9 = base_request("m9")
    m9["kind"] = "keyed-frame"
    m9["keyedFrame"] = None
    files["malformed/09_keyed_frame_missing_spec.json"] = m9

    # OIDN alone is insufficient for denoise!
    m10 = base_request("m10")
    m10["quality"]["denoise"] = True
    m10["availableCapabilities"] = ["render.terrain_still", "denoise.oidn_runtime"]
    files["malformed/10_denoise_oidn_only_insufficient.json"] = m10

    # Visible plate requires depth even with aov.depth=false!
    m11 = base_request("m11")
    m11["cartography"] = [{"id": "p1", "type": "plate", "visible": True}]
    m11["availableCapabilities"] = ["render.terrain_still"]
    files["malformed/11_plate_missing_implicit_depth_capability.json"] = m11

    # Zero-final-files violated on unsupported reply
    m12 = base_error_reply(
        "m12", "unsupported", "capability_unsupported", "Missing mesh support",
        missing_caps=["mesh.camera_projection"], published=["C:/exports/still.png"]
    )
    files["malformed/12_unsupported_violates_zero_final_files.json"] = m12

    # Zero-final-files violated on failed reply
    m13 = base_error_reply("m13", "failed", "renderer_failed", "GPU crash", published=["C:/exports/still.png"])
    files["malformed/13_failed_violates_zero_final_files.json"] = m13

    # Partial reply with empty publishedFiles
    m14 = base_error_reply("m14", "partial", "publication_io_error", "IO fail", published=[])
    files["malformed/14_partial_empty_published_files.json"] = m14

    # Ok reply carrying an error
    m15 = base_ok_reply("m15", ["C:/exports/still.png"], [beauty_plane()])
    m15["error"] = {"code": "renderer_failed", "message": "contradictory", "retryable": False}
    files["malformed/15_ok_reply_with_error.json"] = m15

    # Final ok reply omitting a requested mesh
    m16 = base_ok_reply(
        "m16",
        ["C:/exports/still.png", "C:/exports/still.json"],
        [beauty_plane()],
        meshReport={
            "requestedIds": ["obj-hut-01"],
            "renderedIds": [],
            "dispositions": [{"objectId": "obj-hut-01", "disposition": "unsupported_camera", "reason": "rejected"}],
        },
    )
    files["malformed/16_final_ok_omitted_requested_mesh.json"] = m16

    # Mesh report with unknown disposition ID
    m17 = base_ok_reply(
        "m17",
        [],
        [beauty_plane()],
        meshReport={
            "requestedIds": ["obj-1"],
            "renderedIds": ["obj-1"],
            "dispositions": [{"objectId": "obj-unknown", "disposition": "rendered", "reason": None}],
        },
    )
    files["malformed/17_mesh_report_unknown_id.json"] = m17

    # Plane dimension mismatch against beauty
    m18 = base_ok_reply(
        "m18",
        ["C:/exports/still.png", "C:/exports/still_depth.png"],
        [
            beauty_plane(512, 512),
            {"channel": "depth", "width": 256, "height": 256, "dtype": "float32", "channels": 1, "colorSpace": "linear_depth", "pixelOrigin": "top-left", "invalidSentinel": 0.0, "path": "C:/exports/still_depth.png", "sha256": "d" * 64},
        ],
    )
    files["malformed/18_plane_dimension_mismatch.json"] = m18

    # Non-ok reply missing error object
    m19 = base_error_reply("m19", "stale", "stale_session_or_engine", "stale")
    m19["error"] = None
    files["malformed/19_non_ok_missing_error.json"] = m19

    # Unsupported reply missing missingCapabilities
    m20 = base_error_reply("m20", "unsupported", "capability_unsupported", "missing caps", missing_caps=[])
    files["malformed/20_unsupported_empty_missing_capabilities.json"] = m20

    # Job receipt with undeclared published file
    m21 = copy.deepcopy(files["valid/policies/receipt_ok_still.json"])
    assert isinstance(m21, dict)
    m21["publishedFiles"] = ["C:/exports/still.png", "C:/exports/still.json", "C:/exports/surprise.exr"]
    files["malformed/21_receipt_unexpected_published_file.json"] = m21

    # Keyed-frame job receipt missing sequenceId / frameIndex
    m22 = copy.deepcopy(files["valid/policies/receipt_ok_keyed_frame.json"])
    assert isinstance(m22, dict)
    m22["frameIndex"] = None
    files["malformed/22_keyed_receipt_missing_frame_index.json"] = m22

    # Each semantic fault starts from a real golden example. Retain the
    # original 22 negative controls and all v1 requests and responses.
    def mutate(name, example, path, value):
        example_doc = copy.deepcopy(files["valid/" + example + ".json"])
        owner = example_doc
        for key in path[:-1]:
            owner = owner[key]
        owner[path[-1]] = value
        files["malformed/" + name + ".json"] = example_doc

    depth = "features/07_aov_depth.reply.ok"
    mutate("23_depth_is_not_bytes", depth, ("planes", 1, "dtype"), "uint8")
    mutate("24_depth_is_not_srgb", depth, ("planes", 1, "colorSpace"), "srgb")
    mutate("25_positive_invalid_depth", depth, ("planes", 1, "invalidSentinel"), 1.0)
    mutate("26_depth_is_scalar", depth, ("planes", 1, "channels"), 3)
    mutate("27_repeated_plane", depth, ("planes", 1), beauty_plane())
    mutate("28_missing_beauty", depth, ("planes",), [])
    mutate("29_illegal_channel_type", depth, ("planes", 0, "channel"), [])
    mutate("30_cancelled_after_publish", "policies/reply_cancelled", ("publishedFiles",), ["C:/exports/still.png"])
    mutate("31_cancelled_still_receipt", "policies/receipt_ok_still", ("status",), "cancelled")
    files["malformed/31_cancelled_still_receipt.json"]["error"] = files["valid/policies/reply_cancelled.json"]["error"]
    mutate("32_wrong_partial_error", "policies/receipt_partial_sequence", ("error", "code"), "malformed_reply")
    mutate("33_missing_plane_hash", depth, ("planes", 0, "sha256"), "not-a-digest")
    mutate("34_invalid_status_type", "policies/reply_failed", ("status",), {})
    mutate("35_bad_error_type", "policies/reply_failed", ("error", "code"), [])
    mutate("36_stale_with_files", "policies/reply_stale", ("publishedFiles",), ["C:/exports/still.png"])
    mutate("37_malformed_with_files", "policies/reply_malformed", ("publishedFiles",), ["C:/exports/still.png"])
    mutate("38_sequence_overflow", depth, ("sequence",), 1 << 63)
    mutate("39_wrong_cancel_error", "policies/reply_cancelled", ("error", "code"), "renderer_failed")
    mutate("40_wrong_status_for_stale", "policies/reply_stale", ("error", "code"), "cancelled")
    mutate("41_empty_final_success", "policies/receipt_ok_still", ("expectedFiles",), [])
    files["malformed/41_empty_final_success.json"]["publishedFiles"] = []
    mutate("42_unrendered_final_mesh", "policies/receipt_ok_still", ("meshReport",), m16["meshReport"])
    mutate("43_unsupported_cancelled", "policies/reply_unsupported", ("error", "code"), "cancelled")
    mutate("44_failed_stale", "policies/reply_failed", ("error", "code"), "stale_session_or_engine")
    mutate("45_preview_published_files", "policies/receipt_ok_still", ("kind",), "preview")
    plate_request = "features/09_plate.request"
    mutate("46_plate_legend_string", plate_request, ("cartography", 0, "legend"), "false")
    mutate("47_plate_title_object", plate_request, ("cartography", 0, "title"), {"hidden": True})
    mutate("48_plate_scale_number", plate_request, ("cartography", 0, "scaleBar"), 1)
    mutate("49_plate_wrong_layer_field", plate_request, ("cartography", 0, "widthPx"), 1.0)
    mutate("50_repeated_layer", plate_request, ("cartography",), r9["cartography"] * 2)
    mutate("51_plate_unknown_field", plate_request, ("cartography", 0, "nortArrow"), False)
    layers = "features/09c_layer_stack.request"
    mutate("52_imagery_opacity", layers, ("cartography", 2, "opacity"), 1.1)
    mutate("53_vector_colour", layers, ("cartography", 3, "colour"), [0, 0, 0])
    mutate("54_label_font_size", layers, ("cartography", 5, "sizePx"), 5.0)
    mutate("55_graticule_interval", layers, ("cartography", 6, "intervalDeg"), 0)
    preview_request = "features/09d_preview_plate.request"
    mutate("56_preview_with_output", preview_request, ("output",), "C:/exports/still.png")
    mutate("57_still_preview_quality", plate_request, ("quality", "mode"), "preview")
    mutate("58_keyed_preview_quality", "features/10_keyed_frame.request", ("quality", "mode"), "preview")
    mutate("59_blank_output", plate_request, ("output",), "   ")
    for index, name in enumerate(("plate", "albedo", "normal", "depth", "denoise"), start=60):
        request = copy.deepcopy(preview)
        del request["expectedCapabilities"]
        request["availableCapabilities"] = ["render.terrain_still"]
        if name != "plate":
            request["cartography"][0]["visible"] = False
            if name == "denoise":
                request["quality"]["denoise"] = True
                request["availableCapabilities"].append("denoise.oidn_runtime")
            else:
                request["quality"]["aov"][name] = True
        files[f"malformed/{index}_preview_no_planes_{name}.json"] = request
    mutate("65_worker_exit_as_reply", "policies/reply_failed", ("error",),
           files["valid/policies/receipt_renderer_crashed.json"]["error"])
    mutate("66_busy_as_reply", "policies/reply_failed", ("error",),
           files["valid/policies/receipt_renderer_busy.json"]["error"])
    mutate("67_cancel_partial_reply", "policies/reply_partial", ("error", "code"), "cancelled")
    mutate("68_cancel_before_first_link", "policies/receipt_partial_cancel_still", ("publishedFiles",), [])
    mutate("69_cancel_after_all_links", "policies/receipt_partial_cancel_keyed", ("publishedFiles",),
           files["valid/policies/receipt_partial_cancel_keyed.json"]["expectedFiles"])
    mutate("70_exit_after_publication", "policies/receipt_renderer_crashed", ("publishedFiles",),
           ["C:/exports/still.json"])
    mutate("71_worker_exit_no_retry", "policies/receipt_renderer_crashed", ("error", "retryable"), False)
    mutate("72_busy_no_retry", "policies/receipt_renderer_busy", ("error", "retryable"), False)
    # 73 is taken by the buildings layer, https://github.com/milos-agathon/forge3d-studio/pull/22.
    mutate("74_mesh_base_colour", "features/02_mesh.request", ("meshes", 1, "baseColor"), [0.8, 1.2, 0.05])
    return files


FEATURES = ("ordinary_still", "mesh", "hdri", "non_default_ibl", "aov_albedo", "aov_normal",
            "aov_depth", "denoise", "plate", "keyed_frame")


def audit_features(fixtures, matrix, schema):
    """Check links that cannot be inferred by validating documents separately."""
    if (matrix["contractVersion"] != schema["properties"]["contractVersion"]["const"]
            or set(matrix["capabilities"]) != set(schema["$defs"]["CapabilityId"]["enum"])
            or [item["id"] for item in matrix["features"]] != list(FEATURES)):
        raise ValueError("Inconsistent renderer feature inventory")
    records = {}
    for number, item in enumerate(matrix["features"], 1):
        feature = item["id"]
        prefix = f"valid/features/{number:02}_{feature}"
        paths = [f"{prefix}.{suffix}.json" for suffix in ("request", "reply.ok", "reply.error")]
        if not all(name in fixtures for name in paths):
            raise ValueError(f"{feature} is missing a golden example")
        req, ok, error = (fixtures[name] for name in paths)
        expected = set(item["expandedCapabilities"])
        stem = req["output"].removesuffix(".png")
        publications = {path.replace("<stem>", stem).replace("<frame_stem>", stem) for path in item["outputFiles"]}
        planes = {p["path"] for p in ok["planes"]}
        requested = {mesh["objectId"] for mesh in req["meshes"]}
        report = ok.get("meshReport") or {}
        checks = {
            "identity": all(req[key] == ok[key] == error[key] for key in
                            ("contractVersion", "requestId", "sessionId", "revision", "sequence"))
                        and req["contractVersion"] == matrix["contractVersion"],
            "definition": all(item[key] for key in ("requiredProjectInputs", "units", "failureMode", "outputFiles")),
            "capabilities": set(item["directCapabilities"]) <= expected <= set(matrix["capabilities"])
                            and set(req["expectedCapabilities"]) == expected,
            "dimensions": (req["width"], req["height"]) == (ok["width"], ok["height"]),
            "publication": ok["status"] == "ok" and not ok["error"] and set(ok["publishedFiles"]) == publications
                           and planes == {p for p in publications if p.endswith(".png")},
            "subjects": requested == set(report.get("renderedIds", [])) == set(report.get("requestedIds", [])),
            "failure": error["status"] != "ok" and bool(error.get("error")) and error["publishedFiles"] == []
                       and set((error.get("error") or {}).get("missingCapabilities") or []) <= expected,
        }
        problems = [k for k, passed in checks.items() if not passed]
        if problems:
            raise ValueError(f"{feature} does not meet {problems}")
        records[feature] = {"fixtures": paths, "checks": checks, "expectedCapabilities": sorted(expected),
                            "publishedFiles": sorted(publications), "failureCode": error["error"]["code"]}
    return records


def field_cases(fixtures, schema):
    """Mutate each published field independently, including optional metadata."""
    definitions = schema["$defs"]
    roots = {"render_request": "RenderRequestMessage", "render_reply": "RenderReplyMessage",
             "job_receipt": "JobReceiptMessage"}
    cases = {}
    seen = set()

    def example(name, obj, document, steps):
        desc = definitions[name]
        if not isinstance(obj, dict) or "properties" not in desc:
            return
        if name not in seen or name == "CartographyLayerRequest":
            seen.add(name)
            for kind, fields in [("type", desc["properties"]), ("missing", desc.get("required", [])),
                                 ("extra", [] if desc.get("additionalProperties") else ["unrecognized"])]:
                for field in fields:
                    case = f"{name}.{field}.{kind}.json"
                    # Check each layer option on a valid owner. Mutating an
                    # absent option on a different layer tests only its name.
                    if case in cases or (name == "CartographyLayerRequest" and kind == "type" and field not in obj):
                        continue
                    copy_doc = copy.deepcopy(document)
                    target = copy_doc
                    for step in steps:
                        target = target[step]
                    if kind == "missing":
                        del target[field]
                    else:
                        # Every object field itself has required children.
                        target[field] = {}
                    cases[case] = copy_doc
        for field, spec in desc["properties"].items():
            child = obj.get(field)
            if isinstance(child, list):
                item = spec.get("items", {}).get("$ref")
                if item:
                    for idx, value in enumerate(child):
                        example(item.split("/")[-1], value, document, steps + [field, idx])
            elif isinstance(child, dict):
                for option in spec.get("oneOf", [spec]):
                    if "$ref" in option:
                        example(option["$ref"].split("/")[-1], child, document, steps + [field])

    for path in sorted(fixtures):
        if path.startswith("valid/"):
            document = fixtures[path]
            example(roots[document["messageType"]], document, document, [])
    missing = {name for name, obj in definitions.items() if "properties" in obj} - seen
    if missing:
        raise ValueError(f"No valid example reaches {sorted(missing)}")
    return cases


def normalize_keys(mapping: dict[str, Any], root: Path) -> dict[str, Any]:
    out = {}
    root_posix = root.resolve().as_posix().rstrip("/")
    for k, v in mapping.items():
        kp = Path(k).resolve().as_posix()
        rel = kp[len(root_posix) + 1 :] if kp.startswith(root_posix + "/") else k.replace("\\", "/")
        out[rel] = v
    return dict(sorted(out.items()))


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase A04: Generate fixtures and run dual schema readers.")
    parser.add_argument("--worktree", type=Path, required=True)
    parser.add_argument("--python-exe", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--verify-fixtures", action="store_true", help="Check the existing fixtures without updating them")
    args = parser.parse_args()

    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()

    wt = args.worktree.resolve()
    py_exe = args.python_exe.resolve()
    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    contract_dir = wt / "contracts" / "renderer-contract" / "v1"
    fixtures_dir = contract_dir / "fixtures"
    if not args.verify_fixtures:
        fixtures_dir.mkdir(parents=True, exist_ok=True)

    # 1. Write all golden fixtures deterministically
    fixtures = build_all_fixtures()
    fixture_digests: dict[str, str] = {}
    for rel, content in sorted(fixtures.items()):
        dest = fixtures_dir / rel
        text = content if isinstance(content, str) else json.dumps(content, indent=2) + "\n"
        if args.verify_fixtures:
            if dest.read_text(encoding="utf-8") != text:
                raise ValueError(f"Fixture differs from the deterministic generator: {rel}")
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(text, encoding="utf-8")
        fixture_digests[rel] = hashlib.sha256(dest.read_bytes()).hexdigest()

    schema = json.loads((contract_dir / "schema.json").read_text(encoding="utf-8"))
    features = audit_features(fixtures,
                              json.loads((contract_dir / "capability-matrix.json").read_text(encoding="utf-8")),
                              schema)
    mutations = field_cases(fixtures, schema)
    audit_dir = out_dir / "field-cases"
    audit_dir.mkdir(exist_ok=False)
    for name, document in mutations.items():
        (audit_dir / name).write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")

    # 2. Run Python schema reader
    py_proc = subprocess.run(
        [str(py_exe), str(contract_dir / "python_validator.py"), str(fixtures_dir), str(audit_dir)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    (out_dir / "python-decisions.json").write_text(py_proc.stdout, encoding="utf-8")
    py_results = normalize_keys(json.loads(py_proc.stdout), fixtures_dir)

    # 3. Run Rust schema reader (`studio-core --example validate_contract`)
    rust_proc = subprocess.run(
        ["cargo", "run", "-q", "--locked", "-p", "studio-core", "--example", "validate_contract", "--",
         str(fixtures_dir), str(audit_dir)],
        cwd=str(wt),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    (out_dir / "rust-decisions.json").write_text(rust_proc.stdout, encoding="utf-8")
    (out_dir / "rust-build.log").write_text(rust_proc.stderr, encoding="utf-8")
    rust_results = normalize_keys(json.loads(rust_proc.stdout), fixtures_dir)

    fields = {}
    for name in sorted(mutations):
        path = (audit_dir / name).resolve()
        py, native = py_results.pop(path.as_posix(), None), rust_results.pop(path.as_posix(), None)
        fields[name] = {"sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "python": py, "rust": native,
                        "passed": bool(py and py == native and py["valid"] is False and py["ruleCodes"])}
    (out_dir / "field-audit.json").write_text(json.dumps(fields, indent=2) + "\n", encoding="utf-8")
    rejected = [name for name, result in fields.items() if not result["passed"]]
    if rejected:
        raise ValueError(f"Unverified field rejections: {rejected}")

    # 4. Compare every single fixture decision between Python and Rust
    all_keys = sorted(set(py_results.keys()) | set(rust_results.keys()))
    if set(all_keys) != set(fixtures):
        raise ValueError(f"Fixture inventory mismatch: {set(all_keys) ^ set(fixtures)}")
    mismatches = []
    valid_count = 0
    malformed_count = 0
    for rel in all_keys:
        py_dec = py_results.get(rel)
        rs_dec = rust_results.get(rel)
        expected_valid = rel.startswith("valid/")
        if expected_valid:
            valid_count += 1
        else:
            malformed_count += 1
        if py_dec != rs_dec:
            mismatches.append({"fixture": rel, "kind": "reader_disagreement", "python": py_dec, "rust": rs_dec})
        elif py_dec is None or py_dec["valid"] != expected_valid:
            mismatches.append({"fixture": rel, "kind": "unexpected_validity", "expectedValid": expected_valid, "decision": py_dec})

    if mismatches:
        raise RuntimeError(f"Dual schema reader conformance failures ({len(mismatches)}):\n" + json.dumps(mismatches, indent=2))

    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)

    comparison = {
        "schemaVersion": "1.0.0",
        "taskId": "A04",
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "generatedAtUtc": completed_at_utc,
        "contractVersion": json.loads((contract_dir / "contract-version.json").read_text(encoding="utf-8")),
        "artifactDigests": {
            "contractVersionJson": hashlib.sha256((contract_dir / "contract-version.json").read_bytes()).hexdigest(),
            "schemaJson": hashlib.sha256((contract_dir / "schema.json").read_bytes()).hexdigest(),
            "capabilityMatrixJson": hashlib.sha256((contract_dir / "capability-matrix.json").read_bytes()).hexdigest(),
            "specificationMd": hashlib.sha256((wt / "docs" / "renderer-contract.md").read_bytes()).hexdigest(),
            "pythonValidatorPy": hashlib.sha256((contract_dir / "python_validator.py").read_bytes()).hexdigest(),
            "rustValidatorRs": hashlib.sha256((wt / "crates" / "studio-core" / "src" / "renderer_contract.rs").read_bytes()).hexdigest(),
        },
        "summary": {
            "totalFixtures": len(all_keys),
            "validFixtures": valid_count,
            "malformedFixtures": malformed_count,
            "fieldRejections": len(fields),
            "declaredFields": sum(name.endswith(".type.json") for name in fields),
            "readerDisagreements": 0,
            "identicalDecisions": True,
        },
        "features": features,
        "fixtureDigests": fixture_digests,
        "decisions": {
            rel: {
                "expectedValid": rel.startswith("valid/"),
                "python": py_results[rel],
                "rust": rust_results[rel],
                "identical": py_results[rel] == rust_results[rel],
            }
            for rel in all_keys
        },
    }
    (out_dir / "conformance-comparison.json").write_text(json.dumps(comparison, indent=2) + "\n", encoding="utf-8")

    print(json.dumps({
        "task": "A04",
        "ok": True,
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "totalFixtures": len(all_keys),
        "validFixtures": valid_count,
        "malformedFixtures": malformed_count,
        "fieldRejections": len(fields),
        "identicalPythonAndRustDecisions": True,
        "outDir": str(out_dir),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
