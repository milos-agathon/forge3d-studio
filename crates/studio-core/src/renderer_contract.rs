//! Independent Rust schema reader & validator for Forge3D Studio Renderer Contract v1.0.0.
//!
//! Runs alongside `contracts/renderer-contract/v1/python_validator.py` on the exact
//! same valid and malformed conformance fixtures to guarantee identical decisions
//! across the Rust shell and Python engine/service boundary.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CONTRACT_VERSION: &str = "1.0.0";

const VALID_MESSAGE_TYPES: &[&str] = &["render_request", "render_reply", "job_receipt"];
const VALID_KINDS: &[&str] = &["preview", "still", "keyed-frame"];
const VALID_STATUSES: &[&str] = &[
    "ok",
    "unsupported",
    "partial",
    "cancelled",
    "stale",
    "malformed",
    "failed",
];
const VALID_SKY_MODELS: &[&str] = &["hosek", "preetham", "aether", "hdri"];
const VALID_CAPABILITIES: &[&str] = &[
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
];
const VALID_DISPOSITIONS: &[&str] = &[
    "rendered",
    "skipped_node_scoped",
    "skipped_empty_mask",
    "failed_import",
    "failed_render",
    "unsupported_camera",
];
const VALID_ERROR_CODES: &[&str] = &[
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
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationDecision {
    pub valid: bool,
    pub rule_codes: Vec<String>,
    pub expanded_capabilities: Vec<String>,
}

fn is_non_empty_str(v: Option<&Value>) -> bool {
    matches!(v.and_then(Value::as_str), Some(s) if !s.is_empty())
}

fn is_int(v: Option<&Value>) -> Option<i64> {
    let value = v?;
    if value.is_boolean() {
        return None;
    }
    value.as_i64()
}

fn as_finite_f64(v: Option<&Value>) -> Option<f64> {
    let value = v?;
    if value.is_boolean() {
        return None;
    }
    let f = value.as_f64()?;
    f.is_finite().then_some(f)
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_unique_str_list(v: Option<&Value>) -> Option<Vec<String>> {
    let arr = v?.as_array()?;
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str()?;
        if s.is_empty() || !seen.insert(s.to_owned()) {
            return None;
        }
        out.push(s.to_owned());
    }
    Some(out)
}

fn validate_engine_identity(v: Option<&Value>) -> bool {
    let Some(obj) = v.and_then(Value::as_object) else {
        return false;
    };
    let required = [
        "pythonExecutable",
        "packageVersion",
        "forge3dFile",
        "nativeExtensionPath",
        "nativeExtensionSha256",
        "adapter",
        "backend",
        "contractVersion",
    ];
    for key in required {
        if !is_non_empty_str(obj.get(key)) {
            return false;
        }
    }
    let Some(native_sha) = obj.get("nativeExtensionSha256").and_then(Value::as_str) else {
        return false;
    };
    if !is_sha256_hex(native_sha) {
        return false;
    }
    if obj.get("contractVersion").and_then(Value::as_str) != Some(CONTRACT_VERSION) {
        return false;
    }
    if let Some(wheel) = obj.get("wheelSha256") {
        if !wheel.is_null() {
            let Some(s) = wheel.as_str() else {
                return false;
            };
            if !is_sha256_hex(s) {
                return false;
            }
        }
    }
    if let Some(driver) = obj.get("driverVersion") {
        if !driver.is_null() && !driver.is_string() {
            return false;
        }
    }
    true
}

fn validate_error_object(v: Option<&Value>) -> bool {
    let Some(obj) = v.and_then(Value::as_object) else {
        return false;
    };
    let Some(code) = obj.get("code").and_then(Value::as_str) else {
        return false;
    };
    if !VALID_ERROR_CODES.contains(&code) {
        return false;
    }
    if !is_non_empty_str(obj.get("message")) {
        return false;
    }
    if !matches!(obj.get("retryable"), Some(Value::Bool(_))) {
        return false;
    }
    if let Some(mc) = obj.get("missingCapabilities") {
        if !mc.is_null() {
            let Some(list) = validate_unique_str_list(Some(mc)) else {
                return false;
            };
            if list
                .iter()
                .any(|c| !VALID_CAPABILITIES.contains(&c.as_str()))
            {
                return false;
            }
        }
    }
    if let Some(rem) = obj.get("remediation") {
        if !rem.is_null() && !rem.is_string() {
            return false;
        }
    }
    true
}

fn validate_mesh_report(v: Option<&Value>) -> bool {
    let Some(obj) = v.and_then(Value::as_object) else {
        return false;
    };
    let Some(req_ids) = validate_unique_str_list(obj.get("requestedIds")) else {
        return false;
    };
    let Some(ren_ids) = validate_unique_str_list(obj.get("renderedIds")) else {
        return false;
    };
    let Some(disps) = obj.get("dispositions").and_then(Value::as_array) else {
        return false;
    };
    let mut seen = BTreeSet::new();
    let mut rendered_from_disps = BTreeSet::new();
    for d in disps {
        let Some(dobj) = d.as_object() else {
            return false;
        };
        let Some(oid) = dobj.get("objectId").and_then(Value::as_str) else {
            return false;
        };
        let Some(disp) = dobj.get("disposition").and_then(Value::as_str) else {
            return false;
        };
        if oid.is_empty() || !VALID_DISPOSITIONS.contains(&disp) || !seen.insert(oid.to_owned()) {
            return false;
        }
        if disp == "rendered" {
            rendered_from_disps.insert(oid.to_owned());
        }
        if let Some(reason) = dobj.get("reason") {
            if !reason.is_null() && !reason.is_string() {
                return false;
            }
        }
    }
    let req_set: BTreeSet<String> = req_ids.into_iter().collect();
    let ren_set: BTreeSet<String> = ren_ids.into_iter().collect();
    seen == req_set
        && ren_set == rendered_from_disps
        && obj
            .get("meshesRendered")
            .is_none_or(|v| v.as_u64() == Some(ren_set.len() as u64))
}

pub fn expand_required_capabilities(req: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut caps = BTreeSet::new();
    caps.insert("render.terrain_still".to_owned());

    let kind = req.get("kind").and_then(Value::as_str);
    if kind == Some("keyed-frame") {
        caps.insert("render.keyed_frame".to_owned());
    }

    if req
        .get("meshes")
        .and_then(Value::as_array)
        .is_some_and(|m| !m.is_empty())
    {
        caps.insert("mesh.camera_projection".to_owned());
        caps.insert("frame.terrain_projection".to_owned());
    }

    let quality = req.get("quality").and_then(Value::as_object);
    let sky = quality.and_then(|q| q.get("sky")).and_then(Value::as_bool) == Some(true);
    if sky && is_non_empty_str(req.get("environment")) {
        caps.insert("sky.hdri_backdrop".to_owned());
    }

    if let Some(ibl) = as_finite_f64(req.get("iblIntensity")) {
        if (ibl - 1.0).abs() > 1e-6 {
            caps.insert("lighting.ibl_intensity".to_owned());
        }
    }

    let aov = quality
        .and_then(|q| q.get("aov"))
        .and_then(Value::as_object);
    let denoise = quality
        .and_then(|q| q.get("denoise"))
        .and_then(Value::as_bool)
        == Some(true);
    if denoise {
        caps.insert("denoise.oidn_runtime".to_owned());
    }
    for channel in ["albedo", "normal", "depth"] {
        if denoise || aov.and_then(|a| a.get(channel)).and_then(Value::as_bool) == Some(true) {
            caps.insert("frame.in_memory_aov".to_owned());
            caps.insert(format!("aov.{channel}"));
        }
    }

    if let Some(layers) = req.get("cartography").and_then(Value::as_array) {
        for layer in layers {
            let Some(lobj) = layer.as_object() else {
                continue;
            };
            if lobj.get("visible").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            match lobj.get("type").and_then(Value::as_str) {
                Some("plate") => {
                    caps.insert("frame.in_memory_aov".to_owned());
                    caps.insert("aov.depth".to_owned());
                }
                Some("vector" | "polygon" | "graticule" | "labels") => {
                    caps.insert("frame.terrain_projection".to_owned());
                }
                _ => {}
            }
        }
    }

    caps.into_iter().collect()
}

fn validate_request(
    msg: &serde_json::Map<String, Value>,
    rules: &mut BTreeSet<String>,
) -> Vec<String> {
    let required = [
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
    ];
    for field in required {
        if !msg.contains_key(field) {
            rules.insert("MISSING_REQUIRED_FIELD".to_owned());
        }
    }

    if msg.contains_key("requestId") && !is_non_empty_str(msg.get("requestId")) {
        rules.insert("INVALID_REQUEST_ID".to_owned());
    }
    if msg.contains_key("sessionId") && !matches!(is_int(msg.get("sessionId")), Some(n) if n >= 1) {
        rules.insert("INVALID_SESSION_ID".to_owned());
    }
    if msg.contains_key("revision") && !matches!(is_int(msg.get("revision")), Some(n) if n >= 0) {
        rules.insert("INVALID_REVISION".to_owned());
    }
    if msg.contains_key("sequence") && !matches!(is_int(msg.get("sequence")), Some(n) if n >= 0) {
        rules.insert("INVALID_SEQUENCE".to_owned());
    }
    if let Some(kind) = msg.get("kind") {
        if !matches!(kind.as_str(), Some(k) if VALID_KINDS.contains(&k)) {
            rules.insert("INVALID_KIND".to_owned());
        }
    }
    if msg.contains_key("dem") && !is_non_empty_str(msg.get("dem")) {
        rules.insert("INVALID_DEM".to_owned());
    }
    if msg.contains_key("width") && msg.contains_key("height") {
        let valid_dims = matches!(
            (is_int(msg.get("width")), is_int(msg.get("height"))),
            (Some(w), Some(h)) if (64..=4096).contains(&w) && (64..=4096).contains(&h)
        );
        if !valid_dims {
            rules.insert("INVALID_DIMENSIONS".to_owned());
        }
    }
    if msg.contains_key("zScale")
        && !matches!(as_finite_f64(msg.get("zScale")), Some(z) if (0.1..=50.0).contains(&z))
    {
        rules.insert("INVALID_Z_SCALE".to_owned());
    }
    if msg.contains_key("exposure")
        && !matches!(as_finite_f64(msg.get("exposure")), Some(e) if e > 0.0)
    {
        rules.insert("INVALID_EXPOSURE".to_owned());
    }
    if msg.contains_key("iblIntensity")
        && !matches!(as_finite_f64(msg.get("iblIntensity")), Some(v) if v >= 0.0)
    {
        rules.insert("INVALID_IBL_INTENSITY".to_owned());
    }
    if let Some(env) = msg.get("environment") {
        if !env.is_null() && !is_non_empty_str(Some(env)) {
            rules.insert("INVALID_ENVIRONMENT".to_owned());
        }
    }
    if msg.contains_key("environmentBackgroundIntensity")
        && !matches!(as_finite_f64(msg.get("environmentBackgroundIntensity")), Some(v) if v >= 0.0)
    {
        rules.insert("INVALID_ENV_BG_INTENSITY".to_owned());
    }

    if let Some(cam_val) = msg.get("camera") {
        if let Some(cam) = cam_val.as_object() {
            if let Some(h) = cam.get("handedness") {
                if h.as_str() != Some("right-handed-z-up") {
                    rules.insert("INVALID_CAMERA".to_owned());
                }
            }
            if let Some(cf) = cam.get("coordinateFrame") {
                if cf.as_str() != Some("mesh:zup:north:dem") {
                    rules.insert("INVALID_CAMERA".to_owned());
                }
            }
            if let Some(u) = cam.get("units") {
                if u.as_str() != Some("metres") {
                    rules.insert("INVALID_CAMERA".to_owned());
                }
            }
            if as_finite_f64(cam.get("phiDeg")).is_none() {
                rules.insert("INVALID_CAMERA".to_owned());
            }
            if !matches!(as_finite_f64(cam.get("thetaDeg")), Some(t) if t > 0.0 && t < 180.0) {
                rules.insert("INVALID_CAMERA".to_owned());
            }
            if let Some(roll) = cam.get("rollDeg") {
                if !matches!(as_finite_f64(Some(roll)), Some(r) if (-180.0..=180.0).contains(&r)) {
                    rules.insert("INVALID_CAMERA".to_owned());
                }
            }
            if let Some(radius) = cam.get("radius") {
                if !radius.is_null() && !matches!(as_finite_f64(Some(radius)), Some(r) if r > 0.0) {
                    rules.insert("INVALID_CAMERA".to_owned());
                }
            }
            let target_ok = cam
                .get("target")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.len() == 3 && arr.iter().all(|v| as_finite_f64(Some(v)).is_some())
                });
            if !target_ok {
                rules.insert("INVALID_CAMERA".to_owned());
            }
            if let Some(fov) = cam.get("fovDeg") {
                if !fov.is_null()
                    && !matches!(as_finite_f64(Some(fov)), Some(f) if f > 0.0 && f < 180.0)
                {
                    rules.insert("INVALID_FOV".to_owned());
                }
            }
            if let Some(clip) = cam.get("clip") {
                if !clip.is_null() {
                    let clip_ok = clip.as_array().is_some_and(|arr| {
                        arr.len() == 2
                            && matches!(
                                (as_finite_f64(arr.first()), as_finite_f64(arr.get(1))),
                                (Some(near), Some(far)) if near > 0.0 && near < far
                            )
                    });
                    if !clip_ok {
                        rules.insert("INVALID_CLIP".to_owned());
                    }
                }
            }
        } else {
            rules.insert("INVALID_CAMERA".to_owned());
        }
    }

    if let Some(sun_val) = msg.get("sun") {
        let sun_ok = sun_val.as_object().is_some_and(|sun| {
            as_finite_f64(sun.get("azimuthDeg")).is_some()
                && matches!(as_finite_f64(sun.get("elevationDeg")), Some(e) if (-90.0..=90.0).contains(&e))
                && matches!(as_finite_f64(sun.get("intensity")), Some(i) if i >= 0.0)
                && sun.get("color").and_then(Value::as_array).is_some_and(|c| {
                    c.len() == 3
                        && c.iter()
                            .all(|x| matches!(as_finite_f64(Some(x)), Some(v) if v >= 0.0))
                })
        });
        if !sun_ok {
            rules.insert("INVALID_SUN".to_owned());
        }
    }

    let preview = msg.get("kind").and_then(Value::as_str) == Some("preview");
    if let Some(output) = msg.get("output").filter(|v| !v.is_null()) {
        if preview || output.as_str().is_none_or(|path| path.trim().is_empty()) {
            rules.insert("INVALID_OUTPUT".to_owned());
        }
    }

    if let Some(q_val) = msg.get("quality") {
        let q_ok = q_val.as_object().is_some_and(|q| {
            let mode = q.get("mode").and_then(Value::as_str);
            let base = (mode == Some("final") || (preview && mode == Some("preview")))
                && matches!(q.get("shadows"), Some(Value::Bool(_)))
                && matches!(q.get("sky"), Some(Value::Bool(_)))
                && matches!(q.get("denoise"), Some(Value::Bool(_)))
                && q.get("aov").and_then(Value::as_object).is_some_and(|aov| {
                    matches!(aov.get("albedo"), Some(Value::Bool(_)))
                        && matches!(aov.get("normal"), Some(Value::Bool(_)))
                        && matches!(aov.get("depth"), Some(Value::Bool(_)))
                });
            if !base {
                return false;
            }
            if let Some(sm) = q.get("skyModel") {
                if !matches!(sm.as_str(), Some(s) if VALID_SKY_MODELS.contains(&s)) {
                    return false;
                }
            }
            if let Some(t) = q.get("skyTurbidity") {
                if !matches!(as_finite_f64(Some(t)), Some(v) if v > 0.0) {
                    return false;
                }
            }
            if let Some(ga) = q.get("skyGroundAlbedo") {
                if !matches!(as_finite_f64(Some(ga)), Some(v) if (0.0..=1.0).contains(&v)) {
                    return false;
                }
            }
            if let Some(se) = q.get("skyExposure") {
                if !matches!(as_finite_f64(Some(se)), Some(v) if v >= 0.0) {
                    return false;
                }
            }
            true
        });
        if !q_ok {
            rules.insert("INVALID_QUALITY".to_owned());
        }
    }

    if let Some(carto_val) = msg.get("cartography") {
        let carto_ok = carto_val.as_array().is_some_and(|layers| {
            let mut ids = BTreeSet::new();
            layers.iter().all(|layer| {
                matches_field(layer, &definitions()["CartographyLayerRequest"])
                    && layer["id"].as_str().is_some_and(|id| ids.insert(id))
            })
        });
        if !carto_ok {
            rules.insert("INVALID_CARTOGRAPHY".to_owned());
        }
    }

    if let Some(meshes_val) = msg.get("meshes") {
        if let Some(meshes) = meshes_val.as_array() {
            let mut seen_ids = BTreeSet::new();
            for entry in meshes {
                let Some(eobj) = entry.as_object() else {
                    rules.insert("INVALID_MESHES".to_owned());
                    continue;
                };
                let ok_entry = is_non_empty_str(eobj.get("objectId"))
                    && is_non_empty_str(eobj.get("path"))
                    && eobj
                        .get("transform")
                        .and_then(Value::as_array)
                        .is_some_and(|tr| {
                            tr.len() == 16 && tr.iter().all(|v| as_finite_f64(Some(v)).is_some())
                        })
                    && eobj
                        .get("node")
                        .is_none_or(|n| n.is_null() || n.is_string())
                    && eobj.get("baseColor").is_none_or(|colour| {
                        colour.as_array().is_some_and(|rgb| {
                            rgb.len() == 3
                                && rgb.iter().all(|v| {
                                    as_finite_f64(Some(v)).is_some_and(|c| (0.0..=1.0).contains(&c))
                                })
                        })
                    });
                if !ok_entry {
                    rules.insert("INVALID_MESHES".to_owned());
                } else if let Some(oid) = eobj.get("objectId").and_then(Value::as_str) {
                    if !seen_ids.insert(oid.to_owned()) {
                        rules.insert("DUPLICATE_MESH_OBJECT_ID".to_owned());
                    }
                }
            }
        } else {
            rules.insert("INVALID_MESHES".to_owned());
        }
    }

    let kf = msg.get("keyedFrame");
    if msg.get("kind").and_then(Value::as_str) == Some("keyed-frame") {
        let kf_ok = kf.and_then(Value::as_object).is_some_and(|k| {
            is_non_empty_str(k.get("sequenceId"))
                && matches!(
                    (is_int(k.get("frameIndex")), is_int(k.get("totalFrames"))),
                    (Some(idx), Some(total)) if idx >= 0 && total >= 1 && idx < total
                )
                && matches!(as_finite_f64(k.get("timeSec")), Some(t) if t >= 0.0)
        });
        if !kf_ok {
            rules.insert("INVALID_KEYED_FRAME".to_owned());
        }
    } else if kf.is_some_and(|v| !v.is_null()) {
        rules.insert("INVALID_KEYED_FRAME".to_owned());
    }

    let expanded = expand_required_capabilities(msg);
    if let Some(ec) = msg.get("expectedCapabilities") {
        match validate_unique_str_list(Some(ec)) {
            Some(mut list)
                if list
                    .iter()
                    .all(|c| VALID_CAPABILITIES.contains(&c.as_str())) =>
            {
                list.sort();
                if list != expanded {
                    rules.insert("CAPABILITY_EXPANSION_MISMATCH".to_owned());
                }
            }
            _ => {
                rules.insert("INVALID_CAPABILITY_LIST".to_owned());
            }
        }
    }
    if let Some(ac) = msg.get("availableCapabilities") {
        match validate_unique_str_list(Some(ac)) {
            Some(list)
                if list
                    .iter()
                    .all(|c| VALID_CAPABILITIES.contains(&c.as_str())) =>
            {
                let avail: BTreeSet<String> = list.into_iter().collect();
                if expanded.iter().any(|c| !avail.contains(c)) {
                    rules.insert("INSUFFICIENT_CAPABILITIES".to_owned());
                }
            }
            _ => {
                rules.insert("INVALID_CAPABILITY_LIST".to_owned());
            }
        }
    }

    expanded
}

fn compatible_error(status: &str, err: Option<&Value>, receipt: bool) -> bool {
    let code = err.and_then(|e| e.get("code")).and_then(Value::as_str);
    // The shell observes an unavailable worker. There is no renderer reply.
    if matches!(code, Some("renderer_crashed" | "renderer_busy")) {
        return receipt
            && status == "failed"
            && err
                .and_then(|e| e.get("retryable"))
                .and_then(Value::as_bool)
                == Some(true);
    }
    match status {
        "unsupported" => matches!(
            code,
            Some(
                "capability_unsupported"
                    | "camera_invalid"
                    | "mesh_missing_or_failed"
                    | "hdr_invalid_or_missing"
                    | "ibl_invalid"
                    | "aov_unavailable"
                    | "denoise_unavailable"
                    | "plate_depth_unavailable"
            )
        ),
        "failed" => !matches!(
            code,
            Some(
                "cancelled"
                    | "stale_session_or_engine"
                    | "malformed_reply"
                    | "capability_unsupported"
            )
        ),
        "partial" => {
            matches!(code, Some("destination_collision" | "publication_io_error"))
                || (receipt && code == Some("cancelled"))
        }
        "cancelled" => code == Some("cancelled"),
        "stale" => code == Some("stale_session_or_engine"),
        "malformed" => code == Some("malformed_reply"),
        _ => true,
    }
}

fn valid_plane(p: &serde_json::Map<String, Value>, channels: &mut BTreeSet<String>) -> bool {
    let Some(channel) = p.get("channel").and_then(Value::as_str) else {
        return false;
    };
    let (dtype, count, space) = match channel {
        "beauty" | "plate" => ("uint8", 3, "srgb"),
        "albedo" => ("float32", 3, "linear_rgb"),
        "normal" => ("float32", 3, "world_normal"),
        "depth" if as_finite_f64(p.get("invalidSentinel")).is_some_and(|v| v <= 0.0) => {
            ("float32", 1, "linear_depth")
        }
        _ => return false,
    };
    channels.insert(channel.to_owned())
        && is_int(p.get("width")).is_some_and(|w| w >= 1)
        && is_int(p.get("height")).is_some_and(|h| h >= 1)
        && p.get("dtype").and_then(Value::as_str) == Some(dtype)
        && is_int(p.get("channels")) == Some(count)
        && p.get("colorSpace").and_then(Value::as_str) == Some(space)
        && p.get("pixelOrigin").and_then(Value::as_str) == Some("top-left")
        && p.get("sha256")
            .is_none_or(|v| v.is_null() || v.as_str().is_some_and(is_sha256_hex))
}

fn validate_reply(
    msg: &serde_json::Map<String, Value>,
    rules: &mut BTreeSet<String>,
) -> Vec<String> {
    for field in [
        "requestId",
        "sessionId",
        "revision",
        "sequence",
        "status",
        "publishedFiles",
    ] {
        if !msg.contains_key(field) {
            rules.insert("MISSING_REQUIRED_FIELD".to_owned());
        }
    }

    if msg.contains_key("requestId") && !is_non_empty_str(msg.get("requestId")) {
        rules.insert("INVALID_REQUEST_ID".to_owned());
    }
    if msg.contains_key("sessionId") && !matches!(is_int(msg.get("sessionId")), Some(n) if n >= 1) {
        rules.insert("INVALID_SESSION_ID".to_owned());
    }
    if msg.contains_key("revision") && !matches!(is_int(msg.get("revision")), Some(n) if n >= 0) {
        rules.insert("INVALID_REVISION".to_owned());
    }
    if msg.contains_key("sequence") && !matches!(is_int(msg.get("sequence")), Some(n) if n >= 0) {
        rules.insert("INVALID_SEQUENCE".to_owned());
    }

    let status = msg.get("status").and_then(Value::as_str);
    if msg.contains_key("status") && !matches!(status, Some(s) if VALID_STATUSES.contains(&s)) {
        rules.insert("INVALID_STATUS".to_owned());
    }

    if let Some(ei) = msg.get("engineIdentity") {
        if !ei.is_null() && !validate_engine_identity(Some(ei)) {
            rules.insert("INVALID_ENGINE_IDENTITY".to_owned());
        }
    }

    let pub_list = validate_unique_str_list(msg.get("publishedFiles"));
    if msg.contains_key("publishedFiles") && pub_list.is_none() {
        rules.insert("INVALID_PUBLISHED_FILES".to_owned());
    }

    let mr_val = msg.get("meshReport").filter(|v| !v.is_null());
    let mr_valid = mr_val.is_none_or(|v| validate_mesh_report(Some(v)));
    if !mr_valid {
        rules.insert("INVALID_MESH_REPORT".to_owned());
    }

    if status == Some("ok")
        && !msg
            .get("planes")
            .and_then(Value::as_array)
            .is_some_and(|planes| {
                planes
                    .iter()
                    .any(|plane| plane.get("channel").and_then(Value::as_str) == Some("beauty"))
            })
    {
        rules.insert("MISSING_BEAUTY_PLANE".to_owned());
    }
    if let Some(planes_val) = msg.get("planes") {
        if !planes_val.is_null() {
            if let Some(planes) = planes_val.as_array() {
                let w = is_int(msg.get("width"));
                let h = is_int(msg.get("height"));
                let mut channels = BTreeSet::new();
                for p in planes {
                    let Some(po) = p.as_object() else {
                        rules.insert("INVALID_PLANES".to_owned());
                        break;
                    };
                    if !valid_plane(po, &mut channels) {
                        rules.insert("INVALID_PLANES".to_owned());
                        break;
                    }
                    if status == Some("ok") {
                        if let (Some(rw), Some(rh), Some(pw), Some(ph), Some(ch)) = (
                            w,
                            h,
                            is_int(po.get("width")),
                            is_int(po.get("height")),
                            po.get("channel").and_then(Value::as_str),
                        ) {
                            if matches!(ch, "beauty" | "albedo" | "normal" | "depth")
                                && (pw != rw || ph != rh)
                            {
                                rules.insert("PLANE_DIMENSION_MISMATCH".to_owned());
                            }
                        }
                    }
                }
            } else {
                rules.insert("INVALID_PLANES".to_owned());
            }
        }
    }

    let err = msg.get("error").filter(|v| !v.is_null());
    match status {
        Some("ok") => {
            if err.is_some() {
                rules.insert("OK_REPLY_MUST_NOT_HAVE_ERROR".to_owned());
            }
            let dims_ok = matches!(
                (is_int(msg.get("width")), is_int(msg.get("height"))),
                (Some(w), Some(h)) if (64..=4096).contains(&w) && (64..=4096).contains(&h)
            );
            if !dims_ok {
                rules.insert("OK_REPLY_MISSING_DIMENSIONS".to_owned());
            }
            if msg.get("pixelOrigin").and_then(Value::as_str) != Some("top-left") {
                rules.insert("INVALID_PIXEL_ORIGIN".to_owned());
            }
            if let (Some(mr), Some(pub_files)) = (mr_val.filter(|_| mr_valid), pub_list.as_ref()) {
                if !pub_files.is_empty() {
                    let req_len = mr["requestedIds"].as_array().map(Vec::len).unwrap_or(0);
                    let ren_len = mr["renderedIds"].as_array().map(Vec::len).unwrap_or(0);
                    if ren_len < req_len {
                        rules.insert("FINAL_EXPORT_OMITTED_REQUESTED_MESH".to_owned());
                    }
                }
            }
        }
        Some(other) if VALID_STATUSES.contains(&other) => {
            if !validate_error_object(err) {
                rules.insert("NON_OK_REPLY_REQUIRES_ERROR".to_owned());
            } else if !compatible_error(other, err, false) {
                rules.insert("STATUS_ERROR_MISMATCH".to_owned());
            }
            if other == "unsupported" {
                let has_missing = err
                    .and_then(Value::as_object)
                    .and_then(|e| e.get("missingCapabilities"))
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
                if !has_missing {
                    rules.insert("UNSUPPORTED_REQUIRES_MISSING_CAPABILITIES".to_owned());
                }
                if pub_list.as_ref().is_some_and(|p| !p.is_empty()) {
                    rules.insert("ZERO_FINAL_FILES_VIOLATED".to_owned());
                }
            } else if matches!(other, "cancelled" | "stale" | "malformed" | "failed") {
                if pub_list.as_ref().is_some_and(|p| !p.is_empty()) {
                    rules.insert("ZERO_FINAL_FILES_VIOLATED".to_owned());
                }
            } else if other == "partial" && pub_list.as_ref().is_some_and(Vec::is_empty) {
                rules.insert("PARTIAL_REQUIRES_PUBLISHED_PREFIX".to_owned());
            }
        }
        _ => {}
    }

    Vec::new()
}

fn validate_receipt(
    msg: &serde_json::Map<String, Value>,
    rules: &mut BTreeSet<String>,
) -> Vec<String> {
    let required = [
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
    ];
    for field in required {
        if !msg.contains_key(field) {
            rules.insert("MISSING_REQUIRED_FIELD".to_owned());
        }
    }

    if msg.contains_key("jobId") && !is_non_empty_str(msg.get("jobId")) {
        rules.insert("INVALID_JOB_ID".to_owned());
    }
    if msg.contains_key("requestId") && !is_non_empty_str(msg.get("requestId")) {
        rules.insert("INVALID_REQUEST_ID".to_owned());
    }
    if msg.contains_key("sessionId") && !matches!(is_int(msg.get("sessionId")), Some(n) if n >= 1) {
        rules.insert("INVALID_SESSION_ID".to_owned());
    }
    if msg.contains_key("revision") && !matches!(is_int(msg.get("revision")), Some(n) if n >= 0) {
        rules.insert("INVALID_REVISION".to_owned());
    }
    if msg.contains_key("sequence") && !matches!(is_int(msg.get("sequence")), Some(n) if n >= 0) {
        rules.insert("INVALID_SEQUENCE".to_owned());
    }
    if let Some(kind) = msg.get("kind") {
        if !matches!(kind.as_str(), Some(k) if VALID_KINDS.contains(&k)) {
            rules.insert("INVALID_KIND".to_owned());
        }
    }
    let status = msg.get("status").and_then(Value::as_str);
    if msg.contains_key("status") && !matches!(status, Some(s) if VALID_STATUSES.contains(&s)) {
        rules.insert("INVALID_STATUS".to_owned());
    }
    if msg.contains_key("engineIdentity") && !validate_engine_identity(msg.get("engineIdentity")) {
        rules.insert("INVALID_ENGINE_IDENTITY".to_owned());
    }
    let kind = msg.get("kind").and_then(Value::as_str);
    let successful_file = status == Some("ok") && matches!(kind, Some("still" | "keyed-frame"));
    if let Some(report) = msg.get("meshReport") {
        if !validate_mesh_report(Some(report)) {
            rules.insert("INVALID_MESH_REPORT".to_owned());
        } else if successful_file
            && report["renderedIds"].as_array().map(Vec::len)
                != report["requestedIds"].as_array().map(Vec::len)
        {
            rules.insert("FINAL_EXPORT_OMITTED_REQUESTED_MESH".to_owned());
        }
    }

    let rc = validate_unique_str_list(msg.get("requiredCapabilities"));
    let rc_valid = rc.as_ref().is_some_and(|list| {
        list.iter()
            .all(|c| VALID_CAPABILITIES.contains(&c.as_str()))
    });
    if msg.contains_key("requiredCapabilities") && !rc_valid {
        rules.insert("INVALID_CAPABILITY_LIST".to_owned());
    }

    let exp = validate_unique_str_list(msg.get("expectedFiles"));
    let pub_list = validate_unique_str_list(msg.get("publishedFiles"));
    if msg.contains_key("expectedFiles") && exp.is_none() {
        rules.insert("INVALID_EXPECTED_FILES".to_owned());
    }
    if msg.contains_key("publishedFiles") && pub_list.is_none() {
        rules.insert("INVALID_PUBLISHED_FILES".to_owned());
    }

    if msg.get("kind").and_then(Value::as_str) == Some("keyed-frame") {
        let ok_kf = is_non_empty_str(msg.get("sequenceId"))
            && matches!(is_int(msg.get("frameIndex")), Some(n) if n >= 0);
        if !ok_kf {
            rules.insert("KEYED_RECEIPT_MISSING_FRAME_IDENTITY".to_owned());
        }
    }

    if let (Some(exp_files), Some(pub_files)) = (exp.as_ref(), pub_list.as_ref()) {
        let exp_set: BTreeSet<&String> = exp_files.iter().collect();
        let pub_set: BTreeSet<&String> = pub_files.iter().collect();
        if pub_files.iter().any(|f| !exp_set.contains(f)) {
            rules.insert("UNEXPECTED_PUBLISHED_FILE".to_owned());
        }
        if status == Some("ok") && pub_set != exp_set {
            rules.insert("OK_RECEIPT_FILE_SET_MISMATCH".to_owned());
        }
        if successful_file && pub_files.is_empty() {
            rules.insert("FINAL_SUCCESS_REQUIRES_FILES".to_owned());
        }
        if kind == Some("preview") && !(pub_files.is_empty() && exp_files.is_empty()) {
            rules.insert("PREVIEW_MUST_NOT_PUBLISH".to_owned());
        }
        if status == Some("partial") && (pub_files.is_empty() || pub_set == exp_set) {
            rules.insert("PARTIAL_REQUIRES_PUBLISHED_PREFIX".to_owned());
        }
    }

    let err = msg.get("error").filter(|v| !v.is_null());
    match status {
        Some("ok") => {
            if err.is_some() {
                rules.insert("OK_REPLY_MUST_NOT_HAVE_ERROR".to_owned());
            }
        }
        Some(other) if VALID_STATUSES.contains(&other) => {
            if !validate_error_object(err) {
                rules.insert("NON_OK_REPLY_REQUIRES_ERROR".to_owned());
            } else if !compatible_error(other, err, true) {
                rules.insert("STATUS_ERROR_MISMATCH".to_owned());
            }
            if other == "unsupported" {
                let has_missing = err
                    .and_then(Value::as_object)
                    .and_then(|e| e.get("missingCapabilities"))
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
                if !has_missing {
                    rules.insert("UNSUPPORTED_REQUIRES_MISSING_CAPABILITIES".to_owned());
                }
                if pub_list.as_ref().is_some_and(|p| !p.is_empty()) {
                    rules.insert("ZERO_FINAL_FILES_VIOLATED".to_owned());
                }
            } else if (matches!(other, "stale" | "malformed" | "failed")
                || (other == "cancelled"
                    && msg.get("kind").and_then(Value::as_str) != Some("keyed-frame")))
                && pub_list.as_ref().is_some_and(|p| !p.is_empty())
            {
                rules.insert("ZERO_FINAL_FILES_VIOLATED".to_owned());
            }
        }
        _ => {}
    }

    let mut caps = msg
        .get("requiredCapabilities")
        .and_then(Value::as_array)
        .filter(|arr| arr.iter().all(|v| v.is_string()))
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    caps.sort();
    caps
}

// Check field types and closed shapes against the exact declaration embedded
// at build time. The semantic validators own capability and terminal policy.
fn definitions() -> &'static Value {
    static SCHEMA: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    &SCHEMA.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../contracts/renderer-contract/v1/schema.json"
        ))
        .expect("valid renderer contract schema")
    })["$defs"]
}

fn matches_field(value: &Value, schema: &Value) -> bool {
    if let Some(name) = schema["$ref"]
        .as_str()
        .and_then(|s| s.strip_prefix("#/$defs/"))
    {
        return matches_field(value, &definitions()[name]);
    }
    if schema["oneOf"].as_array().is_some_and(|options| {
        options
            .iter()
            .filter(|option| matches_field(value, option))
            .count()
            != 1
    }) || schema
        .get("const")
        .is_some_and(|required| required != value)
        || schema["enum"]
            .as_array()
            .is_some_and(|options| !options.contains(value))
    {
        return false;
    }
    let matches_type = |t: &Value| match t.as_str() {
        Some("null") => value.is_null(),
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        Some("boolean") => value.is_boolean(),
        Some("string") => value.is_string(),
        Some("number") => as_finite_f64(Some(value)).is_some(),
        Some("integer") => is_int(Some(value)).is_some(),
        _ => false,
    };
    if let Some(kind) = schema.get("type") {
        let valid = match kind.as_array() {
            Some(options) => options.iter().any(matches_type),
            None => matches_type(kind),
        };
        if !valid {
            return false;
        }
    }
    match value {
        Value::Object(map) => {
            let required = schema["required"].as_array().is_none_or(|keys| {
                keys.iter()
                    .all(|key| key.as_str().is_some_and(|k| map.contains_key(k)))
            });
            required
                && schema.get("propertyNames").is_none_or(|names| {
                    map.keys()
                        .all(|key| matches_field(&Value::String(key.clone()), names))
                })
                && map
                    .iter()
                    .all(|(name, child)| match schema["properties"].get(name) {
                        Some(spec) => matches_field(child, spec),
                        None => schema["additionalProperties"] != false,
                    })
        }
        Value::Array(items) => {
            let n = items.len() as u64;
            n >= schema["minItems"].as_u64().unwrap_or(0)
                && n <= schema["maxItems"].as_u64().unwrap_or(u64::MAX)
                && items.iter().all(|v| matches_field(v, &schema["items"]))
                && (schema["uniqueItems"] != true
                    || items
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<BTreeSet<_>>()
                        .len()
                        == items.len())
        }
        Value::String(s) => {
            (s.chars().count() as u64) >= schema["minLength"].as_u64().unwrap_or(0)
                && schema
                    .get("pattern")
                    .is_none_or(|pattern| match pattern.as_str() {
                        Some("^[0-9a-f]{64}$") => is_sha256_hex(s),
                        Some(r"\S") => !s.trim().is_empty(),
                        _ => false,
                    })
        }
        Value::Number(_) => as_finite_f64(Some(value)).is_some_and(|n| {
            schema["minimum"].as_f64().is_none_or(|limit| n >= limit)
                && schema["maximum"].as_f64().is_none_or(|limit| n <= limit)
                && schema["exclusiveMinimum"]
                    .as_f64()
                    .is_none_or(|limit| n > limit)
                && schema["exclusiveMaximum"]
                    .as_f64()
                    .is_none_or(|limit| n < limit)
        }),
        _ => true,
    }
}

pub fn validate_document(doc: &Value) -> ValidationDecision {
    let Some(obj) = doc.as_object() else {
        return ValidationDecision {
            valid: false,
            rule_codes: vec!["NOT_OBJECT".to_owned()],
            expanded_capabilities: Vec::new(),
        };
    };

    let mut rules = BTreeSet::new();
    if obj.get("contractVersion").and_then(Value::as_str) != Some(CONTRACT_VERSION) {
        rules.insert("INVALID_CONTRACT_VERSION".to_owned());
    }
    let mtype = obj.get("messageType").and_then(Value::as_str);
    if !matches!(mtype, Some(t) if VALID_MESSAGE_TYPES.contains(&t)) {
        rules.insert("INVALID_MESSAGE_TYPE".to_owned());
        return ValidationDecision {
            valid: false,
            rule_codes: rules.into_iter().collect(),
            expanded_capabilities: Vec::new(),
        };
    }

    let expanded = match mtype {
        Some("render_request") => validate_request(obj, &mut rules),
        Some("render_reply") => validate_reply(obj, &mut rules),
        Some("job_receipt") => validate_receipt(obj, &mut rules),
        _ => Vec::new(),
    };

    let definition = match mtype {
        Some("render_request") => "RenderRequestMessage",
        Some("render_reply") => "RenderReplyMessage",
        Some("job_receipt") => "JobReceiptMessage",
        _ => unreachable!(),
    };
    if rules.is_empty() && !matches_field(doc, &definitions()[definition]) {
        rules.insert("INVALID_FIELD_SHAPE".to_owned());
    }
    ValidationDecision {
        valid: rules.is_empty(),
        rule_codes: rules.into_iter().collect(),
        expanded_capabilities: expanded,
    }
}

pub fn validate_json_str(raw: &str) -> ValidationDecision {
    match serde_json::from_str::<Value>(raw) {
        Ok(doc) => validate_document(&doc),
        Err(_) => ValidationDecision {
            valid: false,
            rule_codes: vec!["INVALID_JSON".to_owned()],
            expanded_capabilities: Vec::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn visible_plate_expands_depth_and_hidden_plate_does_not() {
        let base = json!({
            "contractVersion": "1.0.0",
            "messageType": "render_request",
            "requestId": "req-1",
            "sessionId": 1,
            "revision": 1,
            "sequence": 1,
            "kind": "still",
            "dem": "assets/tif/Mount_Fuji_30m.tif",
            "width": 512,
            "height": 512,
            "zScale": 1.0,
            "exposure": 1.35,
            "iblIntensity": 1.0,
            "environment": null,
            "environmentBackgroundIntensity": 1.0,
            "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "target": [0.0, 0.0, 0.0], "fovDeg": null},
            "sun": {"azimuthDeg": 315.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
            "quality": {"mode": "final", "shadows": true, "sky": true, "aov": {"albedo": false, "normal": false, "depth": false}, "denoise": false},
            "cartography": [{"id": "plate-1", "type": "plate", "visible": true}],
            "meshes": []
        });
        let visible = validate_document(&base);
        assert!(visible.valid, "{visible:?}");
        assert!(visible
            .expanded_capabilities
            .contains(&"aov.depth".to_owned()));
        assert!(visible
            .expanded_capabilities
            .contains(&"frame.in_memory_aov".to_owned()));

        let mut preview = base.clone();
        preview["kind"] = json!("preview");
        preview["quality"]["mode"] = json!("preview");
        let preview_caps = validate_document(&preview);
        assert!(preview_caps.valid, "{preview_caps:?}");
        assert_eq!(
            preview_caps.expanded_capabilities,
            visible.expanded_capabilities
        );
        preview["availableCapabilities"] = json!(["render.terrain_still"]);
        assert_eq!(
            validate_document(&preview).rule_codes,
            ["INSUFFICIENT_CAPABILITIES"]
        );

        let mut hidden_doc = base.clone();
        hidden_doc["cartography"][0]["visible"] = json!(false);
        let hidden = validate_document(&hidden_doc);
        assert!(hidden.valid, "{hidden:?}");
        assert!(!hidden
            .expanded_capabilities
            .contains(&"aov.depth".to_owned()));
    }

    #[test]
    fn denoise_rejects_oidn_only_without_aov_channels() {
        let doc = json!({
            "contractVersion": "1.0.0",
            "messageType": "render_request",
            "requestId": "req-2",
            "sessionId": 1,
            "revision": 1,
            "sequence": 1,
            "kind": "still",
            "dem": "assets/tif/Mount_Fuji_30m.tif",
            "width": 512,
            "height": 512,
            "zScale": 1.0,
            "exposure": 1.35,
            "iblIntensity": 1.0,
            "environment": null,
            "environmentBackgroundIntensity": 1.0,
            "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "target": [0.0, 0.0, 0.0]},
            "sun": {"azimuthDeg": 315.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
            "quality": {"mode": "final", "shadows": true, "sky": true, "aov": {"albedo": false, "normal": false, "depth": false}, "denoise": true},
            "cartography": [],
            "meshes": [],
            "availableCapabilities": ["render.terrain_still", "denoise.oidn_runtime"]
        });
        let decision = validate_document(&doc);
        assert!(!decision.valid);
        assert_eq!(decision.rule_codes, vec!["INSUFFICIENT_CAPABILITIES"]);
    }
}
