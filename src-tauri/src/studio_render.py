"""Forge3D Studio's embedded renderer.

A persistent offscreen renderer driven by the Studio shell over stdin/stdout.
No viewer window: this is what "Rendered" mode in the Studio viewport uses, and
what a still render will use.

Protocol (newline-delimited JSON):

  stdin  line 1   {"dem": "/path/dem.tif", "zScale": 1.0}
  stdin  line n   {"id": 1, "width": 960, "height": 600,
                   "camera": {"phiDeg": .., "thetaDeg": .., "radius": ..,
                              "target": [x, y, z], "fovDeg": .., "rollDeg": ..},
                   "sun": {"azimuthDeg": .., "elevationDeg": ..,
                           "intensity": .., "color": [r, g, b]},
                   "output": "/optional/path.png"}
  stdout          {"event": "ready", "dem": "...", "span": [w, h]}
                  {"id": 1, "ok": true, "width": 960, "height": 600,
                   "ms": 1234, "png": "<base64>"}

The renderer, session, and environment map are built once: shader compilation and
IBL prefiltering dominate start-up, and a viewport needs frames in sequence.
"""

from __future__ import annotations

import atexit
import base64
import contextlib
import io
import json
import math
import os
import shutil
import stat
import sys
import tempfile
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Mapping, Optional, Sequence, Tuple

# A directly launched service must have the same BLAS budget as an embedded
# one. Do not change the process environment when imported as a library.
if __name__ == "__main__":
    os.environ["OPENBLAS_NUM_THREADS"] = "1"

import numpy as np

# The graticule's coordinate labels: the engine's label plan takes the size,
# and a grid annotation reads smaller than a place name.
GRATICULE_LABEL_SIZE_PX = 12.0


def emit(payload: Dict[str, Any]) -> None:
    print(json.dumps(payload), flush=True)


def fail(message: str) -> None:
    emit({"event": "error", "message": message})


def srgb_to_linear(values: np.ndarray) -> np.ndarray:
    """Decode sRGB-encoded floats in [0, 1] to linear radiance."""
    v = np.clip(np.asarray(values, dtype=np.float32), 0.0, 1.0)
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4).astype(np.float32)


def linear_to_srgb(values: np.ndarray) -> np.ndarray:
    """Encode linear radiance in [0, 1] to sRGB for an 8-bit frame."""
    v = np.clip(np.asarray(values, dtype=np.float32), 0.0, 1.0)
    return np.where(v <= 0.0031308, v * 12.92, 1.055 * (v ** (1.0 / 2.4)) - 0.055).astype(np.float32)


def write_sky_hdr(path: Path, width: int = 128, height: int = 64) -> None:
    """A neutral studio sky: the same gradient the viewport previews.

    Equirectangular, `-Y` (row 0 = zenith). The repository ships no default HDR
    environment and the renderer requires one, so the service writes its own:
    predictable, licence-free, and identical every run. The viewport builds the
    same gradient in JavaScript, so Solid, Material and Rendered share one sky.
    The sky is stored as a linear Radiance RGBE image.
    """
    v = np.linspace(0.0, 1.0, height)[:, None]  # 0 = zenith, 1 = nadir
    zenith = np.array([0.25, 0.40, 0.75])
    horizon = np.array([0.85, 0.72, 0.55])
    ground = np.array([0.10, 0.09, 0.08])
    # Upper hemisphere: horizon at the equator, zenith at row 0.
    t = np.clip((0.5 - v) / 0.5, 0.0, 1.0)[..., None]
    sky = horizon[None, None, :] * (1.0 - t) + zenith[None, None, :] * t
    image = np.where(v[..., None] < 0.5, sky, np.broadcast_to(ground, sky.shape))
    image = np.broadcast_to(image.astype(np.float32) * 1.6, (height, width, 3)).copy()
    _, exponent = np.frexp(image.max(axis=-1))
    rgbe = np.empty((height, width, 4), dtype=np.uint8)
    rgbe[..., :3] = image * np.exp2(8 - exponent[..., None])
    rgbe[..., 3] = exponent + 128
    header = b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n" + f"-Y {height} +X {width}\n".encode()
    path.write_bytes(header + rgbe.tobytes())


def engine_height_domain(heights) -> tuple[float, float]:
    """The height domain for the heights the renderer is given.

    The renderer clamps and normalizes the heightmap against the domain
    (`get_height_geom_t`), so the domain has to describe the heights *as they
    are uploaded*. A country-scale DEM is scaled into the view budget, and
    handing the renderer the DEM's original range collapsed every height to the
    floor: Switzerland rendered as a flat plate. The range in the DEM's own
    metres stays available for the levels and the legend.
    """
    values = np.asarray(heights, dtype=np.float64)
    finite = values[np.isfinite(values)]
    if finite.size == 0:
        return (0.0, 1.0)
    low = float(finite.min())
    high = float(finite.max())
    if high <= low:
        high = low + 1.0
    return (low, high)


def _settings_mapping(obj):
    """`terrain_params` settings dataclass -> the mapping the recipe accepts.

    The recipe validates every key strictly against the target settings
    class, so a silent rename would fail loudly instead of producing a
    silently different frame. Values pass through, including native LUT
    handles (the AETHER sky's), and the recipe rebuilds the identical
    settings object.
    """
    fields = getattr(type(obj), "__dataclass_fields__", None)
    if fields is None:
        raise TypeError("%r is not a terrain_params settings object" % type(obj))
    return {name: getattr(obj, name) for name in fields}


def load_dem(path: str):
    """Read physical elevation and a metric footprint, with native CRS bounds for draping."""
    from studio_cog import read_cog_overview, read_dem_overview

    remote = path.lower().startswith(("http://", "https://", "file://"))
    grid, _, source = read_cog_overview(path, 1024) if remote else read_dem_overview(path)
    valid = np.isfinite(grid)
    if not valid.any():
        raise RuntimeError("the DEM contains no valid elevation samples")
    low, high = np.percentile(grid[valid], [0.01, 99.99])
    heights = np.where(valid, np.clip(np.nan_to_num(grid, nan=low), low, high), low)
    span_x, span_y = source["extentMeters"] or source["spanXz"]
    return (
        heights.astype(np.float32),
        span_x,
        span_y,
        (float(low), float(high)),
        tuple(source["bounds"]),
        source["crs"],
    )


class RolledFrame:
    """A roll about the optical axis, using MapScene's level orbit projection.

    Render the whole rotated sensor at the original focal length. Sampling
    this larger image avoids clipped corners and keeps the output lens fixed.
    """
    def __init__(self, width, height, degrees, fov):
        self.output = (width, height)
        angle = math.radians(degrees)
        c, s = math.cos(angle), math.sin(angle)
        w = math.ceil(abs(c) * width + abs(s) * height - 1e-9)
        h = math.ceil(abs(s) * width + abs(c) * height - 1e-9)
        self.size = (w, h)
        self.fov = math.degrees(2 * math.atan(math.tan(math.radians(fov) / 2) * h / height))
        self.inverse = (c, s, (w - c * width - s * height) / 2,
                        -s, c, (h + s * width - c * height) / 2)

    def sample(self, image, *, nearest=False):
        from PIL import Image

        return image.transform(self.output, Image.Transform.AFFINE, self.inverse,
                               Image.Resampling.NEAREST if nearest else Image.Resampling.BILINEAR)


_SCRATCH_OWNER_TAG = "forge3d-studio-render"
_SCRATCH_OWNER_MARKER = ".forge3d-studio-scratch-owner.json"
_SCRATCH_LEASE_FILE = "lease.lock"


def default_scratch_root() -> Path:
    """Owned root for transient render artifacts (B04)."""
    custom = os.environ.get("FORGE3D_STUDIO_SCRATCH_DIR", "").strip()
    if custom:
        return Path(custom)
    return Path(tempfile.gettempdir()) / "forge3d-studio-render-scratch"


def _is_reparse_or_symlink(path: Path) -> bool:
    """Return True for symlinks or Windows junctions/reparse points."""
    try:
        if path.is_symlink():
            return True
        st = os.lstat(path)
    except OSError:
        return False
    attrs = getattr(st, "st_file_attributes", 0)
    if attrs & 0x0400:  # FILE_ATTRIBUTE_REPARSE_POINT
        return True
    return stat.S_ISLNK(st.st_mode)


def _is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                return False
            try:
                exit_code = ctypes.c_ulong(0)
                ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code))
                return bool(ok) and int(exit_code.value) == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _remove_owned_tree_safely(root: Path) -> Optional[str]:
    """Delete an owned scratch directory tree without following symlinks/junctions.

    Returns an error string on failure (never silently hides cleanup failure)
    or None on complete removal. Retries briefly on Windows transient locks.
    """
    if not root.exists() and not root.is_symlink():
        return None
    if _is_reparse_or_symlink(root):
        return f"refused to remove redirected scratch path: {root}"

    def _delete_once(directory: Path) -> None:
        if _is_reparse_or_symlink(directory):
            raise OSError(f"refused redirected scratch directory: {directory}")
        marker = None
        for entry in list(directory.iterdir()):
            if _is_reparse_or_symlink(entry):
                raise OSError(f"refused redirected scratch entry: {entry}")
            if directory == root and entry.name == _SCRATCH_OWNER_MARKER:
                marker = entry
            elif entry.is_dir():
                _delete_once(entry)
            else:
                entry.unlink()
        # A sharing violation during deletion must leave a provably owned
        # directory for the next cleanup, even when the worker is killed.
        if marker is not None:
            ownership = marker.read_bytes()
            marker.unlink()
        try:
            directory.rmdir()
        except OSError:
            if marker is not None and directory.is_dir() and not _is_reparse_or_symlink(directory):
                try:
                    with marker.open("xb") as file:
                        file.write(ownership)
                except FileExistsError:
                    pass
            raise

    last_err: Optional[Exception] = None
    for attempt in range(5):
        try:
            _delete_once(root)
            return None
        except FileNotFoundError:
            return None
        except OSError as exc:
            last_err = exc
            if "refused redirected" in str(exc):
                break
            time.sleep(0.05 * (attempt + 1))
    return f"failed to clean scratch directory {root}: {last_err}"


def reclaim_abandoned_scratch_dirs(scratch_root: Optional[Path] = None) -> Dict[str, Any]:
    """Reclaim ONLY proven abandoned owned scratch session directories (B04).

    Checks ownership marker, rejects symlinks/junctions, checks active leases
    and live PIDs, preserves unrelated files, and records warnings on failure.
    """
    root = Path(scratch_root) if scratch_root is not None else default_scratch_root()
    report: Dict[str, Any] = {
        "reclaimed": [],
        "skippedActive": [],
        "skippedRedirected": [],
        "skippedUnowned": [],
        "warnings": [],
    }
    if not root.exists() and not root.is_symlink():
        return report
    if _is_reparse_or_symlink(root):
        msg = f"refused redirected scratch root: {root}"
        report["skippedRedirected"].append(str(root))
        report["warnings"].append(msg)
        warn(msg)
        return report
    try:
        entries = list(root.iterdir())
    except OSError as exc:
        msg = f"could not scan scratch root {root}: {exc}"
        report["warnings"].append(msg)
        warn(msg)
        return report

    current_pid = os.getpid()
    for entry in entries:
        if _is_reparse_or_symlink(entry):
            msg = f"refused redirected scratch entry: {entry}"
            report["skippedRedirected"].append(str(entry))
            report["warnings"].append(msg)
            warn(msg)
            continue
        if not entry.is_dir() or not entry.name.startswith("session-"):
            report["skippedUnowned"].append(str(entry))
            continue
        marker = entry / _SCRATCH_OWNER_MARKER
        if not marker.is_file() or _is_reparse_or_symlink(marker):
            report["skippedUnowned"].append(str(entry))
            continue
        try:
            meta = json.loads(marker.read_text(encoding="utf-8"))
        except Exception:
            report["skippedUnowned"].append(str(entry))
            continue
        if not isinstance(meta, dict) or meta.get("owner") != _SCRATCH_OWNER_TAG:
            report["skippedUnowned"].append(str(entry))
            continue
        pid = meta.get("pid")
        if not isinstance(pid, int) or pid <= 0:
            report["skippedUnowned"].append(str(entry))
            continue
        if pid == current_pid or _is_pid_alive(pid):
            report["skippedActive"].append(str(entry))
            continue
        # Verify lease file is not actively locked on Windows before reclaiming
        lease_path = entry / _SCRATCH_LEASE_FILE
        if lease_path.exists() and not _is_reparse_or_symlink(lease_path):
            try:
                with lease_path.open("r+b") as handle:
                    if os.name == "nt":
                        import msvcrt

                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                report["skippedActive"].append(str(entry))
                continue
        err = _remove_owned_tree_safely(entry)
        if err is None:
            report["reclaimed"].append(str(entry))
        else:
            report["warnings"].append(err)
            warn(err)
    return report


class StructuredRenderError(RuntimeError):
    """Typed render error carrying structured errorCode and optional meshReport (B03/D03)."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        mesh_report: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.mesh_report = mesh_report


ADAPTER_VERSION = "1.0.0"
EXPECTED_FRAME_RESULT_VERSION = "forge3d.mapscene.frame/1"
REQUIRED_NATIVE_CONTRACTS = ("mesh-gpu-camera/1", "sky-hdri/1", "ibl-intensity/1")


class _FrameBundle:
    """Validated per-render buffers and projection extracted from one MapScene pass (D03)."""

    def __init__(
        self,
        *,
        source: str,
        version: Optional[str],
        render_id: Optional[int],
        width: int,
        height: int,
        beauty_rgb: np.ndarray,
        planes: Dict[str, np.ndarray],
        plane_metadata: Dict[str, Dict[str, Any]],
        params: Any,
        projection: Any,
        aov_frame: Any,
        raw_frame: Any,
    ) -> None:
        self.source = source
        self.version = version
        self.render_id = render_id
        self.width = width
        self.height = height
        self.beauty_rgb = beauty_rgb
        self.planes = planes
        self.plane_metadata = plane_metadata
        self.params = params
        self.projection = projection
        self.aov_frame = aov_frame
        self.raw_frame = raw_frame


def _validate_aov_plane(channel: str, array: Any, height: int, width: int) -> tuple[np.ndarray, Dict[str, Any]]:
    """Strictly validate an in-memory AOV plane against the current beauty dimensions (D03)."""
    arr = np.asarray(array)
    if channel == "depth":
        if arr.ndim == 3 and arr.shape[2] >= 1:
            arr = arr[..., 0]
        if arr.ndim != 2 or tuple(arr.shape) != (height, width):
            raise StructuredRenderError(
                "aov_dimension_mismatch",
                f"aov_dimension_mismatch: depth plane shape {tuple(arr.shape)} != expected {(height, width)}",
            )
        floats = np.ascontiguousarray(arr, dtype=np.float32)
        if not bool(np.isfinite(floats).all()):
            raise StructuredRenderError(
                "corrupt_aov_plane",
                "corrupt_aov_plane: depth plane contains non-finite samples (NaN/Inf)",
            )
        if bool((floats < 0.0).any()):
            raise StructuredRenderError(
                "corrupt_aov_plane",
                f"corrupt_aov_plane: depth plane contains negative values (min={float(floats.min()):.4f})",
            )
        fg_mask = floats > 0.0
        fg_count = int(fg_mask.sum())
        bg_count = int(floats.size - fg_count)
        meta = {
            "shape": [int(height), int(width)],
            "dtype": "float32",
            "finite": True,
            "min": float(floats.min()) if floats.size else 0.0,
            "max": float(floats.max()) if floats.size else 0.0,
            "foregroundPixels": fg_count,
            "backgroundPixels": bg_count,
        }
        return floats, meta

    if arr.ndim == 3 and arr.shape[2] == 4:
        arr = arr[..., :3]
    if arr.ndim != 3 or tuple(arr.shape) != (height, width, 3):
        raise StructuredRenderError(
            "aov_dimension_mismatch",
            f"aov_dimension_mismatch: {channel} plane shape {tuple(arr.shape)} != expected {(height, width, 3)}",
        )
    floats = np.ascontiguousarray(arr, dtype=np.float32)
    if not bool(np.isfinite(floats).all()):
        raise StructuredRenderError(
            "corrupt_aov_plane",
            f"corrupt_aov_plane: {channel} plane contains non-finite samples (NaN/Inf)",
        )
    if channel == "normal":
        norms = np.linalg.norm(floats, axis=-1)
        if bool((norms > 2.5).any()):
            raise StructuredRenderError(
                "corrupt_aov_plane",
                f"corrupt_aov_plane: normal plane has non-unit corrupt magnitude (max norm={float(norms.max()):.3f})",
            )
    meta = {
        "shape": [int(height), int(width), 3],
        "dtype": "float32",
        "finite": True,
        "min": float(floats.min()) if floats.size else 0.0,
        "max": float(floats.max()) if floats.size else 0.0,
    }
    return floats, meta


def _write_output_set(images: Mapping[Path, bytes]) -> list[str]:
    """Reserve every name in the shell's private stage before writing pixels."""
    owned: dict[Path, os.stat_result] = {}
    try:
        with contextlib.ExitStack() as stack:
            files = {}
            for path in images:
                file = stack.enter_context(path.open("xb"))
                owned[path] = os.fstat(file.fileno())
                files[path] = file
            for path, data in images.items():
                if files[path].write(data) != len(data):
                    raise OSError(f"Incomplete write to {path}")
        return [str(path) for path in images]
    except BaseException:
        for path, identity in owned.items():
            try:
                if os.path.samestat(path.lstat(), identity):
                    path.unlink()
            except FileNotFoundError:
                pass
            except OSError as error:
                warn(f"Cannot clean staged file {path}: {error}")
        raise


def _encode_aov_plane_png(channel: str, plane: np.ndarray, *, rolled: Optional[RolledFrame] = None) -> bytes:
    """Encode a validated float32 AOV plane to RGB PNG matching Forge3D conventions (D03)."""
    from PIL import Image

    if channel == "albedo":
        rgb = np.clip(np.rint(np.clip(plane, 0.0, 1.0) * 255.0), 0, 255).astype(np.uint8)
        img = Image.fromarray(rgb, mode="RGB")
        if rolled is not None:
            img = rolled.sample(img, nearest=False)
    elif channel == "normal":
        mapped = np.clip(plane * 0.5 + 0.5, 0.0, 1.0)
        rgb = np.clip(np.rint(mapped * 255.0), 0, 255).astype(np.uint8)
        img = Image.fromarray(rgb, mode="RGB")
        if rolled is not None:
            img = rolled.sample(img, nearest=True)
    elif channel == "depth":
        d = np.clip(plane, 0.0, 1.0)
        gray = np.clip(np.rint(d * 255.0), 0, 255).astype(np.uint8)
        rgb = np.stack((gray, gray, gray), axis=-1)
        img = Image.fromarray(rgb, mode="RGB")
        if rolled is not None:
            img = rolled.sample(img, nearest=True)
    else:
        raise ValueError(f"unsupported AOV channel {channel!r}")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _run_oidn_c_api(
    beauty_linear: np.ndarray,
    albedo: Optional[np.ndarray],
    normal: Optional[np.ndarray],
) -> np.ndarray:
    """Invoke the `oidn` 0.2.x flat C-API when `forge3d.denoise_oidn` expects pyoidn OO API."""
    import oidn as backend

    new_device = getattr(backend, "NewDevice", None)
    new_filter = getattr(backend, "NewFilter", None)
    set_image = getattr(backend, "SetSharedFilterImage", None)
    commit_device = getattr(backend, "CommitDevice", None)
    commit_filter = getattr(backend, "CommitFilter", None)
    execute = getattr(backend, "ExecuteFilter", None)
    release_filter = getattr(backend, "ReleaseFilter", None)
    release_device = getattr(backend, "ReleaseDevice", None)
    format_float3 = getattr(backend, "FORMAT_FLOAT3", None)
    if not (
        all(callable(fn) for fn in (new_device, new_filter, set_image, commit_device, commit_filter, execute))
        and format_float3 is not None
    ):
        raise RuntimeError("oidn C-API symbols unavailable")
    device_type = int(
        getattr(backend, "DEVICE_TYPE_DEFAULT", getattr(backend, "DEVICE_TYPE_CPU", 0))
    )
    device = new_device(device_type)
    try:
        commit_device(device)
        flt = new_filter(device, "RT")
        try:
            height, width = beauty_linear.shape[:2]
            color_in = np.ascontiguousarray(beauty_linear, dtype=np.float32)
            set_image(flt, "color", color_in, format_float3, width, height)
            if albedo is not None:
                set_image(flt, "albedo", np.ascontiguousarray(albedo, dtype=np.float32), format_float3, width, height)
            if normal is not None:
                set_image(flt, "normal", np.ascontiguousarray(normal, dtype=np.float32), format_float3, width, height)
            output = np.empty_like(color_in, dtype=np.float32)
            set_image(flt, "output", output, format_float3, width, height)
            commit_filter(flt)
            execute(flt)
            return output
        finally:
            if callable(release_filter):
                release_filter(flt)
    finally:
        if callable(release_device):
            release_device(device)


class StudioEngineAdapter:
    """Single versioned adapter bridging Studio to pinned control, C07 candidate, and limited 1.53 (D01).

    Selected strictly from verified capabilities and contracts. Never invokes
    private engine symbols on an unrecognized build.
    """

    version = ADAPTER_VERSION

    def __init__(self, f3d: Any) -> None:
        import importlib
        import inspect

        self.f3d = f3d
        self.package_version = str(getattr(f3d, "__version__", "") or "unknown")
        native = getattr(f3d, "_forge3d", None)
        raw_contracts = getattr(native, "__contracts__", None) if native is not None else None
        self.native_contracts: Tuple[str, ...] = (
            tuple(str(c) for c in raw_contracts) if raw_contracts is not None else ()
        )
        is_live_pkg = f3d is sys.modules.get("forge3d")

        def _submod(attr: str) -> Any:
            existing = getattr(f3d, attr, None)
            if existing is not None:
                return existing
            if is_live_pkg:
                return importlib.import_module(f"forge3d.{attr}")
            return None

        self.has_mapscene_frame = False
        self.frame_result_version: Optional[str] = None
        try:
            msf = _submod("map_scene_frame")
            ver = getattr(msf, "FRAME_RESULT_VERSION", None) if msf is not None else None
            if ver == EXPECTED_FRAME_RESULT_VERSION and hasattr(
                getattr(f3d, "MapScene", None), "release_frame"
            ):
                self.has_mapscene_frame = True
                self.frame_result_version = str(ver)
        except Exception:
            self.has_mapscene_frame = False

        self.has_mesh_camera = False
        try:
            fgeom = _submod("geometry")
            fn = getattr(fgeom, "instance_mesh_gpu_render", None) if fgeom is not None else None
            if callable(fn) and "camera" in inspect.signature(fn).parameters:
                self.has_mesh_camera = True
        except Exception:
            self.has_mesh_camera = False

        self.has_hdri_sky = False
        try:
            tp = _submod("terrain_params")
            sky_cls = getattr(tp, "SkySettings", None) if tp is not None else None
            if sky_cls is not None:
                s = sky_cls(enabled=True, model="hdri", aerial_perspective=False, turbidity=2.0, sky_exposure=0.5)
                self.has_hdri_sky = getattr(s, "model", None) == "hdri"
        except Exception:
            self.has_hdri_sky = False

        self.has_ibl_intensity = False
        try:
            ms = _submod("map_scene")
            res_cls = getattr(ms, "_TerrainRenderResources", None) if ms is not None else None
            if res_cls is not None and callable(getattr(res_cls, "env_maps", None)):
                self.has_ibl_intensity = "intensity" in inspect.signature(res_cls.env_maps).parameters
        except Exception:
            self.has_ibl_intensity = False

        self.has_write_hdr = False
        try:
            fio = _submod("io")
            self.has_write_hdr = callable(getattr(fio, "write_hdr", None)) if fio is not None else False
        except Exception:
            self.has_write_hdr = False

        all_native_contracts = all(c in self.native_contracts for c in REQUIRED_NATIVE_CONTRACTS)
        if (
            self.has_mapscene_frame
            and all_native_contracts
            and self.has_mesh_camera
            and self.has_hdri_sky
            and self.has_ibl_intensity
        ):
            self.profile = "forge3d.adapter.v1/candidate-mapscene-frame"
        elif (
            not self.native_contracts
            and not self.has_mapscene_frame
            and self.has_mesh_camera
            and self.has_hdri_sky
            and self.has_ibl_intensity
            and self.has_write_hdr
        ):
            self.profile = "forge3d.adapter.v1/pinned-control"
        elif (
            not self.native_contracts
            and not self.has_mapscene_frame
            and self.package_version.startswith("1.53")
        ):
            self.profile = "forge3d.adapter.v1/public-1.53-limited"
        else:
            self.profile = "forge3d.adapter.v1/unrecognized"

    @property
    def is_supported_full(self) -> bool:
        return self.profile in (
            "forge3d.adapter.v1/candidate-mapscene-frame",
            "forge3d.adapter.v1/pinned-control",
        )

    @property
    def is_recognized(self) -> bool:
        return self.profile != "forge3d.adapter.v1/unrecognized"

    def identity_summary(self) -> Dict[str, Any]:
        return {
            "adapterProfile": self.profile,
            "adapterVersion": self.version,
            "packageVersion": self.package_version,
            "nativeContracts": list(self.native_contracts),
            "frameResultVersion": self.frame_result_version,
        }

    def render_scene(self, scene: Any, *, taa: bool) -> None:
        """Render a MapScene with TAA warmup only on recognized engine profiles (D01)."""
        if taa and self.is_recognized:
            from forge3d.map_scene import _shared_terrain_render_context

            with _shared_terrain_render_context():
                for _ in range(3):
                    scene.render()
        else:
            scene.render()

    def extract_frame_bundle(
        self,
        scene: Any,
        fallback_rgb: np.ndarray,
        *,
        expected_width: int,
        expected_height: int,
        requested_planes: Sequence[str],
        need_projection: bool,
        plate_requested: bool,
        denoise_requested: bool,
    ) -> _FrameBundle:
        """Read beauty, requested AOV planes, and terrain projection from the exact render pass (D03).

        Never invokes private symbol fallbacks (`_build_mapscene_terrain_params`) on
        file-only or unrecognized builds. Raises exact `StructuredRenderError` codes
        on missing planes, mismatched dimensions, corrupt samples, or missing projection.
        """
        wanted = tuple(dict.fromkeys(requested_planes))
        last_frame = getattr(scene, "last_frame", None)
        aov_frame = getattr(scene, "last_aov_frame", None)

        if last_frame is not None and getattr(last_frame, "version", None) == EXPECTED_FRAME_RESULT_VERSION:
            if bool(getattr(last_frame, "released", False)):
                raise StructuredRenderError(
                    "malformed_reply",
                    "malformed_reply: MapSceneFrame was already released before consumption",
                )
            beauty_raw = np.asarray(last_frame.beauty)
            if (
                beauty_raw.ndim != 3
                or beauty_raw.shape[:2] != (expected_height, expected_width)
                or beauty_raw.shape[2] < 3
            ):
                raise StructuredRenderError(
                    "aov_dimension_mismatch",
                    f"aov_dimension_mismatch: MapSceneFrame beauty shape {tuple(beauty_raw.shape)} != {(expected_height, expected_width, 4)}",
                )
            beauty_rgb = np.ascontiguousarray(beauty_raw[..., :3], dtype=np.uint8)

            projection = None
            params = None
            if need_projection:
                try:
                    projection = last_frame.projection
                except Exception as exc:
                    raise StructuredRenderError(
                        "projection_unavailable",
                        f"projection_unavailable: MapSceneFrame carries no terrain projection ({exc})",
                    ) from exc
                if projection is None or getattr(projection, "size", None) != (expected_width, expected_height):
                    raise StructuredRenderError(
                        "projection_unavailable",
                        f"projection_unavailable: MapSceneFrame projection size {getattr(projection, 'size', None)!r} != {(expected_width, expected_height)}",
                    )
                params = getattr(projection, "params", None)
                if params is None or not callable(getattr(params, "project_terrain_points", None)) or not hasattr(params, "clip"):
                    raise StructuredRenderError(
                        "projection_unavailable",
                        "projection_unavailable: TerrainFrameProjection is missing native TerrainRenderParams",
                    )

            planes: Dict[str, np.ndarray] = {}
            plane_metadata: Dict[str, Dict[str, Any]] = {}
            for ch in wanted:
                if not last_frame.has_plane(ch):
                    code = (
                        "plate_depth_unavailable"
                        if ch == "depth" and plate_requested
                        else ("denoise_unavailable" if denoise_requested else "aov_unavailable")
                    )
                    raise StructuredRenderError(
                        code,
                        f"{code}: MapSceneFrame is missing requested plane {ch!r}",
                    )
                validated, meta = _validate_aov_plane(ch, last_frame.plane(ch), expected_height, expected_width)
                planes[ch] = validated
                plane_metadata[ch] = meta

            return _FrameBundle(
                source="mapscene_frame",
                version=str(getattr(last_frame, "version", EXPECTED_FRAME_RESULT_VERSION)),
                render_id=getattr(last_frame, "render_id", None),
                width=expected_width,
                height=expected_height,
                beauty_rgb=beauty_rgb,
                planes=planes,
                plane_metadata=plane_metadata,
                params=params,
                projection=projection,
                aov_frame=aov_frame,
                raw_frame=last_frame,
            )

        # Pinned control (`last_aov_frame` / `last_terrain_params`) or file-only engine.
        beauty_rgb = np.ascontiguousarray(fallback_rgb[:, :, :3], dtype=np.uint8)
        if beauty_rgb.shape[:2] != (expected_height, expected_width):
            raise StructuredRenderError(
                "aov_dimension_mismatch",
                f"aov_dimension_mismatch: rendered beauty shape {tuple(beauty_rgb.shape)} != {(expected_height, expected_width, 3)}",
            )

        params = getattr(scene, "last_terrain_params", None)
        if need_projection:
            if params is None or not callable(getattr(params, "project_terrain_points", None)) or not hasattr(params, "clip"):
                raise StructuredRenderError(
                    "projection_unavailable",
                    "projection_unavailable: selected Forge3D MapScene does not expose per-render terrain projection (file-only engine; hidden fallback refused)",
                )

        planes = {}
        plane_metadata = {}
        if wanted:
            if aov_frame is None:
                code = (
                    "plate_depth_unavailable"
                    if plate_requested and "depth" in wanted
                    else ("denoise_unavailable" if denoise_requested else "aov_unavailable")
                )
                raise StructuredRenderError(
                    code,
                    f"{code}: selected Forge3D MapScene does not expose in-memory frame buffers for {list(wanted)}",
                )
            for ch in wanted:
                has_flag = bool(getattr(aov_frame, "has_" + ch, False))
                getter = getattr(aov_frame, ch, None)
                if not has_flag or not callable(getter):
                    code = (
                        "plate_depth_unavailable"
                        if ch == "depth" and plate_requested
                        else ("denoise_unavailable" if denoise_requested else "aov_unavailable")
                    )
                    raise StructuredRenderError(
                        code,
                        f"{code}: MapScene.last_aov_frame does not provide requested plane {ch!r}",
                    )
                validated, meta = _validate_aov_plane(ch, getter(), expected_height, expected_width)
                planes[ch] = validated
                plane_metadata[ch] = meta

        return _FrameBundle(
            source="last_aov_frame" if aov_frame is not None else "file_only",
            version=None,
            render_id=None,
            width=expected_width,
            height=expected_height,
            beauty_rgb=beauty_rgb,
            planes=planes,
            plane_metadata=plane_metadata,
            params=params,
            projection=None,
            aov_frame=aov_frame,
            raw_frame=None,
        )

    def release_scene_frame(self, scene: Any) -> None:
        release = getattr(scene, "release_frame", None)
        if callable(release):
            try:
                release()
            except Exception:
                pass

    def denoise_linear_beauty(
        self,
        beauty_linear: np.ndarray,
        albedo: Optional[np.ndarray],
        normal: Optional[np.ndarray],
        *,
        quality: str = "high",
    ) -> tuple[np.ndarray, Dict[str, Any]]:
        """Run OIDN on linearized beauty with validated current-frame albedo & normal (D03)."""
        if albedo is None or normal is None:
            raise StructuredRenderError(
                "denoise_unavailable",
                "denoise_unavailable: OIDN requires current-frame albedo and normal planes",
            )
        height, width = beauty_linear.shape[:2]
        albedo_val, _ = _validate_aov_plane("albedo", albedo, height, width)
        normal_val, _ = _validate_aov_plane("normal", normal, height, width)
        beauty_in = np.ascontiguousarray(beauty_linear, dtype=np.float32)
        if not bool(np.isfinite(beauty_in).all()):
            raise StructuredRenderError(
                "corrupt_aov_plane",
                "corrupt_aov_plane: linearized beauty input to OIDN contains non-finite samples",
            )
        try:
            from forge3d.denoise_oidn import oidn_available, oidn_denoise
        except Exception as exc:
            raise StructuredRenderError(
                "denoise_unavailable",
                f"denoise_unavailable: forge3d.denoise_oidn import failed: {exc}",
            ) from exc
        if not bool(oidn_available()):
            raise StructuredRenderError(
                "denoise_unavailable",
                "denoise_unavailable: OIDN runtime is not installed or oidn_available() returned False",
            )
        backend_used = "forge3d.denoise_oidn"
        try:
            denoised = np.asarray(
                oidn_denoise(beauty_in, albedo_val, normal_val, hdr=False, quality=quality),
                dtype=np.float32,
            )
        except RuntimeError as exc:
            if "does not expose a filter constructor" in str(exc):
                try:
                    denoised = np.asarray(
                        _run_oidn_c_api(beauty_in, albedo_val, normal_val),
                        dtype=np.float32,
                    )
                    backend_used = "oidn.c_api"
                except Exception as c_exc:
                    raise StructuredRenderError(
                        "denoise_unavailable",
                        f"denoise_unavailable: OIDN runtime failed: {c_exc}",
                    ) from c_exc
            else:
                raise StructuredRenderError(
                    "denoise_unavailable",
                    f"denoise_unavailable: OIDN runtime failed: {exc}",
                ) from exc
        except Exception as exc:
            raise StructuredRenderError(
                "denoise_unavailable",
                f"denoise_unavailable: OIDN runtime failed: {exc}",
            ) from exc
        if denoised.shape != beauty_in.shape or not bool(np.isfinite(denoised).all()):
            raise StructuredRenderError(
                "denoise_unavailable",
                f"denoise_unavailable: OIDN produced invalid output shape {tuple(denoised.shape)}",
            )
        trace = {
            "applied": True,
            "backend": backend_used,
            "inputColorSpace": "linear_srgb_eotf",
            "shape": [int(height), int(width), 3],
            "albedoShape": list(albedo_val.shape),
            "normalShape": list(normal_val.shape),
        }
        return denoised, trace

    def composite_labels(self, rgb: np.ndarray, layer: Any, plan: Any, recipe: Any) -> np.ndarray:
        """Composite labels without invoking private symbols on an unrecognized build (D01)."""
        plans = {layer.layer_id: plan}
        if hasattr(self.f3d, "composite_label_layers"):
            out, _rendered = self.f3d.composite_label_layers(rgb, [layer], plans)
            return out
        if not self.is_supported_full:
            raise StructuredRenderError(
                "capability_unsupported",
                f"capability_unsupported: label composition is unavailable on adapter {self.profile}",
            )
        from dataclasses import replace
        from forge3d.map_scene import _composite_native_label_layers

        if rgb.shape[2] == 3:
            alpha = np.full((*rgb.shape[:2], 1), 255, dtype=np.uint8)
            rgb = np.concatenate((rgb, alpha), axis=2)
        out, _rendered = _composite_native_label_layers(rgb, replace(recipe, layers=(layer,)), plans)
        return out


class _OwnedScratchSession:
    """Process-owned scratch session with exclusive lease and per-request subdirs."""

    def __init__(self, scratch_root: Optional[Path] = None) -> None:
        self.root = Path(scratch_root) if scratch_root is not None else default_scratch_root()
        if self.root.exists() and _is_reparse_or_symlink(self.root):
            raise RuntimeError(f"scratch root {self.root} is a redirected path (symlink/junction)")
        self.root.mkdir(parents=True, exist_ok=True)
        reclaim_abandoned_scratch_dirs(self.root)
        self.session_id = uuid.uuid4().hex[:12]
        self.dir = self.root / f"session-{os.getpid()}-{self.session_id}"
        self.dir.mkdir(parents=False, exist_ok=False)
        marker = self.dir / _SCRATCH_OWNER_MARKER
        marker.write_text(
            json.dumps(
                {
                    "owner": _SCRATCH_OWNER_TAG,
                    "pid": os.getpid(),
                    "sessionId": self.session_id,
                    "createdAtUtc": datetime.now(timezone.utc).isoformat(),
                }
            ),
            encoding="utf-8",
        )
        self._lease_path = self.dir / _SCRATCH_LEASE_FILE
        self._lease_handle = self._lease_path.open("w+b")
        self._lease_handle.write(b"1")
        self._lease_handle.flush()
        if os.name == "nt":
            try:
                import msvcrt

                self._lease_handle.seek(0)
                msvcrt.locking(self._lease_handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                pass
        self._req_counter = 0
        self._closed = False

    @contextlib.contextmanager
    def request_dir(self):
        self._req_counter += 1
        req_dir = self.dir / f"req-{self._req_counter}-{uuid.uuid4().hex}"
        req_dir.mkdir(parents=False, exist_ok=False)
        try:
            yield req_dir
        finally:
            err = _remove_owned_tree_safely(req_dir)
            if err is not None:
                warn(err)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._lease_handle is not None:
            try:
                if os.name == "nt":
                    import msvcrt

                    self._lease_handle.seek(0)
                    msvcrt.locking(self._lease_handle.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            try:
                self._lease_handle.close()
            except OSError:
                pass
            self._lease_handle = None
        err = _remove_owned_tree_safely(self.dir)
        if err is not None:
            warn(err)


class StudioRenderer:
    def __init__(self, dem_path: str, z_scale: float = 1.0, *, low_ram: bool = False) -> None:
        import forge3d as f3d

        self.f3d = f3d
        self.adapter = StudioEngineAdapter(f3d)
        (
            self.heights,
            self.span_x,
            self.span_y,
            self.range,
            self.dem_bounds,
            self.dem_crs,
        ) = load_dem(dem_path)
        self.dem_path = dem_path
        # The renderer rejects view coordinates beyond +/-65,536 units, so a
        # country-scale DEM is scaled into that budget (proportions preserved).
        # radius is 1.5 x span by default and the view limit is 65,536, so the
        # scaled world must stay well below that (30,000 leaves headroom).
        self.scale = min(1.0, 30_000.0 / max(self.span_x, self.span_y))
        self.z_scale = z_scale
        # The viewport multiplies elevation by the project's zScale for the
        # whole mesh; do the same here so the still shows the same terrain.
        self.heights = self.heights * self.scale * float(z_scale)
        # The engine's height domain has to describe the heights it is given:
        # the renderer clamps and normalizes them against the domain, so a
        # country-scale DEM (whose heights are scaled into the view budget)
        # rendered with the *unscaled* range collapsed to the floor and came
        # out as a flat plate. The raw range stays for the levels and the
        # legend, which are in the DEM's metres.
        self.scaled_range = engine_height_domain(self.heights)

        self._scratch_session = _OwnedScratchSession()
        atexit.register(self.close)
        env_path = self._scratch_session.dir / "studio-sky.hdr"
        write_sky_hdr(env_path)
        self.sky_path = env_path
        # The built-in sky is the fallback; a project HDRI replaces it.
        # The AETHER LUT is a shipped table: resolving it per frame costs a few
        # ms, and its parameters are fixed by the gate in `sky_settings`.
        self._aether_lut: Any = None
        # A land-cover raster is read whole (overviews or not, a 10 m national
        # raster costs ~9 s to decode), so the RGBA is cached by file identity.
        # Only the strength (the layer's opacity) is applied per request.
        self._overlay_rgba_cache: Dict[tuple, tuple] = {}
        self._overlay_rgba_limit = 1 if low_ram else 4
        self._overlay_byte_limit = (32 if low_ram else 256) * 1024**2

        self.size: Optional[tuple[int, int]] = None

    def _engine_adapter(self) -> StudioEngineAdapter:
        adapter = getattr(self, "adapter", None)
        if adapter is None:
            adapter = StudioEngineAdapter(self.f3d)
            self.adapter = adapter
        return adapter

    def close(self) -> None:
        session = getattr(self, "_scratch_session", None)
        if session is not None:
            session.close()

    def sun_visibility_settings(self, quality: Dict[str, Any]):
        """The engine's heightfield sun-visibility pass, or None when off.

        A ray march toward the sun per pixel: a ridge shadows the ground
        behind it, which the shadow map cannot resolve because it samples a
        different projection. Hard shadows with one ray — the engine's soft
        mode jittered 8 samples and moved 490 of 256,000 channel samples on
        the frame measured here, so penumbra and jitter are not worth a dial.
        """
        block = quality.get("sunVisibility") or {}
        if not bool(block.get("enabled", False)):
            return None
        from forge3d.terrain_params import SunVisibilitySettings

        return SunVisibilitySettings(
            enabled=True,
            mode="hard",
            samples=1,
            steps=int(block.get("steps", 32)),
            max_distance=float(block.get("distance", 2000.0)),
            softness=0.0,
            # Grain-scale self-shadowing; the engine default is 0.01.
            bias=0.005,
            # Full resolution: the engine's 0.5 default upsamples the pass and
            # moved 231 samples against 1.0 on the test frame.
            resolution_scale=1.0,
        )

    def fog_settings(self, quality: Dict[str, Any]):
        """The engine's height-based fog, or None when the project has none.

        The engine's `height_falloff` is per metre, so on a 450 m mountain a
        per-metre falloff leaves no haze above the valley floor. The Studio
        asks for a *reach*: the fraction of the terrain's height the fog
        climbs, and converts it here.
        """
        fog = quality.get("fog") or {}
        if not bool(fog.get("enabled", False)):
            return None
        from forge3d.terrain_params import FogSettings

        low, high = self.range
        span = max(1.0, (high - low) * self.scale)
        reach = float(fog.get("reach", 0.5) or 0.5)
        # Height-based exponential fog, applied after the PBR pass and before
        # the tonemap. The base height is left to the engine: it computes it
        # from the terrain bounds.
        inscatter = fog.get("inscatter") or (1.0, 1.0, 1.0)
        return FogSettings(
            density=float(fog.get("density", 0.05)),
            height_falloff=1.0 / max(reach * span, 1e-6),
            # The colour the haze scatters into the view. White is neutral; it
            # is what makes the fog read as air rather than as a white veil.
            inscatter=tuple(float(c) for c in inscatter),
        )

    def water(self, request: Dict[str, Any]):
        """The engine's water mask and settings for the project's water settings.

        The terrain path has no water-level knob: it shades water where a mask
        says so. The mask is derived from the DEM by the engine's own
        `forge3d.gis.derive_water_mask` — low ground below the level, and only
        where it is flat enough to hold water.

        The project's level is in the DEM's own metres and the heights here are
        scaled into the renderer's view budget, so both the level and the slope
        threshold are scaled with them: the control then means the same thing
        on a 4 km amphitheatre and on a 350 km country.
        """
        water = (request.get("quality") or {}).get("water") or {}
        if not bool(water.get("enabled", False)):
            return None, None
        try:
            from forge3d.gis import derive_water_mask
            from forge3d.terrain_params import WaterOpticsSettings, WaterSettings
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"event": "warning", "message": "water skipped: %s" % (exc,)}), flush=True)
            return None, None
        level = float(water.get("level", 0.0) or 0.0)
        slope = float(water.get("slopeThreshold", 0.02) or 0.0)
        roughness = float(water.get("roughness", WATER_ROUGHNESS) or WATER_ROUGHNESS)
        # 0 means auto: the engine's own default, the lowest 15%. A level
        # *below* the terrain means the same thing — there is no water down
        # there, and a silent empty frame reads as a broken control. Fall back
        # to auto rather than render nothing.
        below = self.scaled_range[0]
        scaled_level = None if level <= below else level * self.scale
        try:
            mask = derive_water_mask(
                self.heights,
                level=scaled_level,
                slope_threshold=slope * self.scale,
            )
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"event": "warning", "message": "water skipped: %s" % (exc,)}), flush=True)
            return None, None
        mask = np.asarray(mask, dtype=np.float32) > 0.5
        keep = _keep_water_blobs(mask, MIN_WATER_BLOB)
        # The water surface: a plane at the water line over the water cells and
        # the terrain everywhere else. Its normals are that grid's own gradient,
        # so the sun's highlight is a smooth band. Inheriting the DEM's normals
        # instead (the non-physical path) breaks the highlight into a field of
        # per-cell glints — measured: 302 sparkle pixels in a 1180x330 frame,
        # 2 with this surface.
        if scaled_level is None:
            finite = np.isfinite(self.heights)
            water_line = float(np.nanquantile(self.heights[finite], 0.15)) if finite.any() else 0.0
        else:
            water_line = float(scaled_level)
        surface_height = np.where(keep, np.float32(water_line), self.heights).astype(np.float32)
        gradient_y, gradient_x = np.gradient(surface_height)
        surface_normals = np.stack(
            (-gradient_x, -gradient_y, np.ones_like(gradient_x)), axis=-1
        ).astype(np.float32)
        surface_normals /= np.linalg.norm(surface_normals, axis=-1, keepdims=True)
        settings = WaterSettings(
            enabled=True,
            auto_mask=True,
            level=scaled_level,
            slope_threshold=slope * self.scale,
            # The physical water path gives the water its own smooth surface and a
            # roughness. Without it the water inherits the DEM's noisy normals
            # and the sun's specular breaks into a field of per-cell glints —
            # measured: 302 sparkle pixels in a 1180x330 frame, 2 with it.
            optics=WaterOpticsSettings(
                mode="physical",
                roughness=roughness,
                surface_height=surface_height,
                surface_normals=surface_normals,
            ),
        )
        return np.ascontiguousarray(keep.astype(np.float32)), settings

    #: Long side of the overlay texture, in texels. The engine samples it at
    #: the terrain's UV, so this — not the frame size — sets how much land-cover
    #: detail a close-up keeps. Decimating to the frame turned a 10 m land-cover
    #: map into 390 m blocks on a 900 px frame; 4096 is the engine's own overlay
    #: ceiling and keeps the class pattern crisp at a full-country view.
    OVERLAY_TEXTURE_LONG_SIDE = 4096

    def overlay_texture_size(self, height: int, width: int):
        """The texture size a source raster is read at: its own, capped by the
        long-side ceiling. Aspect is preserved."""
        scale = min(1.0, float(self.OVERLAY_TEXTURE_LONG_SIDE) / max(height, width, 1))
        return max(1, int(round(height * scale))), max(1, int(round(width * scale)))

    def overlay_classes(self, overlay: Dict[str, Any]):
        """The class IDs a cached class raster holds (empty for an RGB one)."""
        entry = self._overlay_rgba_cache.get(self.overlay_key(overlay))
        if entry is not None:
            return list(entry[1])
        # A large drape can exceed the cache budget. Its tiny legend still
        # belongs to the frame being composed, even after pixel eviction.
        key, classes = getattr(self, "_last_overlay_classes", (None, ()))
        return list(classes) if key == self.overlay_key(overlay) else []

    def overlay_key(self, overlay: Dict[str, Any]):
        """What the cached RGBA depends on: the file's identity and the class
        post-processing. The opacity is *not* in the key — it is applied when
        the overlay layer is built, so moving the slider reuses the pixels."""
        path = str(overlay["path"])
        try:
            stat = Path(path).stat()
            identity = (stat.st_mtime_ns, stat.st_size)
        except OSError:
            identity = (0, 0)
        return (path, *identity, bool(overlay.get("despeckle", False)))

    def drape_spec(self, overlay: Dict[str, Any]):
        """The imagery drape for the recipe.

        The texture's resolution follows the *source*, not the frame: the
        engine samples it per pixel, so a decimated-to-frame atlas loses the
        land cover's own detail the moment the camera moves in. The decoded
        RGBA is cached by file identity (a national 10 m raster costs ~9 s to
        read), and only the layer — and its opacity — is rebuilt per request.
        Deliberately no reprojection: the overlay is stretched across the
        terrain footprint, which is what the gallery examples do.
        (Reprojecting into a 0..N destination grid put a georeferenced raster at
        coordinates far from its own extent and produced a flat grey layer.)
        """
        key = self.overlay_key(overlay)
        entry = self._overlay_rgba_cache.get(key)
        if entry is None:
            entry = self.read_overlay_rgba(overlay)
            self._overlay_rgba_cache[key] = entry
            while self._overlay_rgba_cache and (
                len(self._overlay_rgba_cache) > self._overlay_rgba_limit
                or sum(value[0].nbytes for value in self._overlay_rgba_cache.values()) > self._overlay_byte_limit
            ):
                self._overlay_rgba_cache.pop(next(iter(self._overlay_rgba_cache)))
        self._last_overlay_classes = (key, tuple(entry[1]))
        rgba = entry[0]
        return {
            "rgba": np.ascontiguousarray(rgba),
            "strength": float(overlay.get("opacity", 0.82)),
        }

    def read_overlay_rgba(self, overlay: Dict[str, Any]):
        """Decode a raster into the RGBA the drape texture uploads.

        Returns the pixels and the class IDs the raster holds (empty for an RGB
        raster): the plate's categorical legend needs to know which classes
        the map actually shows.
        """
        import rasterio
        from rasterio.enums import Resampling as RasterioResampling

        # A national 10 m raster is ~2.6 GB of float32 across its bands; GDAL
        # reads the strips in parallel, which takes the three-band masked read
        # from 17.2 s to 3.5 s (measured on the Swiss land cover, 10055x22069).
        with rasterio.Env(GDAL_NUM_THREADS="ALL_CPUS"), rasterio.open(overlay["path"]) as src:
            bands = min(3, src.count)
            height, width = self.overlay_texture_size(src.height, src.width)
            planes = [
                src.read(
                    band + 1,
                    out_shape=(height, width),
                    resampling=RasterioResampling.average,
                    masked=True,
                )
                for band in range(bands)
            ]
            valid = np.ones((height, width), dtype=bool)
            for plane in planes:
                valid &= ~np.ma.getmaskarray(plane)

            # A single-band raster with whole-number values is a classification
            # (a land-cover map, say), not a picture: reading band 1 as the red
            # channel paints it grey. Map the classes through the land-cover
            # palette instead, with the engine's own thematic mapper.
            if bands == 1 and valid.any():
                values = np.asarray(planes[0].filled(0.0), dtype=np.float32)
                classes = np.rint(values).astype(np.int32)
                whole = np.abs(values[valid] - classes[valid]) < 1e-3
                distinct = np.unique(classes[valid & (classes > 0)])
                if whole.all() and 0 < distinct.size <= len(CLASSIFICATION_PALETTE):
                    from forge3d.thematic import apply_palette

                    if bool(overlay.get("despeckle", False)):
                        classes = despeckle_classes(classes)
                    rgba = apply_palette(classes, CLASSIFICATION_PALETTE)
                    rgba[~valid] = (0, 0, 0, 0)
                    present = [
                        int(value)
                        for value in np.unique(classes[valid])
                        if int(value) >= 1
                    ]
                    return np.ascontiguousarray(rgba), present

            rgb = np.zeros((height, width, 3), dtype=np.float32)
            for index, plane in enumerate(planes):
                values = np.asarray(plane.filled(0.0), dtype=np.float32)
                rgb[:, :, index] = np.clip(values, 0.0, None)
            if bands == 1:
                rgb[:, :, 1] = rgb[:, :, 0]
                rgb[:, :, 2] = rgb[:, :, 0]

            # A class map exported as an image: snap it back to the palette,
            # so the drape wears the palette's exact colours and the plate can
            # name the classes. An orthophoto is not a class map and is left
            # alone (the share test decides).
            snapped, class_ids = snap_to_classes(rgb)
            if snapped is not None:
                from forge3d.thematic import apply_palette

                rgba = apply_palette(snapped, CLASSIFICATION_PALETTE)
                rgba[~valid] = (0, 0, 0, 0)
                return np.ascontiguousarray(rgba), class_ids

            # The shell serializes OverlayRequest as camelCase ("preserveColors").
            if overlay.get("preserve_colors", overlay.get("preserveColors")):
                # Draped imagery (NAIP, land cover) keeps its source colours:
                # 8-bit data passes through, 16-bit data is bit-shifted, and
                # only nodata pixels become transparent.
                peak = max(
                    (float(np.ma.max(plane)) if plane.count() else 0.0) for plane in planes
                )
                if peak > 255.0:
                    rgb *= 255.0 / 65535.0
                return (
                    np.concatenate(
                        [np.clip(rgb, 0.0, 255.0).astype(np.uint8), np.where(valid, 255, 0).astype(np.uint8)[..., None]],
                        axis=2,
                    ),
                    [],
                )

        flat = rgb.reshape(-1, 3)
        finite = np.isfinite(flat).all(axis=1)
        low, high = (
            np.percentile(flat[finite], [1, 99]) if finite.any() else (0.0, 255.0)
        )
        if high - low < 1e-6:
            low, high = 0.0, 255.0
        scaled = np.clip((rgb - low) / (high - low), 0.0, 1.0)
        alpha = np.where(valid, 255, 0).astype(np.uint8)
        return (
            np.concatenate(
                [(scaled * 255.0).astype(np.uint8), alpha[..., None]], axis=2
            ),
            [],
        )

    #: Model token -> the engine's `SkySettings.model` spelling.
    SKY_MODELS = {"hosek": "hosek-wilkie", "preetham": "preetham", "aether": "aether"}

    def sky_settings(self, request: Dict[str, Any], quality: Dict[str, Any], environment):
        """The visible sky for one frame.

        An HDRI owns the sky (it is the same map lighting the terrain) and keeps
        the project's backdrop intensity. Without one, the project's analytic
        model draws the backdrop with its own exposure; that exposure moves the
        sky pass only — terrain radiance and IBL intensity are untouched.

        AETHER renders from a *baked* LUT. The wheel ships one for turbidity 2.0
        / ground albedo 0.3; any other pair needs a feature-gated bake, so the
        service refuses instead of silently rendering the wrong atmosphere.
        """
        from forge3d.terrain_params import SkySettings

        enabled = bool(quality.get("sky", True))
        # Nothing to draw: do not evaluate a model (AETHER would demand a LUT
        # for parameters that no longer matter).
        if not enabled:
            return SkySettings(enabled=False)
        if environment is not None:
            bg_intensity = float(request.get("environmentBackgroundIntensity", 1.0))
            if not math.isfinite(bg_intensity) or bg_intensity < 0.0:
                raise StructuredRenderError(
                    "malformed_reply",
                    f"malformed_reply: environmentBackgroundIntensity must be finite >= 0.0 (got {bg_intensity!r})",
                )
            return SkySettings(
                enabled=enabled,
                model="hdri",
                aerial_perspective=False,
                turbidity=2.0,
                sky_exposure=bg_intensity,
            )

        model = str(quality.get("skyModel") or "hosek").lower()
        turbidity = float(quality.get("skyTurbidity", 2.0))
        ground_albedo = float(quality.get("skyGroundAlbedo", 0.3))
        lut_handle = None
        if model == "aether":
            if abs(turbidity - 2.0) > 1e-6 or abs(ground_albedo - 0.3) > 1e-6:
                raise RuntimeError(
                    "the AETHER sky needs a baked LUT for turbidity %.2f / ground albedo %.2f; "
                    "the shipped bake is 2.0 / 0.3 — set those, or bake the atmosphere first"
                    % (turbidity, ground_albedo)
                )
            import forge3d as f3d

            if self._aether_lut is None:
                self._aether_lut = f3d.atmosphere_bake_luts()
            lut_handle = self._aether_lut

        return SkySettings(
            enabled=enabled,
            model=self.SKY_MODELS.get(model, "hosek-wilkie"),
            turbidity=turbidity,
            ground_albedo=ground_albedo,
            aerial_perspective=False,
            sky_exposure=float(quality.get("skyExposure", 0.08)),
            lut_handle=lut_handle,
        )

    def _composite_meshes(
        self,
        rgb: np.ndarray,
        camera: Mapping[str, Any],
        target: Sequence[float],
        radius: float,
        meshes: Sequence[Mapping[str, Any]],
        width: int,
        height: int,
        clip: Sequence[float],
    ) -> tuple[np.ndarray, Dict[str, Any]]:
        """Render the scene's imported meshes over the still with one camera.

        Carries every requested `objectId`, `renderedIds`, and structured
        dispositions across the boundary (B03 / A04 §5.2). Duplicate or missing
        dispositions are rejected; zero-mesh scenes return an empty report.
        """
        if not meshes:
            return rgb, {
                "requestedIds": [],
                "renderedIds": [],
                "dispositions": [],
                "meshesRendered": 0,
                "meshesSkipped": [],
            }
        import forge3d as f3d
        import forge3d.io as fio

        requested_ids: list[str] = []
        seen_ids: set[str] = set()
        normalized_entries: list[tuple[str, Optional[str], Mapping[str, Any]]] = []
        for idx, entry in enumerate(meshes):
            raw_oid = entry.get("objectId")
            oid = str(raw_oid).strip() if raw_oid is not None and str(raw_oid).strip() else f"mesh-{idx}"
            if oid in seen_ids:
                raise RuntimeError(f"malformed_reply: duplicate mesh objectId {oid!r}")
            seen_ids.add(oid)
            requested_ids.append(oid)
            raw_name = entry.get("name")
            name = str(raw_name) if raw_name is not None and str(raw_name).strip() else None
            normalized_entries.append((oid, name, entry))

        orbit = None
        orbit_error: Optional[str] = None
        try:
            orbit = orbit_for_meshes(camera, target, radius, clip)
        except Exception as exc:  # noqa: BLE001
            orbit_error = str(exc)

        out = rgb.copy()
        rendered_ids: list[str] = []
        dispositions: list[Dict[str, Any]] = []
        skipped: list[str] = []

        for oid, name, entry in normalized_entries:
            node = entry.get("node")
            if node:
                skipped.append(str(node))
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": "skipped_node_scoped",
                        "reason": f"node-scoped glTF selection {node!r} is not supported by the mesh path",
                    }
                )
                continue
            if orbit is None:
                msg = orbit_error or "camera validation rejected the mesh orbit"
                skipped.append(f"{entry.get('path')}: {msg}")
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": "unsupported_camera",
                        "reason": msg,
                    }
                )
                continue
            mesh_path = str(entry.get("path") or "").strip()
            if not mesh_path or not Path(mesh_path).is_file():
                msg = f"mesh file not found: {mesh_path or '<empty>'}"
                skipped.append(f"{mesh_path}: {msg}")
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": "failed_import",
                        "reason": msg,
                    }
                )
                continue
            try:
                mesh = fio.import_gltf(mesh_path)
            except Exception as exc:  # noqa: BLE001
                skipped.append(f"{mesh_path}: {exc}")
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": "failed_import",
                        "reason": str(exc),
                    }
                )
                continue
            try:
                transforms = np.asarray(entry["transform"], dtype=np.float32).reshape(1, 16)
                rgba = f3d.geometry.instance_mesh_gpu_render(
                    mesh, transforms, width, height, camera=orbit
                )
            except TypeError as exc:
                skipped.append(f"{mesh_path}: {exc}")
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": "unsupported_camera",
                        "reason": str(exc),
                    }
                )
                continue
            except Exception as exc:  # noqa: BLE001
                err_text = str(exc)
                lowered = err_text.lower()
                disp = (
                    "unsupported_camera"
                    if any(tok in lowered for tok in ("camera", "fov", "near", "far", "aspect"))
                    else "failed_render"
                )
                skipped.append(f"{mesh_path}: {err_text}")
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": disp,
                        "reason": err_text,
                    }
                )
                continue
            mask = np.any(rgba[..., :3] != 0, axis=2)
            if not mask.any():
                skipped.append(f"{mesh_path}: nothing visible")
                dispositions.append(
                    {
                        "objectId": oid,
                        "name": name,
                        "disposition": "skipped_empty_mask",
                        "reason": "mesh rendered zero visible pixels in frame",
                    }
                )
                continue
            src = rgba[..., :3][mask].astype(np.float32)
            out[mask] = np.clip(src, 0, 255).astype(np.uint8)
            rendered_ids.append(oid)
            dispositions.append(
                {
                    "objectId": oid,
                    "name": name,
                    "disposition": "rendered",
                    "reason": None,
                }
            )

        report: Dict[str, Any] = {
            "requestedIds": requested_ids,
            "renderedIds": rendered_ids,
            "dispositions": dispositions,
            "meshesRendered": len(rendered_ids),
            "meshesSkipped": skipped,
        }
        if orbit is not None:
            report["eye"] = list(orbit["eye"])
        return out, report

    def _mapscene_still(
        self,
        width: int,
        height: int,
        camera: Mapping[str, Any],
        sun: Mapping[str, Any],
        environment,
        output_path: str,
        exposure: float = 1.35,
        *,
        aovs: Sequence[str] = (),
        taa: bool = True,
        studio_settings: Optional[Mapping[str, Any]] = None,
        target=None,
        radius=None,
        recipe_layers: Sequence[Any] = (),
        need_projection: bool = False,
    ) -> Tuple[np.ndarray, Any, Any]:
        """The still through the engine's MapScene recipe.

        The recipe declares the terrain, the camera, the sun and the
        environment, and calls the engine's own composition — the engine
        compiles the terrain params, renders the frame, and hands the params
        back for the studio's own 2D projection work. The heights go in as
        the studio scaled them; the camera's radius and target are scaled the
        same way. Post-processing (gradients, vignette, the plate) is the
        studio's own and runs on the frame afterwards.

        Returns `(frame, scene, terrain_params)` — the plate path gets
        the recipe's own depth AOV from `MapScene.last_aov_frame`, and the
        studio's 2D overlays use the recipe's terrain projection.
        """
        from pathlib import Path as _Path

        import forge3d as f3d

        span_x, span_y = self.span_x * self.scale, self.span_y * self.scale
        heights = self.heights
        mean_z = float(heights.mean())
        res_x = span_x / max(1.0, float(heights.shape[1]))
        res_y = span_y / max(1.0, float(heights.shape[0]))

        def _v(key: str, default: float) -> float:
            value = camera.get(key, default)
            return float(value) if value is not None else float(default)

        if target is None:
            raw_target = camera.get("target") or [0.0, 0.0, mean_z]
            target = [
                float(raw_target[0]) * self.scale,
                float(raw_target[1]) * self.scale,
                float(raw_target[2]) * self.scale,
            ]
        else:
            target = list(target)
        if radius is None:
            radius = float(camera.get("radius") or 1.5 * max(span_x, span_y)) * self.scale
        clip_near = min(10.0, max(float(radius) * 0.001, 0.01))
        if environment is None or str(environment).strip() == "":
            environment_path = str(_Path(self.sky_path).resolve())
        else:
            env_candidate = _Path(str(environment)).resolve()
            if not env_candidate.is_file():
                raise StructuredRenderError(
                    "hdr_invalid_or_missing",
                    f"hdr_invalid_or_missing: environment HDRI file does not exist: {environment}",
                )
            try:
                head = env_candidate.read_bytes()[:16]
            except OSError as exc:
                raise StructuredRenderError(
                    "hdr_invalid_or_missing",
                    f"hdr_invalid_or_missing: environment HDRI file is unreadable: {environment} ({exc})",
                ) from exc
            if not (head.startswith(b"#?RADIANCE") or head.startswith(b"#?RGBE") or head.startswith(b"\x76\x2f\x31\x01")):
                raise StructuredRenderError(
                    "hdr_invalid_or_missing",
                    f"hdr_invalid_or_missing: environment file is not a valid Radiance HDR or EXR: {environment}",
                )
            environment_path = str(env_candidate)

        terrain = f3d.TerrainSource(
            data=heights,
            crs=self.dem_crs,
            metadata={
                "source_id": "studio-dem",
                "width": int(heights.shape[1]),
                "height": int(heights.shape[0]),
                "bounds": list(self.dem_bounds) if self.dem_bounds else None,
                "resolution": (res_x, res_y),
                "terrain_span": span_x,
                "asset_status": "fixture",
            },
            elevation_sampling_available=True,
        )
        camera_az = _v("phiDeg", 90.0)
        fixed = {
            "camera": {"camera_mode": "mesh:zup:north:dem"},
            "terrain_shading_model": "lambert_physical",
            "hue_variation_strength": 0.0,
            "albedo_mode": "material",
            "colormap_strength": 0.0,
            "light_azimuth_deg": float(sun.get("azimuthDeg", 135.0)),
            "light_elevation_deg": float(sun.get("elevationDeg", 35.0)),
            "clip": [clip_near, 400000.0],
            "sun": {"color": [float(c) for c in sun.get("color", (1.0, 0.97, 0.92))]},
            "ibl": {"path": environment_path},
            "renderer_config": {
                "ibl": {"path": environment_path},
                "gi": {"modes": ["ibl"]},
                "lighting": {"exposure": float(exposure)},
                "shadows": {
                    "enabled": True,
                    "technique": "pcf",
                    "map_size": 4096,
                    "cascades": 1,
                    "moment_bias": 5e-05,
                    "max_distance": 30000.0,
                    "slope_scale_bias": 0.0001,
                    "normal_bias": 0.00001,
                },
            },
        }
        settings = {**fixed, **dict(studio_settings or {})}
        if taa:
            settings["screen_space"] = {"enabled": True, "taa_enabled": True}
        scene = f3d.MapScene(
            terrain=terrain,
            camera=f3d.OrbitCamera(
                target=tuple(target),
                distance=radius,
                azimuth_deg=camera_az,
                elevation_deg=_v("thetaDeg", 45.0),
                fov_deg=_v("fovDeg", 45.0),
            ),
            lighting=f3d.LightingPreset(
                name="studio-daylight",
                intensity=float(sun.get("intensity", 3.0)),
                sun_direction=(
                    math.cos(math.radians(float(sun.get("elevationDeg", 35.0))))
                    * math.cos(math.radians(float(sun.get("azimuthDeg", 135.0)))),
                    math.cos(math.radians(float(sun.get("elevationDeg", 35.0))))
                    * math.sin(math.radians(float(sun.get("azimuthDeg", 135.0)))),
                    math.sin(math.radians(float(sun.get("elevationDeg", 35.0)))),
                ),
                settings=settings,
            ),
            layers=list(recipe_layers),
            output=f3d.OutputSpec(
                width=width, height=height, format="png", path=output_path,
                aovs=tuple(aovs),
            ),
        )
        from PIL import Image

        adapter = self._engine_adapter()
        adapter.render_scene(scene, taa=taa)
        with Image.open(output_path) as _img:
            frame = np.asarray(_img.convert("RGB"), dtype=np.float32) / 255.0
        last_frame = getattr(scene, "last_frame", None)
        params = None
        if last_frame is not None and getattr(last_frame, "version", None) == EXPECTED_FRAME_RESULT_VERSION:
            try:
                proj = last_frame.projection
                params = getattr(proj, "params", None)
            except Exception:
                params = None
        if params is None:
            params = getattr(scene, "last_terrain_params", None)
        # D01/D03: Never invoke private `_build_mapscene_terrain_params` fallback
        # on file-only or unrecognized engines. Missing projection is enforced
        # explicitly in `extract_frame_bundle` with `projection_unavailable`.
        return frame, scene, params

    def render(self, request: Dict[str, Any]) -> Dict[str, Any]:
        f3d = self.f3d

        width = int(request.get("width", 960))
        height = int(request.get("height", 600))
        width = max(64, min(4096, width))
        height = max(64, min(4096, height))

        # Work in the scaled world the heights were prepared for.
        span_x = self.span_x * self.scale
        span_y = self.span_y * self.scale

        camera = request.get("camera") or {}
        raw_fov_req = camera.get("fovDeg", None)
        resolved_fov = 45.0 if raw_fov_req is None else float(raw_fov_req)
        if not math.isfinite(resolved_fov) or resolved_fov <= 0.0 or resolved_fov >= 180.0:
            raise StructuredRenderError(
                "camera_invalid",
                f"camera_invalid: fovDeg must be finite in (0, 180) (got {raw_fov_req!r})",
            )
        roll = float(camera.get("rollDeg", 0.0) or 0.0)
        if not math.isfinite(roll) or roll < -180.0 or roll > 180.0:
            raise StructuredRenderError(
                "camera_invalid",
                f"camera_invalid: rollDeg must be finite in [-180, 180] (got {roll!r})",
            )
        rolled = RolledFrame(width, height, roll, resolved_fov) if roll else None
        draw_camera = camera
        if rolled:
            width, height = rolled.size
            draw_camera = {**camera, "fovDeg": rolled.fov}
        sun = request.get("sun") or {}
        quality = request.get("quality") or {}
        render_mode = str(
            quality.get("mode") or ("final" if request.get("output") else "preview")
        ).lower()
        if request.get("output") and render_mode != "final":
            raise StructuredRenderError(
                "malformed_reply",
                f"malformed_reply: file export requires quality.mode='final' (got {render_mode!r})",
            )
        exposure = float(request.get("exposure", 1.35))
        if not math.isfinite(exposure) or exposure <= 0.0:
            raise StructuredRenderError(
                "malformed_reply",
                f"malformed_reply: exposure must be finite > 0.0 (got {exposure!r})",
            )
        ibl_intensity = float(request.get("iblIntensity", 1.0))
        if not math.isfinite(ibl_intensity) or ibl_intensity < 0.0:
            raise StructuredRenderError(
                "ibl_invalid",
                f"ibl_invalid: iblIntensity must be finite >= 0.0 (got {ibl_intensity!r})",
            )
        # Final-quality extras: AOV export and OIDN denoise of the beauty.
        # Viewport previews send neither, so the interactive path is unchanged.
        aov = quality.get("aov") or {}
        aov_flags = {channel: bool(aov.get(channel)) for channel in ("albedo", "normal", "depth")}
        # The plate's cut-out is the renderer's own depth: background pixels
        # carry zero depth, so a dark valley cannot be mistaken for the page.
        # A plate is a layer now, so the depth pass follows the stack.
        layers = request.get("cartography") or []
        has_plate = any(
            str(layer.get("type", "")) == "plate" and bool(layer.get("visible", True))
            for layer in layers
        )
        if has_plate:
            aov_flags["depth"] = True
        want_aov = any(aov_flags.values())
        want_denoise = bool(quality.get("denoise"))
        environment = request.get("environment") or None

        # The map's layer stack, back to front. The engine binds exactly one
        # terrain overlay per frame (the first overlay that has a LUT, then
        # stops), so the elevation ramp and the draped imagery compete for
        # that slot: the uppermost visible one wins and the other is
        # reported, never dropped silently.
        visible = [layer for layer in layers if bool(layer.get("visible", True))]
        need_projection = bool(request.get("meshes")) or any(
            layer.get("type") in ("vector", "polygon", "graticule", "labels") for layer in visible
        )
        imagery_layer = None
        ramp_layer = None
        for layer in visible:
            kind = str(layer.get("type", ""))
            if kind == "imagery":
                imagery_layer = layer
            elif kind == "elevationRamp":
                ramp_layer = layer
        if imagery_layer is not None and ramp_layer is not None:
            print(
                json.dumps(
                    {
                        "event": "warning",
                        "message": "the elevation ramp is hidden under the imagery: "
                        "the engine composites one terrain overlay per frame",
                    }
                ),
                flush=True,
            )
            ramp_layer = None
        from PIL import Image

        with self._scratch_session.request_dir() as req_dir:
            # The typed `RasterOverlay` layer the recipe drapes onto the terrain
            # UV grid natively — no second overlay implementation. The imagery's
            # decode is cached at source resolution; the drape PNG lives strictly
            # inside the per-request scratch directory (B04).
            drape_png = None
            if imagery_layer is not None:
                try:
                    spec = self.drape_spec(imagery_layer)
                    drape_png = req_dir / "drape.png"
                    Image.fromarray(spec["rgba"]).save(drape_png)
                except Exception as exc:  # noqa: BLE001
                    print(json.dumps({"event": "warning", "message": "overlay skipped: %s" % (exc,)}), flush=True)
                    drape_png = None

            span = span_x
            radius = float(camera.get("radius") or 1.5 * max(self.span_x, self.span_y)) * self.scale
            raw_target = camera.get("target") or [self.span_x / 2, self.span_y / 2, float(self.heights.mean())]
            # Targets arrive in metres; the whole scene (heights, span, radius) is
            # scaled into the renderer's view budget together.
            target = [
                float(raw_target[0]) * self.scale,
                float(raw_target[1]) * self.scale,
                float(raw_target[2]) * self.scale,
            ]

            # The still always goes through the engine's MapScene recipe: the
            # engine compiles the terrain params from the recipe, renders, and
            # hands the params back for the studio's own 2D projection work —
            # the plate resolution, the vector drape, the graticule. No
            # hand-built params exist anywhere on this path.
            sky_settings = self.sky_settings(request, quality, environment)
            sun_visibility = self.sun_visibility_settings(quality)
            water_mask, water_settings = self.water(request)
            fog_settings = self.fog_settings(quality)
            # The recipe reads the water mask from a file inside the owned
            # request directory so teardown reclaims it unconditionally (B04).
            water_npy = None
            if water_mask is not None and water_settings is not None:
                water_npy = req_dir / "water-mask.npy"
                np.save(water_npy, np.ascontiguousarray(water_mask.astype(np.float32)))
            output_path = request.get("output")
            shadows_enabled = bool(quality.get("shadows", True))
            studio_settings = {
                # The project's HDRI (or the studio sky) lights the scene; the
                # intensity rides inside the IBL map the recipe builds from it.
                "ibl": {"path": str(Path(self.sky_path).resolve()) if not environment else str(Path(environment).resolve()),
                        "intensity": float(request.get("iblIntensity", 1.0))},
                "sky": _settings_mapping(sky_settings)
                if sky_settings is not None
                else {"enabled": False},
                # The project's shadow filter and map size, not the service's.
                "renderer_config": {
                    "ibl": {"path": str(Path(self.sky_path).resolve()) if not environment else str(Path(environment).resolve())},
                    "gi": {"modes": ["ibl"]},
                    "lighting": {"exposure": float(request.get("exposure", 1.35))},
                    "shadows": {
                        "enabled": shadows_enabled,
                        "technique": str(quality.get("shadowTechnique") or "pcf").lower(),
                        "map_size": int(quality.get("shadowResolution") or 4096),
                        "cascades": 1,
                        "moment_bias": 5e-05,
                        "max_distance": 30000.0,
                        "slope_scale_bias": 0.0001,
                        "normal_bias": 0.00001,
                    },
                },
            }
            clouds = cloud_recipe_settings(quality.get("clouds"))
            if clouds is not None:
                studio_settings["clouds"] = clouds
            if fog_settings is not None:
                studio_settings["fog"] = _settings_mapping(fog_settings)
            if sun_visibility is not None:
                studio_settings["sun_visibility"] = _settings_mapping(sun_visibility)
            if water_npy is not None:
                studio_settings["water"] = {
                    "enabled": True,
                    "mask_path": str(water_npy),
                    "slope_threshold": float(getattr(water_settings, "slope_threshold", 0.02)),
                    "level": getattr(water_settings, "level", None),
                }
            else:
                # No project water: the recipe renders what the request asks for.
                studio_settings.pop("water", None)
            ramp_colormap = str(ramp_layer.get("colormap", "")).strip() if ramp_layer is not None else ""
            ramp_strength = float(ramp_layer.get("strength", 1.0)) if ramp_layer is not None else 0.0
            ramp_visible = bool(ramp_colormap) and ramp_strength > 0.0
            imagery_active = drape_png is not None
            if ramp_visible and not imagery_active:
                # The elevation ramp rides the engine's own colormap overlay,
                # blended into the terrain in mix mode with the project's LUT.
                # No `overlays` key: the recipe builds the one colour source the
                # shader allows, with this named LUT.
                studio_settings["colormap"] = ramp_colormap
                studio_settings["albedo_mode"] = "mix"
                studio_settings["colormap_strength"] = ramp_strength
            else:
                # No ramp (or a ramp hidden behind the imagery): hold back the
                # recipe's built-in colourmap overlay so the material/drain keep
                # the pre-switch look.
                studio_settings["overlays"] = []
            recipe_layers = []
            if drape_png is not None:
                import forge3d as f3d

                recipe_layers = [
                    f3d.RasterOverlay(
                        layer_id="studio-imagery",
                        path=str(drape_png),
                        crs=str(self.dem_crs or "EPSG:4326"),
                        opacity=float(imagery_layer.get("opacity", 0.82)),
                    )
                ]
            recipe_layers.extend(building_recipe_layers(visible, self.dem_crs))
            # Place transient beauty PNG AND any engine-written EXR AOVs inside
            # the unique owned per-request directory so normal teardown leaves
            # zero abandoned files (B04).
            mapscene_path = str(req_dir / "mapscene-beauty.png")
            requested_mapscene_aovs = tuple(
                channel
                for channel in ("albedo", "normal", "depth")
                if aov_flags[channel] or want_denoise
            )
            adapter = self._engine_adapter()
            frame, scene, _raw_params = self._mapscene_still(
                width,
                height,
                draw_camera,
                sun,
                environment,
                mapscene_path,
                exposure=exposure,
                aovs=requested_mapscene_aovs,
                taa=not (want_aov or want_denoise),
                studio_settings=studio_settings,
                target=target,
                radius=radius,
                recipe_layers=recipe_layers,
                need_projection=need_projection,
            )
            try:
                # The recipe returns 0..1 floats; the rest of the path is uint8.
                fallback_image = np.ascontiguousarray(
                    np.clip(np.rint(frame * 255.0), 0, 255).astype(np.uint8)
                )
                bundle = adapter.extract_frame_bundle(
                    scene,
                    fallback_image,
                    expected_width=width,
                    expected_height=height,
                    requested_planes=requested_mapscene_aovs,
                    need_projection=need_projection,
                    plate_requested=has_plate,
                    denoise_requested=want_denoise,
                )
                params = bundle.params if bundle.params is not None else _raw_params
                # The map's cartography, prepared with the camera the frame used.
                if params is None:
                    if need_projection:
                        raise StructuredRenderError(
                            "projection_unavailable",
                            "projection_unavailable: This Forge3D MapScene does not expose the terrain projection required by the scene overlays",
                        )
                    cartography = PreparedCartography()
                else:
                    cartography = prepare_cartography(params, visible, width, height, self.dem_bounds, self.heights, self.dem_crs)
                rgb = bundle.beauty_rgb.copy()
                mesh_report: Dict[str, Any] = {
                    "requestedIds": [],
                    "renderedIds": [],
                    "dispositions": [],
                    "meshesRendered": 0,
                    "meshesSkipped": [],
                }
                if request.get("meshes"):
                    rgb, mesh_report = self._composite_meshes(
                        rgb, draw_camera, target, radius, request["meshes"], width, height, params.clip
                    )
                rgb = cartography.composite_overlays(rgb, scene.recipe, adapter=adapter)

                oidn_trace: Optional[Dict[str, Any]] = None
                if want_denoise:
                    albedo = bundle.planes.get("albedo")
                    normal = bundle.planes.get("normal")
                    # OIDN operates on linear radiance and its albedo/normal
                    # guidance is linear too, but the engine's frame is
                    # display-referred sRGB (ACES + exposure already applied).
                    # Decode to linear first and re-encode the result.
                    beauty = srgb_to_linear(rgb.astype(np.float32) / 255.0)
                    denoised, oidn_trace = adapter.denoise_linear_beauty(
                        beauty, albedo, normal, quality="high"
                    )
                    rgb = np.clip(np.rint(linear_to_srgb(denoised) * 255.0), 0, 255).astype(np.uint8)

                if rolled:
                    rgb = np.asarray(rolled.sample(Image.fromarray(rgb), nearest=False))
                    width, height = rolled.output
                rgb = apply_post_effects(rgb, quality)
                legend_name = str(ramp_layer.get("colormap", "") or "").strip() if ramp_layer else ""
                if ramp_layer is not None and bool(ramp_layer.get("legend", False)) and legend_name:
                    rgb = compose_legend(rgb, legend_name, self.range)

                # The plate: the uppermost visible plate layer is the map's page.
                plate_layer = None
                for layer in visible:
                    if str(layer.get("type", "")) == "plate":
                        plate_layer = layer
                plate_rgb = None
                plate_skipped_for = None
                depth_plane = bundle.planes.get("depth")
                if plate_layer is not None and depth_plane is None:
                    if output_path:
                        raise StructuredRenderError(
                            "plate_depth_unavailable",
                            "plate_depth_unavailable: visible map plate requires depth plane from the current render",
                        )
                    plate_skipped_for = str(plate_layer.get("name", "plate"))
                if plate_skipped_for:
                    print(
                        json.dumps(
                            {
                                "event": "warning",
                                "message": "the MapScene still has no depth AOV, so the plate "
                                "layer %r was not composited; the AOV finals keep the plate." % plate_skipped_for,
                            }
                        ),
                        flush=True,
                    )
                if plate_layer is not None and depth_plane is not None:
                    depth = np.asarray(depth_plane, dtype=np.float32)
                    if rolled:
                        depth = depth[..., 0] if depth.ndim == 3 else depth
                        depth = np.asarray(rolled.sample(Image.fromarray(depth), nearest=True))
                    title = str(plate_layer.get("title", "") or "").strip()
                    if not title:
                        title = Path(self.dem_path).stem.replace("_", " ").title()
                    legends = []
                    class_ids = self.overlay_classes(imagery_layer) if imagery_layer else []
                    if class_ids:
                        legends.append(plate_class_legend(class_ids))
                    elif legend_name:
                        try:
                            legends.append(plate_legend(legend_name, self.range))
                        except Exception:  # noqa: BLE001 - the plate still has its title
                            pass
                    for vector in cartography.vector_layers:
                        for label, rgba in vector.get("legend_entries", ()) or ():
                            legends.append(plate_vector_legend(rgba, str(label)))
                        if vector.get("legend_entries"):
                            continue
                        legends.append(
                            plate_vector_legend(
                                vector.get("colour", (0.9, 0.29, 0.1, 1.0)),
                                Path(str(vector.get("path", "vector"))).name,
                            )
                        )
                    caption = str(plate_layer.get("caption", "") or "")
                    if not caption:
                        caption = "Forge3D Studio - %s" % Path(self.dem_path).stem
                    legend = legends or None
                    if not bool(plate_layer.get("legend", True)):
                        legend = None
                    fov = math.radians(resolved_fov)
                    visible_metres = 2.0 * radius * math.tan(fov * 0.5) / max(self.scale, 1e-9)
                    metres_per_pixel = visible_metres / max(width, 1)
                    theta = float(camera.get("thetaDeg", 45.0) or 45.0)
                    phi = float(camera.get("phiDeg", 135.0) or 135.0)
                    north_rotation = (phi + 90.0 + roll) % 360.0
                    plate_rgb = compose_plate(
                        rgb,
                        depth,
                        title=title,
                        legend=legend,
                        caption=caption,
                        metres_per_pixel=metres_per_pixel if theta <= 45.0 else None,
                        north_rotation_deg=north_rotation,
                        scale_bar=bool(plate_layer.get("scaleBar", True)),
                        north_arrow=bool(plate_layer.get("northArrow", True)),
                    )

                png = encode_png(rgb)

                output = request.get("output")
                produced_files: list[str] = []
                if output:
                    # At the final file boundary, unfulfilled requested meshes MUST fail
                    # before writing any output files (B03 DoD #2/#3).
                    unfulfilled = [
                        d for d in mesh_report.get("dispositions", [])
                        if d.get("disposition") != "rendered"
                    ]
                    if unfulfilled:
                        details = "; ".join(
                            f"{d.get('name') or d.get('objectId')} ({d.get('objectId')}: {d.get('disposition')} - {d.get('reason') or 'skipped'})"
                            for d in unfulfilled
                        )
                        raise StructuredRenderError(
                            "mesh_missing_or_failed",
                            f"mesh_missing_or_failed: requested mesh(es) did not render: {details}",
                            mesh_report=mesh_report,
                        )
                    Path(output).parent.mkdir(parents=True, exist_ok=True)
                    images: dict[Path, bytes] = {}
                    if want_aov:
                        # Write validated AOV planes before beauty so a failed write never
                        # leaves a beauty PNG that looks complete.
                        stem = Path(output).with_suffix("")
                        for channel, enabled in aov_flags.items():
                            if enabled:
                                plane_path = Path(str(stem) + "_" + channel + ".png")
                                images[plane_path] = _encode_aov_plane_png(channel, bundle.planes[channel], rolled=rolled)
                    if plate_rgb is not None:
                        stem = Path(output).with_suffix("")
                        plate_path = Path(str(stem) + "_plate.png")
                        images[plate_path] = encode_png(plate_rgb)
                    images[Path(output)] = png
                    produced_files = _write_output_set(images)

                reply_payload: Dict[str, Any] = {
                    "width": width,
                    "height": height,
                    "renderPath": "mapscene",
                    "adapterProfile": adapter.profile,
                    "adapterVersion": adapter.version,
                    "frameMetadata": {
                        "source": bundle.source,
                        "version": bundle.version,
                        "renderId": bundle.render_id,
                        "renderSize": [bundle.width, bundle.height],
                        "outputSize": [width, height],
                        "rolled": rolled is not None,
                        "requestedPlanes": list(requested_mapscene_aovs),
                        "hasProjection": bundle.params is not None,
                    },
                    "planeMetadata": bundle.plane_metadata,
                    "meshReport": mesh_report,
                    "temporal": not (want_aov or want_denoise),
                    "plate": plate_rgb is not None,
                    "plateSkippedFor": plate_skipped_for,
                    "png": base64.b64encode(png).decode("ascii"),
                }
                if produced_files:
                    reply_payload["producedFiles"] = produced_files
                if oidn_trace is not None:
                    reply_payload["oidnTrace"] = oidn_trace
                return reply_payload
            finally:
                adapter.release_scene_frame(scene)


def _box_blur_axis(image: np.ndarray, radius: int, axis: int) -> np.ndarray:
    """One separable box-blur pass along `axis`."""
    n = image.shape[axis]
    if radius < 1 or n == 0:
        return image
    pad = [(0, 0)] * image.ndim
    pad[axis] = (radius + 1, radius)
    padded = np.pad(image, pad, mode="edge")
    zero = np.zeros_like(np.take(padded, [0], axis=axis))
    cumulative = np.concatenate([zero, np.cumsum(padded, axis=axis)], axis=axis)
    high = np.take(cumulative, np.arange(2 * radius + 1, n + 2 * radius + 1), axis=axis)
    low = np.take(cumulative, np.arange(0, n), axis=axis)
    return (high - low) / float(2 * radius + 1)


def _box_blur(image: np.ndarray, radius: int) -> np.ndarray:
    """A separable box blur. Three passes approximate a Gaussian closely
    enough for a glow, and stay linear in the pixel count."""
    out = image
    for _ in range(3):
        out = _box_blur_axis(out, radius, 0)
        out = _box_blur_axis(out, radius, 1)
    return out


def apply_bloom(
    image: np.ndarray,
    threshold: float,
    softness: float,
    intensity: float,
    radius: int,
) -> np.ndarray:
    """Glow the bright pixels of a display-referred frame.

    The engine's GPU bloom works on HDR radiance (its own default threshold is
    1.5, "HDR only"). The frame here is display-referred — the terrain shader
    already tone-mapped it — so the threshold is a *display* brightness: 0.8
    glows the highlights of an already-exposed image.
    """
    luma = image @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    if softness > 0.0:
        weight = np.clip((luma - (threshold - softness)) / (2.0 * softness), 0.0, 1.0)
    else:
        weight = (luma > threshold).astype(np.float32)
    glow = _box_blur(image * weight[:, :, None], radius)
    return np.clip(image + glow * float(intensity), 0.0, 1.0)


def apply_vignette(image: np.ndarray, strength: float) -> np.ndarray:
    """Corner darkening: 0 leaves the frame alone, 1 blacks the corners."""
    if strength <= 0.0:
        return image
    height, width = image.shape[:2]
    y = (np.arange(height, dtype=np.float32) + 0.5) / height * 2.0 - 1.0
    x = (np.arange(width, dtype=np.float32) + 0.5) / width * 2.0 - 1.0
    radius = np.sqrt(x[None, :] ** 2 + y[:, None] ** 2) / np.sqrt(2.0)
    falloff = np.clip((radius - 0.5) / 0.5, 0.0, 1.0)
    falloff = falloff * falloff * (3.0 - 2.0 * falloff)
    return image * (1.0 - float(strength) * falloff)[:, :, None]


#: The engine's packaged label font (its own asset, used by labels/export).
PLATE_FONT_CANDIDATES = (
    ("data", "fonts", "NotoSansLatin-subset.ttf"),
    ("assets", "fonts", "NotoSansLatin-subset.ttf"),
)


def plate_font(size: int):
    """The engine's packaged Latin font at `size`, or PIL's bitmap fallback."""
    from PIL import ImageFont

    import forge3d as f3d

    root = Path(getattr(f3d, "__file__", "")).resolve().parent
    for parts in PLATE_FONT_CANDIDATES:
        candidate = root.joinpath(*parts)
        if candidate.exists():
            return ImageFont.truetype(str(candidate), size)
    fallback = Path("assets/fonts/NotoSansLatin-subset.ttf")
    if fallback.exists():
        return ImageFont.truetype(str(fallback), size)
    return ImageFont.load_default()


def plate_legend(colormap_name: str, domain):
    """The elevation legend drawn for a plate's white page."""
    from forge3d import get_colormap
    from forge3d.legend import Legend, LegendConfig

    token = colormap_name if ":" in colormap_name else f"forge3d:{colormap_name}"
    low, high = domain
    span = max(1.0, float(high) - float(low))
    scale = max(0.5, min(3.0, 900.0 / span * 0.35))  # keep the card a sensible size
    config = LegendConfig(
        orientation="vertical",
        bar_width=max(16, int(round(22 * scale))),
        bar_height=max(120, int(round(220 * scale))),
        tick_count=5,
        label_suffix=" m",
        label_format="{:.0f}",
        font_size=max(12, int(round(14 * scale))),
        title="Elevation",
        title_font_size=max(13, int(round(16 * scale))),
        background=(255, 255, 255, 0),
    )
    return np.asarray(Legend.from_colormap(get_colormap(token), (float(low), float(high)), config).render())


def plate_class_legend(class_ids) -> np.ndarray:
    """The categorical legend for a class raster: the palette's swatches and
    the class names that palette implies."""
    from PIL import Image, ImageDraw

    ids = sorted({int(value) for value in class_ids if int(value) >= 1})
    if not ids:
        return np.zeros((1, 1, 4), dtype=np.uint8)
    scale = 1.0
    font = plate_font(13)
    title_font = plate_font(15)
    swatch = 16
    row = 22
    width = 150
    height = 26 + row * len(ids)
    canvas = Image.new("RGBA", (width, height), (255, 255, 255, 0))
    draw = ImageDraw.Draw(canvas)
    draw.text((2, 2), "Land cover", fill=(54, 54, 60), font=title_font)
    for index, class_id in enumerate(ids):
        y = 26 + index * row
        colour = CLASSIFICATION_PALETTE[min(class_id, len(CLASSIFICATION_PALETTE)) - 1]
        draw.rectangle([2, y, 2 + swatch, y + swatch], fill=tuple(colour), outline=(150, 150, 150))
        label = CLASSIFICATION_LABELS[
            min(class_id, len(CLASSIFICATION_LABELS)) - 1
        ]
        draw.text((2 + swatch + 8, y + 1), label, fill=(72, 72, 78), font=font)
    return np.asarray(canvas)


def plate_vector_legend(colour, label: str) -> np.ndarray:
    """A legend entry for the vector layer: its swatch and its file name."""
    from PIL import Image, ImageDraw

    font = plate_font(13)
    title_font = plate_font(15)
    canvas = Image.new("RGBA", (190, 52), (255, 255, 255, 0))
    draw = ImageDraw.Draw(canvas)
    draw.text((2, 2), "Vector layer", fill=(54, 54, 60), font=title_font)
    rgba = [max(0, min(255, int(round(float(value) * 255.0)))) for value in colour[:4]]
    draw.rectangle([2, 26, 18, 42], fill=(rgba[0], rgba[1], rgba[2], 255), outline=(150, 150, 150))
    draw.text((26, 27), label[:24], fill=(72, 72, 78), font=font)
    return np.asarray(canvas)


def compose_plate(
    rgb: np.ndarray,
    mask: np.ndarray,
    *,
    title: str,
    legend: "np.ndarray | list | None" = None,
    caption: str = "",
    metres_per_pixel: "float | None" = None,
    north_rotation_deg: float = 0.0,
    scale_bar: bool = True,
    north_arrow: bool = True,
) -> np.ndarray:
    """A map plate: the rendered terrain cut out and laid on a white page.

    The cut-out uses the frame's **depth** buffer (the renderer's own data:
    background pixels carry zero depth), never a colour threshold, so a dark
    valley is not mistaken for background. The layout follows the gallery's
    land-cover snapshot: title centred on top, legend top-left, caption along
    the bottom, the subject cropped to its silhouette and scaled to fit.
    """
    from PIL import Image, ImageDraw

    depth = np.asarray(mask)
    if depth.ndim == 3:
        depth = depth[..., 0]
    subject_mask = depth > 0
    rows = np.flatnonzero(subject_mask.any(axis=1))
    cols = np.flatnonzero(subject_mask.any(axis=0))
    if rows.size == 0 or cols.size == 0:
        return rgb
    top, bottom = int(rows[0]), int(rows[-1]) + 1
    left, right = int(cols[0]), int(cols[-1]) + 1
    subject = rgb[top:bottom, left:right]
    alpha = (subject_mask[top:bottom, left:right].astype(np.uint8)) * 255
    subject_rgba = np.dstack([subject, alpha])

    width = subject.shape[1]
    height = subject.shape[0]
    margin = max(24, width // 28)
    title_size = max(22, width // 24)
    caption_size = max(11, width // 80)
    font_title = plate_font(title_size)
    font_caption = plate_font(caption_size)

    # One or more legends, stacked in the page's top-left corner.
    legends = []
    if legend is not None:
        legends = list(legend) if isinstance(legend, (list, tuple)) else [legend]
        legends = [item for item in legends if getattr(item, "size", 0) > 4]
    legend_w = max((item.shape[1] for item in legends), default=0)
    legend_h = sum(item.shape[0] for item in legends) + 8 * max(0, len(legends) - 1)
    page_w = width + margin * 2 + legend_w
    header = int(title_size * 2.1) + margin
    if legends:
        header = max(header, legend_h + int(title_size * 1.6) + margin)
    footer = int(caption_size * 2.4) + margin // 2
    page_h = header + height + footer

    page = Image.new("RGBA", (page_w, page_h), (255, 255, 255, 255))
    draw = ImageDraw.Draw(page)
    draw.text((page_w // 2, margin // 2), title, fill=(38, 38, 42), font=font_title, anchor="ma")
    legend_y = int(title_size * 1.5) + margin // 2
    for item in legends:
        legend_img = Image.fromarray(np.ascontiguousarray(item), "RGBA")
        page.alpha_composite(legend_img, dest=(margin, legend_y))
        legend_y += item.shape[0] + 8
    if north_arrow:
        # The engine's own north arrow: the arrow geometry and its "N" label
        # are drawn through the engine's native text engine, and the arrow
        # turns with the map (the rotation comes from the camera's azimuth).
        arrow = engine_north_arrow(north_rotation_deg, title_size)
        if arrow is not None:
            page.alpha_composite(
                Image.fromarray(np.ascontiguousarray(arrow), "RGBA"),
                dest=(page_w - margin - arrow.shape[1], int(title_size * 0.6) + margin // 2),
            )
    page.alpha_composite(Image.fromarray(np.ascontiguousarray(subject_rgba), "RGBA"), dest=(margin, header))
    if scale_bar and metres_per_pixel and metres_per_pixel > 0:
        # The engine's own scale bar: a graduated, geodetic bar with its label,
        # in the round distances a map reads best.
        bar = engine_scale_bar(metres_per_pixel, max(120, int(width * 0.28)))
        if bar is not None:
            page.alpha_composite(
                Image.fromarray(np.ascontiguousarray(bar), "RGBA"),
                dest=(margin, header + height - bar.shape[0] - margin // 2),
            )
    if caption:
        draw.text(
            (page_w // 2, page_h - footer + margin // 4),
            caption,
            fill=(82, 82, 88),
            font=font_caption,
            anchor="ma",
        )
    return np.asarray(page.convert("RGB"))


def engine_scale_bar(metres_per_pixel: float, width_px: int):
    """The engine's scale bar for the plate (its own graduated bar and label)."""
    try:
        from forge3d.scale_bar import ScaleBar, ScaleBarConfig

        config = ScaleBarConfig(
            units="km",
            style="alternating",
            width_px=max(80, int(width_px)),
            height_px=26,
            divisions=4,
            font_size=12,
            bar_color_1=(38, 38, 42, 255),
            bar_color_2=(255, 255, 255, 255),
            label_color=(38, 38, 42, 255),
            background=(255, 255, 255, 0),
            border_color=(38, 38, 42, 255),
        )
        return np.asarray(ScaleBar(float(metres_per_pixel), config).render(), dtype=np.uint8)
    except Exception:  # noqa: BLE001 - the page keeps its title without a bar
        return None


def engine_north_arrow(rotation_deg: float, title_size: int):
    """The engine's north arrow for the plate (its geometry and its "N")."""
    try:
        from forge3d.north_arrow import NorthArrow, NorthArrowConfig

        size = max(24, int(title_size * 0.9))
        config = NorthArrowConfig(
            style="arrow",
            size=size,
            rotation_deg=float(rotation_deg),
            color=(38, 38, 42, 255),
            background=(255, 255, 255, 0),
            show_n_label=True,
            font_size=max(10, int(title_size * 0.45)),
            border_width=0,
        )
        return np.asarray(NorthArrow(config).render(), dtype=np.uint8)
    except Exception:  # noqa: BLE001 - the page keeps its title without an arrow
        return None


def compose_legend(
    rgb: np.ndarray,
    colormap_name: str,
    domain: Tuple[float, float],
) -> np.ndarray:
    """Draw the engine's elevation legend in the frame's bottom-right corner.

    `forge3d.legend.Legend` renders the gradient bar, ticks and labels with the
    engine's own packaged text — the same object the engine's cartography uses.
    The domain is the DEM's metres, so the ticks read as elevation even though
    the shader works in scaled heights.

    Sizes follow the frame, and the whole legend shrinks until it fits: a
    viewport preview gets a compact bar, a 4K still a full one with a title.
    A frame too small for any readable legend gets none rather than a smudge.
    """
    from forge3d import get_colormap
    from forge3d.legend import Legend, LegendConfig

    token = colormap_name if ":" in colormap_name else f"forge3d:{colormap_name}"
    colormap = get_colormap(token)
    height, width = rgb.shape[:2]
    base = max(0.25, min(width, height) / 600.0)
    legend = None
    scale = base
    for step in range(5):
        scale = base * (0.72**step)
        compact = scale < 0.6
        config = LegendConfig(
            orientation="vertical",
            bar_width=max(10, int(round(22 * scale))),
            bar_height=max(48, int(round(220 * scale))),
            tick_count=5,
            label_suffix=" m",
            label_format="{:.0f}",
            font_size=max(9, int(round(14 * scale))),
            title=None if compact else "Elevation",
            title_font_size=max(11, int(round(16 * scale))),
            # A card, not a floating label: a legend has to read on dark
            # terrain and on snow.
            background=(255, 255, 255, 235),
        )
        candidate = np.asarray(Legend.from_colormap(colormap, domain, config).render())
        margin = max(6, int(round(16 * scale)))
        if candidate.ndim != 3 or candidate.shape[2] != 4 or candidate.size == 0:
            continue
        if candidate.shape[0] + 2 * margin <= height and candidate.shape[1] + 2 * margin <= width:
            legend = candidate
            break
    if legend is None:
        return rgb
    legend_h, legend_w = legend.shape[:2]
    margin = max(6, int(round(16 * scale)))
    y0 = height - margin - legend_h
    x0 = width - margin - legend_w
    patch = rgb[y0 : y0 + legend_h, x0 : x0 + legend_w].astype(np.float32)
    alpha = legend[..., 3:4].astype(np.float32) / 255.0
    out = patch * (1.0 - alpha) + legend[..., :3].astype(np.float32) * alpha
    frame = rgb.copy()
    frame[y0 : y0 + legend_h, x0 : x0 + legend_w] = np.clip(np.rint(out), 0, 255).astype(
        np.uint8
    )
    return frame


#: The vector reader. GeoPackage is a SQLite database with GeoPackage binary
#: geometry; GeoJSON is plain JSON. Neither needs a third-party package: the
#: studio's environment has no geopandas, fiona or pyproj (verified), and a
#: GeoPackage is a SQLite file.

_GPKG_MAGIC = b"GP"


def _wkb_line_strings(data: bytes) -> list[list[tuple[float, float]]]:
    """The lines inside a WKB geometry (Point/LineString/Polygon/Multi*)."""
    import struct

    lines: list[list[tuple[float, float]]] = []

    def parse(offset: int, depth: int = 0):
        if offset + 5 > len(data) or depth > 4:
            return offset
        order = data[offset]
        prefix = "<" if order == 1 else ">"
        (geometry_type,) = struct.unpack_from(prefix + "I", data, offset + 1)
        offset += 5
        base = geometry_type % 1000
        if base == 1:  # Point
            offset += 16
        elif base == 2:  # LineString
            (count,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            points = []
            for _ in range(count):
                x, y = struct.unpack_from(prefix + "dd", data, offset)
                points.append((x, y))
                offset += 16
            lines.append(points)
        elif base == 3:  # Polygon
            (rings,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(rings):
                (count,) = struct.unpack_from(prefix + "I", data, offset)
                offset += 4 + count * 16
        elif base in (4, 5, 6, 7):  # Multi* / GeometryCollection
            (parts,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(parts):
                offset = parse(offset, depth + 1)
        return offset

    parse(0)
    return lines


def _wkb_polygons(data: bytes) -> list[tuple[list[tuple[float, float]], list[list[tuple[float, float]]]]]:
    """The polygons inside a WKB geometry (Polygon/MultiPolygon).

    Returns a list of `(exterior, holes)`: `exterior` is the outer ring and
    `holes` the inner rings, each in file coordinates.
    """
    import struct

    polygons: list = []

    def parse(offset: int, depth: int = 0) -> int:
        if offset + 5 > len(data) or depth > 6:
            return offset
        order = data[offset]
        prefix = "<" if order == 1 else ">"
        (geometry_type,) = struct.unpack_from(prefix + "I", data, offset + 1)
        offset += 5
        base = geometry_type % 1000
        if base == 3:  # Polygon
            (rings,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            ring_coords: list[list[tuple[float, float]]] = []
            for _ in range(rings):
                (count,) = struct.unpack_from(prefix + "I", data, offset)
                offset += 4
                points = []
                for _ in range(count):
                    x, y = struct.unpack_from(prefix + "dd", data, offset)
                    points.append((x, y))
                    offset += 16
                ring_coords.append(points)
            if ring_coords:
                polygons.append((ring_coords[0], ring_coords[1:]))
        elif base == 6:  # MultiPolygon
            (parts,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(parts):
                offset = parse(offset, depth + 1)
        elif base in (4, 5, 7):  # Multi* / GeometryCollection
            (parts,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(parts):
                offset = parse(offset, depth + 1)
        return offset

    parse(0)
    return polygons


def read_polygon_features(path: str):
    """The polygons of a vector file, in the file's own coordinates.

    Returns `(polygons, crs)`: `polygons` is a list of `(exterior, holes)` and
    `crs` is the file's CRS (like `read_vector_features`) or `None`.
    """
    import json
    import sqlite3

    lowered = path.lower()
    if lowered.endswith((".json", ".geojson")):
        with open(path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
        polygons: list = []
        crs = geojson_crs(document)
        for feature in document.get("features", []) or []:
            geometry = feature.get("geometry") or {}
            kind = str(geometry.get("type", "")).lower()
            coordinates = geometry.get("coordinates") or []
            if kind == "polygon":
                rings = [list(ring) for ring in coordinates]
                if rings:
                    polygons.append(
                        (
                            [(float(x), float(y)) for x, y in rings[0]],
                            [
                                [(float(x), float(y)) for x, y in ring]
                                for ring in rings[1:]
                            ],
                        )
                    )
            elif kind == "multipolygon":
                for polygon in coordinates:
                    rings = [list(ring) for ring in polygon]
                    if rings:
                        polygons.append(
                            (
                                [(float(x), float(y)) for x, y in rings[0]],
                                [
                                    [(float(x), float(y)) for x, y in ring]
                                    for ring in rings[1:]
                                ],
                            )
                        )
        return polygons, crs

    if not lowered.endswith((".gpkg", ".sqlite", ".db")):
        raise RuntimeError(
            "unsupported vector file %r: expected GeoPackage (.gpkg) or GeoJSON" % (path,)
        )
    connection = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        cursor = connection.cursor()
        table = None
        try:
            row = cursor.execute(
                "SELECT table_name FROM gpkg_contents WHERE data_type = 'features' LIMIT 1"
            ).fetchone()
            table = row[0] if row else None
        except sqlite3.Error:
            table = None
        if table is None:
            raise RuntimeError("the GeoPackage has no feature table")
        geometry_column = "geom"
        srs_id = None
        try:
            row = cursor.execute(
                "SELECT column_name, srs_id FROM gpkg_geometry_columns WHERE table_name = ?",
                (table,),
            ).fetchone()
            if row is not None:
                geometry_column, srs_id = row[0], row[1]
        except sqlite3.Error:
            pass
        quoted_table = table.replace('"', '""')
        quoted_geometry = geometry_column.replace('"', '""')
        polygons = []
        for row in cursor.execute('SELECT "%s" FROM "%s"' % (quoted_geometry, quoted_table)):
            blob = row[0]
            if not isinstance(blob, (bytes, bytearray)):
                continue
            polygons.extend(_gpkg_polygons(bytes(blob)))
        crs = "EPSG:%d" % int(srs_id) if srs_id is not None else None
        return polygons, crs
    finally:
        connection.close()


def _gpkg_polygons(blob: bytes):
    """The polygons inside a GeoPackage binary geometry blob."""
    if len(blob) < 8 or blob[:2] != _GPKG_MAGIC:
        return []
    flags = blob[3]
    offset = 8
    if flags & 0x20:  # the srs id is present
        offset += 4
    envelope = (flags >> 1) & 0x07
    offset += {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}.get(envelope, 0)
    if offset >= len(blob):
        return []
    return _wkb_polygons(blob[offset:])


def _wkb_points(data: bytes) -> list[tuple[float, float]]:
    """The points inside a WKB geometry (Point/MultiPoint/Polygon/LineString)."""
    import struct

    points: list[tuple[float, float]] = []

    def parse(offset: int, depth: int = 0):
        if offset + 5 > len(data) or depth > 4:
            return offset
        order = data[offset]
        prefix = "<" if order == 1 else ">"
        (geometry_type,) = struct.unpack_from(prefix + "I", data, offset + 1)
        offset += 5
        base = geometry_type % 1000
        if base == 1:  # Point
            x, y = struct.unpack_from(prefix + "dd", data, offset)
            points.append((x, y))
            offset += 16
        elif base == 2:  # LineString
            (count,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4 + count * 16
        elif base == 3:  # Polygon
            (rings,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(rings):
                (count,) = struct.unpack_from(prefix + "I", data, offset)
                offset += 4 + count * 16
        elif base == 4:  # MultiPoint
            (parts,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(parts):
                offset = parse(offset, depth + 1)
        elif base in (5, 6, 7):  # Multi* / GeometryCollection
            (parts,) = struct.unpack_from(prefix + "I", data, offset)
            offset += 4
            for _ in range(parts):
                offset = parse(offset, depth + 1)
        return offset

    parse(0)
    return points


def _gpkg_geometry_points(blob: bytes) -> list[tuple[float, float]]:
    """The points inside a GeoPackage binary geometry blob."""
    import struct

    if len(blob) < 8 or blob[:2] != _GPKG_MAGIC:
        return []
    flags = blob[3]
    offset = 8
    if flags & 0x20:  # the srs id is present
        offset += 4
    envelope = (flags >> 1) & 0x07
    offset += {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}.get(envelope, 0)
    if offset >= len(blob):
        return []
    return _wkb_points(blob[offset:])


def _gpkg_geometry_lines(blob: bytes) -> list[list[tuple[float, float]]]:
    """The lines inside a GeoPackage binary geometry blob."""
    import struct

    if len(blob) < 8 or blob[:2] != _GPKG_MAGIC:
        return []
    flags = blob[3]
    offset = 8
    if flags & 0x20:  # the srs id is present
        offset += 4
    envelope = (flags >> 1) & 0x07
    offset += {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}.get(envelope, 0)
    if offset >= len(blob):
        return []
    return _wkb_line_strings(blob[offset:])


#: Okabe–Ito categorical palette (colour-blind safe), up to eight classes.
#: The engine ships no categorical LUT — this is the studio's answer to
#: "one swatch per feature class", and the still and the viewport share it
#: (the geometry IPC re-exports it through this module).
CATEGORY_PALETTE = [
    (0.902, 0.624, 0.000),  # orange
    (0.337, 0.706, 0.914),  # sky blue
    (0.000, 0.620, 0.451),  # bluish green
    (0.000, 0.447, 0.698),  # blue
    (0.835, 0.369, 0.000),  # vermillion
    (0.941, 0.894, 0.259),  # yellow
    (0.800, 0.475, 0.655),  # reddish purple
    (0.000, 0.000, 0.000),  # black
]
OTHER_CATEGORY_COLOUR = (0.698, 0.698, 0.698)


def category_assignments(categories, palette_size: int = None):
    """Category values -> the colour each value takes, stably.

    Categories are ranked by frequency (desc, then value) so the assignment
    is stable across renders of the same file; values beyond the palette fold
    into a shared grey. Uncategorised lines (empty string) are not in the
    mapping — the caller draws those with the layer colour.

    Returns `(assignments, ordered)`:

    * `assignments` — category value -> `(r, g, b)` in 0..=1;
    * `ordered` — `[(value, (r, g, b), count)]`, legend order.
    """
    from collections import Counter

    palette_size = palette_size or len(CATEGORY_PALETTE)
    counts = Counter(category for category in categories if category)
    ranked = sorted(counts.items(), key=lambda item: (-item[1], str(item[0])))
    assignments = {}
    for index, (value, count) in enumerate(ranked):
        assignments[value] = CATEGORY_PALETTE[index] if index < palette_size else OTHER_CATEGORY_COLOUR
    if len(ranked) <= palette_size:
        ordered = [(value, assignments[value], count) for value, count in ranked]
    else:
        head = ranked[:palette_size]
        rest = ranked[palette_size:]
        ordered = [(value, assignments[value], count) for value, count in head]
        ordered.append(("other", OTHER_CATEGORY_COLOUR, sum(count for _v, count in rest)))
    return assignments, ordered


def read_vector_features(path: str, label_field: str = "", category_field: str = ""):
    """The features of a vector file, in the file's own coordinates.

    Returns `(lines, points, crs, categories)`:

    * `lines` — the polylines, in the file's own coordinates;
    * `points` — `(id, x, y, text)` for the point features that carry a
      non-empty value in `label_field`; the text is what a label would say,
      and a file without that attribute simply has no points;
    * `crs` — the file's CRS (an EPSG string for a GeoPackage, whatever the
      GeoJSON says) or `None` when the file declares none. A GeoPackage's CRS
      comes from `gpkg_geometry_columns`; a GeoJSON's is only trusted when it
      names one;
    * `categories` — the `category_field` value per line (empty string when
      the field is unset or a feature has none); ignored by callers that do
      not pass `category_field`.
    """
    import json
    import os
    import sqlite3

    field = str(label_field or "").strip()
    lowered = path.lower()
    if lowered.endswith((".json", ".geojson")):
        with open(path, "r", encoding="utf-8") as handle:
            document = json.load(handle)
        lines: list[list[tuple[float, float]]] = []
        points: list[tuple[str, float, float, str]] = []
        categories: list[str] = []
        crs = geojson_crs(document)
        for index, feature in enumerate(document.get("features", []) or []):
            geometry = feature.get("geometry") or {}
            kind = str(geometry.get("type", "")).lower()
            coordinates = geometry.get("coordinates") or []
            category = (
                _feature_text(feature, category_field) if category_field else ""
            )
            if kind == "linestring":
                lines.append([(float(x), float(y)) for x, y in coordinates])
                categories.append(category)
            elif kind == "multilinestring":
                for part in coordinates:
                    lines.append([(float(x), float(y)) for x, y in part])
                    categories.append(category)
            elif kind == "point":
                text = _feature_text(feature, field)
                if text:
                    points.append(
                        (
                            str(feature.get("id", "feature-%d" % index)),
                            float(coordinates[0]),
                            float(coordinates[1]),
                            text,
                        )
                    )
        return lines, points, crs, categories

    if not lowered.endswith((".gpkg", ".sqlite", ".db")):
        raise RuntimeError(
            "unsupported vector file %r: expected GeoPackage (.gpkg) or GeoJSON" % (path,)
        )
    connection = sqlite3.connect("file:%s?mode=ro" % path, uri=True)
    try:
        cursor = connection.cursor()
        table = None
        geometry_column = "geom"
        srs_id = None
        try:
            row = cursor.execute(
                "SELECT table_name FROM gpkg_contents WHERE data_type = 'features' LIMIT 1"
            ).fetchone()
            table = row[0] if row else None
        except sqlite3.Error:
            table = None
        if table is None:
            raise RuntimeError("the GeoPackage has no feature table")
        try:
            row = cursor.execute(
                "SELECT column_name, srs_id FROM gpkg_geometry_columns WHERE table_name = ?",
                (table,),
            ).fetchone()
            if row is not None:
                geometry_column, srs_id = row[0], row[1]
        except sqlite3.Error:
            pass
        quoted_table = table.replace('"', '""')
        quoted_geometry = geometry_column.replace('"', '""')
        # The label attribute is read only when it exists: a file without it
        # has no labels, and the column list says so before the query runs.
        columns = set()
        try:
            for row in cursor.execute('PRAGMA table_info("%s")' % quoted_table):
                columns.add(str(row[1]))
        except sqlite3.Error:
            columns = set()
        selected = [quoted_geometry]
        if field and field in columns:
            selected.append('"%s"' % field.replace('"', '""'))
        category_index = None
        if category_field and category_field in columns:
            category_index = len(selected)
            selected.append('"%s"' % category_field.replace('"', '""'))
        lines = []
        points = []
        categories: list[str] = []
        for row in cursor.execute(
            'SELECT %s FROM "%s"' % (", ".join(selected), quoted_table)
        ):
            blob = row[0]
            if not isinstance(blob, (bytes, bytearray)):
                continue
            row_lines = _gpkg_geometry_lines(bytes(blob))
            lines.extend(row_lines)
            category = (
                str(row[category_index] or "").strip() if category_index is not None else ""
            )
            categories.extend([category] * len(row_lines))
            if len(row) > 1 and field:
                text = str(row[1] or "").strip()
                if text:
                    for x, y in _gpkg_geometry_points(bytes(blob)):
                        points.append(("feature-%s" % len(points), x, y, text))
        crs = "EPSG:%d" % int(srs_id) if srs_id is not None else None
        return lines, points, crs, categories
    finally:
        connection.close()


#: Building layers, keyed by (path, mtime_ns, size, dem CRS, layer id).
#: The recipe is rebuilt for every rendered frame — preview and still — but
#: the engine layer is not: a 10 MB footprint file must not be parsed per
#: frame. LRU, because the caller walks the stack in order: a plain FIFO
#: would evict and rebuild the first layer on every frame once a project has
#: more layers than the limit. A changed file (mtime/size) is a new entry.
#: The service is a single stdio loop, so no lock is needed.
_BUILDING_LAYER_CACHE: Dict[tuple, Any] = {}
_BUILDING_LAYER_LIMIT = 16


def read_building_features(path: str, dem_crs) -> List[Dict[str, Any]]:
    """The building footprints of one GeoJSON file, or a reason there are none.

    A file without a polygon must be refused here: the engine would get a
    building layer with no geometry and fail the whole still with "building
    geometry did not join the shared native GBuffer". CityJSON is such a file
    today. The engine counts its objects but does not read their geometry.
    """
    import json

    try:
        with open(path, "r", encoding="utf-8-sig") as handle:
            document = json.load(handle)
    except ValueError as exc:
        raise RuntimeError("the buildings file %r is not GeoJSON: %s" % (path, exc)) from exc
    if not isinstance(document, dict):
        raise RuntimeError("the buildings file %r is not a GeoJSON FeatureCollection" % (path,))
    if document.get("type") == "CityJSON" or "CityObjects" in document:
        raise RuntimeError(
            "the engine cannot draw CityJSON geometry yet; convert the footprints "
            "to GeoJSON polygons with a height property"
        )
    file_code = crs_code(geojson_crs(document))
    dem_code = crs_code(dem_crs)
    if dem_code and file_code and dem_code != file_code:
        raise RuntimeError(
            "the buildings file is in EPSG:%s and the DEM in EPSG:%s; "
            "reproject the file onto the DEM's CRS first" % (file_code, dem_code)
        )
    items = document.get("features")
    features = [
        item
        for item in (items if isinstance(items, list) else [])
        if isinstance(item, dict)
        and isinstance(item.get("geometry"), dict)
        and item["geometry"].get("type") in ("Polygon", "MultiPolygon")
        and item["geometry"].get("coordinates")
    ]
    if not features:
        raise RuntimeError("the buildings file %r has no polygon footprints" % (path,))
    return features


def _building_layer(path: str, dem_crs, layer_id: str) -> Any:
    """The engine's `BuildingLayer` for one file, built once per file version."""
    import os

    import forge3d as f3d

    # An older engine (or a broken checkout shadowing the installed wheel)
    # has no building layer. Say which build and what to do, instead of
    # failing later with an AttributeError the panel cannot act on.
    if not hasattr(f3d, "MapSceneBuildingLayer"):
        raise RuntimeError(
            "this engine build has no MapSceneBuildingLayer, so building "
            "footprints cannot be rendered; install the engine pinned in "
            "README.md (98040910 or newer)"
        )

    stat = os.stat(path)
    key = (path, stat.st_mtime_ns, stat.st_size, crs_code(dem_crs), layer_id)
    cached = _BUILDING_LAYER_CACHE.pop(key, None)
    if cached is not None:
        # Reinsert: the dict's order is the LRU order, oldest first.
        _BUILDING_LAYER_CACHE[key] = cached
        return cached

    layer = f3d.MapSceneBuildingLayer.from_geojson(
        path, features=read_building_features(path, dem_crs), layer_id=layer_id
    )

    while len(_BUILDING_LAYER_CACHE) >= _BUILDING_LAYER_LIMIT:
        _BUILDING_LAYER_CACHE.pop(next(iter(_BUILDING_LAYER_CACHE)))
    _BUILDING_LAYER_CACHE[key] = layer
    return layer


def building_recipe_layers(visible, dem_crs) -> List[Any]:
    """The engine's own `BuildingLayer` for each buildings layer in `visible`.

    `visible` is the stack the caller already filtered by the eye, like the
    vector/label/graticule hand-offs. Buildings are rendered inside the
    MapScene recipe, not composited by the studio: the engine anchors their
    heights to the DEM and draws them with its own materials. A footprint
    file must be on the DEM's CRS (the same rule as the polygon layer) so a
    projected file is never drawn in the wrong frame.
    """
    layers: List[Any] = []
    for layer in visible:
        if str(layer.get("type", "")) != "buildings":
            continue
        path = str(layer.get("path", "") or "").strip()
        if not path:
            raise RuntimeError("the buildings layer has no source file")
        # The layer's own id is stable across renames; the name is not.
        layer_id = str(layer.get("id") or layer.get("name") or "buildings")
        layers.append(_building_layer(path, dem_crs, layer_id))
    return layers


def geojson_crs(document) -> Optional[str]:
    """The CRS a GeoJSON declares, as an EPSG string.

    RFC 7946 says a GeoJSON's coordinates are WGS 84 longitude/latitude, so a
    document with no `crs` member is EPSG:4326. The old `crs` member (GeoJSON
    2008) may name another system; the engine's own parser reads it, so the
    studio never grows a second CRS grammar.
    """
    declared = document.get("crs")
    name = None
    if isinstance(declared, str):
        name = declared
    elif isinstance(declared, dict):
        properties = declared.get("properties")
        if isinstance(properties, dict):
            name = properties.get("name")
        elif declared.get("name"):
            name = declared.get("name")
    if not name:
        # RFC 7946: no member means WGS 84 longitude/latitude.
        return "EPSG:4326"
    try:
        from forge3d import gis

        parsed = gis.parse_crs(str(name))
    except Exception:  # noqa: BLE001 - an unreadable CRS is an unknown CRS
        return None
    authority = parsed.get("authority") if isinstance(parsed, dict) else None
    code = authority.get("code") if isinstance(authority, dict) else None
    if not code:
        return None
    return "EPSG:%s" % code


def _feature_text(feature, field: str) -> str:
    """A feature's value in `field`, or "" when it has none."""
    if not field:
        return ""
    properties = feature.get("properties")
    if isinstance(properties, dict):
        value = properties.get(field)
    else:
        value = feature.get(field)
    if value is None:
        return ""
    return str(value).strip()


def crs_code(crs) -> str:
    """The EPSG code of a CRS string ("EPSG:4326" -> "4326"), or "" when the
    CRS does not name one."""
    text = str(crs or "").strip()
    if ":" in text:
        text = text.rsplit(":", 1)[-1]
    return text if text.isdigit() else ""


def _sample_height(heights, u: float, v: float) -> float:
    """The height at a terrain UV, bilinearly (the engine's own sampling)."""
    rows, cols = heights.shape[:2]
    x = min(max(u, 0.0), 1.0) * (cols - 1)
    y = min(max(v, 0.0), 1.0) * (rows - 1)
    x0 = int(x)
    y0 = int(y)
    x1 = min(x0 + 1, cols - 1)
    y1 = min(y0 + 1, rows - 1)
    tx = x - x0
    ty = y - y0
    top = float(heights[y0, x0]) * (1.0 - tx) + float(heights[y0, x1]) * tx
    bottom = float(heights[y1, x0]) * (1.0 - tx) + float(heights[y1, x1]) * tx
    return top * (1.0 - ty) + bottom * ty


def vector_label_anchors(params, heights, bounds, points, width: int, height: int):
    """The screen anchors of the labelled points, through the engine's camera.

    Each point is placed on the terrain (its own coordinates become the
    terrain's UV, the height is sampled there) and projected with the engine's
    own camera (`project_terrain_points`), so a label sits on its feature
    rather than near it. A point whose anchor lands over the sky — where the
    engine's terrain depth says there is no ground — is dropped: a label must
    not float in the air.
    """
    import numpy as np

    if not points or bounds is None:
        return []
    west, south, east, north = (float(value) for value in bounds)
    if not east > west or not north > south:
        return []

    placed = []
    for identifier, x, y, text in points:
        u = (float(x) - west) / (east - west)
        v = (north - float(y)) / (north - south)
        if not (0.0 <= u <= 1.0 and 0.0 <= v <= 1.0):
            continue
        placed.append((identifier, u, v, text))
    if not placed:
        return []

    batch = [[u, v, _sample_height(heights, u, v), 0.0] for _id, u, v, _text in placed]
    projected = params.project_terrain_points(batch, shared_frame=True)
    if not projected:
        return []

    # Where is the terrain visible? The engine rasterizes the DEM's depth with
    # the same camera, so an anchor over the sky has no ground under it.
    terrain_depth = None
    try:
        terrain_depth = np.asarray(
            params.project_terrain_depth(
                heights, (int(width), int(height)), None, None, True
            )
        )
    except Exception:  # noqa: BLE001 - the depth test is optional
        terrain_depth = None

    # Ground-vs-anchor depth test, same rule the lines use (hidden_by_ground):
    # an anchor is hidden where the ground's depth is closer than the
    # anchor's, with the local depth gradient as the bias so an anchor on the
    # surface does not flicker against it.
    gradients = None
    if terrain_depth is not None:
        dx = np.abs(np.diff(terrain_depth, axis=1))
        dy = np.abs(np.diff(terrain_depth, axis=0))
        dx = np.maximum(np.pad(dx, ((0, 0), (0, 1))), np.pad(dx, ((0, 0), (1, 0))))
        dy = np.maximum(np.pad(dy, ((0, 1), (0, 0))), np.pad(dy, ((1, 0), (0, 0))))
        gradients = dx + dy + 4 * np.finfo(np.float32).eps

    anchors = []
    for (identifier, _u, _v, text), value in zip(placed, projected):
        if value is None:
            continue
        px, py, depth = float(value[0]), float(value[1]), float(value[2])
        if terrain_depth is not None:
            column = int(px)
            row = int(py)
            if 0 <= row < terrain_depth.shape[0] and 0 <= column < terrain_depth.shape[1]:
                # The raster's background is exactly 1.0 (the far plane); the
                # terrain's depth is just below it, so the test is "is this
                # pixel the background", not "is it far away".
                pixel = float(terrain_depth[row, column])
                if pixel >= 1.0:
                    continue
                if gradients is not None and depth > pixel + float(gradients[row, column]):
                    # A ridge stands in front of the feature: the label
                    # belongs behind the ridge, not on top of it.
                    continue
        anchors.append({"id": identifier, "text": text, "x": px, "y": py, "depth": depth})
    return anchors


def vector_label_records(anchors):
    """The engine's label records for the projected anchors.

    The records are the engine's screen-space label records: the geometry is
    the anchor in pixels and the projected anchor carries the engine's own
    depth, so the plan can reason about the label's place in the frame.
    """
    records = []
    for anchor in anchors:
        records.append(
            {
                "id": anchor["id"],
                "geometry": {
                    "type": "Point",
                    "coordinates": [float(anchor["x"]), float(anchor["y"])],
                },
                "properties": {"name": anchor["text"]},
                "projected_anchor": [
                    float(anchor["x"]),
                    float(anchor["y"]),
                    float(anchor["depth"]),
                ],
            }
        )
    return records


def vector_label_plan(
    records,
    width: int,
    height: int,
    *,
    colour=(0.08, 0.08, 0.1, 1.0),
    size_px: float = 14.0,
    halo_colour=(1.0, 1.0, 1.0, 0.8),
    halo_width: float = 1.5,
    layer_id: str = "vector-labels",
):
    """The engine's own label plan for the layer's named features.

    The engine places the labels, resolves their collisions and shapes their
    glyphs (the packaged Latin atlas); the studio supplies the records and the
    typography, and nothing else.
    """
    import forge3d as f3d

    features = [
        {
            "id": record["id"],
            "geometry": record["geometry"],
            "properties": record["properties"],
        }
        for record in records
    ]
    layer = f3d.LabelLayer.from_features(
        features,
        text="name",
        crs=None,
        target_crs=None,
        occlusion="none",
        layer_id=layer_id,
        atlas=f3d.FontAtlas.default_latin(),
    )
    for record, source in zip(layer.labels, records):
        record["projected_anchor"] = list(source["projected_anchor"])
    plan = f3d.LabelPlan.compile(
        labels=layer.labels,
        camera=None,
        viewport=(int(width), int(height)),
        glyph_atlas=layer.glyph_atlas,
        typography={
            "font_size": float(size_px),
            "color": [float(channel) for channel in colour],
            "halo_color": [float(channel) for channel in halo_colour],
            "halo_width_px": float(halo_width),
        },
    )
    return layer, plan


def cloud_recipe_settings(payload) -> Optional[Dict[str, Any]]:
    """The clouds block the MapScene recipe receives, or None when off.

    One mapping for both consumers: the still's `studio_settings["clouds"]` and
    the engine's `CloudSettings` (see :func:`cloud_settings`). Keeping a second
    literal mapping in the still is how a density/shadow-strength swap shipped
    green once already.
    """
    if not isinstance(payload, dict):
        return None
    enabled = bool(payload.get("enabled", False))
    shadows = bool(payload.get("shadowsEnabled", enabled))
    if not enabled and not shadows:
        return None
    return {
        "enabled": enabled,
        "shadows_enabled": shadows,
        "coverage": float(payload.get("coverage", 0.5)),
        "density": float(payload.get("density", 0.5)),
        "shadow_strength": float(payload.get("shadowStrength", 0.35)),
        "quality": str(payload.get("quality", "medium")),
    }


def cloud_settings(payload) -> Optional[Any]:
    """The engine's cloud settings from the request, or None when off.

    Built from :func:`cloud_recipe_settings`, so the recipe path and the engine
    object cannot disagree about which control lands in which slot.
    """
    recipe = cloud_recipe_settings(payload)
    if recipe is None:
        return None
    from forge3d.terrain_params import CloudSettings

    return CloudSettings(**recipe)


def orbit_for_meshes(
    camera: Mapping[str, Any],
    target: Sequence[float],
    radius: float,
    clip: Sequence[float],
) -> Dict[str, Any]:
    """The orbit the mesh pass shares with the terrain recipe (A04 §1.2 / D02).

    `fovDeg` may arrive as an explicit null or omitted — resolved once to 45.0°.
    Non-finite, degenerate, or out-of-range camera inputs fail before drawing
    with `camera_invalid`.
    """
    raw_phi = camera.get("phiDeg", 90.0)
    raw_theta = camera.get("thetaDeg", 45.0)
    raw_fov = camera.get("fovDeg", None)
    phi_deg = 90.0 if raw_phi is None else float(raw_phi)
    theta_deg = 45.0 if raw_theta is None else float(raw_theta)
    fov_deg = 45.0 if raw_fov is None else float(raw_fov)
    rad = float(radius)
    tgt = tuple(float(value) for value in target)
    if len(tgt) != 3 or not all(math.isfinite(v) for v in tgt):
        raise StructuredRenderError("camera_invalid", f"camera_invalid: non-finite target {target!r}")
    if not math.isfinite(phi_deg):
        raise StructuredRenderError("camera_invalid", f"camera_invalid: non-finite phiDeg {phi_deg!r}")
    if not math.isfinite(theta_deg) or theta_deg <= 0.0 or theta_deg >= 180.0:
        raise StructuredRenderError("camera_invalid", f"camera_invalid: thetaDeg must be in (0, 180) (got {theta_deg!r})")
    if not math.isfinite(rad) or rad <= 0.0:
        raise StructuredRenderError("camera_invalid", f"camera_invalid: radius must be finite > 0 (got {rad!r})")
    if not math.isfinite(fov_deg) or fov_deg <= 0.0 or fov_deg >= 180.0:
        raise StructuredRenderError("camera_invalid", f"camera_invalid: fovDeg must be finite in (0, 180) (got {fov_deg!r})")
    if len(clip) != 2:
        raise StructuredRenderError("camera_invalid", f"camera_invalid: clip must have 2 elements (got {clip!r})")
    near, far = float(clip[0]), float(clip[1])
    if not (math.isfinite(near) and math.isfinite(far) and 0.0 < near < far):
        raise StructuredRenderError("camera_invalid", f"camera_invalid: clip must satisfy 0 < near < far (got {[near, far]!r})")

    azimuth = math.radians(phi_deg)
    # The request's theta is polar (0 = overhead); the orbit eye wants the
    # elevation above the horizon.
    elevation = math.radians(90.0 - theta_deg)
    horizontal = rad * math.cos(elevation)
    eye = (
        tgt[0] + horizontal * math.cos(azimuth),
        tgt[1] + horizontal * math.sin(azimuth),
        tgt[2] + rad * math.sin(elevation),
    )
    if not all(math.isfinite(v) for v in eye) or eye == tgt:
        raise StructuredRenderError("camera_invalid", "camera_invalid: degenerate eye == target")
    return {
        "eye": eye,
        "target": tgt,
        "up": (0.0, 1.0, 0.0) if abs(math.cos(elevation)) < 1e-4 else (0.0, 0.0, 1.0),
        "fov_deg": fov_deg,
        # The instanced renderer's default far plane is 100 units; the still is
        # in metres. Share the terrain's own clip range.
        "near": near,
        "far": far,
    }


class PreparedCartography:
    """The map's cartography, prepared for the renderer that will draw it.

    Two forms of the same map: the engine's GPU batches (the lines and the
    labels drawn by the engine, in the terrain's own pass, with the terrain's
    depth) and the numpy overlays the plain path composites over the frame.
    """

    def __init__(self) -> None:
        # The numpy path: the vector coverages and the label plans.
        self.vector_overlays: List[Any] = []
        # The vector layers themselves, for the plate's legend.
        self.vector_layers: List[Any] = []
        self.label_plans: List[Any] = []
        # The engine's GPU path: the batches `render_interactive` takes.
        self.vector_batches: List[Any] = []

    def composite_overlays(
        self,
        rgb: "np.ndarray",
        recipe,
        *,
        adapter: Optional[StudioEngineAdapter] = None,
    ) -> "np.ndarray":
        """The cartography over a frame (the plain path's compositing)."""
        import forge3d as f3d
        import numpy as np

        frame = np.asarray(rgb)
        input_channels = int(frame.shape[2]) if frame.ndim == 3 else 0

        for overlay in self.vector_overlays:
            rgb = composite_overlay(rgb, overlay)
        active_adapter = adapter or StudioEngineAdapter(f3d)
        for layer, plan in self.label_plans:
            rgb = active_adapter.composite_labels(rgb, layer, plan, recipe)
        if input_channels == 3:
            rgb = np.ascontiguousarray(np.asarray(rgb)[..., :3])
        return rgb


def prepare_cartography(
    params,
    visible,
    width: int,
    height: int,
    bounds,
    heights,
    dem_crs,
):
    """The map's vector layers, graticule and label layers, ready to draw.

    The lines are draped on the terrain and rasterized by the engine's own
    OIT bridge; the labels are placed by the engine's label plan and shaped
    against its packaged atlas. The depth raster the engine draws with is the
    terrain's own, so a line over the sky is dropped and a line behind a ridge
    is hidden by it.
    """
    prepared = PreparedCartography()
    vector_layers = [
        layer for layer in visible if str(layer.get("type", "")) == "vector"
    ]
    graticule_layers = [
        layer for layer in visible if str(layer.get("type", "")) == "graticule"
    ]
    label_layers = [
        layer for layer in visible if str(layer.get("type", "")) == "labels"
    ]
    dem_code = crs_code(dem_crs)
    depth = terrain_depth_raster(params, heights, width, height)

    polygon_layers = [
        layer for layer in visible if str(layer.get("type", "")) == "polygon"
    ]
    for polygon in polygon_layers:
        polygons, file_crs = read_polygon_features(str(polygon["path"]))
        file_code = crs_code(file_crs)
        if dem_code and file_code and dem_code != file_code:
            raise RuntimeError(
                "the polygon file is in EPSG:%s and the DEM in EPSG:%s; "
                "reproject the file onto the DEM's CRS first" % (file_code, dem_code)
            )
        result = polygon_overlay_rgba(
            params,
            heights,
            bounds,
            polygons,
            width,
            height,
            colour=tuple(float(c) for c in polygon.get("colour", (0.2, 0.55, 0.75, 0.7))),
            terrain_depth=depth,
        )
        if result is None:
            continue
        coverage, line_depth = result
        prepared.vector_overlays.append(coverage)
        prepared.vector_layers.append(polygon)
        prepared.vector_batches.append(
            polygon_batch(coverage, depth, str(polygon.get("name", "polygons")), line_depth)
        )

    for vector in vector_layers:
        legend_field = str(vector.get("legendField", "") or "").strip()
        lines, _points, vector_crs, line_categories = read_vector_features(
            str(vector["path"]), "", legend_field
        )
        file_code = crs_code(vector_crs)
        if dem_code and file_code and dem_code != file_code:
            raise RuntimeError(
                "the vector file is in EPSG:%s and the DEM in EPSG:%s; "
                "reproject the file onto the DEM's CRS first" % (file_code, dem_code)
            )
        # The width is a cartographic symbol width in pixels: a real rail is
        # sub-pixel at a country-scale framing (62 m per pixel on a 65 km DEM
        # at 900 px), so a physical width could not change the picture at all.
        # The rasterizer's own floor is one pixel: 0.5 and 1.0 px render
        # identically (0 changed samples, measured).
        stroke_px = max(1.0, float(vector.get("widthPx", 2.0) or 2.0))
        base_colour = tuple(float(c) for c in vector.get("colour", (1.0, 0.29, 0.1, 1.0)))

        def draw(sub_lines, sub_colour, name):
            result = vector_overlay_rgba(
                params,
                heights,
                bounds,
                sub_lines,
                width,
                height,
                colour=sub_colour,
                stroke_px=stroke_px,
                terrain_depth=depth,
            )
            if result is None:
                return False
            overlay, paths = result
            batch = vector_batch(overlay, paths, depth, name)
            prepared.vector_overlays.append(batch["rgba"])
            prepared.vector_batches.append(batch)
            return True

        if legend_field:
            assignments, ordered = category_assignments(line_categories)
            if not ordered:
                warn(
                    "the legend attribute %r is missing in the vector file; "
                    "drawing with the layer colour" % legend_field
                )
                if draw(lines, base_colour, str(vector.get("name", "vector"))):
                    prepared.vector_layers.append(vector)
                continue
            # One draw per category, drawn on the layer's terrain depth.
            groups = {}
            for line, category in zip(lines, line_categories):
                groups.setdefault(assignments.get(category), []).append(line)
            layer_name = str(vector.get("name", "vector"))
            drew_any = draw(groups[None], base_colour, layer_name) if None in groups else False
            for value, rgb, _count in ordered:
                rgba = (*rgb, base_colour[3] if len(base_colour) > 3 else 1.0)
                if draw(groups[rgb], rgba, "%s — %s" % (layer_name, value)):
                    drew_any = True
            # The plate's legend: one swatch per category, labelled.
            vector = dict(vector)
            vector["legend_entries"] = [
                (value, (r, g, b, 1.0)) for value, (r, g, b), _count in ordered
            ]
            if drew_any:
                prepared.vector_layers.append(vector)
            continue

        if draw(lines, base_colour, str(vector.get("name", "vector"))):
            prepared.vector_layers.append(vector)

    for grid in graticule_layers:
        # The engine's own graticule: the meridians and parallels of the
        # map's bounds, in the DEM's CRS, with the labels along its edges.
        try:
            lines, annotations = graticule_geometry(
                bounds,
                dem_crs,
                float(grid.get("intervalDeg", 1.0) or 1.0),
                bool(grid.get("labels", True)),
            )
        except Exception as exc:  # noqa: BLE001 - the frame must still come back
            warn("the graticule drew nothing: %s" % exc)
            continue
        if not lines:
            continue
        result = vector_overlay_rgba(
            params,
            heights,
            bounds,
            lines,
            width,
            height,
            colour=tuple(
                float(c) for c in grid.get("colour", (0.1, 0.1, 0.12, 0.75))
            ),
            stroke_px=max(1.0, float(grid.get("widthPx", 1.0) or 1.0)),
            terrain_depth=depth,
        )
        if result is None:
            continue
        overlay, paths = result
        batch = vector_batch(
            overlay, paths, depth, str(grid.get("name", "graticule"))
        )
        prepared.vector_overlays.append(batch["rgba"])
        prepared.vector_batches.append(batch)
        if not annotations:
            continue
        grid_colour = tuple(
            float(c) for c in grid.get("colour", (0.1, 0.1, 0.12, 0.75))
        )
        anchors = graticule_label_anchors(
            params, heights, bounds, lines, annotations, width, height
        )
        if not anchors:
            continue
        layer, plan = vector_label_plan(
            vector_label_records(anchors),
            width,
            height,
            colour=grid_colour,
            size_px=GRATICULE_LABEL_SIZE_PX,
            halo_colour=halo_for(grid_colour),
            layer_id="graticule-labels",
        )
        prepared.label_plans.append((layer, plan))
        report_rejected_labels("the graticule", anchors, plan)

    for label_layer in label_layers:
        field = str(label_layer.get("field", "") or "")
        _lines, points, label_crs, _cats = read_vector_features(
            str(label_layer["path"]), field
        )
        file_code = crs_code(label_crs)
        if dem_code and file_code and dem_code != file_code:
            raise RuntimeError(
                "the label file is in EPSG:%s and the DEM in EPSG:%s; "
                "reproject the file onto the DEM's CRS first" % (file_code, dem_code)
            )
        if not points:
            continue
        label_colour = tuple(
            float(c) for c in label_layer.get("colour", (0.08, 0.08, 0.1, 1.0))
        )
        anchors = vector_label_anchors(params, heights, bounds, points, width, height)
        if not anchors:
            continue
        layer, plan = vector_label_plan(
            vector_label_records(anchors),
            width,
            height,
            colour=label_colour,
            size_px=float(label_layer.get("sizePx", 14.0) or 14.0),
            halo_colour=halo_for(label_colour),
        )
        prepared.label_plans.append((layer, plan))
        report_rejected_labels("the label layer", anchors, plan)
    return prepared


def projected_path_depth(coverage, paths, width, height):
    """Nearest projected segment depth and sub-pixel offset in coverage scan order."""
    from forge3d import vector

    if hasattr(vector, "projected_depth"):
        return vector.projected_depth(coverage, paths, width, height)

    # 1.53 inlines this calculation in its own vector-layer pass. Studio
    # rasterizes its coverage separately, so evaluate the same depth rule at
    # those pixel centres, including round caps and single-point paths.
    rows, cols = np.nonzero(coverage[..., 3])
    px, py = cols + 0.5, rows + 0.5
    nearest = np.full(len(cols), np.inf)
    depth = np.ones((height, width), dtype=np.float32)
    offsets = np.zeros((len(cols), 2), dtype=np.float32)
    for path in paths:
        segments = zip(path, path[1:]) if len(path) != 1 else [(path[0], path[0])]
        for start, end in segments:
            dx, dy = end[0] - start[0], end[1] - start[1]
            length2 = dx * dx + dy * dy
            t = np.zeros_like(px)
            if length2:
                t = np.clip(((px - start[0]) * dx + (py - start[1]) * dy) / length2, 0, 1)
            ox, oy = px - start[0] - t * dx, py - start[1] - t * dy
            distance = ox * ox + oy * oy
            closer = distance < nearest
            nearest[closer] = distance[closer]
            offsets[closer, 0] = ox[closer]
            offsets[closer, 1] = oy[closer]
            depth[rows[closer], cols[closer]] = start[2] + t[closer] * (end[2] - start[2])
    return depth, offsets


def vector_batch(coverage, paths, terrain_depth, layer_name):
    """The engine's GPU batch for a drawn overlay, with the ground's occlusion.

    The batch carries the coverage and the depth of the lines themselves: the
    engine's own rule (the nearest segment's interpolated depth) is the
    engine's `projected_depth`, so the depth always matches the coverage it
    was computed for. The occlusion is applied here, once, so the plain path's
    composite and the engine's GPU path draw the same line: a line whose depth
    is behind the ground's depth at that pixel is hidden by the ground.
    """
    import numpy as np

    height, width = np.asarray(coverage).shape[:2]
    line_depth, offsets = projected_path_depth(coverage, paths, int(width), int(height))
    if terrain_depth is not None:
        hidden = hidden_by_ground(coverage, line_depth, terrain_depth, offsets)
        if hidden.any():
            coverage = np.asarray(coverage).copy()
            coverage[hidden] = 0
    batch = {
        "rgba": np.ascontiguousarray(coverage, dtype=np.uint8),
        "depth_test": terrain_depth is not None,
        "layer": str(layer_name),
        "terrain_draped": True,
    }
    if terrain_depth is not None:
        batch["depth"] = np.ascontiguousarray(line_depth, dtype=np.float32)
    return batch


def graticule_geometry(bounds, dem_crs, interval_deg, with_labels):
    """The engine's graticule: the grid lines and what each one is worth.

    The engine generates the grid (`forge3d.graticule.generate_graticule`): the
    meridians and the parallels of the map's own bounds, in the DEM's own CRS,
    and the coordinate each line stands for. The bounds the engine takes are
    geographic, so a projected DEM's bounds are transformed with the engine's
    own `transform_bounds`.

    Returns `(lines, annotations)`: the grid lines and, for each of them, the
    engine's annotation (`{"kind": "meridian" | "parallel", "text": "8 degE"}`).
    """
    from forge3d.graticule import generate_graticule

    west, south, east, north = (float(value) for value in bounds)
    target = str(dem_crs or "EPSG:4326")
    if crs_code(target) == "4326":
        geographic = (west, south, east, north)
    else:
        from forge3d.gis import transform_bounds

        geographic = transform_bounds(
            target, "EPSG:4326", (west, south, east, north), densify=8
        )
        # A small tile may fall entirely between ticks. The pinned engine
        # cannot project an empty coordinate array. Let its own geographic
        # generator decide this case and propagate invalid input normally.
        interval = float(interval_deg)
        if max(geographic[2] - geographic[0], geographic[3] - geographic[1]) < interval:
            ticks = generate_graticule(
                geographic, interval_deg=interval, target_crs="EPSG:4326", include_labels=False
            )
            if not ticks["features"]:
                return [], []
    grid = generate_graticule(
        geographic,
        interval_deg=float(interval_deg),
        target_crs=target,
        include_labels=bool(with_labels),
    )
    lines = []
    for feature in grid.get("features", ()):
        geometry = feature.get("geometry") or {}
        if str(geometry.get("type", "")).lower() != "linestring":
            continue
        coordinates = geometry.get("coordinates") or []
        if len(coordinates) >= 2:
            lines.append([(float(x), float(y)) for x, y in coordinates])
    # The engine pairs every grid line with its annotation, in the same order.
    # A grid with a broken line (or a mid-pair label) is dropped whole rather
    # than annotated against the wrong line.
    annotations = []
    for label in grid.get("labels", ()):
        text = str(label.get("text", "") or "")
        if not text:
            continue
        annotations.append({"kind": str(label.get("kind", "") or ""), "text": text})
    if len(annotations) != len(lines):
        annotations = []
    return lines, annotations


def graticule_label_anchors(params, heights, bounds, lines, annotations, width, height):
    """Where the grid's annotations go: on their line, at the frame's edge.

    The engine says what each grid line is worth ("8 degE"); the studio says
    where that goes: the point of the line that leaves the frame — the bottom
    edge for a meridian, the left edge for a parallel — which is where a map
    prints its grid annotations. The anchor is a little inside the frame, so
    the text is never cut off.
    """
    terrain_depth = None
    try:
        terrain_depth = terrain_depth_raster(params, heights, width, height)
    except Exception:  # noqa: BLE001 - the depth test is optional
        terrain_depth = None
    gradients = None
    if terrain_depth is not None:
        import numpy as np

        dx = np.abs(np.diff(terrain_depth, axis=1))
        dy = np.abs(np.diff(terrain_depth, axis=0))
        dx = np.maximum(np.pad(dx, ((0, 0), (0, 1))), np.pad(dx, ((0, 0), (1, 0))))
        dy = np.maximum(np.pad(dy, ((0, 1), (0, 0))), np.pad(dy, ((1, 0), (0, 0))))
        gradients = dx + dy + 4 * np.finfo(np.float32).eps

    west, south, east, north = (float(value) for value in bounds)
    margin = 24.0
    anchors = []
    for index, (line, annotation) in enumerate(zip(lines, annotations)):
        text = str(annotation.get("text", "") or "")
        kind = str(annotation.get("kind", "") or "")
        if not text or len(line) < 2:
            continue
        batch = []
        for x, y in line:
            u = (float(x) - west) / (east - west)
            v = (north - float(y)) / (north - south)
            batch.append([u, v, _sample_height(heights, u, v), 0.0])
        projected = params.project_terrain_points(batch, shared_frame=True)
        best = None
        for value in projected:
            if value is None:
                continue
            px, py, depth = float(value[0]), float(value[1]), float(value[2])
            if not (0.0 <= px < width and 0.0 <= py < height):
                continue
            # The point that leaves the frame: the lowest for a meridian, the
            # leftmost for a parallel.
            score = py if kind == "meridian" else -px
            if best is None or score > best[0]:
                best = (score, px, py, depth)
        if best is None:
            continue
        _score, best_px, best_py, best_depth = best
        if terrain_depth is not None and gradients is not None:
            row, column = int(best_py), int(best_px)
            if 0 <= row < terrain_depth.shape[0] and 0 <= column < terrain_depth.shape[1]:
                pixel = float(terrain_depth[row, column])
                if pixel < 1.0 and best_depth > pixel + float(gradients[row, column]):
                    # The ridge stands in front of the line's exit point:
                    # the annotation belongs behind the ridge.
                    continue
        anchors.append(
            {
                "id": "graticule-%d" % index,
                "text": text,
                "x": min(max(best[1], margin), width - margin),
                "y": min(max(best[2], margin), height - margin),
                "depth": best[3],
            }
        )
    return anchors


def halo_for(colour):
    """The halo that keeps a text readable on any ground.

    Light text gets a dark halo and the other way round.
    """
    dark_text = sum(colour[:3]) / 3.0 < 0.5
    return (0.0, 0.0, 0.0, 0.8) if dark_text else (1.0, 1.0, 1.0, 0.8)


def report_rejected_labels(what: str, anchors, plan) -> None:
    """Say why the labels drew nothing.

    The engine rejected them (a name outside the packaged atlas, say), and a
    silent empty layer looks like a broken control.
    """
    if plan.accepted:
        return
    counts: Dict[str, int] = {}
    for label in plan.rejected:
        reason = str(getattr(label, "reason", "rejected"))
        counts[reason] = counts.get(reason, 0) + 1
    reasons = ", ".join(
        "%s %d" % (reason, count) for reason, count in sorted(counts.items())
    )
    warn(
        "%s drew nothing: %d features named, none accepted (%s)"
        % (what, len(anchors), reasons or "no reasons given")
    )


def warn(message: str) -> None:
    """A warning the studio can show, as the service's own JSON event."""
    print(json.dumps({"event": "warning", "message": str(message)}), flush=True)


def hidden_by_ground(coverage, line_depth, terrain_depth, offsets):
    """The pixels where the ground stands in front of the line.

    The engine's own rule (its recipe path applies the same test): a line is
    hidden where its depth is behind the ground's depth at that pixel. The
    bias is the terrain's depth gradient across the pixel times the line's
    sub-pixel offset from the nearest segment, so a line that lies *on* the
    ground does not flicker against it.
    """
    import numpy as np

    # The covered pixels, in the order the depth raster reports them.
    yy, xx = np.nonzero(np.asarray(coverage)[..., 3])
    if not len(xx):
        return np.zeros(terrain_depth.shape, dtype=bool)
    dx = np.abs(np.diff(terrain_depth, axis=1))
    dy = np.abs(np.diff(terrain_depth, axis=0))
    dx = np.maximum(np.pad(dx, ((0, 0), (0, 1))), np.pad(dx, ((0, 0), (1, 0))))
    dy = np.maximum(np.pad(dy, ((0, 1), (0, 0))), np.pad(dy, ((1, 0), (0, 0))))
    bias = (
        dx[yy, xx] * np.abs(offsets[:, 0])
        + dy[yy, xx] * np.abs(offsets[:, 1])
        + 4 * np.finfo(np.float32).eps
    )
    hidden = np.zeros(terrain_depth.shape, dtype=bool)
    away = line_depth[yy, xx] > terrain_depth[yy, xx] + bias
    hidden[yy[away], xx[away]] = True
    return hidden


def terrain_depth_raster(params, heights, width: int, height: int):
    """The terrain's depth for the frame, in the engine's own normalized depth.

    The engine rasterizes the DEM's depth with the same camera the frame used,
    so it answers two questions at once: where the terrain is visible (a line
    over the sky is dropped) and how deep a draped line is (the engine's GPU
    cartography depth-tests the lines against it).
    """
    import numpy as np

    try:
        return np.asarray(
            params.project_terrain_depth(
                heights, (int(width), int(height)), None, None, True
            )
        )
    except Exception:  # noqa: BLE001 - the depth is optional
        return None


def vector_overlay_rgba(
    params,
    heights,
    bounds,
    lines,
    width: int,
    height: int,
    colour=(1.0, 0.29, 0.1, 1.0),
    stroke_px: float = 3.0,
    densify: int = 256,
    terrain_depth=None,
):
    """The engine's projection and the engine's own vector rasterizer.

    Nothing here is a second implementation: the terrain points go through
    `TerrainRenderParams.project_terrain_points` (the engine's exact camera
    and height transform), the lines are rasterized by
    `forge3d.vector_render_oit_py` (the engine's anti-aliased OIT bridge), and
    the result is composited over the frame.

    The lines arrive in the raster's own coordinates. They are placed on the
    terrain by mapping them to the terrain's UV, sampling the height there
    (so the line follows the ground) and projecting through the engine's
    camera. A point that lands where the terrain is not present is dropped, so
    the lines do not float over the sky.
    """
    import numpy as np

    if not lines or bounds is None:
        return None
    west, south, east, north = (float(value) for value in bounds)
    if not east > west or not north > south:
        raise RuntimeError("the terrain has no measurable bounds to place vectors on")

    # 1. the geographic lines become terrain UVs, densified along the ground.
    polylines_uv = []
    for line in lines:
        if len(line) < 2:
            continue
        points = []
        for index in range(len(line) - 1):
            x0, y0 = line[index]
            x1, y1 = line[index + 1]
            u0 = (x0 - west) / (east - west)
            u1 = (x1 - west) / (east - west)
            v0 = (north - y0) / (north - south)
            v1 = (north - y1) / (north - south)
            steps = max(1, int(densify * max(abs(u1 - u0), abs(v1 - v0))))
            for step in range(steps):
                t = step / steps
                points.append((u0 + (u1 - u0) * t, v0 + (v1 - v0) * t))
        u, v = line[-1]
        points.append(((u - west) / (east - west), (north - v) / (north - south)))
        if len(points) >= 2:
            polylines_uv.append(points)
    if not polylines_uv:
        return None

    # 2. the engine's projection: terrain UV + height + offset -> screen pixels.
    projected = []
    for points in polylines_uv:
        batch = [[u, v, _sample_height(heights, u, v), 0.0] for u, v in points]
        # The shared frame is the production mesh's own sampling (a 512-vertex
        # grid over the DEM) and the same camera the mesh path renders with, so
        # the line lands where the ground is.
        values = params.project_terrain_points(batch, shared_frame=True)
        projected.append(values)
    if not any(projected):
        return None

    # 3. the rasterizer works in NDC; the engine's projection returns pixels.
    #    The pixel depth rides along: the renderer needs the depth of the line
    #    itself, not the terrain's, to know that a ridge stands in front of it.
    polylines = []
    pixel_paths = []
    for values in projected:
        current = []
        current_pixels = []
        for value in values:
            if value is None:
                if len(current) >= 2:
                    polylines.append(current)
                    pixel_paths.append(current_pixels)
                current = []
                current_pixels = []
                continue
            px, py, depth = float(value[0]), float(value[1]), float(value[2])
            if terrain_depth is not None:
                column = int(px)
                row = int(py)
                if 0 <= row < terrain_depth.shape[0] and 0 <= column < terrain_depth.shape[1]:
                    # The raster's background is exactly 1.0 (the far plane);
                    # the terrain's depth is just below it, so the test is
                    # "is this pixel the background", not "is it far away".
                    if float(terrain_depth[row, column]) >= 1.0:
                        # No terrain at this pixel: the line is over the sky.
                        if len(current) >= 2:
                            polylines.append(current)
                            pixel_paths.append(current_pixels)
                        current = []
                        current_pixels = []
                        continue
            current.append((2.0 * px / max(width, 1) - 1.0, 1.0 - 2.0 * py / max(height, 1)))
            current_pixels.append((px, py, depth))
        if len(current) >= 2:
            polylines.append(current)
            pixel_paths.append(current_pixels)
    if not polylines:
        return None

    # One polyline per segment, the same shape MapScene's own payload uses
    # ("a projected path is densified along the DEM, so give each segment its
    # own instance"). The OIT bridge draws one instance per polyline, so a
    # densified path handed over as one polyline would draw only its first
    # segment.
    segments = []
    for path in polylines:
        for index in range(len(path) - 1):
            segments.append((path[index], path[index + 1]))
    if not segments:
        return None

    import forge3d as f3d

    overlay = f3d.vector_render_oit_py(
        int(width),
        int(height),
        points_xy=None,
        point_rgba=None,
        point_size=None,
        polylines=[[a, b] for a, b in segments],
        polyline_rgba=[colour for _ in segments],
        stroke_width=[float(stroke_px) for _ in segments],
    )
    # The projected paths the coverage was drawn from, so the caller can ask
    # the engine for the depth that matches those pixels.
    return np.asarray(overlay, dtype=np.uint8), pixel_paths


def polygon_overlay_rgba(
    params,
    heights,
    bounds,
    polygons,
    width: int,
    height: int,
    colour=(0.2, 0.55, 0.75, 0.7),
    terrain_depth=None,
):
    """The engine's projection and the engine's own polygon rasterizer.

    The exterior ring and every hole are projected through the same camera as
    the frame (`TerrainRenderParams.project_terrain_points`), rasterized by
    `forge3d.vector_render_polygons_fill_py` at the frame's size, and cut by
    the terrain's depth: no fill over the sky, no fill where a ridge stands
    in front of the polygon.
    """
    import numpy as np

    if not polygons or bounds is None:
        return None
    west, south, east, north = (float(value) for value in bounds)
    if not east > west or not north > south:
        raise RuntimeError("the terrain has no measurable bounds to place polygons on")

    def project_ring(ring):
        batch = []
        for index, (x, y) in enumerate(ring):
            u = (float(x) - west) / (east - west)
            v = (north - float(y)) / (north - south)
            batch.append([u, v, _sample_height(heights, u, v), 0.0])
        return params.project_terrain_points(batch, shared_frame=True)

    exteriors = []
    exterior_paths = []
    hole_rings = []
    for exterior, holes in polygons:
        projected = project_ring(exterior)
        ndc = []
        path = []
        for value in projected or ():
            if value is None:
                continue
            px, py, depth = float(value[0]), float(value[1]), float(value[2])
            ndc.append((2.0 * px / max(width, 1) - 1.0, 1.0 - 2.0 * py / max(height, 1)))
            path.append((px, py, depth))
        if len(ndc) < 3:
            continue
        exteriors.append(ndc)
        exterior_paths.append(path)
        ring_set = []
        for hole in holes:
            projected_hole = project_ring(hole)
            hole_ndc = []
            for value in projected_hole or ():
                if value is None:
                    continue
                px, py, _depth = float(value[0]), float(value[1]), float(value[2])
                hole_ndc.append((2.0 * px / max(width, 1) - 1.0, 1.0 - 2.0 * py / max(height, 1)))
            if len(hole_ndc) >= 3:
                ring_set.append(hole_ndc)
        hole_rings.append(ring_set)
    if not exteriors:
        return None

    import forge3d as f3d

    overlay = f3d.vector_render_polygons_fill_py(
        int(width),
        int(height),
        exteriors=[np.asarray(ring, dtype=np.float64) for ring in exteriors],
        holes=(
            [[np.asarray(ring, dtype=np.float64) for ring in ring_set] for ring_set in hole_rings]
            if any(hole_rings)
            else None
        ),
        fill_rgba=tuple(float(c) for c in colour),
        coordinates_are_ndc=True,
    )
    coverage = np.asarray(overlay, dtype=np.uint8)
    if terrain_depth is None:
        return coverage, None
    coverage, line_depth = polygon_apply_depth_rules(
        coverage, exterior_paths, width, height, terrain_depth
    )
    return coverage, line_depth


def polygon_apply_depth_rules(coverage, paths, width, height, terrain_depth):
    """No fill over the sky, no fill where a ridge stands in front.

    The polygon's per-pixel depth is the interpolated depth of its
    boundaries' projected points (`forge3d.vector.projected_depth`, the
    engine's rule), so a polygon on the far slope behind a ridge is behind
    the ridge at those pixels — same as the lines' test.
    """
    import numpy as np

    if terrain_depth is None:
        return coverage, None
    guarded = np.array(coverage, copy=True)
    guarded[np.asarray(terrain_depth) >= 1.0] = 0
    if paths is None:
        return guarded, None
    line_depth, offsets = projected_path_depth(guarded, paths, int(width), int(height))
    hidden = hidden_by_ground(guarded, line_depth, terrain_depth, offsets)
    guarded[hidden] = 0
    return guarded, line_depth


def polygon_batch(coverage, terrain_depth, layer_name: str, line_depth=None):
    """The polygon coverage as the GPU batch the renderer consumes."""
    import numpy as np

    height, width = np.asarray(coverage).shape[:2]
    batch = {
        "rgba": np.ascontiguousarray(np.asarray(coverage, dtype=np.uint8), dtype=np.uint8),
        "depth_test": terrain_depth is not None,
        "layer": str(layer_name),
        "terrain_draped": True,
    }
    if line_depth is not None:
        depth = np.ones((height, width), dtype=np.float32)
        covered = np.asarray(coverage)[..., 3] > 0
        depth[covered] = np.asarray(line_depth, dtype=np.float32)[covered]
        batch["depth"] = np.ascontiguousarray(depth, dtype=np.float32)
    return batch


def composite_overlay(rgb: np.ndarray, overlay) -> np.ndarray:
    """The overlay over the frame (the engine's own compositing rule)."""
    if overlay is None:
        return rgb
    source = np.asarray(overlay, dtype=np.uint8)
    if source.ndim != 3 or source.shape[:2] != rgb.shape[:2] or source.shape[2] != 4:
        raise RuntimeError("the vector overlay does not match the frame")
    alpha = source[..., 3:4].astype(np.float32) / 255.0
    bottom = rgb.astype(np.float32)
    out = bottom * (1.0 - alpha) + source[..., :3].astype(np.float32) * alpha
    return np.clip(np.rint(out), 0, 255).astype(np.uint8)



def apply_post_effects(rgb: np.ndarray, quality: Dict[str, Any]) -> np.ndarray:
    """Bloom, then vignette, on the finished frame.

    Both are display-referred: the terrain shader has already tone-mapped the
    frame, so the engine's HDR bloom threshold has no meaning here. The
    engine's own GPU bloom and vignette live in render paths this one does not
    use — measured, they changed nothing there.
    """
    bloom = quality.get("bloom") or {}
    vignette = float(quality.get("vignette", 0.0) or 0.0)
    if not bool(bloom.get("enabled", False)) and vignette <= 0.0:
        # Nothing to do: hand the frame straight back, byte for byte.
        return rgb
    image = rgb.astype(np.float32) / 255.0
    if bool(bloom.get("enabled", False)):
        height, width = image.shape[:2]
        # The glow scales with the frame, so a 4K still glows like a preview.
        radius = max(2, int(round(min(height, width) / 120.0)))
        image = apply_bloom(
            image,
            float(bloom.get("threshold", 0.8)),
            float(bloom.get("softness", 0.2)),
            float(bloom.get("intensity", 0.3)),
            radius,
        )
    if vignette > 0.0:
        image = apply_vignette(image, vignette)
    return np.clip(np.rint(image * 255.0), 0, 255).astype(np.uint8)


#: The land-cover palette the engine's own gallery uses: water, trees, flooded
#: vegetation, crops, built area, bare ground, snow, rangeland, plus four spare
#: categories for a classification with more classes.
CLASSIFICATION_PALETTE = [
    (65, 155, 223),   # water
    (57, 125, 73),    # trees
    (122, 135, 198),  # flooded vegetation
    (228, 150, 53),   # crops
    (196, 40, 27),    # built area
    (165, 155, 143),  # bare ground
    (168, 235, 255),  # snow
    (227, 226, 195),  # rangeland
    (150, 100, 200),
    (90, 190, 170),
    (210, 120, 160),
    (120, 120, 120),
]

#: A raster pixel darker than this in every channel is nodata — the gallery
#: land-cover recipe's own rule (LANDCOVER_INVALID_CHANNEL_MAX).
INVALID_CHANNEL_MAX = 15.0
#: How close (in 0-255 units) a pixel's colour has to be to a palette entry
#: for the raster to count as a class map rather than an image.
CLASS_SNAP_TOLERANCE = 48.0
#: The share of valid pixels that have to snap before the raster is treated as
#: a class map.
CLASS_SNAP_SHARE = 0.8


def snap_to_classes(rgb: np.ndarray):
    """Snap a class map's colours to the land-cover palette.

    A land-cover export is often an *image* of the classes rather than class
    IDs: the gallery's own recipe snaps each pixel to the nearest palette
    entry (`snap_overlay_to_legend`). This does the same, and returns the class
    IDs so the plate can name them.

    It only applies when the raster really is a class map: at least
    CLASS_SNAP_SHARE of the valid pixels have to be close to a palette colour.
    An orthophoto is not a class map and is left alone.
    """
    valid = rgb.max(axis=2) > INVALID_CHANNEL_MAX
    if not valid.any():
        return None, []
    palette = np.asarray(CLASSIFICATION_PALETTE, dtype=np.float32)
    flat = rgb[valid]
    distances = np.sqrt(((flat[:, None, :] - palette[None, :, :]) ** 2).sum(axis=2))
    nearest = distances.argmin(axis=1)
    closest = distances[np.arange(len(nearest)), nearest]
    # Only the *named* classes count towards the share: the spare palette
    # entries are greys and violets, and an orthophoto is full of those. A
    # class map is mostly made of the named classes.
    named = nearest < len(CLASSIFICATION_LABELS) - 4
    share = float(((closest <= CLASS_SNAP_TOLERANCE) & named).mean())
    if share < CLASS_SNAP_SHARE:
        return None, []
    classes = np.zeros(rgb.shape[:2], dtype=np.int32)
    classes[valid] = nearest + 1
    return classes, sorted({int(value) for value in np.unique(classes[valid])})


#: The class names the land-cover palette implies. The drape paints class 1 as
#: water, 2 as trees and so on, so the legend names the same classes the
#: colours already stand for.
CLASSIFICATION_LABELS = [
    "Water",
    "Trees",
    "Flooded vegetation",
    "Crops",
    "Built area",
    "Bare ground",
    "Snow",
    "Rangeland",
    "Class 9",
    "Class 10",
    "Class 11",
    "Class 12",
]

#: A single-band classification's salt-and-pepper, with the gallery land-cover
#: recipe's own numbers: a cell whose 3x3 block holds at most this many cells of
#: its own class (the cell included) is a speck ...
DESPECKLE_MAX_SUPPORT = 2
#: ... and it takes the block's majority class when that class holds at least
#: this many cells. Two passes.
DESPECKLE_MIN_MAJORITY = 4
DESPECKLE_PASSES = 2


def despeckle_classes(classes, passes=DESPECKLE_PASSES):
    """Absorb isolated class cells into their neighbours' majority.

    The same 3x3 block rule the Swiss land-cover gallery applies to its
    classification before colouring (`examples/swiss_terrain_landcover_viewer.py`),
    counting the cell itself: a class with at most 2 cells in the block (the
    cell alone, or with one neighbour) is a speck, and it takes the block's
    majority when that majority holds at least 4 cells. Pixels below class 1
    (nodata) are left alone, so the raster's mask survives.
    """
    cleaned = np.array(classes, copy=True)
    height, width = cleaned.shape
    present = [value for value in np.unique(cleaned) if value >= 1]
    for _ in range(max(0, int(passes))):
        same_count = np.zeros((height, width), dtype=np.uint8)
        best_count = np.zeros((height, width), dtype=np.uint8)
        best_class = np.full((height, width), -1, dtype=np.int32)
        for value in present:
            mask = cleaned == value
            padded = np.pad(mask, 1, mode="constant", constant_values=False).astype(np.uint8)
            count = (
                padded[0:height, 0:width]
                + padded[0:height, 1 : width + 1]
                + padded[0:height, 2 : width + 2]
                + padded[1 : height + 1, 0:width]
                + padded[1 : height + 1, 1 : width + 1]
                + padded[1 : height + 1, 2 : width + 2]
                + padded[2 : height + 2, 0:width]
                + padded[2 : height + 2, 1 : width + 1]
                + padded[2 : height + 2, 2 : width + 2]
            )
            # `count` includes the cell itself, exactly like the gallery.
            same_count[mask] = count[mask]
            replace = count > best_count
            best_count[replace] = count[replace]
            best_class[replace] = value
        replace = (
            (cleaned >= 1)
            & (same_count <= DESPECKLE_MAX_SUPPORT)
            & (best_count >= DESPECKLE_MIN_MAJORITY)
            & (best_class != cleaned)
        )
        if not np.any(replace):
            break
        cleaned[replace] = best_class[replace]
    return cleaned

#: The water surface's roughness. Higher is a softer, wider highlight.
WATER_ROUGHNESS = 0.35

#: A water blob smaller than this many DEM cells is a speckle, not a body.
#: The mask marks every low, flat cell, and on a rugged DEM that leaves
#: hundreds of *single* cells over the slopes; the water shader gives each one
#: a specular highlight, so the frame reads as a field of sparkles.
MIN_WATER_BLOB = 8


def _keep_water_blobs(mask: np.ndarray, minimum: int) -> np.ndarray:
    """Keep only the water blobs big enough to be a body.

    Blobs are four-connected: a diagonal chain of single cells is a speckle
    field, not a lake, so it must not be allowed to add up to a body.

    Measured on the Bryce DEM: 2,220 cells in 820 blobs (471 of them a single
    cell) becomes a handful of real pools. On the engine's own lake-basin demo
    DEM the single 465-cell lake survives untouched.
    """
    ys, xs = np.nonzero(mask)
    if ys.size == 0:
        return mask
    cells = set(zip(ys.tolist(), xs.tolist()))
    keep = np.zeros_like(mask, dtype=bool)
    while cells:
        seed = cells.pop()
        stack = [seed]
        blob = [seed]
        while stack:
            y, x = stack.pop()
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                neighbour = (y + dy, x + dx)
                if neighbour in cells:
                    cells.discard(neighbour)
                    stack.append(neighbour)
                    blob.append(neighbour)
        if len(blob) >= minimum:
            for y, x in blob:
                keep[y, x] = True
    return keep


def encode_png(rgb: np.ndarray) -> bytes:
    from PIL import Image

    buffer = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buffer, format="PNG")
    return buffer.getvalue()


def main() -> int:
    try:
        config = json.loads(sys.stdin.readline())
        dem = config["dem"]
        z_scale = float(config.get("zScale", 1.0))
    except Exception as exc:  # noqa: BLE001
        fail(f"bad renderer configuration: {exc}")
        return 2

    try:
        renderer = StudioRenderer(dem, z_scale=z_scale, low_ram=config.get("lowRam") is True)
    except Exception as exc:  # noqa: BLE001
        emit({"event": "error", "message": f"the renderer did not start: {exc}", "trace": traceback.format_exc()})
        return 3

    emit({
        "event": "ready",
        "dem": dem,
        "span": [renderer.span_x, renderer.span_y],
        "range": list(renderer.range),
        "overlayCache": {
            "lowRam": config.get("lowRam") is True,
            "maxEntries": renderer._overlay_rgba_limit,
            "maxBytes": renderer._overlay_byte_limit,
        },
        **renderer._engine_adapter().identity_summary(),
    })

    import time

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except Exception as exc:  # noqa: BLE001
                emit({"id": None, "ok": False, "error": f"bad request: {exc}"})
                continue

            request_id = request.get("id")
            if request.get("cmd") == "close":
                renderer.close()
                emit({"id": request_id, "ok": True})
                return 0

            try:
                started = time.perf_counter()
                result = renderer.render(request)
                result.update({"id": request_id, "ok": True, "ms": round((time.perf_counter() - started) * 1000.0, 1)})
                emit(result)
            except StructuredRenderError as exc:
                err_reply: Dict[str, Any] = {
                    "id": request_id,
                    "ok": False,
                    "error": str(exc),
                    "errorCode": exc.code,
                }
                if exc.mesh_report is not None:
                    err_reply["meshReport"] = exc.mesh_report
                emit(err_reply)
            except Exception as exc:  # noqa: BLE001
                emit({"id": request_id, "ok": False, "error": str(exc)})
    finally:
        renderer.close()

    return 0


if __name__ == "__main__":
    sys.exit(main())
