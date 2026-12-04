//! Forge3D engine discovery and DEM access.
//!
//! Studio no longer opens a separate viewer window: rendering happens in the
//! viewport's Rendered mode (`render.rs`). What remains here is what that path
//! and the terrain preview need — finding the interpreter that can import
//! `forge3d`, resolving the default DEM, and measuring it.
//!
//! Process control is deliberately honest: if the engine cannot be imported,
//! the probe says exactly what is missing.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// One layer of a starter scene: the file it draws and its own style.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RecipeLayer {
    /// A raster draped on the terrain (the land cover, an orthophoto).
    Imagery {
        relative: &'static str,
        opacity: f32,
        preserve_colors: bool,
        despeckle: bool,
    },
    /// A vector layer draped on the terrain (the rail network).
    Vector {
        relative: &'static str,
        colour: [f32; 4],
        width_px: f32,
    },
    /// The labels of the vector layer above it (the place names).
    Labels {
        relative: &'static str,
        field: &'static str,
        colour: [f32; 4],
        size_px: f32,
    },
    /// The map plate around the map, with its furniture.
    Plate {
        title: &'static str,
        caption: &'static str,
    },
}

/// A starter scene: a DEM and the cartography that goes with it.
///
/// The gallery's recipes are the source: the Swiss land-cover, the Luxembourg
/// rail network and the Mount Fuji labels. The framing is the studio's own map
/// camera (the terrain's footprint, from the given direction) because the
/// studio's still and its viewport have to agree on what they show.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SceneRecipe {
    /// What the UI sends back.
    pub id: &'static str,
    pub name: &'static str,
    /// The DEM, relative to the repo root.
    pub dem: &'static str,
    pub description: &'static str,
    /// The map's layers, back to front.
    pub layers: &'static [RecipeLayer],
    /// The map's camera: the azimuth (from east towards north) and the polar
    /// angle from straight down.
    pub camera: Option<(f64, f64)>,
    /// The sun: the azimuth (from north, clockwise) and the elevation.
    pub sun: Option<(f64, f64)>,
}

/// The starter scenes offered in the New Project dialog.
pub const SCENE_PRESETS: [SceneRecipe; 5] = [
    SceneRecipe {
        id: "bryce",
        name: "Bryce Canyon",
        dem: "assets/tif/Bryce_Canyon_1024.tif",
        description: "4 x 3.8 km · 1024² DEM · the NAIP orthophoto draped on the hoodoos",
        layers: &[RecipeLayer::Imagery {
            relative: "assets/tif/Bryce_Canyon_naip.tif",
            opacity: 0.82,
            preserve_colors: true,
            despeckle: false,
        }],
        camera: None,
        sun: None,
    },
    SceneRecipe {
        id: "swiss",
        name: "Swiss Alps",
        dem: "assets/tif/switzerland_dem.tif",
        description: "353 x 226 km · national DEM · Alps to Jura",
        layers: &[],
        camera: None,
        sun: None,
    },
    SceneRecipe {
        id: "swiss-landcover",
        name: "Swiss land-cover",
        dem: "assets/tif/switzerland_dem.tif",
        description: "the gallery recipe: land cover draped on the Alps, with the plate",
        layers: &[
            RecipeLayer::Imagery {
                relative: "assets/tif/switzerland_land_cover.tif",
                opacity: 0.82,
                preserve_colors: true,
                despeckle: true,
            },
            RecipeLayer::Plate {
                title: "Swiss land cover",
                // The plate's caption is drawn with the packaged Latin atlas,
                // which has no middot: a plain dash keeps it readable.
                caption: "Swiss Alps - land cover draped on the national DEM",
            },
        ],
        camera: Some((270.0, 10.0)),
        sun: Some((315.0, 17.0)),
    },
    SceneRecipe {
        id: "luxembourg-rail",
        name: "Luxembourg rail network",
        dem: "assets/tif/luxembourg_dem.tif",
        description: "the gallery recipe: 2,035 rail features draped on the country",
        layers: &[RecipeLayer::Vector {
            relative: "assets/gpkg/luxembourg_rail.gpkg",
            colour: [0.87, 0.1, 0.1, 1.0],
            width_px: 3.0,
        }],
        camera: Some((270.0, 31.0)),
        sun: None,
    },
    SceneRecipe {
        id: "fuji-labels",
        name: "Mount Fuji labels",
        dem: "assets/tif/Mount_Fuji_30m.tif",
        description: "the gallery recipe: the climbing stations named on the cone",
        layers: &[
            RecipeLayer::Vector {
                relative: "assets/gpkg/Mount_Fuji_places.gpkg",
                colour: [0.87, 0.1, 0.1, 1.0],
                width_px: 2.0,
            },
            RecipeLayer::Labels {
                relative: "assets/gpkg/Mount_Fuji_places.gpkg",
                field: "name.en",
                colour: [0.08, 0.08, 0.1, 1.0],
                size_px: 16.0,
            },
        ],
        camera: Some((342.0, 54.0)),
        sun: None,
    },
];

/// Bundled DEM used as the default scene. Overridable with `FORGE3D_STUDIO_DEM`.
const DEFAULT_DEM_RELATIVE: &str = "assets/tif/Bryce_Canyon_1024.tif";

const PROBE_TIMEOUT: Duration = Duration::from_secs(90);
// Cold pipeline compilation on CPU Vulkan can take several minutes. This
// extends the deadline only after device_probe has identified that path.
pub(crate) const SOFTWARE_RENDER_TIMEOUT: Duration = Duration::from_secs(420);

fn probe_timeout(software: &std::sync::atomic::AtomicBool) -> Duration {
    if software.load(std::sync::atomic::Ordering::Acquire) {
        SOFTWARE_RENDER_TIMEOUT
    } else {
        PROBE_TIMEOUT
    }
}

fn read_probe_output(reader: impl Read, software: &std::sync::atomic::AtomicBool) -> String {
    use std::io::{BufRead, BufReader};
    let mut output = Vec::new();
    for line in BufReader::new(reader).split(b'\n') {
        let Ok(line) = line else { break };
        if line.strip_suffix(b"\r").unwrap_or(&line) == b"STUDIO_PROBE_SOFTWARE_RENDERER" {
            software.store(true, std::sync::atomic::Ordering::Release);
        } else {
            output.extend_from_slice(&line);
            output.push(b'\n');
        }
    }
    String::from_utf8_lossy(&output).into_owned()
}

/// Versioned Studio <-> Forge3D engine adapter contract (D01).
pub const ENGINE_ADAPTER_VERSION: &str = "1.0.0";

/// C07 candidate archive and native module: Forge3D PR 369 plus the local
/// C07 defect fix 32ccbde3 (ORBIS prefill, single-encoded albedo, OIDN flat
/// C API). The earlier final, final2 and final3 wheels share the version but
/// predate those fixes, so they are rejected.
pub const C07_CANDIDATE_WHEEL_SHA256: &str =
    "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb";
pub const C07_CANDIDATE_NATIVE_SHA256: &str =
    "a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526";
pub const PINNED_CONTROL_WHEEL_SHA256: &str =
    "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5";
pub const PINNED_CONTROL_NATIVE_SHA256: &str =
    "2c821c7f9a14dc79cd69faa535309ec43e7e73f1fcd159fec8343c7cb084a3f4";
pub const PUBLIC_1531_WHEEL_SHA256: &str =
    "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71";
pub const PUBLIC_1531_NATIVE_SHA256: &str =
    "6b498e32328a039ae4db6153dccda98ba976717c6c28fcf6b7eb4ac094471ff1";
pub const EXPECTED_FRAME_RESULT_VERSION: &str = "forge3d.mapscene.frame/1";
pub const REQUIRED_NATIVE_CONTRACTS: [&str; 3] =
    ["mesh-gpu-camera/1", "sky-hdri/1", "ibl-intensity/1"];

/// Explicit versioned adapter selected strictly from verified behavior probes (D01).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EngineAdapterProfile {
    #[serde(rename = "forge3d.adapter.v1/candidate-mapscene-frame")]
    CandidateMapSceneFrame,
    #[serde(rename = "forge3d.adapter.v1/pinned-control")]
    PinnedControl,
    #[serde(rename = "forge3d.adapter.v1/public-1.53-limited")]
    Public153Limited,
    #[serde(rename = "forge3d.adapter.v1/unrecognized")]
    Unrecognized,
}

impl EngineAdapterProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CandidateMapSceneFrame => "forge3d.adapter.v1/candidate-mapscene-frame",
            Self::PinnedControl => "forge3d.adapter.v1/pinned-control",
            Self::Public153Limited => "forge3d.adapter.v1/public-1.53-limited",
            Self::Unrecognized => "forge3d.adapter.v1/unrecognized",
        }
    }

    pub fn from_probe_str(value: &str) -> Option<Self> {
        match value {
            "forge3d.adapter.v1/candidate-mapscene-frame" => Some(Self::CandidateMapSceneFrame),
            "forge3d.adapter.v1/pinned-control" => Some(Self::PinnedControl),
            "forge3d.adapter.v1/public-1.53-limited" => Some(Self::Public153Limited),
            "forge3d.adapter.v1/unrecognized" => Some(Self::Unrecognized),
            _ => None,
        }
    }
}

/// Verify a wheel archive digest against an expected C07 / control SHA-256 (D01).
pub fn verify_wheel_digest(wheel_path: &Path, expected_sha256: &str) -> Result<String, String> {
    let actual = sha256_file(wheel_path)
        .ok_or_else(|| format!("could not read wheel archive: {}", wheel_path.display()))?;
    if !actual.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!(
            "wheel digest mismatch for {}: expected {expected_sha256}, got {actual}",
            wheel_path.display()
        ));
    }
    Ok(actual)
}

/// Match a wheel archive against the bound C07 candidate, pinned control, or
/// limited public 1.53.1 SHA-256 digests (D01).
pub fn verify_known_wheel(wheel_path: &Path) -> Result<(EngineAdapterProfile, String), String> {
    let actual = sha256_file(wheel_path)
        .ok_or_else(|| format!("could not read wheel archive: {}", wheel_path.display()))?;
    for (profile, expected) in [
        (
            EngineAdapterProfile::CandidateMapSceneFrame,
            C07_CANDIDATE_WHEEL_SHA256,
        ),
        (
            EngineAdapterProfile::PinnedControl,
            PINNED_CONTROL_WHEEL_SHA256,
        ),
        (
            EngineAdapterProfile::Public153Limited,
            PUBLIC_1531_WHEEL_SHA256,
        ),
    ] {
        if actual.eq_ignore_ascii_case(expected) {
            return Ok((profile, actual));
        }
    }
    Err(format!(
        "unrecognized wheel archive digest for {}: {actual}",
        wheel_path.display()
    ))
}

/// Expected native extension SHA-256 for each bound Windows wheel profile (D01).
pub fn expected_native_sha256_for(profile: EngineAdapterProfile) -> Option<&'static str> {
    match profile {
        EngineAdapterProfile::CandidateMapSceneFrame => Some(C07_CANDIDATE_NATIVE_SHA256),
        EngineAdapterProfile::PinnedControl => Some(PINNED_CONTROL_NATIVE_SHA256),
        EngineAdapterProfile::Public153Limited => Some(PUBLIC_1531_NATIVE_SHA256),
        EngineAdapterProfile::Unrecognized => None,
    }
}

/// Mark a probed status as rejected/incompatible after a wheel or native binding failure.
fn reject_engine_for_binding_failure(status: &mut EngineStatus, reason: &str) {
    status.available = false;
    status.readiness = EngineReadiness::Incompatible;
    status.adapter_profile = EngineAdapterProfile::Unrecognized;
    for cap in status.capabilities.values_mut() {
        cap.status = CapabilityState::Unsupported;
        cap.detail = reason.to_owned();
    }
    if let Some(ref mut id) = status.identity {
        id.adapter_profile = EngineAdapterProfile::Unrecognized;
    }
    status.detail = reason.to_owned();
    status.remediation = default_remediation_for(EngineReadiness::Incompatible, reason);
}

fn configured_wheel() -> Option<String> {
    std::env::var("FORGE3D_VERIFY_WHEEL")
        .ok()
        .filter(|v| !v.trim().is_empty())
}

fn bind_render_engine(status: &mut EngineStatus, wheel: Option<&str>) -> Option<serde_json::Value> {
    if let Some(path) = wheel {
        return Some(
            enforce_wheel_binding(status, Path::new(path)).unwrap_or_else(
                |error| serde_json::json!({"verified": false, "path": path, "error": error}),
            ),
        );
    }
    if status.adapter_profile == EngineAdapterProfile::CandidateMapSceneFrame {
        let error = "C07 requires the tested wheel archive. Set FORGE3D_VERIFY_WHEEL or pass --verify-wheel.";
        reject_engine_for_binding_failure(status, error);
        return Some(serde_json::json!({"verified": false, "error": error}));
    }
    None
}

/// Cross-bind a wheel archive against the live probed engine: verifies exact wheel
/// SHA-256, adapter profile agreement, and native `_forge3d` binary SHA-256 match (D01).
///
/// On any mismatch, mutates `status` to `Incompatible` (`available = false`, 0/12
/// capabilities) so a mismatched wheel can never leave a loaded engine enabled.
pub fn enforce_wheel_binding(
    status: &mut EngineStatus,
    wheel_path: &Path,
) -> Result<serde_json::Value, String> {
    let (wheel_profile, wheel_sha256) = match verify_known_wheel(wheel_path) {
        Ok(pair) => pair,
        Err(err) => {
            reject_engine_for_binding_failure(status, &err);
            return Err(err);
        }
    };
    if !status.available || status.adapter_profile != wheel_profile {
        let err = format!(
            "wheel/engine profile mismatch: wheel {} is {} ({}), but loaded engine is {} ({})",
            wheel_path.display(),
            wheel_profile.as_str(),
            wheel_sha256,
            status.adapter_profile.as_str(),
            status.readiness.as_str()
        );
        reject_engine_for_binding_failure(status, &err);
        return Err(err);
    }
    if let Some(expected_native) = expected_native_sha256_for(wheel_profile) {
        let actual_native = status
            .identity
            .as_ref()
            .map(|id| id.native_extension_sha256.clone())
            .unwrap_or_default();
        if !is_valid_sha256_hex(&actual_native)
            || !actual_native.eq_ignore_ascii_case(expected_native)
        {
            let err = format!(
                "wheel/native extension digest mismatch for {}: expected {}, got {}",
                wheel_profile.as_str(),
                expected_native,
                if actual_native.is_empty() {
                    "<missing>"
                } else {
                    actual_native.as_str()
                }
            );
            reject_engine_for_binding_failure(status, &err);
            return Err(err);
        }
        if let Some(ref mut id) = status.identity {
            id.wheel_sha256 = Some(wheel_sha256.clone());
        }
        return Ok(serde_json::json!({
            "verified": true,
            "path": wheel_path.display().to_string(),
            "sha256": wheel_sha256,
            "adapterProfile": wheel_profile.as_str(),
            "nativeExtensionSha256": actual_native,
            "nativeMatch": true,
        }));
    }
    let err = format!(
        "wheel profile {} has no bound native extension digest",
        wheel_profile.as_str()
    );
    reject_engine_for_binding_failure(status, &err);
    Err(err)
}

/// Canonical A04 contract capabilities probed on every candidate engine.
pub const CONTRACT_CAPABILITIES: [&str; 12] = [
    "render.terrain_still",
    "render.keyed_frame",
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
];

/// Probe program: separates engine discovery from per-feature render readiness.
///
/// Every capability is verified via signature, value acceptance, or a tiny
/// isolated behavior probe. Unprobed or failing probes never make positive
/// claims. All temporary probe files live in a unique per-probe directory that
/// is removed before exit.
const PROBE_SCRIPT: &str = r##"
import collections
import hashlib
import importlib
import inspect
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

CONTRACT_VERSION = "1.0.0"
ADAPTER_VERSION = "1.0.0"
EXPECTED_FRAME_RESULT_VERSION = "forge3d.mapscene.frame/1"
REQUIRED_NATIVE_CONTRACTS = ("mesh-gpu-camera/1", "sky-hdri/1", "ibl-intensity/1")
C07_CANDIDATE_NATIVE_SHA256 = "a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526"

def _sha256_file(path_str):
    if not path_str:
        return None
    try:
        p = Path(path_str)
        if not p.is_file():
            return None
        h = hashlib.sha256()
        with p.open("rb") as handle:
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()
    except Exception:
        return None

def _write_canonical_hdr(path):
    header = b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 2\n"
    payload = bytes([180, 190, 205, 128]) * 4
    Path(path).write_bytes(header + payload)
    return header + payload

def _cap(status, probe_kind, detail):
    return {"status": status, "probeKind": probe_kind, "detail": str(detail)}

def _run_oidn_c_api_smoke(np, b, a, n):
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
    device_type = int(getattr(backend, "DEVICE_TYPE_DEFAULT", getattr(backend, "DEVICE_TYPE_CPU", 0)))
    device = new_device(device_type)
    try:
        commit_device(device)
        flt = new_filter(device, "RT")
        try:
            h, w = b.shape[:2]
            set_image(flt, "color", b, format_float3, w, h)
            set_image(flt, "albedo", a, format_float3, w, h)
            set_image(flt, "normal", n, format_float3, w, h)
            out = np.empty_like(b, dtype=np.float32)
            set_image(flt, "output", out, format_float3, w, h)
            commit_filter(flt)
            execute(flt)
            return out
        finally:
            if callable(release_filter):
                release_filter(flt)
    finally:
        if callable(release_device):
            release_device(device)

def main():
    exe = sys.executable or ""
    exe_sha = _sha256_file(exe)
    try:
        import forge3d
    except Exception as exc:
        exc_name = type(exc).__name__
        incompatible = (
            exc_name == "NativeExtensionMismatch"
            or "refuses the native extension" in str(exc)
        )
        print(json.dumps({
            "ok": False,
            "incompatible": incompatible,
            "adapterProfile": "forge3d.adapter.v1/unrecognized",
            "adapterVersion": ADAPTER_VERSION,
            "pythonExecutable": exe,
            "pythonExecutableSha256": exe_sha,
            "contractVersion": CONTRACT_VERSION,
            "detail": "import forge3d failed: %s" % (exc,),
        }))
        return
    forge3d_file = getattr(forge3d, "__file__", None)
    if forge3d_file is None:
        where = ", ".join(str(p) for p in getattr(forge3d, "__path__", []))
        print(json.dumps({
            "ok": False,
            "incompatible": True,
            "adapterProfile": "forge3d.adapter.v1/unrecognized",
            "adapterVersion": ADAPTER_VERSION,
            "pythonExecutable": exe,
            "pythonExecutableSha256": exe_sha,
            "contractVersion": CONTRACT_VERSION,
            "detail": "import forge3d found a folder without the package (%s); check PYTHONPATH" % (where,),
        }))
        return
    forge3d_file = str(Path(forge3d_file).resolve())
    forge3d_file_sha = _sha256_file(forge3d_file)
    version = getattr(forge3d, "__version__", None)
    if not version or str(version).strip().lower() in ("", "unknown"):
        try:
            from importlib.metadata import version as _package_version
            version = _package_version("forge3d")
        except Exception:
            version = "unknown"
    try:
        native = importlib.import_module("forge3d._forge3d")
        if not hasattr(native, "TerrainRenderer"):
            raise RuntimeError("the native module does not expose TerrainRenderer")
        native_file = getattr(native, "__file__", None)
        native_path = str(Path(native_file).resolve()) if native_file else ""
        native_sha = _sha256_file(native_path)
        raw_contracts = getattr(native, "__contracts__", None)
        native_contracts = [str(c) for c in raw_contracts] if raw_contracts is not None else []
    except Exception as exc:
        print(json.dumps({
            "ok": False,
            "incompatible": True,
            "adapterProfile": "forge3d.adapter.v1/unrecognized",
            "adapterVersion": ADAPTER_VERSION,
            "version": version,
            "pythonExecutable": exe,
            "pythonExecutableSha256": exe_sha,
            "forge3dFile": forge3d_file,
            "forge3dFileSha256": forge3d_file_sha,
            "contractVersion": CONTRACT_VERSION,
            "detail": "forge3d native module could not be loaded: %s" % (exc,),
        }))
        return
    try:
        import rasterio
        from rasterio import Env as RasterioEnv, open as rasterio_open
        from PIL import Image
    except Exception as exc:
        print(json.dumps({
            "ok": False,
            "incompatible": False,
            "adapterProfile": "forge3d.adapter.v1/unrecognized",
            "adapterVersion": ADAPTER_VERSION,
            "version": version,
            "pythonExecutable": exe,
            "pythonExecutableSha256": exe_sha,
            "forge3dFile": forge3d_file,
            "forge3dFileSha256": forge3d_file_sha,
            "nativeExtensionPath": native_path,
            "nativeExtensionSha256": native_sha,
            "nativeContracts": native_contracts,
            "contractVersion": CONTRACT_VERSION,
            "detail": "Studio requires rasterio and Pillow: %s" % (exc,),
        }))
        return

    backend = adapter = driver = driver_version = None
    software = False
    try:
        probe = forge3d.device_probe()
        if isinstance(probe, dict):
            backend = probe.get("backend")
            adapter = (
                probe.get("name")
                or probe.get("adapter_name")
                or probe.get("adapter")
                or probe.get("device_type")
            )
            driver = probe.get("driver")
            driver_version = probe.get("driver_info") or probe.get("driver_version")
            software = bool(probe.get("software_fallback"))
            if software:
                print("STUDIO_PROBE_SOFTWARE_RENDERER", flush=True)
    except Exception:
        pass

    features = None
    try:
        granted = forge3d.capabilities().get("granted")
        if isinstance(granted, list):
            features = sorted(str(name) for name in granted)
    except Exception:
        pass

    try:
        from forge3d._viewer_binary import find_viewer_binary
        import forge3d.viewer as viewer
        binary = find_viewer_binary(viewer.__file__)
    except Exception:
        binary = None

    has_frame_module = False
    try:
        import forge3d.map_scene_frame as _msf
        has_frame_module = getattr(_msf, "FRAME_RESULT_VERSION", None) == EXPECTED_FRAME_RESULT_VERSION
    except Exception:
        has_frame_module = False

    caps = {
        "render.terrain_still": _cap("unknown", "import_and_gpu_device", "not probed"),
        "render.keyed_frame": _cap("unknown", "contract_policy", "not probed"),
        "mesh.camera_projection": _cap("unknown", "signature_and_behavior", "not probed"),
        "io.write_hdr": _cap("unknown", "symbol_and_bytes", "not probed"),
        "sky.hdri_backdrop": _cap("unknown", "validation_and_behavior", "not probed"),
        "lighting.ibl_intensity": _cap("unknown", "behavior_probe", "not probed"),
        "frame.in_memory_aov": _cap("unknown", "behavior_probe", "not probed"),
        "frame.terrain_projection": _cap("unknown", "behavior_probe", "not probed"),
        "aov.albedo": _cap("unknown", "behavior_probe", "not probed"),
        "aov.normal": _cap("unknown", "behavior_probe", "not probed"),
        "aov.depth": _cap("unknown", "behavior_probe", "not probed"),
        "denoise.oidn_runtime": _cap("unknown", "runtime_probe", "not probed"),
    }

    frame_result_version = None
    used_legacy_aov_frame = False
    probe_dir = Path(tempfile.mkdtemp(prefix="forge3d-studio-probe-"))
    try:
        import numpy as np

        hdr_path = probe_dir / "probe_env.hdr"
        canonical_bytes = _write_canonical_hdr(hdr_path)

        # 1. io.write_hdr (symbol + exact canonical RGBE bytes)
        try:
            import forge3d.io as fio
            write_hdr = getattr(fio, "write_hdr", None)
            if not callable(write_hdr):
                caps["io.write_hdr"] = _cap("unsupported", "symbol_and_bytes", "forge3d.io.write_hdr is absent")
            else:
                out_hdr = probe_dir / "canonical_check.hdr"
                arr = np.full((2, 2, 3), [180.0 / 256.0, 190.0 / 256.0, 205.0 / 256.0], dtype=np.float32)
                write_hdr(out_hdr, arr)
                actual = out_hdr.read_bytes()
                if actual == canonical_bytes:
                    caps["io.write_hdr"] = _cap("verified", "symbol_and_bytes", "write_hdr matches canonical RGBE bytes")
                else:
                    caps["io.write_hdr"] = _cap("unsupported", "symbol_and_bytes", "write_hdr bytes diverge from canonical RGBE fixture")
        except Exception as exc:
            caps["io.write_hdr"] = _cap("unsupported", "symbol_and_bytes", "write_hdr probe failed: %s" % (exc,))

        # 2. sky.hdri_backdrop (value acceptance for SkySettings(model="hdri"))
        try:
            from forge3d.terrain_params import SkySettings
            sky = SkySettings(
                enabled=True,
                model="hdri",
                aerial_perspective=False,
                turbidity=2.0,
                sky_exposure=0.7,
            )
            if (
                getattr(sky, "model", None) == "hdri"
                and abs(float(getattr(sky, "sky_exposure", -1.0)) - 0.7) < 1e-6
                and abs(float(getattr(sky, "turbidity", -1.0)) - 2.0) < 1e-6
                and not bool(getattr(sky, "aerial_perspective", True))
            ):
                caps["sky.hdri_backdrop"] = _cap("verified", "validation_and_behavior", "SkySettings accepts model='hdri' with independent sky_exposure")
            else:
                caps["sky.hdri_backdrop"] = _cap("unsupported", "validation_and_behavior", "SkySettings normalized or dropped model='hdri' fields")
        except Exception as exc:
            caps["sky.hdri_backdrop"] = _cap("unsupported", "validation_and_behavior", "SkySettings(model='hdri') rejected: %s" % (exc,))

        # 3. lighting.ibl_intensity (behavior probe on _TerrainRenderResources.env_maps + _terrain_resources_for_recipe)
        try:
            import forge3d.map_scene as ms
            res_cls = getattr(ms, "_TerrainRenderResources", None)
            helper_fn = getattr(ms, "_terrain_resources_for_recipe", None)
            if (
                res_cls is None
                or not callable(getattr(res_cls, "env_maps", None))
                or not callable(helper_fn)
            ):
                caps["lighting.ibl_intensity"] = _cap(
                    "unsupported",
                    "behavior_probe",
                    "_TerrainRenderResources.env_maps or _terrain_resources_for_recipe is absent",
                )
            else:
                env_sig = inspect.signature(res_cls.env_maps)
                if "intensity" not in env_sig.parameters:
                    caps["lighting.ibl_intensity"] = _cap(
                        "unsupported",
                        "behavior_probe",
                        "_TerrainRenderResources.env_maps does not accept 'intensity'",
                    )
                else:
                    seen_calls = []
                    class _FakeIBL:
                        @staticmethod
                        def from_hdr(path, *args, **kwargs):
                            val = kwargs.get("intensity", args[0] if args else 1.0)
                            seen_calls.append((str(path), float(val)))
                            return ("stub-ibl", str(path), float(val), len(seen_calls))
                    class _FakeF3d:
                        IBL = _FakeIBL
                    probe_res = res_cls.__new__(res_cls)
                    probe_res._f3d = _FakeF3d()
                    # OrderedDict works for both pinned control (dict) and C07 (OrderedDict.move_to_end)
                    probe_res._ibl_cache = collections.OrderedDict()
                    r1 = probe_res.env_maps(str(hdr_path), intensity=1.0)
                    r0 = probe_res.env_maps(str(hdr_path), intensity=0.0)
                    r1_again = probe_res.env_maps(str(hdr_path), intensity=1.0)
                    helper_src = ""
                    try:
                        helper_src = inspect.getsource(helper_fn)
                    except Exception:
                        helper_src = ""
                    forwards_intensity = (
                        "intensity=intensity" in helper_src
                        and "intensity=1.0)" not in helper_src
                    )
                    if (
                        len(seen_calls) == 2
                        and abs(seen_calls[0][1] - 1.0) < 1e-6
                        and abs(seen_calls[1][1] - 0.0) < 1e-6
                        and r1 is r1_again
                        and r1 is not r0
                        and forwards_intensity
                    ):
                        caps["lighting.ibl_intensity"] = _cap(
                            "verified",
                            "behavior_probe",
                            "env_maps honors intensity=0.0, separates cache keys, and _terrain_resources_for_recipe forwards requested intensity",
                        )
                    else:
                        caps["lighting.ibl_intensity"] = _cap(
                            "unsupported",
                            "behavior_probe",
                            "env_maps or _terrain_resources_for_recipe ignored intensity or reused stale cache: calls=%r" % (seen_calls,),
                        )
        except Exception as exc:
            caps["lighting.ibl_intensity"] = _cap("unsupported", "behavior_probe", "IBL intensity probe failed: %s" % (exc,))

        # 4. mesh.camera_projection (signature + tiny GPU draw with explicit camera)
        try:
            import forge3d.geometry as fgeom
            fn = getattr(fgeom, "instance_mesh_gpu_render", None)
            if not callable(fn):
                caps["mesh.camera_projection"] = _cap("unsupported", "signature_and_behavior", "instance_mesh_gpu_render is absent")
            else:
                params = inspect.signature(fn).parameters
                if "camera" not in params:
                    caps["mesh.camera_projection"] = _cap("unsupported", "signature_and_behavior", "instance_mesh_gpu_render does not accept 'camera' parameter")
                else:
                    mesh_cls = getattr(fgeom, "MeshBuffers", None)
                    prim = getattr(fgeom, "primitive_mesh", None)
                    probe_mesh = None
                    if callable(prim):
                        try:
                            probe_mesh = prim("cube")
                        except Exception:
                            probe_mesh = None
                    if probe_mesh is None and mesh_cls is not None:
                        try:
                            probe_mesh = mesh_cls(
                                positions=np.array([[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], dtype=np.float32),
                                normals=np.array([[0.0, 0.0, 1.0], [0.0, 0.0, 1.0], [0.0, 0.0, 1.0]], dtype=np.float32),
                                uvs=np.array([[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]], dtype=np.float32),
                                indices=np.array([0, 1, 2], dtype=np.uint32),
                            )
                        except Exception:
                            probe_mesh = None
                    if probe_mesh is None:
                        caps["mesh.camera_projection"] = _cap("unsupported", "signature_and_behavior", "could not construct probe MeshBuffers to verify native camera pass")
                    else:
                        ident = np.eye(4, dtype=np.float32).reshape(1, 16)
                        cam = {
                            "eye": [0.0, -3.0, 1.5],
                            "target": [0.0, 0.0, 0.0],
                            "up": [0.0, 0.0, 1.0],
                            "fov_deg": 45.0,
                            "near": 0.1,
                            "far": 100.0,
                        }
                        rgba = fn(probe_mesh, ident, 16, 16, camera=cam)
                        arr = np.asarray(rgba)
                        if arr.ndim == 3 and arr.shape[:2] == (16, 16) and arr.shape[2] >= 3:
                            caps["mesh.camera_projection"] = _cap("verified", "signature_and_behavior", "instance_mesh_gpu_render accepted caller camera and produced 16x16 frame")
                        else:
                            caps["mesh.camera_projection"] = _cap("unsupported", "signature_and_behavior", "instance_mesh_gpu_render returned unexpected shape %r" % (arr.shape,))
        except Exception as exc:
            caps["mesh.camera_projection"] = _cap("unsupported", "signature_and_behavior", "mesh camera probe failed: %s" % (exc,))

        # 5. render.terrain_still + frame.in_memory_aov + aov.{albedo,normal,depth} + frame.terrain_projection
        required_scene_syms = ("MapScene", "TerrainSource", "OrbitCamera", "LightingPreset", "OutputSpec")
        missing_syms = [s for s in required_scene_syms if not hasattr(forge3d, s)]
        if missing_syms:
            caps["render.terrain_still"] = _cap("unsupported", "import_and_gpu_device", "missing MapScene API symbols: %s" % (", ".join(missing_syms),))
            caps["render.keyed_frame"] = _cap("unsupported", "contract_policy", "requires render.terrain_still")
            for k in ("frame.in_memory_aov", "frame.terrain_projection", "aov.albedo", "aov.normal", "aov.depth"):
                caps[k] = _cap("unsupported", "behavior_probe", "MapScene API unavailable")
        else:
            try:
                heights = np.array(
                    [
                        [10.0, 20.0, 25.0, 15.0],
                        [20.0, 60.0, 70.0, 25.0],
                        [15.0, 55.0, 65.0, 20.0],
                        [10.0, 18.0, 22.0, 12.0],
                    ],
                    dtype=np.float32,
                )
                out_png = probe_dir / "probe_still.png"
                terrain = forge3d.TerrainSource(
                    data=heights,
                    crs="EPSG:3857",
                    metadata={
                        "source_id": "probe-dem",
                        "width": 4,
                        "height": 4,
                        "bounds": [0.0, 0.0, 400.0, 400.0],
                        "resolution": (100.0, 100.0),
                        "terrain_span": 400.0,
                        "asset_status": "fixture",
                    },
                    elevation_sampling_available=True,
                )
                scene = forge3d.MapScene(
                    terrain=terrain,
                    camera=forge3d.OrbitCamera(
                        target=(0.0, 0.0, 30.0),
                        distance=600.0,
                        azimuth_deg=90.0,
                        elevation_deg=45.0,
                        fov_deg=45.0,
                    ),
                    lighting=forge3d.LightingPreset(
                        name="probe-daylight",
                        intensity=3.0,
                        sun_direction=(0.5, 0.5, 0.7071),
                        settings={
                            "camera": {"camera_mode": "mesh:zup:north:dem"},
                            "terrain_shading_model": "lambert_physical",
                            "ibl": {"path": str(hdr_path)},
                            "renderer_config": {
                                "ibl": {"path": str(hdr_path)},
                                "gi": {"modes": ["ibl"]},
                                "lighting": {"exposure": 1.35},
                                "shadows": {"enabled": False},
                            },
                            "overlays": [],
                        },
                    ),
                    layers=[],
                    output=forge3d.OutputSpec(
                        width=64,
                        height=64,
                        format="png",
                        path=str(out_png),
                        aovs=("albedo", "normal", "depth"),
                    ),
                )
                scene.render()
                with Image.open(out_png) as img:
                    ok_img = img.size == (64, 64)
                if not ok_img:
                    raise RuntimeError("probe still had unexpected dimensions")
                caps["render.terrain_still"] = _cap("verified", "import_and_gpu_device", "MapScene rendered 64x64 probe still")
                caps["render.keyed_frame"] = _cap("verified", "contract_policy", "keyed frame supported via verified terrain still renderer")

                last_frame = getattr(scene, "last_frame", None)
                if last_frame is not None and getattr(last_frame, "version", None) == EXPECTED_FRAME_RESULT_VERSION:
                    frame_result_version = str(getattr(last_frame, "version"))
                    beauty_arr = np.asarray(last_frame.beauty)
                    if beauty_arr.shape[:2] == (64, 64):
                        caps["frame.in_memory_aov"] = _cap(
                            "verified",
                            "behavior_probe",
                            "MapScene retains versioned MapSceneFrame (%s)" % (frame_result_version,),
                        )
                        for ch in ("albedo", "normal", "depth"):
                            try:
                                if not last_frame.has_plane(ch):
                                    caps["aov." + ch] = _cap("unsupported", "behavior_probe", "MapSceneFrame missing %s plane" % (ch,))
                                else:
                                    plane = np.asarray(last_frame.plane(ch))
                                    if plane.shape[:2] == (64, 64) and bool(np.isfinite(plane).all()):
                                        caps["aov." + ch] = _cap("verified", "behavior_probe", "aligned 64x64 %s plane verified via MapSceneFrame" % (ch,))
                                    else:
                                        caps["aov." + ch] = _cap("unsupported", "behavior_probe", "%s plane shape/finiteness mismatch: %r" % (ch, plane.shape))
                            except Exception as exc:
                                caps["aov." + ch] = _cap("unsupported", "behavior_probe", "%s plane read failed: %s" % (ch, exc))
                    else:
                        caps["frame.in_memory_aov"] = _cap("unsupported", "behavior_probe", "MapSceneFrame beauty shape mismatch: %r" % (beauty_arr.shape,))
                        for ch in ("albedo", "normal", "depth"):
                            caps["aov." + ch] = _cap("unsupported", "behavior_probe", "requires valid MapSceneFrame")

                    try:
                        proj = last_frame.projection
                        tparams = getattr(proj, "params", None)
                        if (
                            proj is not None
                            and getattr(proj, "size", None) == (64, 64)
                            and callable(getattr(proj, "project_points", None))
                            and tparams is not None
                            and callable(getattr(tparams, "project_terrain_points", None))
                            and hasattr(tparams, "clip")
                        ):
                            caps["frame.terrain_projection"] = _cap("verified", "behavior_probe", "TerrainFrameProjection verified on MapSceneFrame")
                        else:
                            caps["frame.terrain_projection"] = _cap("unsupported", "behavior_probe", "MapSceneFrame projection incomplete")
                    except Exception as exc:
                        caps["frame.terrain_projection"] = _cap("unsupported", "behavior_probe", "MapSceneFrame projection unavailable: %s" % (exc,))

                    if callable(getattr(scene, "release_frame", None)):
                        scene.release_frame()
                else:
                    aov_frame = getattr(scene, "last_aov_frame", None)
                    if aov_frame is None:
                        caps["frame.in_memory_aov"] = _cap("unsupported", "behavior_probe", "MapScene retains neither last_frame nor last_aov_frame (file-only engine)")
                        caps["aov.albedo"] = _cap("unsupported", "behavior_probe", "requires frame.in_memory_aov")
                        caps["aov.normal"] = _cap("unsupported", "behavior_probe", "requires frame.in_memory_aov")
                        caps["aov.depth"] = _cap("unsupported", "behavior_probe", "requires frame.in_memory_aov")
                    else:
                        used_legacy_aov_frame = True
                        caps["frame.in_memory_aov"] = _cap("verified", "behavior_probe", "MapScene retains per-render last_aov_frame")
                        for ch in ("albedo", "normal", "depth"):
                            try:
                                has_flag = bool(getattr(aov_frame, "has_" + ch, False))
                                getter = getattr(aov_frame, ch, None)
                                if not has_flag or not callable(getter):
                                    caps["aov." + ch] = _cap("unsupported", "behavior_probe", "last_aov_frame missing %s plane" % (ch,))
                                else:
                                    plane = np.asarray(getter())
                                    if plane.shape[:2] == (64, 64) and bool(np.isfinite(plane).all()):
                                        caps["aov." + ch] = _cap("verified", "behavior_probe", "aligned 64x64 %s AOV verified" % (ch,))
                                    else:
                                        caps["aov." + ch] = _cap("unsupported", "behavior_probe", "%s AOV shape/finiteness mismatch: %r" % (ch, plane.shape))
                            except Exception as exc:
                                caps["aov." + ch] = _cap("unsupported", "behavior_probe", "%s AOV read failed: %s" % (ch, exc))

                    # D01/D03: Never invoke private _build_mapscene_terrain_params fallback to claim projection.
                    tparams = getattr(scene, "last_terrain_params", None)
                    if tparams is not None and callable(getattr(tparams, "project_terrain_points", None)) and hasattr(tparams, "clip"):
                        caps["frame.terrain_projection"] = _cap("verified", "behavior_probe", "MapScene.last_terrain_params resolved with project_terrain_points and clip")
                    else:
                        caps["frame.terrain_projection"] = _cap("unsupported", "behavior_probe", "MapScene does not expose per-render terrain projection (file-only engine)")
            except Exception as exc:
                caps["render.terrain_still"] = _cap("unsupported", "import_and_gpu_device", "MapScene probe render failed: %s" % (exc,))
                caps["render.keyed_frame"] = _cap("unsupported", "contract_policy", "requires render.terrain_still")
                for k in ("frame.in_memory_aov", "frame.terrain_projection", "aov.albedo", "aov.normal", "aov.depth"):
                    caps[k] = _cap("unsupported", "behavior_probe", "MapScene probe render failed")

        # 6. denoise.oidn_runtime (runtime probe + 8x8 linear smoke run)
        denoise = False
        try:
            from forge3d.denoise_oidn import oidn_available, oidn_denoise
            if not bool(oidn_available()):
                caps["denoise.oidn_runtime"] = _cap("unsupported", "runtime_probe", "oidn_available() returned False")
            else:
                b = np.full((8, 8, 3), 0.5, dtype=np.float32)
                a = np.full((8, 8, 3), 0.5, dtype=np.float32)
                n = np.zeros((8, 8, 3), dtype=np.float32)
                n[..., 2] = 1.0
                try:
                    out_d = np.asarray(oidn_denoise(b, a, n, hdr=False, quality="high"))
                except RuntimeError as exc:
                    if "does not expose a filter constructor" in str(exc):
                        out_d = np.asarray(_run_oidn_c_api_smoke(np, b, a, n))
                    else:
                        raise
                if out_d.shape == (8, 8, 3) and bool(np.isfinite(out_d).all()):
                    denoise = True
                    caps["denoise.oidn_runtime"] = _cap("verified", "runtime_probe", "OIDN runtime denoised 8x8 linear probe")
                else:
                    caps["denoise.oidn_runtime"] = _cap("unsupported", "runtime_probe", "OIDN returned unexpected output shape or non-finite samples")
        except Exception as exc:
            caps["denoise.oidn_runtime"] = _cap("unsupported", "runtime_probe", "OIDN unavailable: %s" % (exc,))
    finally:
        shutil.rmtree(probe_dir, ignore_errors=True)

    # D01: Reject falsely compatible candidates that declare native contracts or
    # MapSceneFrame yet fail the corresponding behavior probes.
    falsely_compatible_reasons = []
    if native_contracts or has_frame_module:
        missing_declared = [c for c in REQUIRED_NATIVE_CONTRACTS if c not in native_contracts]
        if missing_declared:
            falsely_compatible_reasons.append("incomplete native contracts: missing %s" % (", ".join(missing_declared),))
        contract_to_cap = {
            "mesh-gpu-camera/1": "mesh.camera_projection",
            "sky-hdri/1": "sky.hdri_backdrop",
            "ibl-intensity/1": "lighting.ibl_intensity",
        }
        for contract_name, cap_name in contract_to_cap.items():
            if contract_name in native_contracts and caps[cap_name]["status"] != "verified":
                falsely_compatible_reasons.append(
                    "declared native contract %s failed behavior probe %s (%s)"
                    % (contract_name, cap_name, caps[cap_name]["detail"])
                )
        if has_frame_module and (
            frame_result_version != EXPECTED_FRAME_RESULT_VERSION
            or caps["frame.in_memory_aov"]["status"] != "verified"
            or caps["frame.terrain_projection"]["status"] != "verified"
        ):
            falsely_compatible_reasons.append("declared MapSceneFrame failed frame/projection behavior probe")

    still_ok = caps["render.terrain_still"]["status"] == "verified"
    core_engine_caps = (
        "render.terrain_still",
        "render.keyed_frame",
        "mesh.camera_projection",
        "io.write_hdr",
        "sky.hdri_backdrop",
        "lighting.ibl_intensity",
        "frame.in_memory_aov",
        "frame.terrain_projection",
        "aov.albedo",
        "aov.normal",
        "aov.depth",
    )
    core_ok = all(caps[c]["status"] == "verified" for c in core_engine_caps)
    all_verified = all(entry["status"] == "verified" for entry in caps.values())

    if falsely_compatible_reasons:
        still_ok = False
        readiness = "incompatible"
        adapter_profile = "forge3d.adapter.v1/unrecognized"
        detail = "falsely compatible candidate rejected: " + "; ".join(falsely_compatible_reasons)
        for k in caps:
            caps[k] = _cap("unsupported", "contract_mismatch", detail)
    elif not still_ok:
        readiness = "incompatible"
        adapter_profile = "forge3d.adapter.v1/unrecognized"
        detail = "engine incompatible: " + caps["render.terrain_still"]["detail"]
    else:
        if core_ok and frame_result_version == EXPECTED_FRAME_RESULT_VERSION and all(c in native_contracts for c in REQUIRED_NATIVE_CONTRACTS):
            adapter_profile = "forge3d.adapter.v1/candidate-mapscene-frame"
        elif core_ok and used_legacy_aov_frame:
            adapter_profile = "forge3d.adapter.v1/pinned-control"
        elif str(version or "").startswith("1.53"):
            adapter_profile = "forge3d.adapter.v1/public-1.53-limited"
        else:
            adapter_profile = "forge3d.adapter.v1/unrecognized"

        if all_verified and adapter_profile in (
            "forge3d.adapter.v1/candidate-mapscene-frame",
            "forge3d.adapter.v1/pinned-control",
        ):
            readiness = "verified"
            detail = "engine verified (%s; all contract capabilities ready)" % (adapter_profile,)
        else:
            missing_caps = sorted(k for k, v in caps.items() if v["status"] != "verified")
            readiness = "limited"
            detail = "engine limited (%s; basic terrain stills ready; unavailable: %s)" % (
                adapter_profile,
                ", ".join(missing_caps) if missing_caps else "unrecognized adapter",
            )

    print(json.dumps({
        "ok": still_ok,
        "incompatible": not still_ok,
        "falselyCompatible": bool(falsely_compatible_reasons),
        "readiness": readiness,
        "adapterProfile": adapter_profile,
        "adapterVersion": ADAPTER_VERSION,
        "frameResultVersion": frame_result_version,
        "nativeContracts": native_contracts,
        "c07NativeMatch": bool(native_sha and native_sha.lower() == C07_CANDIDATE_NATIVE_SHA256),
        "version": version,
        "viewer": binary,
        "detail": detail,
        "backend": backend,
        "adapter": adapter,
        "driver": driver,
        "driverVersion": driver_version,
        "software": software,
        "denoise": denoise,
        "features": features,
        "pythonExecutable": exe,
        "pythonExecutableSha256": exe_sha,
        "forge3dFile": forge3d_file,
        "forge3dFileSha256": forge3d_file_sha,
        "nativeExtensionPath": native_path,
        "nativeExtensionSha256": native_sha,
        "contractVersion": CONTRACT_VERSION,
        "capabilities": caps,
    }))

main()
"##;

/// Sample a local DEM in the same physical units as the Gallery preview.
pub(crate) const PREVIEW_SCRIPT: &str = concat!(
    include_str!("studio_cog.py"),
    "\n",
    r#"
import json, os, sys

# The sampler uses reductions and partitioning. Extra BLAS workers only reserve memory here.
os.environ["OPENBLAS_NUM_THREADS"] = "1"

path = sys.argv[1]
resolution = max(8, min(256, int(sys.argv[2])))
try:
    preview, _, source = read_dem_overview(path, resolution, preview_error="the DEM contains no valid elevation samples")
    print(json.dumps({**source, **preview}))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "the DEM could not be read: %s" % (exc,)}))
"#
);

/// High-level render readiness separated from discovery (B01).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EngineReadiness {
    Missing,
    Incompatible,
    Limited,
    Verified,
}

impl EngineReadiness {
    pub fn exit_code(self) -> i32 {
        match self {
            Self::Verified => 0,
            Self::Missing => 1,
            Self::Limited => 2,
            Self::Incompatible => 3,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Incompatible => "incompatible",
            Self::Limited => "limited",
            Self::Verified => "verified",
        }
    }
}

/// Per-capability probe verdict (unprobed capabilities stay `Unknown`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityState {
    Verified,
    Unsupported,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityProbe {
    pub status: CapabilityState,
    pub probe_kind: String,
    pub detail: String,
}

/// Cryptographically bound engine identity tying probe claims to exact binaries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineIdentity {
    pub python_executable: String,
    pub python_executable_sha256: Option<String>,
    pub package_version: String,
    pub forge3d_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forge3d_file_sha256: Option<String>,
    pub native_extension_path: String,
    pub native_extension_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wheel_sha256: Option<String>,
    pub adapter_profile: EngineAdapterProfile,
    pub adapter_version: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub native_contracts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_result_version: Option<String>,
    #[serde(default)]
    pub c07_native_match: bool,
    pub adapter: String,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_version: Option<String>,
    pub contract_version: String,
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub available: bool,
    pub readiness: EngineReadiness,
    pub adapter_profile: EngineAdapterProfile,
    pub adapter_version: String,
    pub contract_version: String,
    /// Interpreter that was probed (the one Rendered mode will use).
    pub python: String,
    /// Exact `PYTHONPATH` used by the successful probe. The renderer reuses
    /// it, so a broken checkout cannot shadow the installed wheel at render
    /// time after the probe fell back to that wheel.
    #[serde(skip)]
    pub(crate) python_path: Option<String>,
    /// Observed process environment variables at probe time so an environment
    /// change invalidates cached probe results before the next admission (D01).
    #[serde(skip)]
    pub(crate) probed_env_python: Option<String>,
    #[serde(skip)]
    pub(crate) probed_env_python_path: Option<String>,
    #[serde(skip)]
    pub(crate) probed_search_path: Option<std::ffi::OsString>,
    #[serde(skip)]
    pub(crate) probed_wheel: Option<String>,
    pub package_version: Option<String>,
    pub viewer_binary: Option<String>,
    /// wgpu backend the engine selected, when the probe could reach the GPU.
    pub backend: Option<String>,
    /// Adapter name — the GPU actually rendering.
    pub adapter: Option<String>,
    /// True when the interpreter can denoise with OIDN (the `denoise` extra).
    pub denoise: Option<bool>,
    /// True when the engine is running on a software (CPU) adapter — the
    /// status bar must not present that as GPU rendering.
    pub software: Option<bool>,
    /// Device features the adapter actually granted (`forge3d.capabilities()`
    /// `granted`), sorted. `None` when the probe could not ask.
    pub features: Option<Vec<String>>,
    /// Cryptographic identity of interpreter, package, native binary, driver and contract.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<EngineIdentity>,
    /// Per-capability probe evidence keyed by A04 contract capability ID.
    pub capabilities: BTreeMap<String, CapabilityProbe>,
    /// Actionable remediation guidance when missing, incompatible or limited.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    /// Always present: what is missing, or what is ready.
    pub detail: String,
}

impl EngineStatus {
    pub fn capability_state(&self, capability: &str) -> CapabilityState {
        self.capabilities
            .get(capability)
            .map(|probe| probe.status)
            .unwrap_or(CapabilityState::Unknown)
    }

    pub fn is_capability_verified(&self, capability: &str) -> bool {
        self.available && self.capability_state(capability) == CapabilityState::Verified
    }

    #[cfg(test)]
    pub fn verified_capabilities(&self) -> Vec<String> {
        if !self.available {
            return Vec::new();
        }
        self.capabilities
            .iter()
            .filter(|(_, v)| v.status == CapabilityState::Verified)
            .map(|(k, _)| k.clone())
            .collect()
    }

    pub fn fingerprint(&self) -> Option<&str> {
        self.identity.as_ref().map(|id| id.fingerprint.as_str())
    }

    /// Build the A04 contract `engineIdentity` JSON object for receipts and sidecars.
    pub fn contract_engine_identity_json(&self) -> serde_json::Value {
        if let Some(id) = &self.identity {
            let native_sha = if is_valid_sha256_hex(&id.native_extension_sha256) {
                id.native_extension_sha256.clone()
            } else {
                "0".repeat(64)
            };
            let mut obj = serde_json::json!({
                "pythonExecutable": non_empty_or(&id.python_executable, &self.python),
                "packageVersion": non_empty_or(&id.package_version, "unknown"),
                "forge3dFile": non_empty_or(&id.forge3d_file, "unknown"),
                "nativeExtensionPath": non_empty_or(&id.native_extension_path, "unknown"),
                "nativeExtensionSha256": native_sha,
                "adapterProfile": id.adapter_profile.as_str(),
                "adapterVersion": non_empty_or(&id.adapter_version, ENGINE_ADAPTER_VERSION),
                "nativeContracts": id.native_contracts,
                "frameResultVersion": id.frame_result_version,
                "c07NativeMatch": id.c07_native_match,
                "adapter": non_empty_or(&id.adapter, "unknown"),
                "backend": non_empty_or(&id.backend, "unknown"),
                "driverVersion": id.driver_version,
                "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
            });
            if let Some(wheel) = &id.wheel_sha256 {
                if is_valid_sha256_hex(wheel) {
                    obj["wheelSha256"] = serde_json::json!(wheel);
                }
            }
            obj
        } else {
            serde_json::json!({
                "pythonExecutable": non_empty_or(&self.python, "unknown"),
                "packageVersion": self.package_version.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown"),
                "forge3dFile": "unknown",
                "nativeExtensionPath": "unknown",
                "nativeExtensionSha256": "0".repeat(64),
                "adapterProfile": self.adapter_profile.as_str(),
                "adapterVersion": non_empty_or(&self.adapter_version, ENGINE_ADAPTER_VERSION),
                "nativeContracts": [],
                "frameResultVersion": serde_json::Value::Null,
                "c07NativeMatch": false,
                "adapter": self.adapter.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown"),
                "backend": self.backend.as_deref().filter(|s| !s.is_empty()).unwrap_or("unknown"),
                "driverVersion": serde_json::Value::Null,
                "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
            })
        }
    }
}

fn non_empty_or<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    if value.trim().is_empty() {
        fallback
    } else {
        value
    }
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn sha256_file(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let read = file.read(&mut buf).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Some(hex)
}

#[allow(clippy::too_many_arguments)]
fn compute_identity_fingerprint(
    python_executable: &str,
    python_sha: Option<&str>,
    python_path: Option<&str>,
    forge3d_file: &str,
    forge3d_file_sha: Option<&str>,
    native_path: &str,
    native_sha: &str,
    adapter_profile: EngineAdapterProfile,
    adapter_version: &str,
    adapter: &str,
    backend: &str,
    driver_version: Option<&str>,
    contract_version: &str,
) -> String {
    let mut hasher = Sha256::new();
    for part in [
        python_executable,
        &std::env::var("PATH").unwrap_or_default(),
        python_sha.unwrap_or(""),
        python_path.unwrap_or(""),
        forge3d_file,
        forge3d_file_sha.unwrap_or(""),
        native_path,
        native_sha,
        adapter_profile.as_str(),
        adapter_version,
        adapter,
        backend,
        driver_version.unwrap_or(""),
        contract_version,
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn default_unknown_capabilities(reason: &str) -> BTreeMap<String, CapabilityProbe> {
    let mut caps = BTreeMap::new();
    for &cap in &CONTRACT_CAPABILITIES {
        caps.insert(
            cap.to_owned(),
            CapabilityProbe {
                status: CapabilityState::Unknown,
                probe_kind: "unprobed".to_owned(),
                detail: reason.to_owned(),
            },
        );
    }
    caps
}

#[cfg(windows)]
fn windows_engine_guidance() -> String {
    // The public and qualified wheels share a version. Only a verified archive
    // identifies the build whose native extension Studio expects.
    format!(
        "Ask the release owner for forge3d-1.53.1-cp310-abi3-win_amd64.whl. \
         Verify SHA-256 {C07_CANDIDATE_WHEEL_SHA256} before installing that file \
         with rasterio and Pillow in a dedicated Python environment. \
         Set FORGE3D_STUDIO_PYTHON to its python.exe and FORGE3D_VERIFY_WHEEL \
         to the full path of the verified .whl. From the Studio folder, run \
         .\\forge3d-studio-shell.exe --engine-check and restart Studio."
    )
}

fn default_remediation_for(readiness: EngineReadiness, detail: &str) -> Option<String> {
    match readiness {
        EngineReadiness::Verified => None,
        #[cfg(windows)]
        EngineReadiness::Missing | EngineReadiness::Incompatible => {
            Some(format!("{detail}. {}", windows_engine_guidance()))
        }
        #[cfg(not(windows))]
        EngineReadiness::Missing => Some(format!(
            "{detail}. Install forge3d, rasterio and Pillow in a dedicated Python environment and set FORGE3D_STUDIO_PYTHON to that interpreter."
        )),
        #[cfg(not(windows))]
        EngineReadiness::Incompatible => Some(format!(
            "{detail}. Select a compatible Forge3D wheel (not an unbuilt folder or corrupt native binary) via FORGE3D_STUDIO_PYTHON."
        )),
        EngineReadiness::Limited => Some(
            "Basic terrain stills are supported on this engine, but unverified advanced features (meshes, HDRI backdrop, non-default IBL, AOVs, denoise, or map plates) are blocked until a qualified Forge3D engine build is selected.".to_owned(),
        ),
    }
}

pub struct Forge3dState {
    engine: std::sync::Mutex<Option<EngineStatus>>,
    /// Coalesces concurrent `probe()` calls so startup and viewport preview
    /// never stampede multiple cold GPU+OIDN probe subprocesses at once.
    probe_lock: std::sync::Mutex<()>,
    /// Resolved default DEM plus its measured metadata (sampling is not free).
    terrain_cache: std::sync::Mutex<Option<(String, studio_core::TerrainSeed)>>,
}

impl Default for Forge3dState {
    fn default() -> Self {
        Self::new()
    }
}

impl Forge3dState {
    pub fn new() -> Self {
        Self {
            engine: std::sync::Mutex::new(None),
            probe_lock: std::sync::Mutex::new(()),
            terrain_cache: std::sync::Mutex::new(None),
        }
    }

    /// Returns false if interpreter, package, native extension bytes, OR
    /// interpreter environment variables (`FORGE3D_STUDIO_PYTHON` / `PYTHONPATH`)
    /// changed since this status was probed — even if the package version string
    /// did not change (B01 DoD #3 / D01 DoD #2).
    pub fn is_status_fresh(status: &EngineStatus) -> bool {
        let wheel = configured_wheel();
        if status.probed_wheel != wheel || status.probed_search_path != std::env::var_os("PATH") {
            return false;
        }
        if let Some(id) = &status.identity {
            if let Some(expected) = &id.wheel_sha256 {
                if wheel
                    .as_deref()
                    .is_none_or(|path| verify_wheel_digest(Path::new(path), expected).is_err())
                {
                    return false;
                }
            }
        }
        let current_env_python = std::env::var("FORGE3D_STUDIO_PYTHON")
            .ok()
            .filter(|v| !v.trim().is_empty());
        if current_env_python != status.probed_env_python {
            return false;
        }
        let current_env_python_path = std::env::var("PYTHONPATH")
            .ok()
            .filter(|v| !v.trim().is_empty());
        if current_env_python_path != status.probed_env_python_path {
            return false;
        }
        let Some(identity) = &status.identity else {
            return true;
        };
        if let Some(expected_py_sha) = identity.python_executable_sha256.as_deref() {
            if is_valid_sha256_hex(expected_py_sha) {
                let current_py_sha = sha256_file(Path::new(&identity.python_executable));
                if current_py_sha.as_deref() != Some(expected_py_sha) {
                    return false;
                }
            }
        }
        if is_valid_sha256_hex(&identity.native_extension_sha256)
            && !identity.native_extension_path.is_empty()
        {
            let current_native_sha = sha256_file(Path::new(&identity.native_extension_path));
            if current_native_sha.as_deref() != Some(identity.native_extension_sha256.as_str()) {
                return false;
            }
        }
        if !identity.forge3d_file.is_empty() {
            let f3d_path = Path::new(&identity.forge3d_file);
            if !f3d_path.is_file() {
                return false;
            }
            if let Some(expected_pkg_sha) = identity.forge3d_file_sha256.as_deref() {
                if is_valid_sha256_hex(expected_pkg_sha)
                    && sha256_file(f3d_path).as_deref() != Some(expected_pkg_sha)
                {
                    return false;
                }
            }
        }
        true
    }

    /// Drop any cached engine probe (e.g. after environment or binary changes).
    pub fn invalidate(&self) {
        if let Ok(mut guard) = self.engine.lock() {
            *guard = None;
        }
    }

    /// Seed the cached engine status for deterministic end-to-end native tests.
    #[cfg(test)]
    pub(crate) fn set_cached_engine_for_test(&self, status: EngineStatus) {
        if let Ok(mut guard) = self.engine.lock() {
            *guard = Some(status);
        }
    }

    /// Verify the live engine identity against an optional expected fingerprint
    /// (recorded at enqueue time). If binaries changed on disk, invalidates the
    /// cache and re-probes; if the fingerprint disagrees with `expected`, blocks
    /// stale admission.
    pub fn verify_engine_for_admission(
        &self,
        expected_fingerprint: Option<&str>,
    ) -> Result<EngineStatus, Box<(EngineStatus, String)>> {
        // probe(false) verifies cached bytes and re-probes on any change.
        let status = self.probe(false);
        if let Some(expected) = expected_fingerprint {
            if !expected.is_empty() && status.fingerprint() != Some(expected) {
                return Err(Box::new((
                    status,
                    "Engine identity changed after render was queued; re-verify and resubmit."
                        .to_owned(),
                )));
            }
        }
        Ok(status)
    }

    /// A render retry may discover a dependency installed since Studio started.
    pub fn ready_render_engine(&self) -> Result<EngineStatus, String> {
        let status = self.probe(false);
        if status.available {
            return Ok(status);
        }
        self.invalidate();
        let refreshed = self.probe(true);
        if refreshed.available {
            Ok(refreshed)
        } else {
            Err(refreshed.detail)
        }
    }

    /// Find an interpreter that can compute a solar position. This deliberately
    /// does not require Rasterio, Pillow, a viewer binary, or a GPU.
    pub fn solar_engine(&self) -> Result<EngineStatus, String> {
        let mut best: Option<EngineStatus> = None;
        for python in interpreter_candidates() {
            for python_path in python_path_candidates() {
                match probe_interpreter_with_script(
                    &python,
                    python_path.as_deref(),
                    SOLAR_PROBE_SCRIPT,
                ) {
                    Ok(status) if status.available => return Ok(status),
                    Ok(status) => {
                        if best.is_none() {
                            best = Some(status);
                        }
                    }
                    Err(detail) => {
                        if best.is_none() {
                            best = Some(engine_status_from_probe(
                                &python,
                                python_path.clone(),
                                &serde_json::json!({"ok": false, "detail": detail}),
                            ));
                        }
                    }
                }
            }
        }
        Err(best
            .map(|status| status.detail)
            .unwrap_or_else(|| "no Python interpreter was found".to_owned()))
    }

    /// Fast interpreter resolution for pure data-reading helpers (DEM previews,
    /// orthophoto drapes, vector/polygon/graticule geometry) that only need
    /// `rasterio` / `PIL` / `pyproj` and must not block viewport readiness on a
    /// cold GPU + OIDN render capability probe.
    pub fn data_engine(&self) -> EngineStatus {
        if let Some(cached) = self.engine.lock().ok().and_then(|guard| guard.clone()) {
            if Self::is_status_fresh(&cached) {
                return cached;
            }
        }
        let python_path = python_path_candidates().into_iter().flatten().next();
        let candidates = interpreter_candidates();
        let chosen = candidates
            .iter()
            .find(|cand| {
                let p = Path::new(cand.as_str());
                p.is_absolute() && p.is_file()
            })
            .cloned()
            .or_else(|| candidates.into_iter().next());
        if let Some(python) = chosen {
            let (probed_env_python, probed_env_python_path) = current_probed_env_vars();
            return EngineStatus {
                available: true,
                readiness: EngineReadiness::Limited,
                adapter_profile: EngineAdapterProfile::Unrecognized,
                adapter_version: ENGINE_ADAPTER_VERSION.to_owned(),
                contract_version: studio_core::renderer_contract::CONTRACT_VERSION.to_owned(),
                python,
                python_path,
                package_version: None,
                adapter: None,
                backend: None,
                viewer_binary: None,
                detail: "fast data helper interpreter".to_owned(),
                remediation: None,
                denoise: None,
                software: None,
                features: None,
                capabilities: BTreeMap::new(),
                identity: None,
                probed_env_python,
                probed_env_python_path,
                probed_wheel: configured_wheel(),
                probed_search_path: std::env::var_os("PATH"),
            };
        }
        self.probe(false)
    }

    /// Wait for an engine check that is already running. Never starts one.
    pub(crate) fn finish_running_probe(&self) {
        drop(
            self.probe_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        );
    }

    /// Probe the engine once and cache the result. Automatically invalidates
    /// cached results if the interpreter or native extension bytes changed.
    pub fn probe(&self, force: bool) -> EngineStatus {
        if !force {
            if let Some(cached) = self.engine.lock().ok().and_then(|guard| guard.clone()) {
                if Self::is_status_fresh(&cached) {
                    return cached;
                }
            }
        }

        let _single_flight = self.probe_lock.lock().unwrap_or_else(|e| e.into_inner());
        if !force {
            if let Some(cached) = self.engine.lock().ok().and_then(|guard| guard.clone()) {
                if Self::is_status_fresh(&cached) {
                    return cached;
                }
                self.invalidate();
            }
        }

        // Keep the *most informative* failure, not the last one: an interpreter
        // that imports forge3d but is incompatible is far more useful than
        // "python3: no module named forge3d".
        let mut best: Option<EngineStatus> = None;

        for python in interpreter_candidates() {
            for python_path in python_path_candidates() {
                match probe_interpreter(&python, python_path.as_deref()) {
                    Ok(mut status) => {
                        bind_render_engine(&mut status, configured_wheel().as_deref());
                        if status.readiness == EngineReadiness::Verified {
                            if let Ok(mut guard) = self.engine.lock() {
                                *guard = Some(status.clone());
                            }
                            return status;
                        }
                        if best
                            .as_ref()
                            .map(|current| candidate_rank(&status) > candidate_rank(current))
                            .unwrap_or(true)
                        {
                            best = Some(status);
                        }
                    }
                    Err(detail) => {
                        if best.is_none() {
                            let incompatible = detail.contains("invalid JSON")
                                || detail.contains("did not answer");
                            let readiness = if incompatible {
                                EngineReadiness::Incompatible
                            } else {
                                EngineReadiness::Missing
                            };
                            let (probed_env_python, probed_env_python_path) =
                                current_probed_env_vars();
                            best = Some(EngineStatus {
                                available: false,
                                readiness,
                                adapter_profile: EngineAdapterProfile::Unrecognized,
                                adapter_version: ENGINE_ADAPTER_VERSION.to_owned(),
                                contract_version: studio_core::renderer_contract::CONTRACT_VERSION
                                    .to_owned(),
                                python: python.clone(),
                                python_path: None,
                                probed_env_python,
                                probed_env_python_path,
                                probed_search_path: std::env::var_os("PATH"),
                                probed_wheel: configured_wheel(),
                                package_version: None,
                                viewer_binary: None,
                                backend: None,
                                adapter: None,
                                denoise: None,
                                software: None,
                                features: None,
                                identity: None,
                                capabilities: default_unknown_capabilities(&detail),
                                remediation: default_remediation_for(readiness, &detail),
                                detail,
                            });
                        }
                    }
                }
            }
        }

        let last = best.unwrap_or_else(|| {
            let detail = "no Python interpreter was found".to_owned();
            let (probed_env_python, probed_env_python_path) = current_probed_env_vars();
            EngineStatus {
                available: false,
                readiness: EngineReadiness::Missing,
                adapter_profile: EngineAdapterProfile::Unrecognized,
                adapter_version: ENGINE_ADAPTER_VERSION.to_owned(),
                contract_version: studio_core::renderer_contract::CONTRACT_VERSION.to_owned(),
                python: "python3".to_owned(),
                python_path: None,
                probed_env_python,
                probed_env_python_path,
                probed_search_path: std::env::var_os("PATH"),
                probed_wheel: configured_wheel(),
                package_version: None,
                viewer_binary: None,
                backend: None,
                adapter: None,
                denoise: None,
                software: None,
                features: None,
                identity: None,
                capabilities: default_unknown_capabilities(&detail),
                remediation: default_remediation_for(EngineReadiness::Missing, &detail),
                detail,
            }
        });
        if let Ok(mut guard) = self.engine.lock() {
            *guard = Some(last.clone());
        }
        last
    }

    /// A starter DEM by preset id ("bryce" | "swiss" | "dataset:<name>" | "url:<url>"),
    /// or the default only if omitted. Dataset names resolve (and download, if need be)
    /// through the engine's own registry; the registry is the allow-list.
    /// Errors are returned, not swallowed: a failed remote fetch must reach
    /// the user as an error, not as an empty scene.
    pub fn terrain_seed(
        &self,
        preset: Option<&str>,
    ) -> Result<Option<studio_core::TerrainSeed>, String> {
        if let Some(url) = preset.and_then(|id| id.strip_prefix("url:")) {
            validate_remote_url(url).map_err(|reason| format!("Unknown starter: {reason}"))?;
            // Keep the URL, actual byte length and full-source footprint.
            // Only the metadata and a coarse overview are read here.
            let engine = self.probe(false);
            let info = remote_cog_info(&engine, url)?;
            let overview = remote_cog_preview(&engine, url, 64)?;
            let trimmed = url
                .split(['?', '#'])
                .next()
                .unwrap_or(url)
                .trim_end_matches('/');
            let title = trimmed
                .rsplit('/')
                .next()
                .map(str::to_owned)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "remote-dem".to_owned());
            let dimensions = info
                .levels
                .first()
                .map(|level| [level.width, level.height])
                .filter(|pair| pair[0] > 0 && pair[1] > 0);
            let elevation_range = overview
                .get("minElevation")
                .and_then(|low| low.as_f64())
                .zip(overview.get("maxElevation").and_then(|high| high.as_f64()))
                .map(|(low, high)| [low as f32, high as f32]);
            return Ok(Some(studio_core::TerrainSeed {
                title: Some(title.clone()),
                name: title,
                path: url.to_owned(),
                byte_size: info.byte_size,
                overlay: None,
                dimensions,
                elevation_range,
                world_origin_xz: serde_json::from_value(overview["originXz"].clone()).ok(),
                world_span_xz: serde_json::from_value(overview["spanXz"].clone()).ok(),
                span_metres_per_unit: non_metre_ground_unit(&overview),
            }));
        }
        if let Some(name) = preset.and_then(|id| id.strip_prefix("dataset:")) {
            if name.trim().is_empty() {
                return Err("Unknown starter: missing dataset name".into());
            }
            let engine = self.probe(false);
            let title = dataset_list(&engine)
                .ok()
                .and_then(|rows| rows.into_iter().find(|row| row.name == name))
                .and_then(|row| row.filename);
            let path = dataset_fetch(&engine, name)?;
            return Ok(self.seed_for_absolute(PathBuf::from(path), title));
        }
        let relative = match preset {
            None => DEFAULT_DEM_RELATIVE,
            Some(id) => {
                self.scene_recipe(Some(id))
                    .ok_or("Unknown starter preset")?
                    .dem
            }
        };
        Ok(self.seed_for_relative(relative))
    }

    /// The starter scene's recipe, when the id names one.
    pub fn scene_recipe(&self, preset: Option<&str>) -> Option<&'static SceneRecipe> {
        preset.and_then(|id| SCENE_PRESETS.iter().find(|recipe| recipe.id == id))
    }

    fn seed_for_relative(&self, relative: &str) -> Option<studio_core::TerrainSeed> {
        let path = resolve_dem(relative)?;
        self.seed_for_absolute(path, None)
    }

    fn seed_for_absolute(
        &self,
        path: PathBuf,
        title: Option<String>,
    ) -> Option<studio_core::TerrainSeed> {
        let path_text = path.to_string_lossy().into_owned();

        if let Ok(cache) = self.terrain_cache.lock() {
            if let Some((cached_path, seed)) = cache.as_ref() {
                if cached_path == &path_text {
                    return Some(seed.clone());
                }
            }
        }

        let metadata = std::fs::metadata(&path).ok()?;
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "terrain.tif".to_owned());
        let title = title.or_else(|| {
            SCENE_PRESETS
                .iter()
                .find(|recipe| recipe.dem == path_text)
                .map(|recipe| recipe.name.to_owned())
        });
        let mut seed = studio_core::TerrainSeed {
            title,
            name,
            path: path_text.clone(),
            byte_size: metadata.len(),
            dimensions: None,
            elevation_range: None,
            world_origin_xz: None,
            world_span_xz: None,
            span_metres_per_unit: None,
            overlay: None,
        };

        // Reading metadata needs no renderer. The full capability probe takes
        // seconds on a cold start and would hold back the first scene. Fall
        // back to it only if the first interpreter cannot read the DEM.
        let engine = self.data_engine();
        let sampled = crate::terrain_samples::sample(&engine, &path_text, 48).or_else(|error| {
            let probed = self.probe(false);
            if probed.python == engine.python && probed.python_path == engine.python_path {
                return Err(error);
            }
            crate::terrain_samples::sample(&probed, &path_text, 48)
        });
        match sampled {
            Ok(value) => {
                seed.span_metres_per_unit = non_metre_ground_unit(&value);
                let width = value.get("width").and_then(|v| v.as_u64());
                let height = value.get("height").and_then(|v| v.as_u64());
                if let (Some(width), Some(height)) = (width, height) {
                    seed.dimensions = Some([width as u32, height as u32]);
                }
                let low = value.get("minElevation").and_then(|v| v.as_f64());
                let high = value.get("maxElevation").and_then(|v| v.as_f64());
                if let (Some(low), Some(high)) = (low, high) {
                    seed.elevation_range = Some([low as f32, high as f32]);
                }
                let origin = value.get("originXz").and_then(|v| v.as_array());
                let span = value.get("spanXz").and_then(|v| v.as_array());
                if let (Some(origin), Some(span)) = (origin, span) {
                    let pair = |values: &Vec<serde_json::Value>| -> Option<[f64; 2]> {
                        Some([values.first()?.as_f64()?, values.get(1)?.as_f64()?])
                    };
                    seed.world_origin_xz = pair(origin);
                    seed.world_span_xz = pair(span);
                }
            }
            Err(error) => log::warn!(
                "DEM metadata unavailable ({error}); the renderer will use its own framing"
            ),
        }

        if let Ok(mut cache) = self.terrain_cache.lock() {
            *cache = Some((path_text, seed.clone()));
        }
        Some(seed)
    }
}

/// Resolve a bundled file: `FORGE3D_STUDIO_DEM` overrides the default sample,
/// otherwise the named file uses the usual starter lookup.
pub(crate) fn resolve_dem(relative: &str) -> Option<PathBuf> {
    if relative == DEFAULT_DEM_RELATIVE {
        if let Some(path) = std::env::var_os("FORGE3D_STUDIO_DEM") {
            let candidate = PathBuf::from(path);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    resolve_bundled(relative)
}

fn bundled_file(
    relative: &str,
    exe: Option<&Path>,
    current: Option<&Path>,
    packaged: bool,
) -> Option<PathBuf> {
    // A Standard installation has no bundled starters. Neither a checkout
    // above the installation nor a caller's working directory can supply them.
    if packaged {
        let file = exe?.parent()?.join(relative);
        return file.is_file().then_some(file);
    }
    // Loose development binaries may be several levels below the checkout.
    exe.into_iter()
        .chain(current)
        .flat_map(|path| path.ancestors().take(6))
        .map(|root| root.join(relative))
        .find(|candidate| candidate.is_file())
}

pub(crate) fn resolve_bundled(relative: &str) -> Option<PathBuf> {
    bundled_file(
        relative,
        std::env::current_exe().ok().as_deref(),
        std::env::current_dir().ok().as_deref(),
        cfg!(windows) && tauri::utils::platform::bundle_type().is_some(),
    )
    .or_else(|| crate::starters::cached(relative))
}

const SCRIPT_TIMEOUT: Duration = Duration::from_secs(60);

/// Start one one-shot action script.
///
/// The script is written to the same owner-only temp directory the probe uses
/// and run as a file, not `python -c`: `-c` puts the current directory first on
/// `sys.path`, so a Studio launched inside an unbuilt engine checkout would
/// import that checkout and fail with `No module named 'forge3d._forge3d'`
/// even though the probe (and therefore the status chip) validated the
/// installed wheel.
fn action_command(engine: &EngineStatus, script: &TempScript, args: &[String]) -> Command {
    let mut command = Command::new(engine.python.as_str());
    command
        .arg(script.path())
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_python_command(&mut command, engine.python_path.as_deref());
    command
}

/// Run a one-shot Python script with a deadline.
///
/// `Command::output()` has no timeout, so a hung interpreter leaves the caller
/// pending forever. The pipes are drained on threads, otherwise a large payload
/// (a DEM preview, a base64 PNG) can fill the pipe buffer and stall the child
/// before it exits.
fn run_script(
    engine: &EngineStatus,
    script: &str,
    args: &[String],
    timeout: Duration,
) -> Result<(String, String), String> {
    run_prepared_script(engine, temp_script(script)?, args, timeout)
}

fn run_prepared_script(
    engine: &EngineStatus,
    source: TempScript,
    args: &[String],
    timeout: Duration,
) -> Result<(String, String), String> {
    let python = engine.python.as_str();
    let mut command = action_command(engine, &source, args);

    let mut child = command
        .spawn()
        .map_err(|error| format!("could not run {python}: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "the script has no stdout".to_owned())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "the script has no stderr".to_owned())?;
    let out_reader = std::thread::spawn(move || read_all(stdout));
    let err_reader = std::thread::spawn(move || read_all(stderr));

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let stdout = out_reader.join().unwrap_or_default();
                let stderr = err_reader.join().unwrap_or_default();
                if !status.success() && stdout.trim().is_empty() {
                    return Err(format!("{python} exited with {status}: {}", stderr.trim()));
                }
                return Ok((stdout, stderr));
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_reader.join();
                let _ = err_reader.join();
                return Err(format!(
                    "{python} did not answer within {}s",
                    timeout.as_secs()
                ));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => return Err(format!("could not wait for {python}: {error}")),
        }
    }
}

fn read_all(mut reader: impl std::io::Read) -> String {
    let mut text = String::new();
    let _ = reader.read_to_string(&mut text);
    text
}

pub fn non_metre_ground_unit(preview: &serde_json::Value) -> Option<f64> {
    preview["spanMetresPerUnit"]
        .as_f64()
        .filter(|unit| *unit > 0.0 && *unit != 1.0)
}

/// Sample a DEM into a heightfield for the Studio viewport.
pub fn sample_terrain(
    engine: &EngineStatus,
    path: &str,
    resolution: u32,
) -> Result<serde_json::Value, String> {
    let (stdout, stderr) = run_script(
        engine,
        PREVIEW_SCRIPT,
        &[path.to_owned(), resolution.to_string()],
        SCRIPT_TIMEOUT,
    )?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the DEM sampler produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the DEM sampler returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the DEM could not be sampled")
            .to_owned());
    }
    Ok(value)
}

/// The engine's colormap sampled into the stops the Material preview paints.
///
/// `Colormap.rgba` is **linear** RGBA (the LUT's own working space), so the
/// stops go straight into the preview's vertex colours without an sRGB decode;
/// the panel converts them for CSS. Sampling 32 of the 256 texels keeps the
/// preview within ~1/255 of the rendered LUT.
const COLORMAP_SCRIPT: &str = r#"
import json, sys

try:
    import numpy as np
    import forge3d as f3d
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "the engine is unavailable: %s" % (exc,)}))
    raise SystemExit(0)

name = sys.argv[1]
token = name if ":" in name else "forge3d:" + name
try:
    cmap = f3d.get_colormap(token)
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "unknown colormap %r: %s" % (name, exc)}))
    raise SystemExit(0)

rgba = np.asarray(cmap.rgba, dtype=float)
if rgba.ndim != 2 or rgba.shape[0] < 2:
    print(json.dumps({"ok": False, "detail": "the colormap has no stops"}))
    raise SystemExit(0)
count = 32
indices = np.linspace(0, rgba.shape[0] - 1, count).round().astype(int)
stops = [[round(float(rgba[i][0]), 6), round(float(rgba[i][1]), 6), round(float(rgba[i][2]), 6)] for i in indices]
print(json.dumps({"ok": True, "name": token, "stops": stops}))
"#;

/// One-shot colormap sample. No GPU session: the preview only needs the ramp.
pub fn colormap_stops(engine: &EngineStatus, name: &str) -> Result<Vec<[f64; 3]>, String> {
    let (stdout, stderr) = run_script(engine, COLORMAP_SCRIPT, &[name.to_owned()], SCRIPT_TIMEOUT)?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the colormap sampler produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the colormap sampler returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the colormap could not be sampled")
            .to_owned());
    }
    let stops = value
        .get("stops")
        .and_then(|stops| stops.as_array())
        .ok_or_else(|| "the colormap sampler returned no stops".to_owned())?;
    stops
        .iter()
        .map(|stop| {
            let channels = stop
                .as_array()
                .ok_or_else(|| "a colormap stop is not an array".to_owned())?;
            if channels.len() != 3 {
                return Err("a colormap stop does not have three channels".to_owned());
            }
            let mut rgb = [0.0_f64; 3];
            for (index, value) in channels.iter().enumerate() {
                rgb[index] = value
                    .as_f64()
                    .ok_or_else(|| "a colormap channel is not a number".to_owned())?;
            }
            Ok(rgb)
        })
        .collect()
}

/// Solar position from the engine's SIDERA ephemeris.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SolarPosition {
    /// Azimuth from north toward east, degrees (the engine's convention).
    pub azimuth_deg: f64,
    /// Degrees above the horizon.
    pub elevation_deg: f64,
    /// Direction toward the sun in MapScene axes: +X east, +Y up, +Z north.
    pub direction: [f32; 3],
    pub daytime: bool,
}

/// Solar capability is independent of Rasterio/Pillow and the renderer.
const SOLAR_PROBE_SCRIPT: &str = r#"
import json
try:
    import forge3d
    if not callable(getattr(forge3d, "sun_position", None)):
        raise RuntimeError("this forge3d build does not provide sun_position")
    print(json.dumps({
        "ok": True,
        "version": getattr(forge3d, "__version__", "unknown"),
        "detail": "solar ephemeris available",
    }))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "solar ephemeris unavailable: %s" % (exc,)}))
"#;

/// One-shot ephemeris call. No GPU session: the shell's solar button must not
/// wait for the renderer service.
const SOLAR_SCRIPT: &str = r#"
import json, sys

try:
    import forge3d
    position = forge3d.sun_position(float(sys.argv[1]), float(sys.argv[2]), sys.argv[3])
    direction = position.to_scene_direction()
    print(json.dumps({
        "ok": True,
        "azimuth": position.azimuth,
        "elevation": position.elevation,
        "direction": [direction[0], direction[1], direction[2]],
        "daytime": bool(position.is_daytime()),
    }))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": str(exc)}))
"#;

/// Ask the engine where the sun is for a UTC timestamp and a place.
///
/// The engine owns the astronomy (SIDERA); Studio only turns the returned
/// direction into the light's rotation (`workspace::local_sun_rotation`). The
/// direction is in MapScene axes, so no azimuth conversion happens here.
pub fn solar_position(
    engine: &EngineStatus,
    latitude: f64,
    longitude: f64,
    datetime_utc: &str,
) -> Result<SolarPosition, String> {
    let (stdout, stderr) = run_script(
        engine,
        SOLAR_SCRIPT,
        &[
            latitude.to_string(),
            longitude.to_string(),
            datetime_utc.to_owned(),
        ],
        SCRIPT_TIMEOUT,
    )?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the solar probe produced no output: {}", stderr.trim()))?;
    parse_solar_reply(line)
}

fn parse_solar_reply(line: &str) -> Result<SolarPosition, String> {
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the solar probe returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the engine could not compute the sun position")
            .to_owned());
    }
    let azimuth = value
        .get("azimuth")
        .and_then(|value| value.as_f64())
        .ok_or_else(|| "the solar probe returned no azimuth".to_owned())?;
    let elevation = value
        .get("elevation")
        .and_then(|value| value.as_f64())
        .ok_or_else(|| "the solar probe returned no elevation".to_owned())?;
    let direction = value
        .get("direction")
        .and_then(|value| value.as_array())
        .filter(|entries| entries.len() == 3)
        .ok_or_else(|| "the solar probe returned no direction".to_owned())?;
    let mut parsed = [0.0f32; 3];
    for (index, entry) in direction.iter().enumerate() {
        parsed[index] = entry
            .as_f64()
            .ok_or_else(|| "the solar direction is not numeric".to_owned())?
            as f32;
    }
    Ok(SolarPosition {
        azimuth_deg: azimuth,
        elevation_deg: elevation,
        direction: parsed,
        daytime: value
            .get("daytime")
            .and_then(|value| value.as_bool())
            .unwrap_or(true),
    })
}

/// The Cartography viewport layers the still draws, over IPC.
///
/// Reads the vector layer's geometry (or the graticule's grid) in the DEM's
/// own frame and normalises it to the same 0..1 lattice the terrain preview
/// uses, so the lines land exactly where the still would put them. The
/// vector reader is the still's own (`studio_render.read_vector_features`),
/// imported from the service file — never a second implementation.
const VECTOR_PREVIEW_SCRIPT: &str = r#"
import json, os, sys

kind = sys.argv[1]
dem_path = sys.argv[2]
# Resolve the two embedded modules even if the Python runtime uses safe_path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_render as sr

# Bounds and CRS only — the features are what the preview is for, so the DEM
# header is read, never the raster (a full read of a 90 MB Swiss grid to
# learn two corners would be silly).
try:
    import rasterio
    with rasterio.open(dem_path) as src:
        dem_crs_value = src.crs
        dem_bounds_value = src.bounds
    crs = str(dem_crs_value or "")
    bounds = (dem_bounds_value.left, dem_bounds_value.bottom, dem_bounds_value.right, dem_bounds_value.top)
except Exception:
    from forge3d import io as fio
    try:
        dem = fio.load_dem(dem_path, fill_nodata_values=True)
    except Exception as exc:
        print(json.dumps({"ok": False, "detail": "the DEM could not be read: %s" % (exc,)}))
        raise SystemExit(0)
    crs = str(dem.crs or "")
    bounds = dem.bounds
if bounds is None:
    print(json.dumps({"ok": False, "detail": "the DEM has no bounds"}))
    raise SystemExit(0)
west, south, east, north = (float(value) for value in bounds)
span_x = max(east - west, 1e-9)
span_y = max(north - south, 1e-9)

def normalize(line):
    return [[(float(x) - west) / span_x, (north - float(y)) / span_y] for x, y in line]

if kind == "vector":
    vector_path = sys.argv[3]
    label_field = sys.argv[4]
    legend_field = sys.argv[5] if len(sys.argv) > 5 else ""
    lines, points, vector_crs, categories = sr.read_vector_features(
        vector_path, label_field, legend_field
    )
    file_code = sr.crs_code(vector_crs)
    dem_code = sr.crs_code(crs)
    if dem_code and file_code and dem_code != file_code:
        print(json.dumps({
            "ok": False,
            "detail": "the vector file is in EPSG:%s and the DEM in EPSG:%s; reproject the file onto the DEM's CRS first" % (file_code, dem_code),
        }))
        raise SystemExit(0)
    kept = [(line, category) for line, category in zip(lines, categories) if len(line) >= 2]
    out_lines = [normalize(line) for line, _ in kept]
    out_categories = [category for _, category in kept]
    assignments, ordered = sr.category_assignments(out_categories)
    palette = {
        value: [round(float(c), 6) for c in rgb]
        for value, rgb, _count in ordered
    }
    out_points = []
    for _identifier, x, y, text in points:
        u = (float(x) - west) / span_x
        v = (north - float(y)) / span_y
        if 0.0 <= u <= 1.0 and 0.0 <= v <= 1.0:
            out_points.append({"u": u, "v": v, "text": str(text)})
    print(json.dumps({"ok": True, "kind": "vector", "lines": out_lines, "points": out_points,
                      "categories": out_categories, "palette": palette}))
    raise SystemExit(0)

if kind == "polygon":
    polygon_path = sys.argv[3]
    import studio_render as _sr  # the still's reader, never a second GPKG parser
    polygons, file_crs = _sr.read_polygon_features(polygon_path)
    dem_code = _sr.crs_code(crs)
    file_code = _sr.crs_code(file_crs)
    if dem_code and file_code and dem_code != file_code:
        print(json.dumps({
            "ok": False,
            "detail": "the polygon file is in EPSG:%s and the DEM in EPSG:%s; reproject the file onto the DEM's CRS first" % (file_code, dem_code),
        }))
        raise SystemExit(0)
    exteriors = []
    holes = []
    for exterior, ring_holes in polygons:
        exteriors.append([[(float(x) - west) / span_x, (north - float(y)) / span_y] for x, y in exterior])
        holes.append([
            [[(float(x) - west) / span_x, (north - float(y)) / span_y] for x, y in ring]
            for ring in ring_holes
        ])
    print(json.dumps({
        "ok": True,
        "kind": "polygon",
        "exteriors": exteriors,
        "holes": holes,
    }))
    raise SystemExit(0)

if kind == "buildings":
    # The viewport cannot draw footprints, so there is no geometry to return:
    # this runs the still's reader and its refusals before the layer exists.
    try:
        count = len(sr.read_building_features(sys.argv[3], crs))
    except RuntimeError as exc:
        print(json.dumps({"ok": False, "detail": str(exc)}))
        raise SystemExit(0)
    print(json.dumps({"ok": True, "kind": "buildings", "count": count}))
    raise SystemExit(0)

if kind == "graticule":
    interval = float(sys.argv[3])
    with_labels = sys.argv[4] == "1"
    lines, annotations = sr.graticule_geometry(
        (west, south, east, north), crs, interval, with_labels
    )
    out_lines = [normalize(line) for line in lines if len(line) >= 2]
    labels = []
    for index, (line, annotation) in enumerate(zip(lines, annotations)):
        text = str(annotation.get("text", "") or "")
        if not text:
            continue
        kind_of = str(annotation.get("kind", "") or "")
        # Same rule the still uses to place a grid annotation: the point that
        # leaves the frame — lowest for a meridian, leftmost for a parallel.
        if kind_of == "meridian":
            ax, ay = min(line, key=lambda point: point[1])
        else:
            ax, ay = min(line, key=lambda point: point[0])
        labels.append({
            "kind": kind_of,
            "text": text,
            "u": (float(ax) - west) / span_x,
            "v": (north - float(ay)) / span_y,
        })
    print(json.dumps({"ok": True, "kind": "graticule", "lines": out_lines, "labels": labels}))
    raise SystemExit(0)

print(json.dumps({"ok": False, "detail": "unknown preview kind: %s" % kind}))
"#;

/// Decoded raster preview for the Material preview's terrain drape: a
/// downsampled RGBA PNG, colour handling mirroring
/// `studio_render.build_overlay`'s preserve-colours path so Material and
/// Rendered drape the same pixels. The webview cannot decode GeoTIFF, hence
/// the engine-python round trip.
const RASTER_PREVIEW_SCRIPT: &str = r#"
import base64, io, json, sys

path = sys.argv[1]
limit = max(64, min(4096, int(sys.argv[2])))
try:
    import numpy as np
    import rasterio
    from PIL import Image
    from rasterio.enums import Resampling
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "raster preview needs the engine python: %s" % (exc,)}))
    raise SystemExit(0)

try:
    with rasterio.open(path) as src:
        bands = min(3, src.count)
        # Bound both axes before the first read, including portrait rasters.
        extent = max(1, src.width, src.height)
        width = max(1, round(limit * src.width / extent))
        height = max(1, round(limit * src.height / extent))
        planes = [
            src.read(b + 1, out_shape=(height, width), resampling=Resampling.average, masked=True)
            for b in range(bands)
        ]
    rgb = np.zeros((height, width, 3), dtype=np.float32)
    for index in range(bands):
        rgb[:, :, index] = np.clip(np.asarray(planes[index].filled(0.0), dtype=np.float32), 0.0, None)
    if bands == 1:
        rgb[:, :, 1] = rgb[:, :, 0]
        rgb[:, :, 2] = rgb[:, :, 0]
    # Preserve-colours contract (matches the renderer): 8-bit passes through,
    # wider integers are bit-shifted down to display range.
    peak = max((float(np.ma.max(plane)) if plane.count() else 0.0) for plane in planes)
    if peak > 255.0:
        rgb *= 255.0 / 65535.0
    valid = np.ones((height, width), dtype=bool)
    for index in range(bands):
        valid &= ~np.ma.getmaskarray(planes[index])
    rgba = np.concatenate(
        [np.clip(rgb, 0.0, 255.0).astype(np.uint8), np.where(valid, 255, 0).astype(np.uint8)[..., None]],
        axis=2,
    )
    buffer = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(buffer, format="PNG")
    print(json.dumps({"ok": True, "png": base64.b64encode(buffer.getvalue()).decode("ascii")}))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": str(exc)}))
    raise SystemExit(0)
"#;

/// Decode a raster into a downsampled PNG for the Solid viewport's drape.
pub fn raster_preview_png(
    engine: &EngineStatus,
    path: &str,
    width: u32,
) -> Result<Vec<u8>, String> {
    let (stdout, stderr) = run_script(
        engine,
        RASTER_PREVIEW_SCRIPT,
        &[path.to_owned(), width.to_string()],
        SCRIPT_TIMEOUT,
    )?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the raster preview produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the raster preview returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the raster could not be decoded")
            .to_owned());
    }
    let png = value
        .get("png")
        .and_then(|png| png.as_str())
        .ok_or_else(|| "the raster preview returned no image".to_owned())?;
    base64::engine::general_purpose::STANDARD
        .decode(png)
        .map_err(|error| format!("invalid preview image: {error}"))
}

/// Read a vector layer's geometry (feature lines and labelled points) in
/// the DEM's own frame, normalised to the terrain preview's 0..1 lattice.
///
/// The one job the still and the viewport cannot share over stdin: the
/// viewport needs the geometry itself, not pixels. `label_field` empty reads
/// only the lines; the field is the labels layer's attribute.
pub fn vector_geometry(
    engine: &EngineStatus,
    dem_path: &str,
    vector_path: &str,
    label_field: &str,
    legend_field: &str,
) -> Result<serde_json::Value, String> {
    run_vector_preview(
        engine,
        "vector",
        dem_path,
        &[
            vector_path.to_owned(),
            label_field.to_owned(),
            legend_field.to_owned(),
        ],
    )
}

/// Read a polygon layer's rings (exteriors and holes) in the DEM's own
/// frame, normalised to the preview's 0..1 lattice — the still's reader,
/// never a second GeoPackage parser.
pub fn polygon_geometry(
    engine: &EngineStatus,
    dem_path: &str,
    vector_path: &str,
) -> Result<serde_json::Value, String> {
    run_vector_preview(engine, "polygon", dem_path, &[vector_path.to_owned()])
}

/// Read a buildings file with the still's reader and count its footprints.
pub fn building_footprints(
    engine: &EngineStatus,
    dem_path: &str,
    buildings_path: &str,
) -> Result<serde_json::Value, String> {
    run_vector_preview(engine, "buildings", dem_path, &[buildings_path.to_owned()])
}

/// Read the graticule's grid (and, when asked, its coordinate annotations)
/// for the DEM's CRS and bounds — the engine's own `generate_graticule`.
pub fn graticule_geometry(
    engine: &EngineStatus,
    dem_path: &str,
    interval_deg: f64,
    with_labels: bool,
) -> Result<serde_json::Value, String> {
    run_vector_preview(
        engine,
        "graticule",
        dem_path,
        &[
            interval_deg.to_string(),
            if with_labels { "1" } else { "0" }.to_owned(),
        ],
    )
}

/// Preview and final rendering must read the same modules, including when
/// the application is installed on a machine without the source tree.
fn vector_preview_script() -> Result<TempScript, String> {
    let script = temp_script(VECTOR_PREVIEW_SCRIPT)?;
    for (name, contents) in [
        ("studio_render.py", crate::render::SERVICE_SCRIPT),
        ("studio_cog.py", crate::render::COG_SCRIPT),
    ] {
        std::fs::write(script.0.join(name), contents)
            .map_err(|error| format!("could not stage preview module {name}: {error}"))?;
    }
    Ok(script)
}

fn run_vector_preview(
    engine: &EngineStatus,
    kind: &str,
    dem_path: &str,
    tail: &[String],
) -> Result<serde_json::Value, String> {
    let mut args = vec![kind.to_owned(), dem_path.to_owned()];
    args.extend_from_slice(tail);
    let (stdout, stderr) =
        run_prepared_script(engine, vector_preview_script()?, &args, SCRIPT_TIMEOUT)?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the vector preview produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the vector preview returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the vector preview failed")
            .to_owned());
    }
    Ok(value)
}

/// The engine's dataset registry, read once per probe — offline-safe: with
/// the repo checkout present, every sample dataset resolves locally (nothing
/// is downloaded until `dataset_fetch` is called and no local copy exists).
const DATASET_LIST_SCRIPT: &str = r#"
import json
try:
    import forge3d.datasets as datasets
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "the engine's dataset registry is unavailable: %s" % (exc,)}))
    raise SystemExit(0)
try:
    info = datasets.dataset_info()
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "the dataset registry failed: %s" % (exc,)}))
    raise SystemExit(0)
rows = []
for name, meta in sorted(info.items()):
    rows.append({
        "name": name,
        "kind": meta.get("kind"),
        "filename": meta.get("filename"),
        "description": meta.get("description"),
        "path": meta.get("path"),
    })
print(json.dumps({"ok": True, "datasets": rows}))
"#;

/// Resolve (and fetch, if need be) a dataset by registry name. The engine's
/// own fetch path does the hash verification; a missing `pooch` fails here
/// with the engine's install instructions.
const DATASET_FETCH_SCRIPT: &str = r#"
import json, sys
name = sys.argv[1]
try:
    import forge3d.datasets as datasets
except Exception as exc:
    print(json.dumps({"ok": False, "detail": "the engine's dataset registry is unavailable: %s" % (exc,)}))
    raise SystemExit(0)
try:
    path = str(datasets.fetch(name))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": str(exc)}))
    raise SystemExit(0)
print(json.dumps({"ok": True, "path": path}))
"#;

/// One entry of the engine's dataset registry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetInfo {
    pub name: String,
    pub kind: Option<String>,
    pub filename: Option<String>,
    pub description: Option<String>,
    /// The local path when a file resolves — otherwise nothing would be
    /// downloaded until the fetch is invoked.
    pub path: Option<String>,
}

/// The registry, as the shell sees it. Errors here are non-fatal: the
/// gallery just does not appear.
pub fn dataset_list(engine: &EngineStatus) -> Result<Vec<DatasetInfo>, String> {
    let (stdout, stderr) = run_script(engine, DATASET_LIST_SCRIPT, &[], SCRIPT_TIMEOUT)?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the dataset registry produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the dataset registry returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the dataset registry failed")
            .to_owned());
    }
    let rows = value
        .get("datasets")
        .and_then(|rows| rows.as_array())
        .ok_or_else(|| "the dataset registry returned no list".to_owned())?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some(DatasetInfo {
                name: row.get("name")?.as_str()?.to_owned(),
                kind: row.get("kind").and_then(|v| v.as_str()).map(String::from),
                filename: row
                    .get("filename")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                description: row
                    .get("description")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                path: row.get("path").and_then(|v| v.as_str()).map(String::from),
            })
        })
        .collect())
}

/// Resolve a dataset to a local file, fetching it if need be. The name must
/// come from the registry — no arbitrary engine calls.
pub fn dataset_fetch(engine: &EngineStatus, name: &str) -> Result<String, String> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(format!("invalid dataset name {name:?}"));
    }
    let known = dataset_list(engine)?;
    if !known.iter().any(|entry| entry.name == name) {
        return Err(format!("unknown dataset {name:?}"));
    }
    let (stdout, stderr) = run_script(
        engine,
        DATASET_FETCH_SCRIPT,
        &[name.to_owned()],
        Duration::from_secs(300),
    )?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the dataset fetch produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the dataset fetch returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the dataset fetch failed")
            .to_owned());
    }
    value
        .get("path")
        .and_then(|path| path.as_str())
        .map(str::to_owned)
        .ok_or_else(|| "the dataset fetch returned no path".to_owned())
}

/// Probe the COG's byte length and directory metadata without reading elevations.
const REMOTE_COG_INFO_SCRIPT: &str = concat!(
    include_str!("studio_cog.py"),
    "\n",
    r#"
import json, sys

url = sys.argv[1]
try:
    print(json.dumps({"ok": True, "url": url, **cog_info(url)}))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": str(exc)}))
"#
);

/// Sample the coarsest actual COG image directory with enough pixels for the
/// requested grid. The source and overview dimensions travel separately.
const REMOTE_COG_PREVIEW_SCRIPT: &str = concat!(
    include_str!("studio_cog.py"),
    "\n",
    r#"
import json, sys

url = sys.argv[1]
resolution = max(8, min(256, int(sys.argv[2])))
try:
    grid, level, source = read_cog_overview(url, resolution)
    height, width = grid.shape
    print(json.dumps({
        **source, **sample_dem(grid, resolution, "the remote DEM has no valid samples"),
        "level": level, "levelWidth": width, "levelHeight": height,
    }))
except Exception as exc:
    print(json.dumps({"ok": False, "detail": str(exc)}))
"#
);

pub fn remote_cog_preview(
    engine: &EngineStatus,
    url: &str,
    resolution: u32,
) -> Result<serde_json::Value, String> {
    validate_remote_url(url)?;
    let (stdout, stderr) = run_script(
        engine,
        REMOTE_COG_PREVIEW_SCRIPT,
        &[url.to_owned(), resolution.to_string()],
        SCRIPT_TIMEOUT,
    )?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the remote preview produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the remote preview returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the remote preview failed")
            .to_owned());
    }
    Ok(value)
}

/// Remote-DEM probe: what `remote_cog_info` returns to the gallery dialog.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCogInfo {
    pub url: String,
    pub byte_size: u64,
    pub overview_count: u32,
    pub bounds: Option<[f64; 4]>,
    pub streamable: bool,
    pub levels: Vec<RemoteCogLevel>,
    pub total_tiles: u64,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCogLevel {
    pub level: u32,
    pub width: u32,
    pub height: u32,
    pub tile_width: u32,
    pub tile_height: u32,
    pub tiles_across: u32,
    pub tiles_down: u32,
    pub tiles: u32,
    pub compression: u32,
    pub bits_per_sample: u32,
}

fn validate_remote_url(url: &str) -> Result<(), String> {
    if !studio_core::project::is_remote_dem_path(url) {
        return Err("a remote DEM URL must be http://, https:// or file://".to_owned());
    }
    if url.len() > 2048 || url.chars().any(|c| c.is_control()) {
        return Err("the remote DEM URL is malformed".to_owned());
    }
    Ok(())
}

/// Probe the COG file's length and directory metadata without fetching pixels.
pub fn remote_cog_info(engine: &EngineStatus, url: &str) -> Result<RemoteCogInfo, String> {
    validate_remote_url(url)?;
    let (stdout, stderr) = run_script(
        engine,
        REMOTE_COG_INFO_SCRIPT,
        &[url.to_owned()],
        SCRIPT_TIMEOUT,
    )?;
    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| format!("the remote probe produced no output: {}", stderr.trim()))?;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the remote probe returned invalid JSON: {error}"))?;
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return Err(value
            .get("detail")
            .and_then(|detail| detail.as_str())
            .unwrap_or("the remote probe failed")
            .to_owned());
    }
    let info: RemoteCogInfo = serde_json::from_value(value)
        .map_err(|error| format!("the remote probe returned invalid COG metadata: {error}"))?;
    if info.byte_size == 0 || info.levels.is_empty() {
        return Err("the COG source has no data".to_owned());
    }
    Ok(info)
}

/// Labelled interpreter candidates, most specific first.
///
/// The label is what `--engine-check` prints, so both the stranger and the CI
/// read the same deterministic shape.
fn labeled_interpreter_candidates() -> Vec<(String, String)> {
    let mut candidates: Vec<(String, String)> = Vec::new();

    if let Some(python) = std::env::var_os("FORGE3D_STUDIO_PYTHON") {
        let explicit = python.to_string_lossy().into_owned();
        if !explicit.trim().is_empty() {
            // An explicit interpreter selection must never silently fall back
            // to a different global Python on PATH (A02 / B01).
            candidates.push(("FORGE3D_STUDIO_PYTHON".to_owned(), explicit));
            return candidates;
        }
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        roots.extend(exe.ancestors().take(6).map(Path::to_path_buf));
    }
    if let Ok(current) = std::env::current_dir() {
        roots.extend(current.ancestors().take(6).map(Path::to_path_buf));
    }
    for root in roots {
        let venv = if cfg!(windows) {
            root.join(".venv").join("Scripts").join("python.exe")
        } else {
            root.join(".venv").join("bin").join("python")
        };
        if venv.is_file() {
            let candidate = venv.to_string_lossy().into_owned();
            candidates.push(("repo .venv".to_owned(), candidate));
            break;
        }
    }

    candidates.push(("PATH python3".to_owned(), "python3".to_owned()));
    candidates.push(("PATH python".to_owned(), "python".to_owned()));
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|(_, path)| seen.insert(path.clone()));
    candidates
}

/// Interpreter candidates, most specific first.
fn interpreter_candidates() -> Vec<String> {
    labeled_interpreter_candidates()
        .into_iter()
        .map(|(_, path)| path)
        .collect()
}

/// Directories to add to `PYTHONPATH` so a bare interpreter can import the
/// checkout's package without an editable install.
fn python_path_entries() -> Option<String> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        roots.extend(exe.ancestors().take(6).map(Path::to_path_buf));
    }
    if let Ok(current) = std::env::current_dir() {
        roots.extend(current.ancestors().take(6).map(Path::to_path_buf));
    }
    for root in roots {
        let package = root.join("python").join("forge3d").join("__init__.py");
        if package.is_file() {
            return Some(root.join("python").to_string_lossy().into_owned());
        }
    }
    None
}

/// Package search paths the probe tries, in order. When the caller explicitly
/// selected `FORGE3D_STUDIO_PYTHON`, respect their `PYTHONPATH` verbatim rather
/// than silently prepending an ancestor source checkout (which could shadow an
/// isolated wheel lane). Otherwise, try the repo checkout first and fall back
/// to installed packages.
fn python_path_candidates() -> Vec<Option<String>> {
    let existing = std::env::var("PYTHONPATH").ok();
    if std::env::var("FORGE3D_STUDIO_PYTHON")
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
    {
        return vec![existing.filter(|p| !p.trim().is_empty())];
    }
    python_path_candidates_for(python_path_entries(), existing)
}

fn candidate_rank(status: &EngineStatus) -> (u8, usize, u8) {
    let tier = match status.readiness {
        EngineReadiness::Verified => 3,
        EngineReadiness::Limited => 2,
        EngineReadiness::Incompatible => 1,
        EngineReadiness::Missing => 0,
    };
    let verified_count = status
        .capabilities
        .values()
        .filter(|cap| cap.status == CapabilityState::Verified)
        .count();
    let has_pkg = u8::from(status.package_version.is_some());
    (tier, verified_count, has_pkg)
}

fn python_path_candidates_for(
    checkout: Option<String>,
    existing: Option<String>,
) -> Vec<Option<String>> {
    let mut candidates = Vec::new();
    if let Some(path) = checkout.as_deref() {
        candidates.push(Some(merge_python_path(path.to_owned(), existing.clone())));
    }
    let installed = existing
        .filter(|path| !path.trim().is_empty())
        .map(|path| without_checkout_path(path, checkout.as_deref()))
        .filter(|path| !path.trim().is_empty());
    if !candidates.contains(&installed) {
        candidates.push(installed);
    }
    candidates
}

fn without_checkout_path(existing: String, checkout: Option<&str>) -> String {
    let Some(checkout) = checkout else {
        return existing;
    };
    let checkout = PathBuf::from(checkout);
    let paths: Vec<PathBuf> = std::env::split_paths(&existing)
        .filter(|path| !same_python_path(path, &checkout))
        .collect();
    if paths.is_empty() {
        String::new()
    } else {
        std::env::join_paths(paths)
            .map(|joined| joined.to_string_lossy().into_owned())
            .unwrap_or_default()
    }
}

fn same_python_path(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

pub(crate) fn configure_python_command(command: &mut Command, python_path: Option<&str>) {
    // This is a GUI process. Inheriting its lack of a console would make
    // Windows create a new foreground console for each python.exe worker.
    // The engine protocol uses redirected pipes, including for diagnostics.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    // NumPy reserves an OpenBLAS pool during import, even for the short
    // capability probe. Its nested renderer check inherits this child-only
    // budget. The native renderer and GPU remain independently threaded.
    command.env("OPENBLAS_NUM_THREADS", "1");
    match python_path {
        Some(path) => {
            command.env("PYTHONPATH", path);
        }
        None => {
            command.env_remove("PYTHONPATH");
        }
    }
}

/// An owner-only temporary directory holding one one-shot Python script.
///
/// The engine probe and every action script run from a file in here, never
/// `python -c`. A file puts this directory first on `sys.path` instead of the
/// directory Studio was launched from, so a Studio started inside an unbuilt
/// engine checkout still imports the package the probe validated.
struct TempScript(PathBuf);

impl TempScript {
    fn path(&self) -> PathBuf {
        self.0.join("engine_script.py")
    }
}

impl Drop for TempScript {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_script(source: &str) -> Result<TempScript, String> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let sequence = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let directory = std::env::temp_dir().join(format!(
        "forge3d-studio-python-{}-{sequence}",
        std::process::id()
    ));
    let builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    builder
        .create(&directory)
        .map_err(|error| format!("could not create {}: {error}", directory.display()))?;
    let script = TempScript(directory);
    let path = script.path();
    std::fs::write(&path, source)
        .map_err(|error| format!("could not write {}: {error}", path.display()))?;
    Ok(script)
}

fn probe_interpreter(python: &str, python_path: Option<&str>) -> Result<EngineStatus, String> {
    probe_interpreter_with_script(python, python_path, PROBE_SCRIPT)
}

fn probe_interpreter_with_script(
    python: &str,
    python_path: Option<&str>,
    source: &str,
) -> Result<EngineStatus, String> {
    probe_interpreter_with_args(python, python_path, source, &[])
}

/// Probe with interpreter flags in front of the script.
///
/// Production passes none. The engine tests pass `-S` so a developer's own
/// site-packages cannot satisfy an import the fixture deliberately removed.
fn probe_interpreter_with_args(
    python: &str,
    python_path: Option<&str>,
    source: &str,
    python_args: &[&str],
) -> Result<EngineStatus, String> {
    let script = temp_script(source)?;
    let mut command = Command::new(python);
    command.args(python_args).arg(script.path());
    configure_python_command(&mut command, python_path);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("could not run {python}: {error}"))?;

    // Both pipes can fill before the interpreter exits, including when a native adapter writes diagnostics.
    let stdout = child.stdout.take().ok_or("the probe has no stdout")?;
    let stderr = child.stderr.take().ok_or("the probe has no stderr")?;
    let software = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let detected = software.clone();
    let out_reader = std::thread::spawn(move || read_probe_output(stdout, &detected));
    let err_reader = std::thread::spawn(move || read_all(stderr));
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                let timeout = probe_timeout(&software);
                if start.elapsed() > timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "{python} did not answer the engine probe within {}s",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("could not wait for {python}: {error}"));
            }
        }
    }

    let stdout = out_reader
        .join()
        .map_err(|_| "could not read the probe output")?;
    let stderr = err_reader.join().unwrap_or_default();

    let line = stdout
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .ok_or_else(|| {
            let detail = stderr.trim();
            if detail.is_empty() {
                format!("{python} produced no probe output")
            } else {
                format!("{python}: {}", first_line(detail))
            }
        })?;

    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("the engine probe returned invalid JSON: {error}"))?;

    Ok(engine_status_from_probe(
        python,
        python_path.map(str::to_owned),
        &value,
    ))
}

/// A stranger-readable (or `--json` machine-readable) probe result for `--engine-check`.
///
/// Distinguishes all four B01 readiness levels:
/// - `0`: `verified` (all contract capabilities verified)
/// - `1`: `missing` (no usable interpreter or required packages absent)
/// - `2`: `limited` (basic terrain stills ready; some advanced capabilities unverified)
/// - `3`: `incompatible` (found package/binary cannot safely render basic terrain stills)
pub fn engine_check() -> i32 {
    let json_mode = std::env::args().any(|arg| arg == "--json" || arg == "--engine-check-json");
    let candidates = labeled_interpreter_candidates();
    let mut selected: Option<(String, EngineStatus)> = None;
    let mut best_failure: Option<(String, EngineStatus)> = None;
    let mut tried: Vec<serde_json::Value> = Vec::new();

    if !json_mode {
        println!("{:<24}interpreter  result", "candidate");
    }

    for (label, candidate) in &candidates {
        for python_path in python_path_candidates() {
            let path_label = if python_path.is_some() {
                ""
            } else {
                " (installed)"
            };
            match probe_interpreter(candidate, python_path.as_deref()) {
                Ok(status) => {
                    let version = status.package_version.as_deref().unwrap_or("unversioned");
                    if !json_mode {
                        if status.available {
                            println!(
                                "{:<24}{}  {} (forge3d {version}){path_label}",
                                label,
                                candidate,
                                status.readiness.as_str()
                            );
                        } else {
                            let detail = status.detail.lines().next().unwrap_or("unavailable");
                            println!(
                                "{:<24}{}  {}: {}{}",
                                label,
                                candidate,
                                status.readiness.as_str(),
                                detail,
                                path_label
                            );
                        }
                    }
                    tried.push(serde_json::json!({
                        "candidate": label,
                        "interpreter": candidate,
                        "pythonPath": python_path,
                        "readiness": status.readiness,
                        "available": status.available,
                        "version": status.package_version,
                        "detail": status.detail,
                    }));
                    if status.available {
                        let replace = selected
                            .as_ref()
                            .map(|(_, cur)| candidate_rank(&status) > candidate_rank(cur))
                            .unwrap_or(true);
                        if replace {
                            selected = Some((label.clone(), status));
                        }
                    } else {
                        let replace = best_failure
                            .as_ref()
                            .map(|(_, cur)| candidate_rank(&status) > candidate_rank(cur))
                            .unwrap_or(true);
                        if replace {
                            best_failure = Some((label.clone(), status));
                        }
                    }
                }
                Err(error) => {
                    let detail = error.lines().next().unwrap_or("probe failed").to_owned();
                    let incompatible =
                        detail.contains("invalid JSON") || detail.contains("did not answer");
                    let readiness = if incompatible {
                        EngineReadiness::Incompatible
                    } else {
                        EngineReadiness::Missing
                    };
                    if !json_mode {
                        println!(
                            "{:<24}{}  {}: {}{}",
                            label,
                            candidate,
                            readiness.as_str(),
                            detail,
                            path_label
                        );
                    }
                    tried.push(serde_json::json!({
                        "candidate": label,
                        "interpreter": candidate,
                        "pythonPath": python_path,
                        "readiness": readiness,
                        "available": false,
                        "detail": detail,
                    }));
                    if best_failure.is_none() {
                        let (probed_env_python, probed_env_python_path) = current_probed_env_vars();
                        best_failure = Some((
                            label.clone(),
                            EngineStatus {
                                available: false,
                                readiness,
                                adapter_profile: EngineAdapterProfile::Unrecognized,
                                adapter_version: ENGINE_ADAPTER_VERSION.to_owned(),
                                contract_version: studio_core::renderer_contract::CONTRACT_VERSION
                                    .to_owned(),
                                python: candidate.clone(),
                                python_path: python_path.clone(),
                                probed_env_python,
                                probed_env_python_path,
                                probed_search_path: std::env::var_os("PATH"),
                                probed_wheel: configured_wheel(),
                                package_version: None,
                                viewer_binary: None,
                                backend: None,
                                adapter: None,
                                denoise: None,
                                software: None,
                                features: None,
                                identity: None,
                                capabilities: default_unknown_capabilities(&detail),
                                remediation: default_remediation_for(readiness, &detail),
                                detail,
                            },
                        ));
                    }
                }
            }
        }
    }

    let chosen = selected.or(best_failure);
    let (label, status) = match chosen {
        Some(pair) => pair,
        None => {
            let detail = "no Python interpreter was found".to_owned();
            let (probed_env_python, probed_env_python_path) = current_probed_env_vars();
            (
                "none".to_owned(),
                EngineStatus {
                    available: false,
                    readiness: EngineReadiness::Missing,
                    adapter_profile: EngineAdapterProfile::Unrecognized,
                    adapter_version: ENGINE_ADAPTER_VERSION.to_owned(),
                    contract_version: studio_core::renderer_contract::CONTRACT_VERSION.to_owned(),
                    python: "python3".to_owned(),
                    python_path: None,
                    probed_env_python,
                    probed_env_python_path,
                    probed_search_path: std::env::var_os("PATH"),
                    probed_wheel: configured_wheel(),
                    package_version: None,
                    viewer_binary: None,
                    backend: None,
                    adapter: None,
                    denoise: None,
                    software: None,
                    features: None,
                    identity: None,
                    capabilities: default_unknown_capabilities(&detail),
                    remediation: default_remediation_for(EngineReadiness::Missing, &detail),
                    detail,
                },
            )
        }
    };

    let mut status = status;
    let wheel_verify_path = std::env::args()
        .skip_while(|arg| arg != "--verify-wheel")
        .nth(1)
        .or_else(configured_wheel);
    let wheel_verification = bind_render_engine(&mut status, wheel_verify_path.as_deref());
    let final_code = status.readiness.exit_code();
    if json_mode {
        let mut report = serde_json::json!({
            "schemaVersion": studio_core::renderer_contract::CONTRACT_VERSION,
            "selectedCandidate": label,
            "exitCode": final_code,
            "engine": status,
            "candidatesTried": tried,
        });
        if let Some(wv) = wheel_verification {
            report["wheelVerification"] = wv;
        }
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_owned())
        );
        return final_code;
    }

    let version = status.package_version.as_deref().unwrap_or("unversioned");
    match status.readiness {
        EngineReadiness::Verified => {
            println!("\nengine: verified via {label} (forge3d {version})");
        }
        EngineReadiness::Limited => {
            println!("\nengine: limited via {label} (forge3d {version})");
            println!("reason: {}", status.detail);
        }
        EngineReadiness::Incompatible => {
            println!("\nengine: incompatible via {label} (forge3d {version})");
            println!("reason: {}", status.detail);
            print_engine_check_remedies();
        }
        EngineReadiness::Missing => {
            println!("\nengine: not found");
            println!("reason: {}", status.detail);
            print_engine_check_remedies();
        }
    }
    if let Some(id) = &status.identity {
        println!(
            "adapter: {} (v{})",
            id.adapter_profile.as_str(),
            id.adapter_version
        );
        println!("python: {}", id.python_executable);
        println!("package: {}", id.forge3d_file);
        println!(
            "native: {} (sha256:{})",
            id.native_extension_path, id.native_extension_sha256
        );
    }
    final_code
}

fn print_engine_check_remedies() {
    println!("remedies:");
    #[cfg(windows)]
    println!("  {}", windows_engine_guidance());
    #[cfg(not(windows))]
    {
        println!("  python3 -m venv \"$HOME/forge3d-studio-venv\"");
        println!(
            "  \"$HOME/forge3d-studio-venv/bin/python\" -m pip install forge3d rasterio pillow"
        );
        println!("  export FORGE3D_STUDIO_PYTHON=\"$HOME/forge3d-studio-venv/bin/python\"");
        println!("  or point the shell at an existing working interpreter:");
        println!("  FORGE3D_STUDIO_PYTHON=/path/to/python forge3d-studio-shell --engine-check");
    }
}

/// The PYTHONPATH value the probe hands to the interpreter: the checkout's
/// `python/` goes first (dev convenience), the caller's entries keep the tail.
/// An empty user value is treated as unset.
///
/// The separator is the platform's (`;` on Windows, `:` elsewhere). A `:` on
/// Windows turns the value into one bogus entry, and `import forge3d` then
/// resolves to whatever `forge3d/` folder a `.pth` file exposes.
fn merge_python_path(path: String, existing: Option<String>) -> String {
    match existing {
        Some(existing) if !existing.trim().is_empty() => {
            let paths =
                std::iter::once(PathBuf::from(&path)).chain(std::env::split_paths(&existing));
            std::env::join_paths(paths)
                .map(|joined| joined.to_string_lossy().into_owned())
                .unwrap_or(path)
        }
        _ => path,
    }
}

fn current_probed_env_vars() -> (Option<String>, Option<String>) {
    let py = std::env::var("FORGE3D_STUDIO_PYTHON")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let pp = std::env::var("PYTHONPATH")
        .ok()
        .filter(|v| !v.trim().is_empty());
    (py, pp)
}

/// Map one probe JSON object onto [`EngineStatus`].
///
/// Unprobed capabilities always default to `CapabilityState::Unknown`. A failed,
/// malformed, or falsely compatible probe yields zero positive capability claims.
pub(crate) fn engine_status_from_probe(
    python: &str,
    python_path: Option<String>,
    value: &serde_json::Value,
) -> EngineStatus {
    let raw_ok = value.get("ok").and_then(|ok| ok.as_bool()).unwrap_or(false);
    let falsely_compatible = value
        .get("falselyCompatible")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let effective_ok = raw_ok && !falsely_compatible;
    let detail = value
        .get("detail")
        .and_then(|detail| detail.as_str())
        .unwrap_or("the engine probe returned no detail")
        .to_owned();
    let package_version = value
        .get("version")
        .and_then(|version| version.as_str())
        .map(str::to_owned);
    let backend = value
        .get("backend")
        .and_then(|backend| backend.as_str())
        .map(str::to_owned);
    let adapter = value
        .get("adapter")
        .and_then(|adapter| adapter.as_str())
        .map(str::to_owned);
    let driver = value
        .get("driver")
        .and_then(|d| d.as_str())
        .map(str::to_owned);
    let driver_version = value
        .get("driverVersion")
        .and_then(|d| d.as_str())
        .map(str::to_owned);
    let contract_version = value
        .get("contractVersion")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(studio_core::renderer_contract::CONTRACT_VERSION)
        .to_owned();
    let adapter_version = value
        .get("adapterVersion")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(ENGINE_ADAPTER_VERSION)
        .to_owned();
    let native_contracts: Vec<String> = value
        .get("nativeContracts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let frame_result_version = value
        .get("frameResultVersion")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let mut capabilities = default_unknown_capabilities(if effective_ok {
        "not probed"
    } else {
        detail.as_str()
    });
    let mut had_capability_map = false;
    if effective_ok {
        if let Some(map) = value.get("capabilities").and_then(|v| v.as_object()) {
            had_capability_map = true;
            for &cap in &CONTRACT_CAPABILITIES {
                if let Some(entry) = map.get(cap).and_then(|v| v.as_object()) {
                    let status = match entry.get("status").and_then(|v| v.as_str()) {
                        Some("verified") => CapabilityState::Verified,
                        Some("unsupported") => CapabilityState::Unsupported,
                        _ => CapabilityState::Unknown,
                    };
                    let probe_kind = entry
                        .get("probeKind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("probe")
                        .to_owned();
                    let cap_detail = entry
                        .get("detail")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_owned();
                    capabilities.insert(
                        cap.to_owned(),
                        CapabilityProbe {
                            status,
                            probe_kind,
                            detail: cap_detail,
                        },
                    );
                }
            }
        }
    } else {
        for entry in capabilities.values_mut() {
            entry.status = CapabilityState::Unsupported;
        }
    }

    let (available, readiness) = if !effective_ok {
        let explicit_incompatible = falsely_compatible
            || value
                .get("incompatible")
                .and_then(|v| v.as_bool())
                .unwrap_or_else(|| {
                    detail.contains("native module")
                        || detail.contains("folder without the package")
                        || detail.contains("TerrainRenderer")
                        || detail.contains("MapScene")
                        || detail.contains("refuses the native extension")
                });
        (
            false,
            if explicit_incompatible {
                EngineReadiness::Incompatible
            } else {
                EngineReadiness::Missing
            },
        )
    } else if had_capability_map {
        let still_verified = capabilities
            .get("render.terrain_still")
            .is_some_and(|c| c.status == CapabilityState::Verified);
        if !still_verified {
            (false, EngineReadiness::Incompatible)
        } else if capabilities
            .values()
            .all(|c| c.status == CapabilityState::Verified)
        {
            (true, EngineReadiness::Verified)
        } else {
            (true, EngineReadiness::Limited)
        }
    } else {
        // Legacy/minimal probe payload without a capability map: keep basic
        // availability for older unit fixtures, while treating every unprobed
        // capability as Unknown (`Limited`, never `Verified`).
        (true, EngineReadiness::Limited)
    };

    let explicit_adapter = value
        .get("adapterProfile")
        .and_then(|v| v.as_str())
        .and_then(EngineAdapterProfile::from_probe_str);
    let adapter_profile = if !available {
        EngineAdapterProfile::Unrecognized
    } else if let Some(explicit) = explicit_adapter {
        explicit
    } else if frame_result_version.as_deref() == Some(EXPECTED_FRAME_RESULT_VERSION)
        && REQUIRED_NATIVE_CONTRACTS
            .iter()
            .all(|c| native_contracts.iter().any(|present| present == c))
        && capabilities
            .get("frame.in_memory_aov")
            .is_some_and(|c| c.status == CapabilityState::Verified)
    {
        EngineAdapterProfile::CandidateMapSceneFrame
    } else if capabilities
        .get("frame.in_memory_aov")
        .is_some_and(|c| c.status == CapabilityState::Verified)
        && capabilities
            .get("mesh.camera_projection")
            .is_some_and(|c| c.status == CapabilityState::Verified)
        && capabilities
            .get("sky.hdri_backdrop")
            .is_some_and(|c| c.status == CapabilityState::Verified)
        && capabilities
            .get("lighting.ibl_intensity")
            .is_some_and(|c| c.status == CapabilityState::Verified)
    {
        EngineAdapterProfile::PinnedControl
    } else if package_version
        .as_deref()
        .is_some_and(|v| v.starts_with("1.53"))
    {
        EngineAdapterProfile::Public153Limited
    } else {
        EngineAdapterProfile::Unrecognized
    };

    let py_exe = value
        .get("pythonExecutable")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(python)
        .to_owned();
    let py_sha = value
        .get("pythonExecutableSha256")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .or_else(|| sha256_file(Path::new(&py_exe)));
    let forge3d_file = value
        .get("forge3dFile")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let forge3d_file_sha = value
        .get("forge3dFileSha256")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .or_else(|| {
            forge3d_file
                .as_deref()
                .and_then(|p| sha256_file(Path::new(p)))
        });
    let native_path = value
        .get("nativeExtensionPath")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let native_sha = value
        .get("nativeExtensionSha256")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
        .or_else(|| {
            native_path
                .as_deref()
                .and_then(|p| sha256_file(Path::new(p)))
        });
    let c07_native_match = native_sha
        .as_deref()
        .is_some_and(|sha| sha.eq_ignore_ascii_case(C07_CANDIDATE_NATIVE_SHA256));

    // D01: Enforce C07 native binary identity when a candidate claims
    // `candidate-mapscene-frame` and exposes a native extension digest —
    // `c07_native_match` must never be merely informational.
    let (available, readiness, adapter_profile, detail, remediation) = if available
        && adapter_profile == EngineAdapterProfile::CandidateMapSceneFrame
        && !c07_native_match
    {
        let actual_sha = native_sha.as_deref().unwrap_or("<missing>");
        let reason = format!(
            "C07 candidate native extension digest mismatch: expected {C07_CANDIDATE_NATIVE_SHA256}, got {actual_sha}"
        );
        for cap in capabilities.values_mut() {
            cap.status = CapabilityState::Unsupported;
            cap.detail = reason.clone();
        }
        (
            false,
            EngineReadiness::Incompatible,
            EngineAdapterProfile::Unrecognized,
            reason.clone(),
            default_remediation_for(EngineReadiness::Incompatible, &reason),
        )
    } else {
        let rem = value
            .get("remediation")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .or_else(|| default_remediation_for(readiness, &detail));
        (available, readiness, adapter_profile, detail, rem)
    };

    let identity = if forge3d_file.is_some() || native_path.is_some() || available {
        let f3d_str = forge3d_file.unwrap_or_default();
        let nat_path_str = native_path.unwrap_or_default();
        let nat_sha_str = native_sha.unwrap_or_default();
        let adapter_str = adapter.clone().unwrap_or_else(|| "unknown".to_owned());
        let backend_str = backend.clone().unwrap_or_else(|| "unknown".to_owned());
        let pkg_ver = package_version
            .clone()
            .unwrap_or_else(|| "unknown".to_owned());
        let fingerprint = compute_identity_fingerprint(
            &py_exe,
            py_sha.as_deref(),
            python_path.as_deref(),
            &f3d_str,
            forge3d_file_sha.as_deref(),
            &nat_path_str,
            &nat_sha_str,
            adapter_profile,
            &adapter_version,
            &adapter_str,
            &backend_str,
            driver_version.as_deref(),
            &contract_version,
        );
        Some(EngineIdentity {
            python_executable: py_exe,
            python_executable_sha256: py_sha,
            package_version: pkg_ver,
            forge3d_file: f3d_str,
            forge3d_file_sha256: forge3d_file_sha,
            native_extension_path: nat_path_str,
            native_extension_sha256: nat_sha_str,
            wheel_sha256: value
                .get("wheelSha256")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
            adapter_profile,
            adapter_version: adapter_version.clone(),
            native_contracts,
            frame_result_version,
            c07_native_match,
            adapter: adapter_str,
            backend: backend_str,
            driver,
            driver_version,
            contract_version: contract_version.clone(),
            fingerprint,
        })
    } else {
        None
    };

    let (probed_env_python, probed_env_python_path) = current_probed_env_vars();

    EngineStatus {
        available,
        readiness,
        adapter_profile,
        adapter_version,
        contract_version,
        python: identity
            .as_ref()
            .map(|id| id.python_executable.clone())
            .unwrap_or_else(|| python.to_owned()),
        python_path,
        probed_env_python,
        probed_env_python_path,
        probed_search_path: std::env::var_os("PATH"),
        probed_wheel: configured_wheel(),
        package_version,
        viewer_binary: value
            .get("viewer")
            .and_then(|viewer| viewer.as_str())
            .map(str::to_owned),
        backend,
        adapter,
        denoise: value.get("denoise").and_then(|denoise| denoise.as_bool()),
        software: value
            .get("software")
            .and_then(|software| software.as_bool()),
        features: value.get("features").and_then(|features| {
            features.as_array().map(|list| {
                list.iter()
                    .filter_map(|name| name.as_str().map(str::to_owned))
                    .collect()
            })
        }),
        identity,
        capabilities,
        remediation,
        detail,
    }
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or_default().to_owned()
}

#[cfg(test)]
mod tests {
    use super::{merge_python_path, parse_solar_reply};
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    #[test]
    fn packaged_starters_ignore_ancestor_and_working_directory_assets() {
        let root = std::env::temp_dir().join(format!(
            "studio-starter-roots-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        let _cleanup = TempDir(root.clone());
        let install = root.join("output/build/extracted/Standard");
        let exe = install.join("studio.exe");
        let cwd = root.join("project");
        let relative = "assets/starter.tif";
        for dir in [&root, &cwd, &install] {
            std::fs::create_dir_all(dir.join("assets")).unwrap();
        }
        std::fs::write(root.join(relative), b"checkout").unwrap();
        std::fs::write(cwd.join(relative), b"cwd").unwrap();
        let lookup = |packaged| super::bundled_file(relative, Some(&exe), Some(&cwd), packaged);
        assert_eq!(lookup(false), Some(root.join(relative)));
        assert_eq!(lookup(true), None);
        assert_eq!(super::bundled_file(relative, None, Some(&cwd), true), None);
        std::fs::write(install.join(relative), b"bundle").unwrap();
        assert_eq!(lookup(true), Some(install.join(relative)));
    }

    #[test]
    fn software_probe_has_a_bounded_cold_start_without_relaxing_hardware_or_preview_deadlines() {
        let hardware = std::sync::atomic::AtomicBool::new(false);
        let output = super::read_probe_output(
            &b"notice: software adapter\n{\"software\":false}\n"[..],
            &hardware,
        );
        assert_eq!(output, "notice: software adapter\n{\"software\":false}\n");
        assert_eq!(super::probe_timeout(&hardware).as_secs(), 90);
        let cpu = std::sync::atomic::AtomicBool::new(false);
        let output = super::read_probe_output(
            &b"STUDIO_PROBE_SOFTWARE_RENDERER\r\n{\"software\":true}\n"[..],
            &cpu,
        );
        assert_eq!(output, "{\"software\":true}\n");
        assert_eq!(super::probe_timeout(&cpu).as_secs(), 420);
        assert_eq!(crate::render::still_timeout(Some(true)).as_secs(), 420);
        assert_eq!(crate::render::still_timeout(Some(false)).as_secs(), 180);
        assert_eq!(crate::render::still_timeout(None).as_secs(), 180);
        assert_eq!(crate::render::PREVIEW_TIMEOUT.as_secs(), 30);
        assert!(super::PROBE_SCRIPT.contains("STUDIO_PROBE_SOFTWARE_RENDERER"));
    }

    #[test]
    fn unknown_starter_must_not_silently_replace_a_project_with_bryce() {
        let forge = super::Forge3dState::new();
        assert!(
            matches!(forge.terrain_seed(Some("not-in-registry")), Err(e) if e.contains("Unknown starter"))
        );
    }

    #[test]
    fn probes_and_renderers_bound_blas_workers_before_python_starts() {
        for path in [None, Some("isolated-engine")] {
            let mut command = std::process::Command::new("python");
            super::configure_python_command(&mut command, path);
            let setting = |name: &str| {
                command
                    .get_envs()
                    .find(|(key, _)| *key == name)
                    .and_then(|(_, value)| value)
                    .and_then(|value| value.to_str())
            };
            assert_eq!(setting("OPENBLAS_NUM_THREADS"), Some("1"));
            assert_eq!(setting("PYTHONPATH"), path);
            #[cfg(windows)]
            {
                let mut worker = std::process::Command::new(studio_python());
                super::configure_python_command(&mut worker, path);
                let output = worker
                    .args([
                        "-I",
                        "-S",
                        "-c",
                        "import ctypes, sys; print(ctypes.windll.kernel32.GetConsoleWindow()); print('diagnostic', file=sys.stderr)",
                    ])
                    .output()
                    .expect("run engine child with redirected pipes");
                assert!(output.status.success(), "{output:?}");
                assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "0");
                assert_eq!(String::from_utf8_lossy(&output.stderr).trim(), "diagnostic");
            }
        }
    }

    #[test]
    fn unknown_starter_never_resolves_to_the_default_dem() {
        let forge = super::Forge3dState::new();
        for id in ["", "bryce ", "unknown", "dataset:", "url:"] {
            assert!(
                matches!(forge.terrain_seed(Some(id)), Err(reason) if reason.contains("Unknown starter")),
                "an invalid starter must fail before any engine request: {id:?}"
            );
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn vector_preview_imports_the_embedded_renderer_without_a_checkout() {
        let script = super::vector_preview_script().expect("stage bundled preview dependencies");
        let root = script.path().parent().unwrap().to_path_buf();
        let entry = std::fs::read_to_string(script.path()).unwrap();
        assert!(!entry.contains("service_dir"));
        assert!(!entry.contains(env!("CARGO_MANIFEST_DIR")));
        assert_eq!(
            std::fs::read_to_string(root.join("studio_render.py")).unwrap(),
            include_str!("studio_render.py")
        );
        assert_eq!(
            std::fs::read_to_string(root.join("studio_cog.py")).unwrap(),
            include_str!("studio_cog.py")
        );
        drop(script);
        assert!(!root.exists());
    }

    #[test]
    fn script_directory_is_owner_only_and_removed_on_drop() {
        let script = super::temp_script(super::PROBE_SCRIPT).expect("script file");
        let directory = script.0.clone();
        assert!(directory.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&directory)
                .expect("script directory metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        drop(script);
        assert!(!directory.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_python_workers_have_no_console_and_keep_their_pipes() {
        let python = studio_python();
        let script = super::temp_script(concat!(
            "import ctypes, sys\n",
            "window = ctypes.windll.kernel32.GetConsoleWindow\n",
            "window.restype = ctypes.c_void_p\n",
            "print('attached' if window() else 'headless')\n",
            "print('worker stderr', file=sys.stderr)\n",
        ))
        .unwrap();
        for path in [None, Some("")] {
            let mut command = std::process::Command::new(&python);
            command.args(["-I", "-S"]).arg(script.path());
            super::configure_python_command(&mut command, path);
            let output = command.output().expect("launch Python worker");
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "worker failed: {stderr}");
            assert!(stderr.contains("worker stderr"));
            assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "headless");
        }
    }

    /// The interpreter the engine would pick, proven to actually run.
    ///
    /// `PATH python3` is the Windows Store alias on some installs, so a test
    /// must not hardcode it: ask Studio's own candidate list and keep the
    /// first one that answers.
    fn studio_python() -> String {
        let mut tried = Vec::new();
        for (_, candidate) in super::labeled_interpreter_candidates() {
            let runs = std::process::Command::new(&candidate)
                .args(["-S", "-c", "print(1)"])
                .output()
                .map(|output| output.status.success())
                .unwrap_or(false);
            if runs {
                return candidate;
            }
            tried.push(candidate);
        }
        panic!("no Python interpreter answered: {tried:?}");
    }

    #[test]
    fn unbuilt_checkout_is_rejected_and_installed_wheel_is_probed_next() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-studio-probe-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _cleanup = TempDir(root.clone());
        let checkout = root.join("checkout/python");
        let installed = root.join("installed");
        std::fs::create_dir_all(checkout.join("forge3d")).unwrap();
        std::fs::create_dir_all(installed.join("forge3d")).unwrap();
        std::fs::create_dir_all(installed.join("rasterio")).unwrap();
        std::fs::create_dir_all(installed.join("PIL")).unwrap();
        std::fs::create_dir_all(installed.join("numpy")).unwrap();
        std::fs::write(
            checkout.join("forge3d/__init__.py"),
            "__version__ = '1.52.0'\n",
        )
        .unwrap();
        std::fs::write(
            installed.join("forge3d/__init__.py"),
            concat!(
                "__version__ = '1.52.0'\n",
                "class TerrainSource:\n",
                "    def __init__(self, **kw): pass\n",
                "class OrbitCamera:\n",
                "    def __init__(self, **kw): pass\n",
                "class LightingPreset:\n",
                "    def __init__(self, **kw): pass\n",
                "class OutputSpec:\n",
                "    def __init__(self, **kw): self.path = kw.get('path')\n",
                "class MapScene:\n",
                "    def __init__(self, **kw):\n",
                "        self.output = kw.get('output')\n",
                "        self.recipe = {}\n",
                "        self.last_aov_frame = None\n",
                "        self.last_terrain_params = None\n",
                "    def render(self):\n",
                "        from pathlib import Path\n",
                "        Path(self.output.path).write_bytes(b'stub')\n",
            ),
        )
        .unwrap();
        std::fs::write(
            installed.join("forge3d/_forge3d.py"),
            "class TerrainRenderer: pass\n",
        )
        .unwrap();
        std::fs::write(
            installed.join("numpy/__init__.py"),
            "float32 = float\ndef array(v, dtype=None): return v\ndef full(shape, val, dtype=None): return val\ndef asarray(v): return v\n",
        )
        .unwrap();
        std::fs::write(
            installed.join("rasterio/__init__.py"),
            "class Env: pass\ndef open(*args, **kwargs): pass\n",
        )
        .unwrap();
        std::fs::write(
            installed.join("PIL/__init__.py"),
            concat!(
                "class _Img:\n",
                "    size = (64, 64)\n",
                "    def __enter__(self): return self\n",
                "    def __exit__(self, *a): return False\n",
                "class Image:\n",
                "    @staticmethod\n",
                "    def open(p): return _Img()\n",
            ),
        )
        .unwrap();

        let candidates = super::python_path_candidates_for(
            Some(checkout.to_string_lossy().into_owned()),
            Some(installed.to_string_lossy().into_owned()),
        );
        assert_eq!(candidates.len(), 2);
        // `-S` keeps the developer's own site-packages out of the fixture: this
        // test is about what the fake checkout/installed pair can import, and a
        // real Rasterio or Pillow on the machine must not satisfy an import the
        // fixture deliberately removed.
        let python = studio_python();
        let broken = super::probe_interpreter_with_args(
            &python,
            candidates[0].as_deref(),
            super::PROBE_SCRIPT,
            &["-S"],
        )
        .expect("checkout probe runs");
        assert!(!broken.available);
        assert!(broken.detail.contains("native module"), "{}", broken.detail);

        let working = super::probe_interpreter_with_args(
            &python,
            candidates[1].as_deref(),
            super::PROBE_SCRIPT,
            &["-S"],
        )
        .expect("installed probe runs");
        assert!(working.available, "{}", working.detail);
        assert_eq!(
            working.python_path.as_deref(),
            Some(installed.to_string_lossy().as_ref())
        );

        std::fs::write(installed.join("rasterio/__init__.py"), "").unwrap();
        let incomplete = super::probe_interpreter_with_args(
            &python,
            candidates[1].as_deref(),
            super::PROBE_SCRIPT,
            &["-S"],
        )
        .expect("incomplete Rasterio probe runs");
        assert!(!incomplete.available);
        assert!(
            incomplete.detail.contains("rasterio and Pillow"),
            "{}",
            incomplete.detail
        );

        // Solar needs only the ephemeris. Removing the render dependencies
        // must not disable its independent capability probe.
        std::fs::remove_dir_all(installed.join("rasterio")).unwrap();
        std::fs::remove_dir_all(installed.join("PIL")).unwrap();
        std::fs::write(
            installed.join("forge3d/__init__.py"),
            "__version__ = '1.52.0'\ndef sun_position(*args): pass\n",
        )
        .unwrap();
        let solar = super::probe_interpreter_with_args(
            &python,
            candidates[1].as_deref(),
            super::SOLAR_PROBE_SCRIPT,
            &["-S"],
        )
        .expect("solar probe runs");
        assert!(solar.available, "{}", solar.detail);
        let render = super::probe_interpreter_with_args(
            &python,
            candidates[1].as_deref(),
            super::PROBE_SCRIPT,
            &["-S"],
        )
        .expect("render probe runs");
        assert!(!render.available);
        assert!(
            render.detail.contains("rasterio and Pillow"),
            "{}",
            render.detail
        );
    }

    #[test]
    fn probe_drains_stdout_and_stderr_while_the_engine_runs() {
        let probe = super::probe_interpreter_with_args(
            &studio_python(),
            None,
            r#"
import json
import sys
print('stdout ' * 20000)
print('stderr ' * 20000, file=sys.stderr)
print(json.dumps({'ok': False, 'detail': 'probe completed after writing diagnostics'}))
"#,
            &["-S"],
        )
        .expect("a verbose engine probe should complete within its existing deadline");
        assert!(probe
            .detail
            .contains("probe completed after writing diagnostics"));
    }

    /// An action must import the package the probe validated, even when Studio
    /// was launched inside an unbuilt engine checkout.
    ///
    /// `python -c` puts the launch directory first on `sys.path`, so the solar
    /// action picked up the checkout's `forge3d/` (no native extension) and
    /// failed with `No module named 'forge3d._forge3d'` while the probe — which
    /// runs a script file — reported the installed wheel as ready.
    #[test]
    fn an_action_imports_the_probed_package_from_an_unbuilt_launch_directory() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-studio-action-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _cleanup = TempDir(root.clone());
        let checkout = root.join("checkout/python");
        let installed = root.join("installed");
        std::fs::create_dir_all(checkout.join("forge3d")).unwrap();
        std::fs::create_dir_all(installed.join("forge3d")).unwrap();
        // The checkout is on the launch directory but has no native module, so
        // importing it is what used to fail.
        std::fs::write(
            checkout.join("forge3d/__init__.py"),
            "__version__ = '1.52.0'\n",
        )
        .unwrap();
        std::fs::write(
            installed.join("forge3d/__init__.py"),
            "__version__ = '1.52.0'\n",
        )
        .unwrap();
        std::fs::write(
            installed.join("forge3d/_forge3d.py"),
            "class TerrainRenderer: pass\n",
        )
        .unwrap();

        let python = studio_python();
        let status = super::engine_status_from_probe(
            &python,
            Some(installed.to_string_lossy().into_owned()),
            &serde_json::json!({"ok": true, "version": "1.52.0", "detail": "engine ready"}),
        );
        assert!(status.available);

        const IMPORT_ACTION: &str =
            "import json\nimport forge3d._forge3d\nprint(json.dumps(forge3d.__file__))\n";
        let script = super::temp_script(IMPORT_ACTION).expect("action script");
        let mut command = super::action_command(&status, &script, &[]);
        command.current_dir(&checkout);
        let output = command.output().expect("action runs");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let imported: PathBuf = serde_json::from_slice(&output.stdout)
            .expect("action reports the imported package path");
        assert_eq!(imported, installed.join("forge3d").join("__init__.py"));
    }

    #[test]
    fn installed_fallback_removes_only_the_broken_checkout_entry() {
        let checkout = if cfg!(windows) {
            r"C:\repo\python"
        } else {
            "/repo/python"
        };
        let user = if cfg!(windows) {
            "D:/user/libs"
        } else {
            "/user/libs"
        };
        let existing = std::env::join_paths([checkout, user])
            .unwrap()
            .into_string()
            .unwrap();
        let candidates =
            super::python_path_candidates_for(Some(checkout.to_owned()), Some(existing));
        assert_eq!(candidates.len(), 2);
        assert_eq!(
            std::env::split_paths(candidates[1].as_deref().unwrap()).collect::<Vec<_>>(),
            [PathBuf::from(user)]
        );
    }

    #[test]
    fn merge_python_path_keeps_the_repo_first_and_the_user_tail() {
        let tail = std::env::join_paths(["/user/libs", "/other/libs"])
            .expect("valid Python paths")
            .into_string()
            .expect("UTF-8 paths");
        let merged = merge_python_path("/repo/python".to_owned(), Some(tail));
        assert_eq!(
            std::env::split_paths(&merged).collect::<Vec<_>>(),
            ["/repo/python", "/user/libs", "/other/libs"].map(PathBuf::from)
        );
    }

    #[test]
    fn merge_python_path_splits_back_into_both_entries_on_this_platform() {
        // The interpreter splits PYTHONPATH the way `split_paths` does; a
        // drive-letter path on Windows must survive as its own entry.
        let repo = if cfg!(windows) {
            r"C:\repo\python"
        } else {
            "/repo/python"
        };
        let user = if cfg!(windows) {
            "D:/user/libs"
        } else {
            "/user/libs"
        };
        let merged = merge_python_path(repo.to_owned(), Some(user.to_owned()));
        let entries: Vec<_> = std::env::split_paths(&merged).collect();
        assert_eq!(
            entries,
            vec![
                std::path::PathBuf::from(repo),
                std::path::PathBuf::from(user)
            ]
        );
    }

    #[test]
    fn merge_python_path_treats_empty_user_value_as_unset() {
        assert_eq!(
            merge_python_path("/repo/python".to_owned(), Some("   ".to_owned())),
            "/repo/python"
        );
        assert_eq!(
            merge_python_path("/repo/python".to_owned(), None),
            "/repo/python"
        );
    }

    #[test]
    fn cached_probe_failure_is_returned_until_a_forced_recheck() {
        let state = super::Forge3dState::new();
        let status = super::engine_status_from_probe(
            "python3",
            None,
            &serde_json::json!({"ok": false, "detail": "missing rasterio"}),
        );
        *state.engine.lock().expect("engine mutex") = Some(status);
        assert_eq!(state.probe(false).detail, "missing rasterio");
    }

    #[test]
    fn solar_reply_parses_and_reports_engine_errors() {
        let ok = r#"{"ok":true,"azimuth":197.04,"elevation":66.08,"direction":[-0.118,0.914,-0.387],"daytime":true}"#;
        let position = parse_solar_reply(ok).expect("valid reply");
        assert!((position.azimuth_deg - 197.04).abs() < 1e-9);
        assert!((position.elevation_deg - 66.08).abs() < 1e-9);
        assert!((position.direction[2] + 0.387).abs() < 1e-5);
        assert!(position.daytime);

        let error =
            parse_solar_reply(r#"{"ok":false,"detail":"bad datetime"}"#).expect_err("engine error");
        assert!(error.contains("bad datetime"), "{error}");

        let missing = parse_solar_reply(r#"{"ok":true}"#).expect_err("incomplete reply");
        assert!(missing.contains("azimuth"), "{missing}");
    }
}

#[test]
fn probe_json_maps_the_engine_facts() {
    let value: serde_json::Value = serde_json::from_str(
        r#"{
                "ok": true,
                "version": "1.47.1",
                "viewer": "/bin/viewer",
                "detail": "engine ready",
                "backend": "Vulkan",
                "adapter": "NVIDIA GeForce RTX 5060 Laptop GPU",
                "software": false,
                "denoise": true,
                "features": ["texture_binding_array", "timestamp_query"]
            }"#,
    )
    .expect("probe JSON parses");

    let status = engine_status_from_probe("/venv/bin/python", None, &value);
    assert!(status.available);
    assert_eq!(status.python, "/venv/bin/python");
    assert_eq!(status.package_version.as_deref(), Some("1.47.1"));
    assert_eq!(status.viewer_binary.as_deref(), Some("/bin/viewer"));
    assert_eq!(status.backend.as_deref(), Some("Vulkan"));
    assert_eq!(
        status.adapter.as_deref(),
        Some("NVIDIA GeForce RTX 5060 Laptop GPU")
    );
    assert_eq!(status.denoise, Some(true));
    assert_eq!(status.software, Some(false));
    assert_eq!(
        status.features,
        Some(vec![
            "texture_binding_array".to_owned(),
            "timestamp_query".to_owned()
        ])
    );
}

#[test]
fn an_older_probe_without_features_is_not_an_error() {
    let value: serde_json::Value =
        serde_json::from_str(r#"{"ok": true, "version": "1.40.0", "detail": "engine ready"}"#)
            .expect("probe JSON parses");
    let status = engine_status_from_probe("python3", None, &value);
    assert_eq!(status.features, None);
    assert_eq!(status.software, None);
    assert_eq!(status.denoise, None);
    assert!(status.available);
}

#[test]
fn a_failed_probe_stays_unavailable() {
    let value: serde_json::Value =
        serde_json::from_str(r#"{"ok": false, "detail": "import forge3d failed: no module"}"#)
            .expect("probe JSON parses");
    let status = engine_status_from_probe("python3", None, &value);
    assert!(!status.available);
    assert_eq!(status.readiness, EngineReadiness::Missing);
    assert_eq!(status.detail, "import forge3d failed: no module");
    assert!(status.verified_capabilities().is_empty());
    #[cfg(windows)]
    for guidance in [
        status.remediation.unwrap(),
        default_remediation_for(EngineReadiness::Incompatible, "wrong archive").unwrap(),
    ] {
        assert!(guidance.contains("forge3d-1.53.1-cp310-abi3-win_amd64.whl"));
        assert!(guidance.contains(C07_CANDIDATE_WHEEL_SHA256));
        assert!(guidance.contains("FORGE3D_STUDIO_PYTHON"));
        assert!(guidance.contains("FORGE3D_VERIFY_WHEEL"));
    }
}

#[test]
fn readiness_tiers_and_unprobed_capabilities_are_distinguished() {
    // Missing
    let missing = engine_status_from_probe(
        "python3",
        None,
        &serde_json::json!({"ok": false, "detail": "import forge3d failed: No module named 'forge3d'"}),
    );
    assert_eq!(missing.readiness, EngineReadiness::Missing);
    assert_eq!(missing.readiness.exit_code(), 1);
    assert!(!missing.available);
    assert!(missing.verified_capabilities().is_empty());

    // Incompatible (namespace shadow / missing native)
    let shadow = engine_status_from_probe(
        "python3",
        None,
        &serde_json::json!({"ok": false, "incompatible": true, "detail": "import forge3d found a folder without the package"}),
    );
    assert_eq!(shadow.readiness, EngineReadiness::Incompatible);
    assert_eq!(shadow.readiness.exit_code(), 3);
    assert!(!shadow.available);
    assert!(shadow.verified_capabilities().is_empty());

    // Legacy probe with no capability map: unprobed capabilities stay Unknown
    let unprobed = engine_status_from_probe(
        "python3",
        None,
        &serde_json::json!({"ok": true, "version": "1.53.1", "detail": "engine ready"}),
    );
    assert_eq!(unprobed.readiness, EngineReadiness::Limited);
    assert_eq!(
        unprobed.capability_state("mesh.camera_projection"),
        CapabilityState::Unknown
    );
    assert!(!unprobed.is_capability_verified("mesh.camera_projection"));

    // Limited (like public 1.53.1: basic terrain still verified, advanced unsupported)
    let mut caps = serde_json::Map::new();
    for cap in CONTRACT_CAPABILITIES {
        let st = if matches!(
            cap,
            "render.terrain_still" | "render.keyed_frame" | "frame.terrain_projection"
        ) {
            "verified"
        } else {
            "unsupported"
        };
        caps.insert(
            cap.to_owned(),
            serde_json::json!({"status": st, "probeKind": "behavior_probe", "detail": st}),
        );
    }
    let limited = engine_status_from_probe(
        "python3",
        None,
        &serde_json::json!({"ok": true, "version": "1.53.1", "capabilities": caps, "detail": "limited"}),
    );
    assert!(limited.available);
    assert_eq!(limited.readiness, EngineReadiness::Limited);
    assert_eq!(limited.readiness.exit_code(), 2);
    assert!(limited.is_capability_verified("render.terrain_still"));
    assert!(!limited.is_capability_verified("mesh.camera_projection"));
    assert!(!limited.is_capability_verified("lighting.ibl_intensity"));

    // Verified (all 12 capabilities verified)
    let mut all_caps = serde_json::Map::new();
    for cap in CONTRACT_CAPABILITIES {
        all_caps.insert(
            cap.to_owned(),
            serde_json::json!({"status": "verified", "probeKind": "behavior_probe", "detail": "ok"}),
        );
    }
    let verified = engine_status_from_probe(
        "python3",
        None,
        &serde_json::json!({"ok": true, "version": "1.49.0", "capabilities": all_caps, "detail": "verified"}),
    );
    assert!(verified.available);
    assert_eq!(verified.readiness, EngineReadiness::Verified);
    assert_eq!(verified.readiness.exit_code(), 0);
    assert_eq!(
        verified.verified_capabilities().len(),
        CONTRACT_CAPABILITIES.len()
    );
}

#[test]
fn byte_change_without_version_change_invalidates_cached_identity() {
    let root = std::env::temp_dir().join(format!(
        "forge3d-b01-invalidation-{}",
        studio_core::ids::new_id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let fake_py = root.join("python.exe");
    let fake_pkg = root.join("__init__.py");
    let fake_ext = root.join("_forge3d.pyd");
    std::fs::write(&fake_py, b"python-binary-v1").unwrap();
    std::fs::write(&fake_pkg, b"__version__ = '1.49.0'\n").unwrap();
    std::fs::write(&fake_ext, b"native-extension-bytes-v1").unwrap();

    let status = engine_status_from_probe(
        fake_py.to_str().unwrap(),
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.49.0",
            "pythonExecutable": fake_py.to_str().unwrap(),
            "forge3dFile": fake_pkg.to_str().unwrap(),
            "nativeExtensionPath": fake_ext.to_str().unwrap(),
            "adapter": "Test GPU",
            "backend": "Vulkan",
            "detail": "verified"
        }),
    );
    assert!(Forge3dState::is_status_fresh(&status));
    let original_fp = status.fingerprint().unwrap().to_owned();

    // Mutate native extension bytes WITHOUT changing version string or path
    std::fs::write(&fake_ext, b"native-extension-bytes-v2-mutated").unwrap();
    assert!(
        !Forge3dState::is_status_fresh(&status),
        "extension byte change must invalidate cached probe"
    );

    let re_probed = engine_status_from_probe(
        fake_py.to_str().unwrap(),
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.49.0",
            "pythonExecutable": fake_py.to_str().unwrap(),
            "forge3dFile": fake_pkg.to_str().unwrap(),
            "nativeExtensionPath": fake_ext.to_str().unwrap(),
            "adapter": "Test GPU",
            "backend": "Vulkan",
            "detail": "verified"
        }),
    );
    assert_ne!(
        re_probed.fingerprint().unwrap(),
        original_fp,
        "fingerprint must change when extension bytes change"
    );

    // Mutate interpreter bytes too
    std::fs::write(&fake_py, b"python-binary-v2").unwrap();
    assert!(
        !Forge3dState::is_status_fresh(&re_probed),
        "interpreter byte change must invalidate cached probe"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn d01_verify_wheel_digest_accepts_expected_and_rejects_mismatch() {
    assert!(is_valid_sha256_hex(C07_CANDIDATE_WHEEL_SHA256));
    assert!(is_valid_sha256_hex(C07_CANDIDATE_NATIVE_SHA256));
    assert!(is_valid_sha256_hex(PINNED_CONTROL_WHEEL_SHA256));
    assert!(is_valid_sha256_hex(PUBLIC_1531_WHEEL_SHA256));

    let root = std::env::temp_dir().join(format!(
        "forge3d-d01-wheel-digest-{}",
        studio_core::ids::new_id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let wheel = root.join("forge3d-1.53.1-cp310-abi3-win_amd64.whl");
    std::fs::write(&wheel, b"deterministic-wheel-payload").unwrap();
    let actual = sha256_file(&wheel).unwrap();

    assert_eq!(verify_wheel_digest(&wheel, &actual).unwrap(), actual);
    let err = verify_wheel_digest(&wheel, &"0".repeat(64)).unwrap_err();
    assert!(err.contains("wheel digest mismatch"), "{err}");
    assert!(err.contains(&actual), "{err}");

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn d01_adapter_profile_selection_and_falsely_compatible_rejection() {
    let mut all_caps = serde_json::Map::new();
    for cap in CONTRACT_CAPABILITIES {
        all_caps.insert(
            cap.to_owned(),
            serde_json::json!({"status": "verified", "probeKind": "behavior_probe", "detail": "ok"}),
        );
    }

    // 1. C07 Candidate with MapSceneFrame + native contracts -> CandidateMapSceneFrame (Verified)
    let candidate = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "adapterProfile": "candidate-mapscene-frame",
            "nativeExtensionSha256": C07_CANDIDATE_NATIVE_SHA256,
            "frameResultVersion": EXPECTED_FRAME_RESULT_VERSION,
            "nativeContracts": REQUIRED_NATIVE_CONTRACTS,
            "capabilities": all_caps,
            "detail": "c07 candidate"
        }),
    );
    assert_eq!(
        candidate.adapter_profile,
        EngineAdapterProfile::CandidateMapSceneFrame
    );
    assert_eq!(candidate.adapter_version, ENGINE_ADAPTER_VERSION);
    assert_eq!(candidate.readiness, EngineReadiness::Verified);
    assert_eq!(candidate.readiness.exit_code(), 0);
    assert_eq!(candidate.verified_capabilities().len(), 12);
    let mut unbound = candidate.clone();
    assert_eq!(
        bind_render_engine(&mut unbound, None).unwrap()["verified"],
        false
    );
    assert!(!unbound.available);
    assert!(unbound.verified_capabilities().is_empty());

    // 2. Pinned control 1.49.0 -> PinnedControl (Verified)
    let control = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.49.0",
            "adapterProfile": "pinned-control",
            "capabilities": all_caps,
            "detail": "pinned control"
        }),
    );
    assert_eq!(control.adapter_profile, EngineAdapterProfile::PinnedControl);
    assert_eq!(control.readiness, EngineReadiness::Verified);
    assert_eq!(control.verified_capabilities().len(), 12);

    // 3. Public 1.53.1 -> explicit Public153Limited (Limited, exit 2)
    let mut limited_caps = serde_json::Map::new();
    for cap in CONTRACT_CAPABILITIES {
        let st = if matches!(cap, "render.terrain_still" | "render.keyed_frame") {
            "verified"
        } else {
            "unsupported"
        };
        limited_caps.insert(
            cap.to_owned(),
            serde_json::json!({"status": st, "probeKind": "behavior_probe", "detail": st}),
        );
    }
    let public_153 = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "adapterProfile": "public-1.53-limited",
            "capabilities": limited_caps,
            "detail": "public 1.53.1 limited"
        }),
    );
    assert_eq!(
        public_153.adapter_profile,
        EngineAdapterProfile::Public153Limited
    );
    assert_eq!(public_153.readiness, EngineReadiness::Limited);
    assert_eq!(public_153.readiness.exit_code(), 2);
    assert!(!public_153.is_capability_verified("frame.terrain_projection"));
    assert!(!public_153.is_capability_verified("mesh.camera_projection"));

    // 4. Falsely compatible candidate (claims native contracts or frame version without behavior) -> Incompatible, exit 3, 0 caps
    let fake_candidate = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": false,
            "incompatible": true,
            "falselyCompatible": true,
            "version": "1.53.1",
            "adapterProfile": "unrecognized",
            "nativeContracts": REQUIRED_NATIVE_CONTRACTS,
            "capabilities": all_caps,
            "detail": "falsely compatible forge3d candidate: declared native contracts without verified behavior"
        }),
    );
    assert!(!fake_candidate.available);
    assert_eq!(fake_candidate.readiness, EngineReadiness::Incompatible);
    assert_eq!(fake_candidate.readiness.exit_code(), 3);
    assert_eq!(
        fake_candidate.adapter_profile,
        EngineAdapterProfile::Unrecognized
    );
    assert!(fake_candidate.verified_capabilities().is_empty());
}

#[test]
fn d01_native_extension_mismatch_and_pkg_or_env_change_invalidation() {
    let mismatch = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": false,
            "incompatible": true,
            "detail": "import forge3d failed: NativeExtensionMismatch: expected contract 1.53.1"
        }),
    );
    assert!(!mismatch.available);
    assert_eq!(mismatch.readiness, EngineReadiness::Incompatible);
    assert_eq!(mismatch.readiness.exit_code(), 3);

    // Package __init__.py mutation and env var mutation must invalidate freshness.
    let root = std::env::temp_dir().join(format!(
        "forge3d-d01-pkg-invalidation-{}",
        studio_core::ids::new_id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let fake_py = root.join("python.exe");
    let fake_pkg = root.join("__init__.py");
    let fake_ext = root.join("_forge3d.pyd");
    std::fs::write(&fake_py, b"py-v1").unwrap();
    std::fs::write(&fake_pkg, b"__version__ = '1.53.1'\n").unwrap();
    std::fs::write(&fake_ext, b"ext-v1").unwrap();

    let mut status = engine_status_from_probe(
        fake_py.to_str().unwrap(),
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "pythonExecutable": fake_py.to_str().unwrap(),
            "forge3dFile": fake_pkg.to_str().unwrap(),
            "nativeExtensionPath": fake_ext.to_str().unwrap(),
            "adapter": "Test GPU",
            "backend": "Vulkan",
            "detail": "ok"
        }),
    );
    assert!(Forge3dState::is_status_fresh(&status));
    let fp1 = status.fingerprint().unwrap().to_owned();

    // Mutate __init__.py bytes only -> stale + new fingerprint
    std::fs::write(&fake_pkg, b"__version__ = '1.53.1'\n# patched\n").unwrap();
    assert!(!Forge3dState::is_status_fresh(&status));
    let refreshed = engine_status_from_probe(
        fake_py.to_str().unwrap(),
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "pythonExecutable": fake_py.to_str().unwrap(),
            "forge3dFile": fake_pkg.to_str().unwrap(),
            "nativeExtensionPath": fake_ext.to_str().unwrap(),
            "adapter": "Test GPU",
            "backend": "Vulkan",
            "detail": "ok"
        }),
    );
    assert_ne!(refreshed.fingerprint().unwrap(), fp1);
    assert!(Forge3dState::is_status_fresh(&refreshed));

    // Divergent FORGE3D_STUDIO_PYTHON / PYTHONPATH snapshot invalidates freshness
    status = refreshed.clone();
    status.probed_env_python = Some("C:/other/python.exe".to_owned());
    assert!(!Forge3dState::is_status_fresh(&status));

    let mut status_pp = refreshed.clone();
    status_pp.probed_env_python_path = Some("C:/other/site-packages".to_owned());
    assert!(!Forge3dState::is_status_fresh(&status_pp));
    let mut path_changed = refreshed.clone();
    path_changed.probed_search_path = Some("different PATH".into());
    assert!(!Forge3dState::is_status_fresh(&path_changed));

    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn d01_mismatched_wheel_and_native_digest_are_strictly_rejected() {
    let mut all_caps = serde_json::Map::new();
    for cap in CONTRACT_CAPABILITIES {
        all_caps.insert(
            cap.to_owned(),
            serde_json::json!({"status": "verified", "probeKind": "behavior_probe", "detail": "ok"}),
        );
    }

    // 1. Candidate claiming candidate-mapscene-frame with a NON-C07 native digest is rejected immediately
    let spoofed_native = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "adapterProfile": "forge3d.adapter.v1/candidate-mapscene-frame",
            "frameResultVersion": EXPECTED_FRAME_RESULT_VERSION,
            "nativeContracts": REQUIRED_NATIVE_CONTRACTS,
            "nativeExtensionPath": "C:/spoof/_forge3d.pyd",
            "nativeExtensionSha256": PINNED_CONTROL_NATIVE_SHA256,
            "capabilities": all_caps,
            "detail": "spoofed native"
        }),
    );
    assert!(!spoofed_native.available);
    assert_eq!(spoofed_native.readiness, EngineReadiness::Incompatible);
    assert_eq!(spoofed_native.readiness.exit_code(), 3);
    assert_eq!(
        spoofed_native.adapter_profile,
        EngineAdapterProfile::Unrecognized
    );
    assert!(spoofed_native.verified_capabilities().is_empty());
    assert!(
        spoofed_native
            .detail
            .contains("C07 candidate native extension digest mismatch"),
        "{}",
        spoofed_native.detail
    );

    // 2. Loading C07 candidate + supplying a mismatched wheel (e.g. pinned control wheel) MUST reject
    //    and disable the candidate (available=false, exit 3, 0 verified caps).
    let mut c07_status = engine_status_from_probe(
        "python",
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "adapterProfile": "forge3d.adapter.v1/candidate-mapscene-frame",
            "frameResultVersion": EXPECTED_FRAME_RESULT_VERSION,
            "nativeContracts": REQUIRED_NATIVE_CONTRACTS,
            "nativeExtensionPath": "C:/c07/_forge3d.pyd",
            "nativeExtensionSha256": C07_CANDIDATE_NATIVE_SHA256,
            "capabilities": all_caps,
            "detail": "c07 candidate"
        }),
    );
    assert!(c07_status.available);
    assert_eq!(c07_status.readiness, EngineReadiness::Verified);
    assert_eq!(c07_status.verified_capabilities().len(), 12);

    // Verify against real pinned-control wheel if present on disk, or an unrecognized wheel file
    let pinned_whl = Path::new(
        r"D:\forge3d-studio\.worktrees\review-wheels-98040910\forge3d-1.49.0-cp310-abi3-win_amd64.whl",
    );
    let c07_whl = Path::new(
        r"D:\forge3d\cache\phase-c-envs\wheels\c07r2\forge3d-1.53.1-cp310-abi3-win_amd64.whl",
    );
    let superseded = Path::new(
        r"D:\forge3d\cache\phase-c-envs\wheels\final\forge3d-1.53.1-cp310-abi3-win_amd64.whl",
    );
    let final2 = Path::new(
        r"D:\forge3d\cache\phase-c-envs\wheels\final2\forge3d-1.53.1-cp310-abi3-win_amd64.whl",
    );
    let final3 = Path::new(
        r"D:\forge3d\cache\phase-c-envs\wheels\final3\forge3d-1.53.1-cp310-abi3-win_amd64.whl",
    );
    for retired in [final2, final3] {
        if retired.is_file() {
            assert!(verify_known_wheel(retired).is_err());
        }
    }
    if superseded.is_file() {
        assert!(verify_known_wheel(superseded).is_err());
    }
    if c07_whl.is_file() {
        let mut ok_c07 = c07_status.clone();
        let binding =
            enforce_wheel_binding(&mut ok_c07, c07_whl).expect("matching C07 wheel binds");
        assert_eq!(binding["verified"], true);
        assert_eq!(binding["nativeMatch"], true);
        assert_eq!(
            ok_c07.identity.as_ref().unwrap().wheel_sha256.as_deref(),
            Some(C07_CANDIDATE_WHEEL_SHA256)
        );
    }
    if pinned_whl.is_file() {
        let err = enforce_wheel_binding(&mut c07_status, pinned_whl)
            .expect_err("pinned control wheel must be rejected when C07 is loaded");
        assert!(err.contains("wheel/engine profile mismatch"), "{err}");
        assert!(!c07_status.available);
        assert_eq!(c07_status.readiness, EngineReadiness::Incompatible);
        assert_eq!(c07_status.readiness.exit_code(), 3);
        assert_eq!(
            c07_status.adapter_profile,
            EngineAdapterProfile::Unrecognized
        );
        assert!(c07_status.verified_capabilities().is_empty());
    }
}

#[test]
fn e03_data_engine_reuses_fresh_cache_and_never_spoofs_verified_render_status() {
    let state = Forge3dState::new();
    // Uncached: resolves fast without populating the strict render probe cache and never claims Verified.
    let uncached = state.data_engine();
    assert!(uncached.available);
    assert_ne!(uncached.readiness, EngineReadiness::Verified);
    assert!(
        state.engine.lock().unwrap().is_none(),
        "data_engine() must not populate the strict render probe cache"
    );

    // Cached & fresh: returns the cached verified status directly.
    let mut cached = engine_status_from_probe(
        "C:/cached/python.exe",
        None,
        &serde_json::json!({
            "ok": true,
            "version": "1.53.1",
            "adapterProfile": "forge3d.adapter.v1/candidate-mapscene-frame",
            "frameResultVersion": EXPECTED_FRAME_RESULT_VERSION,
            "nativeContracts": REQUIRED_NATIVE_CONTRACTS,
            "nativeExtensionPath": "C:/cached/_forge3d.pyd",
            "nativeExtensionSha256": C07_CANDIDATE_NATIVE_SHA256,
            "detail": "cached"
        }),
    );
    cached.identity = None; // No on-disk file check needed for synthetic unit test.
    state.set_cached_engine_for_test(cached.clone());
    let reused = state.data_engine();
    assert_eq!(reused.python, "C:/cached/python.exe");
    assert_eq!(reused.adapter_profile, cached.adapter_profile);
}
