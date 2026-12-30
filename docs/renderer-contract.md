# Forge3D + Studio Renderer Contract v1.0.0

**Contract ID:** `forge3d-studio-renderer-contract`  
**Version:** `1.0.0` (`schemaVersion: "1.0.0"`)  
**Status:** Frozen baseline specification (Phase A04)  
**Machine-readable artifacts:**
- [contract-version.json](../contracts/renderer-contract/v1/contract-version.json)
- [schema.json](../contracts/renderer-contract/v1/schema.json)
- [capability-matrix.json](../contracts/renderer-contract/v1/capability-matrix.json)
- [python_validator.py](../contracts/renderer-contract/v1/python_validator.py)
- [renderer_contract.rs](../crates/studio-core/src/renderer_contract.rs)

This document freezes the boundary between **Forge3D Studio** (Rust shell + `studio-core` + `studio_render.py` + TypeScript queue/UI) and the **Forge3D Engine** (Python API + native `_forge3d` extension) before Phase B safeguards or Phase C engine changes begin.

---

## 1. Coordinate Systems, Camera, and Units

### 1.1 Handedness and World Frame
- **Handedness:** Right-handed Cartesian frame, **Z-up** (`mesh:zup:north:dem`).
- **Axes:** `+X` = East, `+Y` = North, `+Z` = Up (elevation).
- **Units:** Physical **metres** for DEM spans, elevation ranges, camera `target`, camera `radius`, sun visibility distance, and mesh world transforms prior to world-budget scaling.

### 1.2 Orbit Camera Convention
- `phiDeg` (azimuth): finite degrees measured counter-clockwise from `+X` (East) toward `+Y` (North). At `phiDeg = 270.0`, the camera looks due North (`+Y`) and screen-top aligns with North (`north_rotation_deg = (phiDeg + 90 + rollDeg) mod 360`).
- `thetaDeg` (polar angle from zenith): finite degrees strictly in `(0, 180)`. Elevation above the horizontal plane is `90.0 - thetaDeg`.
- `radius`: positive finite metres (`> 0.0`), or `null` solely when a legacy remote DEM defers default framing to the renderer (`1.5 * max(span_x, span_y)`).
- `target`: `[x, y, z]` finite metres.
- Eye derivation in scaled world space:
  - `el = radians(90.0 - thetaDeg)`, `az = radians(phiDeg)`
  - `eye = target + [r * cos(el) * cos(az), r * cos(el) * sin(az), r * sin(el)]`
  - `forward = normalize(eye - target)`, `right = normalize(cross([0, 0, 1], forward))`, `up = cross(forward, right)`.
- **Validation:** Non-finite values, degenerate `eye == target`, parallel view/up vectors, non-positive aspect, invalid FOV, or `near >= far` MUST be rejected with `camera_invalid` before any GPU draw call.

### 1.3 Roll (`rollDeg`)
- Finite degrees in `[-180.0, 180.0]` around the optical axis (default `0.0`).
- Rendered through `RolledFrame` oversize level-orbit expansion so output corners are never clipped and focal length is preserved:
  - `w_render = ceil(|cos(roll)| * W + |sin(roll)| * H)`
  - `h_render = ceil(|sin(roll)| * W + |cos(roll)| * H)`
  - `fov_render = degrees(2 * atan(tan(radians(fov) / 2) * h_render / H))`
- Resampling back to `(W, H)`:
  - Beauty and albedo planes: bilinear resampling (`BILINEAR`).
  - Depth and normal planes: nearest-neighbor resampling (`NEAREST`) to prevent corrupting foreground/background depth silhouettes or unit normals.

### 1.4 Vertical Field of View (`fovDeg`)
- **Convention:** **Vertical** FOV in degrees, strictly in `(0.0, 180.0)`.
- **Explicit `null` / Omitted fallback:** When `fovDeg` is omitted or explicitly `null`, both the terrain path and the mesh orbit helper MUST resolve it deterministically to `45.0°`. Explicitly passing `null` MUST NOT raise a type error.

### 1.5 World Scale and Elevation Exaggeration (`zScale`)
- The engine rejects view coordinates outside `±65,536` units. Studio applies a uniform isotropic world-budget scale:
  - `world_scale = min(1.0, 30000.0 / max(span_x_m, span_y_m))`
- `zScale` is finite in `[0.1, 50.0]` (default `1.0`).
- Uploaded terrain heights are `heights_m * world_scale * zScale`; `scaled_range = engine_height_domain(uploaded_heights)`. Camera `target`, `radius`, water level/slope, and fog reach use the identical `world_scale`.

### 1.6 Near and Far Clip Planes (`clip`)
- Two-element array `[near, far]` in scaled world units with finite `0.0 < near < far`.
- Studio default: `near = min(10.0, max(radius_scaled * 0.001, 0.01))`, `far = 400000.0`.
- The identical `[near, far]` pair MUST be shared between the terrain `MapScene` pass and any caller-controlled mesh projection pass.

---

## 2. Exposure, HDRI Background, and IBL

### 2.1 Exposure
- `exposure`: finite strictly positive linear multiplier (`> 0.0`, default `1.35`), passed into `renderer_config.lighting.exposure` prior to ACES tonemapping.

### 2.2 HDRI Background (`sky.hdri_backdrop`)
- When `quality.sky == true` and `environment` is non-null:
  - Studio constructs `SkySettings(enabled=True, model="hdri", aerial_perspective=False, turbidity=2.0, sky_exposure=environmentBackgroundIntensity)`.
  - `environmentBackgroundIntensity` is finite `>= 0.0` (UI range `[0.0, 1.0]`).
  - Analytic sky settings (`skyModel`, `skyTurbidity`, `skyGroundAlbedo`, `skyExposure`) MUST be ignored when an HDRI owns the sky.
  - Background exposure (`sky_exposure`) MUST remain strictly decoupled from IBL illumination intensity (`iblIntensity`).
- When `quality.sky == false`: `SkySettings(enabled=False)`.
- When `environment == null` and `quality.sky == true`: analytic models `hosek` (`hosek-wilkie`), `preetham`, and `aether` (requires `turbidity == 2.0` and `groundAlbedo == 0.3` for the shipped LUT bake).
- Missing or unreadable HDRI files MUST produce an actionable `hdr_invalid_or_missing` error with zero final files published.

### 2.3 Image-Based Lighting (`lighting.ibl_intensity`)
- `iblIntensity`: finite `>= 0.0` (default `1.0`). Explicit `0.0` MUST disable environment illumination on terrain lighting while leaving background exposure unchanged.
- Environment creation (`IBL.from_hdr`) MUST receive the requested intensity directly.
- Environment resource cache keys MUST incorporate `(hdr_content_sha256, normalized_intensity)`. Changing `iblIntensity` OR changing file bytes at an identical path/size/mtime MUST invalidate cache reuse.
- Negative or non-finite `iblIntensity` MUST fail with `ibl_invalid`.

---

## 3. Pixel Origin, Projection, AOVs, and Color Spaces

### 3.1 Pixel Origin and Layout
- **Origin:** Top-left `(0, 0)`, `+x` right, `+y` down.
- **Pixel centers:** `(x + 0.5, y + 0.5)`.
- **Array layout:** Row-major C-contiguous `(height, width, channels)` or `(height, width)`.

### 3.2 Terrain Projection (`frame.terrain_projection`)
- The engine MUST expose the resolved projection parameters from the exact pass that rendered beauty (`view`, `proj`, `viewport`, `clip`, `worldScale`, `zScale`, `heightDomain`, `cameraMode`).
- Projection MUST be available for vectors, labels, graticules, polygons, and meshes even when no AOV export is requested.

### 3.3 AOV Dimensions, Formats, Invalid Depth, and Color Spaces

| Plane | Dimensions | In-memory dtype & channels | Exported file | Color space / semantics | Invalid / Background sentinel |
|---|---|---|---|---|---|
| `beauty` | `(W, H)` | `uint8`, 3 ch RGB | `<stem>.png` | Display-referred sRGB (after ACES + exposure) | N/A |
| `albedo` | `(W, H)` | `float32`, 3 ch RGB | `<stem>_albedo.png` | Linear RGB `[0, 1]` | N/A |
| `normal` | `(W, H)` | `float32`, 3 ch XYZ | `<stem>_normal.png` | World-space unit normal (linear) | Zero vector `[0, 0, 0]` on background |
| `depth` | `(W, H)` | `float32`, 1 ch | `<stem>_depth.png` | Linear positive depth | `<= 0.0` (`0.0` = background; valid foreground strictly finite `> 0.0`; non-finite foreground rejected) |
| `plate` | `(W, H)` or page layout | `uint8`, 3 ch RGB | `<stem>_plate.png` | Display-referred sRGB composed from beauty + `depth > 0` mask | Fails if depth unavailable |

- Every exported AOV plane MUST match the final beauty `(W, H)` exactly (including after `RolledFrame` resampling).
- **OIDN Denoising Color Space:** Beauty `uint8` sRGB is decoded via the exact IEC 61966-2-1 sRGB EOTF (`srgb_to_linear`) to `float32 [0, 1]`, denoised alongside linear in-memory `albedo` and `normal` from the **exact same render pass**, and re-encoded via inverse EOTF (`linear_to_srgb`) to `uint8`.

---

## 4. Feature Matrix and Implicit Capability Expansion

Studio checks the capabilities required by the frozen request before dispatch.
Still and keyed-frame exports require final quality. An in-memory preview may
use either quality level. It must omit `output` or set it to null. A supplied
export path must contain at least one non-whitespace character.

At preview quality Studio leaves project export passes and denoising off, but
still requests the depth mask for any visible plate. Both contract readers
honor every explicit AOV or denoise request at either quality level because
the service consumes those inputs even when it returns an in-memory image.

1. **Ordinary still** (`kind="still"`, no meshes, no HDRI, `iblIntensity == 1.0`, no AOVs, no denoise, no visible plate) → `["render.terrain_still"]`.
2. **Mesh** (non-empty `meshes`) → adds `["mesh.camera_projection", "frame.terrain_projection"]`.
3. **HDRI** (`quality.sky == true` and `environment != null`) → adds `["sky.hdri_backdrop"]`.
4. **Non-default IBL** (`|iblIntensity - 1.0| > 1e-6`, including `0.0`) → adds `["lighting.ibl_intensity"]`.
5. **Albedo AOV** (`quality.aov.albedo == true`) → adds `["frame.in_memory_aov", "aov.albedo"]`.
6. **Normal AOV** (`quality.aov.normal == true`) → adds `["frame.in_memory_aov", "aov.normal"]`.
7. **Depth AOV** (`quality.aov.depth == true`) → adds `["frame.in_memory_aov", "aov.depth"]`.
8. **Denoise** (`quality.denoise == true`) → implicitly expands to `["denoise.oidn_runtime", "frame.in_memory_aov", "aov.albedo", "aov.normal", "aov.depth"]`. **OIDN runtime availability alone is strictly insufficient** if the engine cannot supply the aligned in-memory AOV channels requested by Studio.
9. **Plate** (any visible `cartography` layer with `type == "plate"` and `visible == true`) → implicitly expands to `["frame.in_memory_aov", "aov.depth"]` even when `quality.aov.depth == false`, including in-memory previews. A hidden plate (`visible == false`) does **not** require depth. Visible `vector`, `polygon`, `graticule`, or `labels` layers additionally expand `["frame.terrain_projection"]`.
10. **Keyed frame** (`kind == "keyed-frame"`) → adds `["render.keyed_frame"]` plus all capability expansions of that frame's frozen request.

---

## 5. Ownership, Lifetime, Publication, and Failure Policy

### 5.1 Frame and Temporary-File Ownership & Lifetime
- A render result (`RenderResult` / `AovFrame`) owns its buffers until explicit disposal or drop. Rendering frame `B` MUST NOT overwrite or invalidate live frame `A`; a failing render `C` MUST NOT expose stale buffers from `A` or `B`.
- Every render request executes transient intermediates (MapScene PNG, engine EXRs, water `.npy`, drape PNGs, masks) inside a unique per-request temporary directory owned by the render service. Normal teardown (success, error, or cancellation) MUST close all file handles before deletion and leave **zero abandoned files**.

### 5.2 Structured Mesh Dispositions
- Every requested `meshes[].objectId` MUST appear **exactly once** in `meshReport.requestedIds` and **exactly once** in `meshReport.dispositions`. No duplicate or unknown IDs are permitted.
- `meshReport.renderedIds` MUST equal the exact set of `objectId`s whose disposition is `"rendered"`.
- A built-in shape (`path` = `primitive:cube`, `primitive:sphere` or `primitive:plane`) is `"rendered"` once it has been drawn, even when none of it is in frame. An imported file that draws no pixels stays `"skipped_empty_mask"`.
- `meshes[].baseColor` is optional linear RGB in [0, 1]. The renderer draws the mesh in that colour, and in its neutral shade without one. Studio sends it for built-in shapes.
- At the **final export boundary** (`still` or `keyed-frame`), any requested mesh without disposition `"rendered"` (unless explicitly excluded before request assembly) MUST fail the render before publication (`status: "failed"` or `"unsupported"`, `publishedFiles: []`).

### 5.3 Reply Statuses and Zero-Final-Files Policy
Every `render_reply` and `job_receipt` carries a terminal `status` from the closed set:

| Status | Meaning | `error` field | `publishedFiles` policy |
|---|---|---|---|
| `ok` | All requested semantics fulfilled and published | Must be `null` | Non-empty for file outputs (exact match to `expectedFiles` on receipts); `[]` for in-memory previews |
| `unsupported` | Requested capability missing on selected engine | Required (`capability_unsupported` or specific code, non-empty `missingCapabilities`) | **MUST be `[]`** (zero final files before publication) |
| `partial` | Publication stopped after at least one file was committed | Required (`destination_collision`, `publication_io_error` or, on a job receipt only, `cancelled`) | **MUST be a non-empty strict subset** of `expectedFiles` recording the exact already-published prefix. Never deletes or overwrites pre-existing files. |
| `cancelled` | Explicitly cancelled before commit | Required (`cancelled`) | `[]` before publication (or exact already-committed sequence prefix on sequence receipts) |
| `stale` | Session, revision, sequence, or engine identity changed | Required (`stale_session_or_engine`) | **MUST be `[]`** |
| `malformed` | Wire payload, mesh report, or staged artifact failed validation | Required (`malformed_reply`) | **MUST be `[]`** |
| `failed` | Runtime/engine/validation failure before publication | Required (specific error code) | **MUST be `[]`** |

### 5.4 Job Receipt Identity Binding
Every `job_receipt` is immutably bound to:
- `contractVersion` (`"1.0.0"`)
- `jobId`, `requestId`, `sessionId`, `revision`, `sequence`
- `sequenceId` & `frameIndex` (mandatory when `kind == "keyed-frame"`)
- `engineIdentity` (`pythonExecutable`, `packageVersion`, `forge3dFile`, `nativeExtensionPath`, `nativeExtensionSha256`, `adapter`, `backend`, `contractVersion`)
- `requiredCapabilities`, `expectedFiles`, `publishedFiles`, `status`, `error`.

The v1 schema also declares optional fields already emitted by Studio. Engine
identity may include the wheel digest, driver version, adapter profile and
version, native contract names, frame result version and the C07 match flag.
A receipt may carry a mesh report with per-object names and reasons. When
present, `meshesRendered` equals the count of distinct rendered IDs.
`meshesSkipped` carries the renderer's explanations. Cartographic layers
allow provider-specific metadata. Other objects reject undeclared fields.

### 5.5 Reader conformance

The two readers enforce the declared fields and check relationships that
require render context. They compare plane dimensions with the output, expand
capabilities from the actual request, reconcile object dispositions and check
the terminal publication rules. A depth plane has one float channel in linear
depth space and a finite nonpositive background sentinel. Successful replies
include a beauty plane. A rendered ID occurs exactly once in the disposition
list. Successful still and keyed-frame receipts require published files and
all requested meshes. An in-memory preview has empty expected and published
file lists. The error code must fit the terminal status. Only a capability
failure can report unsupported, and cancellation, staleness and malformed
output have their own codes. The shell can issue a failed job receipt when
the renderer exits unexpectedly (`renderer_crashed`) or cannot accept a
job (`renderer_busy`). These errors require `retryable: true`, no published
files and a job receipt. A render reply cannot report either condition.

Layer IDs must be unique. A layer declares its type, ID and visibility.
The optional settings belong to a specific layer type. A plate can set
its title and caption as strings, and its legend, scale bar and north
arrow as booleans. A string such as `"false"` must fail validation.
Relief uses the terrain itself. It adds no projection or depth requirement.
The [layer stack example](../contracts/renderer-contract/v1/fixtures/valid/features/09c_layer_stack.request.json)
includes the eight Studio handoff types. The schema gives the allowed
fields and ranges for each, including RGBA components in [0, 1], line
width in pixels, label size in pixels and grid interval in degrees.

The expected list describes the output set. Publication may commit a
sidecar or depth plane before the main image. A partial receipt lists the
files in actual commit order. Both readers require a nonempty strict subset.
Checking the precise commit order also needs the publication log.
If the user cancels after a file is committed, the shell reports
`status: partial` and `error.code: cancelled`. Cancellation before the
first file is committed leaves the published list empty.

Run `scripts/phase-a/a04_conformance.py` with `--verify-fixtures` and a fresh
output directory. It compares both readers' decisions, reason codes and
expanded capabilities on the checked-in documents. It also substitutes an
invalid value for each field, removes each required field, and adds an
unknown key to each closed object. The field audit records each mutation,
digest and reader decision. Re-generating fixtures is a separate operation.
