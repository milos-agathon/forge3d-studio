"""Independent Python schema reader & validator for Forge3D Studio Renderer Contract v1.0.0.

Zero third-party dependencies (pure Python stdlib) so both Studio's Python service
and Forge3D's engine test suite can execute identical contract conformance checks
alongside the Rust reader in `crates/studio-core/src/renderer_contract.rs`.
"""

from __future__ import annotations

import argparse
from functools import lru_cache
import json
import math
import re
from pathlib import Path
from typing import Any

CONTRACT_VERSION = "1.0.0"

VALID_MESSAGE_TYPES = ("render_request", "render_reply", "job_receipt")
VALID_KINDS = ("preview", "still", "keyed-frame")
VALID_STATUSES = ("ok", "unsupported", "partial", "cancelled", "stale", "malformed", "failed")
VALID_SKY_MODELS = ("hosek", "preetham", "aether", "hdri")
VALID_CAPABILITIES = (
    "render.terrain_still",
    "mesh.camera_projection",
    "io.write_hdr",
    "sky.hdri_backdrop",
    "lighting.ibl_intensity",
    "frame.in_memory_aov",
    "frame.terrain_projection",
    "aov.albedo",
    "aov.normal",
    "aov.depth",
    "denoise.oidn_runtime",
    "render.keyed_frame",
)
VALID_DISPOSITIONS = (
    "rendered",
    "skipped_node_scoped",
    "skipped_empty_mask",
    "failed_import",
    "failed_render",
    "unsupported_camera",
)
VALID_ERROR_CODES = (
    "capability_unsupported",
    "camera_invalid",
    "mesh_missing_or_failed",
    "hdr_invalid_or_missing",
    "ibl_invalid",
    "aov_unavailable",
    "denoise_unavailable",
    "plate_depth_unavailable",
    "destination_collision",
    "publication_io_error",
    "cancelled",
    "stale_session_or_engine",
    "malformed_reply",
    "renderer_failed",
    "renderer_crashed",
    "renderer_busy",
)
PLANE_FORMATS = {
    "beauty": ("uint8", 3, "srgb"), "plate": ("uint8", 3, "srgb"),
    "albedo": ("float32", 3, "linear_rgb"), "normal": ("float32", 3, "world_normal"),
    "depth": ("float32", 1, "linear_depth"),
}
STATUS_ERRORS = {
    "unsupported": ("capability_unsupported", "camera_invalid", "mesh_missing_or_failed",
                    "hdr_invalid_or_missing", "ibl_invalid", "aov_unavailable", "denoise_unavailable",
                    "plate_depth_unavailable"),
    "failed": tuple(code for code in VALID_ERROR_CODES if code not in
                    ("cancelled", "stale_session_or_engine", "malformed_reply", "capability_unsupported")),
    "partial": ("destination_collision", "publication_io_error"),
    "cancelled": ("cancelled",), "stale": ("stale_session_or_engine",), "malformed": ("malformed_reply",),
}
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _is_bool(v: Any) -> bool:
    return isinstance(v, bool)


def _is_int(v: Any) -> bool:
    return type(v) is int and -(1 << 63) <= v < (1 << 63)


def _is_finite_number(v: Any) -> bool:
    try:
        return type(v) in (int, float) and math.isfinite(float(v))
    except OverflowError:
        return False


def _is_non_empty_str(v: Any) -> bool:
    return isinstance(v, str) and len(v) > 0


@lru_cache(maxsize=1)
def _shape_definitions():
    return json.loads(Path(__file__).with_name("schema.json").read_text(encoding="utf-8"))["$defs"]


def _matches_field(value, spec):
    """Check declared wire fields. Domain and terminal rules are checked separately."""
    if "$ref" in spec:
        return _matches_field(value, _shape_definitions()[spec["$ref"].split("/")[-1]])
    if "oneOf" in spec and sum(_matches_field(value, choice) for choice in spec["oneOf"]) != 1:
        return False
    if "const" in spec and value != spec["const"] or "enum" in spec and value not in spec["enum"]:
        return False
    kinds = spec.get("type")
    if kinds:
        matches = {"null": value is None, "array": isinstance(value, list), "object": isinstance(value, dict),
                   "string": isinstance(value, str), "integer": _is_int(value), "number": _is_finite_number(value),
                   "boolean": _is_bool(value)}
        if not any(matches[k] for k in (kinds if isinstance(kinds, list) else [kinds])):
            return False
    if isinstance(value, dict):
        props = spec.get("properties", {})
        return (all(key in value for key in spec.get("required", []))
                and ("propertyNames" not in spec or all(_matches_field(k, spec["propertyNames"]) for k in value))
                and all(_matches_field(item, props[key]) if key in props else spec.get("additionalProperties", True)
                        for key, item in value.items()))
    if isinstance(value, list):
        return (spec.get("minItems", 0) <= len(value) <= spec.get("maxItems", len(value))
                and all(_matches_field(v, spec["items"]) for v in value)
                and (not spec.get("uniqueItems") or len(set(value)) == len(value)))
    if isinstance(value, str):
        return len(value) >= spec.get("minLength", 0) and ("pattern" not in spec or re.search(spec["pattern"], value) is not None)
    if type(value) in (float, int):
        return (spec.get("minimum", value) <= value <= spec.get("maximum", value)
                and spec.get("exclusiveMinimum", -math.inf) < value < spec.get("exclusiveMaximum", math.inf))
    return True


def _validate_unique_str_list(v: Any) -> bool:
    if not isinstance(v, list):
        return False
    seen: set[str] = set()
    for item in v:
        if not _is_non_empty_str(item) or item in seen:
            return False
        seen.add(item)
    return True


def _validate_engine_identity(v: Any) -> bool:
    if not isinstance(v, dict):
        return False
    req = (
        "pythonExecutable",
        "packageVersion",
        "forge3dFile",
        "nativeExtensionPath",
        "nativeExtensionSha256",
        "adapter",
        "backend",
        "contractVersion",
    )
    for k in req:
        if k not in v or not _is_non_empty_str(v[k]):
            return False
    if not SHA256_RE.fullmatch(v["nativeExtensionSha256"]):
        return False
    if v["contractVersion"] != CONTRACT_VERSION:
        return False
    if "wheelSha256" in v and v["wheelSha256"] is not None:
        if not isinstance(v["wheelSha256"], str) or not SHA256_RE.fullmatch(v["wheelSha256"]):
            return False
    if "driverVersion" in v and v["driverVersion"] is not None and not isinstance(v["driverVersion"], str):
        return False
    return True


def _validate_error_object(v: Any) -> bool:
    if not isinstance(v, dict):
        return False
    if v.get("code") not in VALID_ERROR_CODES:
        return False
    if not _is_non_empty_str(v.get("message")):
        return False
    if not _is_bool(v.get("retryable")):
        return False
    if "missingCapabilities" in v and v["missingCapabilities"] is not None:
        mc = v["missingCapabilities"]
        if not _validate_unique_str_list(mc) or any(c not in VALID_CAPABILITIES for c in mc):
            return False
    if "remediation" in v and v["remediation"] is not None and not isinstance(v["remediation"], str):
        return False
    return True


def _compatible_error(status: str, error: dict[str, Any], *, receipt: bool) -> bool:
    code = error["code"]
    # Only the shell can report a worker that never returned a reply.
    if code in ("renderer_crashed", "renderer_busy"):
        return receipt and status == "failed" and error["retryable"] is True
    if receipt and status == "partial" and code == "cancelled":
        # _validate_receipt also requires a nonempty strict subset on disk.
        return True
    return code in STATUS_ERRORS[status]


def _validate_mesh_report(v: Any) -> bool:
    if not isinstance(v, dict):
        return False
    req_ids = v.get("requestedIds")
    ren_ids = v.get("renderedIds")
    disps = v.get("dispositions")
    if not _validate_unique_str_list(req_ids) or not _validate_unique_str_list(ren_ids):
        return False
    if not isinstance(disps, list):
        return False
    seen: set[str] = set()
    rendered_from_disps: set[str] = set()
    for d in disps:
        if not isinstance(d, dict):
            return False
        oid = d.get("objectId")
        disp = d.get("disposition")
        if not _is_non_empty_str(oid) or disp not in VALID_DISPOSITIONS:
            return False
        if oid in seen:
            return False
        seen.add(oid)
        if disp == "rendered":
            rendered_from_disps.add(oid)
        if "reason" in d and d["reason"] is not None and not isinstance(d["reason"], str):
            return False
    if seen != set(req_ids):
        return False
    if set(ren_ids) != rendered_from_disps:
        return False
    if "meshesRendered" in v and (not _is_int(v["meshesRendered"]) or v["meshesRendered"] != len(ren_ids)):
        return False
    return True


def expand_required_capabilities(req: dict[str, Any]) -> list[str]:
    caps: set[str] = {"render.terrain_still"}
    kind = req.get("kind")
    if kind == "keyed-frame":
        caps.add("render.keyed_frame")

    meshes = req.get("meshes")
    if isinstance(meshes, list) and len(meshes) > 0:
        caps.add("mesh.camera_projection")
        caps.add("frame.terrain_projection")

    quality = req.get("quality") if isinstance(req.get("quality"), dict) else {}
    sky = quality.get("sky") is True
    env = req.get("environment")
    if sky and _is_non_empty_str(env):
        caps.add("sky.hdri_backdrop")

    ibl = req.get("iblIntensity")
    if _is_finite_number(ibl) and abs(float(ibl) - 1.0) > 1e-6:
        caps.add("lighting.ibl_intensity")

    # Explicit planes and the denoiser require the same inputs in memory and on disk.
    aov = quality.get("aov") if isinstance(quality.get("aov"), dict) else {}
    denoise = quality.get("denoise") is True
    if denoise:
        caps.add("denoise.oidn_runtime")
    for channel in ("albedo", "normal", "depth"):
        if denoise or aov.get(channel) is True:
            caps.update(("frame.in_memory_aov", f"aov.{channel}"))

    cartography = req.get("cartography")
    if isinstance(cartography, list):
        for layer in cartography:
            if not isinstance(layer, dict) or layer.get("visible") is not True:
                continue
            ltype = layer.get("type")
            if ltype == "plate":
                caps.add("frame.in_memory_aov")
                caps.add("aov.depth")
            elif ltype in ("vector", "polygon", "graticule", "labels"):
                caps.add("frame.terrain_projection")

    return sorted(caps)


def _validate_request(msg: dict[str, Any], rules: set[str]) -> list[str]:
    required = (
        "requestId",
        "sessionId",
        "revision",
        "sequence",
        "kind",
        "dem",
        "width",
        "height",
        "zScale",
        "exposure",
        "iblIntensity",
        "environment",
        "environmentBackgroundIntensity",
        "camera",
        "sun",
        "quality",
        "cartography",
        "meshes",
    )
    for field in required:
        if field not in msg:
            rules.add("MISSING_REQUIRED_FIELD")

    if "requestId" in msg and not _is_non_empty_str(msg["requestId"]):
        rules.add("INVALID_REQUEST_ID")
    if "sessionId" in msg and (not _is_int(msg["sessionId"]) or msg["sessionId"] < 1):
        rules.add("INVALID_SESSION_ID")
    if "revision" in msg and (not _is_int(msg["revision"]) or msg["revision"] < 0):
        rules.add("INVALID_REVISION")
    if "sequence" in msg and (not _is_int(msg["sequence"]) or msg["sequence"] < 0):
        rules.add("INVALID_SEQUENCE")
    if "kind" in msg and msg["kind"] not in VALID_KINDS:
        rules.add("INVALID_KIND")
    if "dem" in msg and not _is_non_empty_str(msg["dem"]):
        rules.add("INVALID_DEM")

    w, h = msg.get("width"), msg.get("height")
    if "width" in msg and "height" in msg:
        if not (_is_int(w) and _is_int(h) and 64 <= w <= 4096 and 64 <= h <= 4096):
            rules.add("INVALID_DIMENSIONS")

    if "zScale" in msg and not (_is_finite_number(msg["zScale"]) and 0.1 <= float(msg["zScale"]) <= 50.0):
        rules.add("INVALID_Z_SCALE")
    if "exposure" in msg and not (_is_finite_number(msg["exposure"]) and float(msg["exposure"]) > 0.0):
        rules.add("INVALID_EXPOSURE")
    if "iblIntensity" in msg and not (_is_finite_number(msg["iblIntensity"]) and float(msg["iblIntensity"]) >= 0.0):
        rules.add("INVALID_IBL_INTENSITY")
    if "environment" in msg and msg["environment"] is not None and not _is_non_empty_str(msg["environment"]):
        rules.add("INVALID_ENVIRONMENT")
    if "environmentBackgroundIntensity" in msg and not (
        _is_finite_number(msg["environmentBackgroundIntensity"]) and float(msg["environmentBackgroundIntensity"]) >= 0.0
    ):
        rules.add("INVALID_ENV_BG_INTENSITY")

    cam = msg.get("camera")
    if "camera" in msg:
        if not isinstance(cam, dict):
            rules.add("INVALID_CAMERA")
        else:
            if "handedness" in cam and cam["handedness"] != "right-handed-z-up":
                rules.add("INVALID_CAMERA")
            if "coordinateFrame" in cam and cam["coordinateFrame"] != "mesh:zup:north:dem":
                rules.add("INVALID_CAMERA")
            if "units" in cam and cam["units"] != "metres":
                rules.add("INVALID_CAMERA")
            if not _is_finite_number(cam.get("phiDeg")):
                rules.add("INVALID_CAMERA")
            theta = cam.get("thetaDeg")
            if not (_is_finite_number(theta) and 0.0 < float(theta) < 180.0):
                rules.add("INVALID_CAMERA")
            if "rollDeg" in cam and not (_is_finite_number(cam["rollDeg"]) and -180.0 <= float(cam["rollDeg"]) <= 180.0):
                rules.add("INVALID_CAMERA")
            if "radius" in cam and cam["radius"] is not None:
                if not (_is_finite_number(cam["radius"]) and float(cam["radius"]) > 0.0):
                    rules.add("INVALID_CAMERA")
            target = cam.get("target")
            if not (isinstance(target, list) and len(target) == 3 and all(_is_finite_number(x) for x in target)):
                rules.add("INVALID_CAMERA")
            if "fovDeg" in cam and cam["fovDeg"] is not None:
                fov = cam["fovDeg"]
                if not (_is_finite_number(fov) and 0.0 < float(fov) < 180.0):
                    rules.add("INVALID_FOV")
            if "clip" in cam and cam["clip"] is not None:
                clip = cam["clip"]
                if not (
                    isinstance(clip, list)
                    and len(clip) == 2
                    and all(_is_finite_number(x) for x in clip)
                    and float(clip[0]) > 0.0
                    and float(clip[0]) < float(clip[1])
                ):
                    rules.add("INVALID_CLIP")

    sun = msg.get("sun")
    if "sun" in msg:
        if not isinstance(sun, dict):
            rules.add("INVALID_SUN")
        else:
            color = sun.get("color")
            if not (
                _is_finite_number(sun.get("azimuthDeg"))
                and _is_finite_number(sun.get("elevationDeg"))
                and -90.0 <= float(sun["elevationDeg"]) <= 90.0
                and _is_finite_number(sun.get("intensity"))
                and float(sun["intensity"]) >= 0.0
                and isinstance(color, list)
                and len(color) == 3
                and all(_is_finite_number(c) and float(c) >= 0.0 for c in color)
            ):
                rules.add("INVALID_SUN")

    output = msg.get("output")
    if output is not None and (msg.get("kind") == "preview" or not isinstance(output, str) or not output.strip()):
        rules.add("INVALID_OUTPUT")

    quality = msg.get("quality")
    if "quality" in msg:
        if not isinstance(quality, dict):
            rules.add("INVALID_QUALITY")
        else:
            aov = quality.get("aov")
            ok_q = (
                (quality.get("mode") == "final" or (quality.get("mode") == "preview" and msg.get("kind") == "preview"))
                and _is_bool(quality.get("shadows"))
                and _is_bool(quality.get("sky"))
                and _is_bool(quality.get("denoise"))
                and isinstance(aov, dict)
                and _is_bool(aov.get("albedo"))
                and _is_bool(aov.get("normal"))
                and _is_bool(aov.get("depth"))
            )
            if "skyModel" in quality and quality["skyModel"] not in VALID_SKY_MODELS:
                ok_q = False
            if "skyTurbidity" in quality and not (_is_finite_number(quality["skyTurbidity"]) and float(quality["skyTurbidity"]) > 0.0):
                ok_q = False
            if "skyGroundAlbedo" in quality and not (_is_finite_number(quality["skyGroundAlbedo"]) and 0.0 <= float(quality["skyGroundAlbedo"]) <= 1.0):
                ok_q = False
            if "skyExposure" in quality and not (_is_finite_number(quality["skyExposure"]) and float(quality["skyExposure"]) >= 0.0):
                ok_q = False
            if not ok_q:
                rules.add("INVALID_QUALITY")

    carto = msg.get("cartography")
    if "cartography" in msg:
        if not isinstance(carto, list):
            rules.add("INVALID_CARTOGRAPHY")
        else:
            layer_ids = set()
            for layer in carto:
                if (not _matches_field(layer, _shape_definitions()["CartographyLayerRequest"])
                        or layer["id"] in layer_ids):
                    rules.add("INVALID_CARTOGRAPHY")
                    break
                layer_ids.add(layer["id"])

    meshes = msg.get("meshes")
    if "meshes" in msg:
        if not isinstance(meshes, list):
            rules.add("INVALID_MESHES")
        else:
            seen_ids: set[str] = set()
            for entry in meshes:
                if not isinstance(entry, dict):
                    rules.add("INVALID_MESHES")
                    continue
                oid = entry.get("objectId")
                path = entry.get("path")
                tr = entry.get("transform")
                node = entry.get("node")
                colour = _shape_definitions()["MeshRequest"]["properties"]["baseColor"]
                if not (
                    _is_non_empty_str(oid)
                    and _is_non_empty_str(path)
                    and isinstance(tr, list)
                    and len(tr) == 16
                    and all(_is_finite_number(x) for x in tr)
                    and (node is None or isinstance(node, str))
                    and ("baseColor" not in entry or _matches_field(entry["baseColor"], colour))
                ):
                    rules.add("INVALID_MESHES")
                else:
                    if oid in seen_ids:
                        rules.add("DUPLICATE_MESH_OBJECT_ID")
                    seen_ids.add(oid)

    kf = msg.get("keyedFrame")
    if msg.get("kind") == "keyed-frame":
        if not (
            isinstance(kf, dict)
            and _is_non_empty_str(kf.get("sequenceId"))
            and _is_int(kf.get("frameIndex"))
            and _is_int(kf.get("totalFrames"))
            and kf["frameIndex"] >= 0
            and kf["totalFrames"] >= 1
            and kf["frameIndex"] < kf["totalFrames"]
            and _is_finite_number(kf.get("timeSec"))
            and float(kf["timeSec"]) >= 0.0
        ):
            rules.add("INVALID_KEYED_FRAME")
    elif kf is not None:
        rules.add("INVALID_KEYED_FRAME")

    expanded = expand_required_capabilities(msg)
    if "expectedCapabilities" in msg:
        ec = msg["expectedCapabilities"]
        if not (_validate_unique_str_list(ec) and all(c in VALID_CAPABILITIES for c in ec)):
            rules.add("INVALID_CAPABILITY_LIST")
        elif sorted(ec) != expanded:
            rules.add("CAPABILITY_EXPANSION_MISMATCH")

    if "availableCapabilities" in msg:
        ac = msg["availableCapabilities"]
        if not (_validate_unique_str_list(ac) and all(c in VALID_CAPABILITIES for c in ac)):
            rules.add("INVALID_CAPABILITY_LIST")
        else:
            avail_set = set(ac)
            if any(c not in avail_set for c in expanded):
                rules.add("INSUFFICIENT_CAPABILITIES")

    return expanded


def _validate_reply(msg: dict[str, Any], rules: set[str]) -> list[str]:
    for field in ("requestId", "sessionId", "revision", "sequence", "status", "publishedFiles"):
        if field not in msg:
            rules.add("MISSING_REQUIRED_FIELD")

    if "requestId" in msg and not _is_non_empty_str(msg["requestId"]):
        rules.add("INVALID_REQUEST_ID")
    if "sessionId" in msg and (not _is_int(msg["sessionId"]) or msg["sessionId"] < 1):
        rules.add("INVALID_SESSION_ID")
    if "revision" in msg and (not _is_int(msg["revision"]) or msg["revision"] < 0):
        rules.add("INVALID_REVISION")
    if "sequence" in msg and (not _is_int(msg["sequence"]) or msg["sequence"] < 0):
        rules.add("INVALID_SEQUENCE")

    status = msg.get("status")
    if "status" in msg and status not in VALID_STATUSES:
        rules.add("INVALID_STATUS")

    if "engineIdentity" in msg and msg["engineIdentity"] is not None:
        if not _validate_engine_identity(msg["engineIdentity"]):
            rules.add("INVALID_ENGINE_IDENTITY")

    pub = msg.get("publishedFiles")
    pub_valid = _validate_unique_str_list(pub)
    if "publishedFiles" in msg and not pub_valid:
        rules.add("INVALID_PUBLISHED_FILES")

    mr = msg.get("meshReport")
    if mr is not None and not _validate_mesh_report(mr):
        rules.add("INVALID_MESH_REPORT")

    planes = msg.get("planes")
    seen_channels = set()
    if status == "ok" and not (isinstance(planes, list) and any(
            isinstance(plane, dict) and plane.get("channel") == "beauty" for plane in planes)):
        rules.add("MISSING_BEAUTY_PLANE")
    if planes is not None:
        if not isinstance(planes, list):
            rules.add("INVALID_PLANES")
        else:
            w = msg.get("width")
            h = msg.get("height")
            for p in planes:
                if not isinstance(p, dict):
                    rules.add("INVALID_PLANES")
                    break
                channel = p.get("channel")
                invalid = p.get("invalidSentinel")
                digest = p.get("sha256")
                if not (
                    isinstance(channel, str) and channel in PLANE_FORMATS and channel not in seen_channels
                    and _is_int(p.get("width")) and p["width"] >= 1
                    and _is_int(p.get("height")) and p["height"] >= 1
                    and _is_int(p.get("channels"))
                    and (p.get("dtype"), p["channels"], p.get("colorSpace")) == PLANE_FORMATS[channel]
                    and (channel != "depth" or (_is_finite_number(invalid) and invalid <= 0))
                    and (digest is None or (isinstance(digest, str) and SHA256_RE.fullmatch(digest)))
                    and p.get("pixelOrigin") == "top-left"
                ):
                    rules.add("INVALID_PLANES")
                    break
                seen_channels.add(channel)
                if status == "ok" and _is_int(w) and _is_int(h) and p["channel"] in {"beauty", "albedo", "normal", "depth"}:
                    if p["width"] != w or p["height"] != h:
                        rules.add("PLANE_DIMENSION_MISMATCH")

    err = msg.get("error")
    if status == "ok":
        if err is not None:
            rules.add("OK_REPLY_MUST_NOT_HAVE_ERROR")
        w, h = msg.get("width"), msg.get("height")
        if not (_is_int(w) and _is_int(h) and 64 <= w <= 4096 and 64 <= h <= 4096):
            rules.add("OK_REPLY_MISSING_DIMENSIONS")
        if msg.get("pixelOrigin") != "top-left":
            rules.add("INVALID_PIXEL_ORIGIN")
        if isinstance(mr, dict) and _validate_mesh_report(mr) and pub_valid and len(pub) > 0:
            if len(mr["renderedIds"]) < len(mr["requestedIds"]):
                rules.add("FINAL_EXPORT_OMITTED_REQUESTED_MESH")
    elif status in VALID_STATUSES:
        if err is None or not _validate_error_object(err):
            rules.add("NON_OK_REPLY_REQUIRES_ERROR")
        elif not _compatible_error(status, err, receipt=False):
            rules.add("STATUS_ERROR_MISMATCH")
        if status == "unsupported":
            mc = err.get("missingCapabilities") if isinstance(err, dict) else None
            if not (isinstance(mc, list) and len(mc) > 0):
                rules.add("UNSUPPORTED_REQUIRES_MISSING_CAPABILITIES")
            if pub_valid and len(pub) > 0:
                rules.add("ZERO_FINAL_FILES_VIOLATED")
        elif status in ("cancelled", "stale", "malformed", "failed"):
            if pub_valid and len(pub) > 0:
                rules.add("ZERO_FINAL_FILES_VIOLATED")
        elif status == "partial":
            if pub_valid and len(pub) == 0:
                rules.add("PARTIAL_REQUIRES_PUBLISHED_PREFIX")

    return []


def _validate_receipt(msg: dict[str, Any], rules: set[str]) -> list[str]:
    required = (
        "jobId",
        "requestId",
        "sessionId",
        "revision",
        "sequence",
        "kind",
        "status",
        "engineIdentity",
        "requiredCapabilities",
        "expectedFiles",
        "publishedFiles",
    )
    for field in required:
        if field not in msg:
            rules.add("MISSING_REQUIRED_FIELD")

    if "jobId" in msg and not _is_non_empty_str(msg["jobId"]):
        rules.add("INVALID_JOB_ID")
    if "requestId" in msg and not _is_non_empty_str(msg["requestId"]):
        rules.add("INVALID_REQUEST_ID")
    if "sessionId" in msg and (not _is_int(msg["sessionId"]) or msg["sessionId"] < 1):
        rules.add("INVALID_SESSION_ID")
    if "revision" in msg and (not _is_int(msg["revision"]) or msg["revision"] < 0):
        rules.add("INVALID_REVISION")
    if "sequence" in msg and (not _is_int(msg["sequence"]) or msg["sequence"] < 0):
        rules.add("INVALID_SEQUENCE")
    if "kind" in msg and msg["kind"] not in VALID_KINDS:
        rules.add("INVALID_KIND")

    status = msg.get("status")
    if "status" in msg and status not in VALID_STATUSES:
        rules.add("INVALID_STATUS")
    if "engineIdentity" in msg and not _validate_engine_identity(msg["engineIdentity"]):
        rules.add("INVALID_ENGINE_IDENTITY")
    if "meshReport" in msg:
        report = msg["meshReport"]
        if not _validate_mesh_report(report):
            rules.add("INVALID_MESH_REPORT")
        elif status == "ok" and msg.get("kind") in ("still", "keyed-frame"):
            if len(report["renderedIds"]) < len(report["requestedIds"]):
                rules.add("FINAL_EXPORT_OMITTED_REQUESTED_MESH")

    rc = msg.get("requiredCapabilities")
    if "requiredCapabilities" in msg and not (_validate_unique_str_list(rc) and all(c in VALID_CAPABILITIES for c in rc)):
        rules.add("INVALID_CAPABILITY_LIST")

    exp = msg.get("expectedFiles")
    pub = msg.get("publishedFiles")
    exp_valid = _validate_unique_str_list(exp)
    pub_valid = _validate_unique_str_list(pub)
    if "expectedFiles" in msg and not exp_valid:
        rules.add("INVALID_EXPECTED_FILES")
    if "publishedFiles" in msg and not pub_valid:
        rules.add("INVALID_PUBLISHED_FILES")

    if msg.get("kind") == "keyed-frame":
        if not (_is_non_empty_str(msg.get("sequenceId")) and _is_int(msg.get("frameIndex")) and msg["frameIndex"] >= 0):
            rules.add("KEYED_RECEIPT_MISSING_FRAME_IDENTITY")

    if exp_valid and pub_valid:
        if any(f not in exp for f in pub):
            rules.add("UNEXPECTED_PUBLISHED_FILE")
        if status == "ok" and set(pub) != set(exp):
            rules.add("OK_RECEIPT_FILE_SET_MISMATCH")
        if status == "ok" and msg.get("kind") in ("still", "keyed-frame") and not pub:
            rules.add("FINAL_SUCCESS_REQUIRES_FILES")
        if msg.get("kind") == "preview" and (pub or exp):
            rules.add("PREVIEW_MUST_NOT_PUBLISH")
        if status == "partial" and (len(pub) == 0 or set(pub) == set(exp)):
            rules.add("PARTIAL_REQUIRES_PUBLISHED_PREFIX")

    err = msg.get("error")
    if status == "ok":
        if err is not None:
            rules.add("OK_REPLY_MUST_NOT_HAVE_ERROR")
    elif status in VALID_STATUSES:
        if err is None or not _validate_error_object(err):
            rules.add("NON_OK_REPLY_REQUIRES_ERROR")
        elif not _compatible_error(status, err, receipt=True):
            rules.add("STATUS_ERROR_MISMATCH")
        if status == "unsupported":
            mc = err.get("missingCapabilities") if isinstance(err, dict) else None
            if not (isinstance(mc, list) and len(mc) > 0):
                rules.add("UNSUPPORTED_REQUIRES_MISSING_CAPABILITIES")
            if pub_valid and len(pub) > 0:
                rules.add("ZERO_FINAL_FILES_VIOLATED")
        elif status in ("stale", "malformed", "failed") or (status == "cancelled" and msg.get("kind") != "keyed-frame"):
            if pub_valid and len(pub) > 0:
                rules.add("ZERO_FINAL_FILES_VIOLATED")

    return sorted(rc) if isinstance(rc, list) and all(isinstance(c, str) for c in rc) else []


def validate_document(doc: Any) -> dict[str, Any]:
    rules: set[str] = set()
    if not isinstance(doc, dict):
        return {"valid": False, "ruleCodes": ["NOT_OBJECT"], "expandedCapabilities": []}

    if doc.get("contractVersion") != CONTRACT_VERSION:
        rules.add("INVALID_CONTRACT_VERSION")
    mtype = doc.get("messageType")
    if mtype not in VALID_MESSAGE_TYPES:
        rules.add("INVALID_MESSAGE_TYPE")
        return {"valid": False, "ruleCodes": sorted(rules), "expandedCapabilities": []}

    expanded: list[str] = []
    if mtype == "render_request":
        expanded = _validate_request(doc, rules)
    elif mtype == "render_reply":
        expanded = _validate_reply(doc, rules)
    elif mtype == "job_receipt":
        expanded = _validate_receipt(doc, rules)

    root = {"render_request": "RenderRequestMessage", "render_reply": "RenderReplyMessage",
            "job_receipt": "JobReceiptMessage"}[mtype]
    if not rules and not _matches_field(doc, _shape_definitions()[root]):
        rules.add("INVALID_FIELD_SHAPE")

    return {
        "valid": len(rules) == 0,
        "ruleCodes": sorted(rules),
        "expandedCapabilities": expanded,
    }


def validate_file(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
        doc = json.loads(raw)
    except Exception:  # noqa: BLE001
        return {"valid": False, "ruleCodes": ["INVALID_JSON"], "expandedCapabilities": []}
    return validate_document(doc)


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate Forge3D Studio Renderer Contract v1.0.0 fixtures.")
    parser.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args()

    out: dict[str, Any] = {}
    for p in args.paths:
        if p.is_dir():
            for child in sorted(p.rglob("*.json")):
                out[child.as_posix()] = validate_file(child)
        else:
            out[p.as_posix()] = validate_file(p)
    print(json.dumps(out, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
