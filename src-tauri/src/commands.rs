//! Tauri commands: the only way the UI can touch project state.
//!
//! Project edits return a full [`SessionState`] snapshot with the session ID
//! and sequence at which it was captured.

use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use studio_core::autosave::RecoveryEntry;
use studio_core::command::Command;
use studio_core::editor::{Applied, SessionState};
use studio_core::ids::ObjectId;
use studio_core::project::AssetKind;
use studio_core::publication::{DirectoryGuard, StagedFile};
use tauri::State;

use studio_core::{
    AutosaveReport, LightKind, ObjectKind, Session, Transform, Workspace, AUTOSAVE_INTERVAL_SECONDS,
};

use crate::forge3d::{EngineStatus, Forge3dState};
use crate::render::{RenderFrame, RenderRequest, RenderState, RenderStatus, RenderView};
use crate::session::AppState;

mod inputs;

/// Edit result: what the command did, plus the new snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    pub applied: Applied,
    pub state: SessionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    timing: Option<EditTiming>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditTiming {
    native_ms: f64,
    commit_ms: f64,
}

/// Autosave health, shown in the status bar instead of failing silently.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutosaveStatus {
    pub interval_seconds: u64,
    pub last_write_unix_ms: Option<u64>,
    pub last_error: Option<String>,
    pub directory: String,
}

/// Stable wire marker for a command rejected because its project was replaced.
/// The queue classifies this as cancellation even if React has not published
/// the replacement session yet.
pub(crate) const SESSION_MISMATCH: &str = "studio.session_mismatch";

fn lock(state: &AppState) -> Result<std::sync::MutexGuard<'_, Session>, String> {
    state
        .session
        .lock()
        .map_err(|_| "the project session is unavailable after an internal error".to_owned())
}

/// Validate ownership while holding the same lock used for the edit.
fn require_session(session: &Session, expected: Option<u64>) -> Result<u64, String> {
    match session.active_id() {
        Some(id) if expected.is_none() || expected == Some(id) => Ok(id),
        None if expected.is_none() => Err("no project is open".to_owned()),
        _ => Err(format!(
            "{SESSION_MISMATCH}: the project changed before the command could be applied"
        )),
    }
}

fn lock_project(
    state: &AppState,
    session_id: Option<u64>,
) -> Result<std::sync::MutexGuard<'_, Session>, String> {
    let session = lock(state)?;
    require_session(&session, session_id)?;
    Ok(session)
}

fn lock_project_at(
    state: &AppState,
    session_id: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<std::sync::MutexGuard<'_, Session>, String> {
    let session = lock_project(state, session_id)?;
    if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
        return Err(format!(
            "{SESSION_MISMATCH}: project changed before the operation"
        ));
    }
    Ok(session)
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum SessionRead {
    Open(Box<SessionState>),
    Closed {
        #[serde(rename = "sessionId")]
        session_id: u64,
    },
}

#[tauri::command]
pub fn project_state(
    state: State<'_, AppState>,
    with_session_id: Option<bool>,
) -> Result<Option<SessionRead>, String> {
    let session = lock(&state)?;
    // A null response alone cannot order a delayed close against a reopen.
    // Keep the original null wire result for consumers that don't need ordering.
    Ok(match session.state() {
        Some(snapshot) => Some(SessionRead::Open(Box::new(snapshot))),
        None if with_session_id == Some(true) => Some(SessionRead::Closed {
            session_id: session.generation(),
        }),
        None => None,
    })
}

#[derive(Deserialize, PartialEq)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum ReplacementTarget {
    New {
        name: Option<String>,
        preset: Option<String>,
    },
    Open {
        path: String,
    },
    Restore {
        id: String,
    },
    Close,
}

/// A reloaded WebView may be looking at a closed project. Capture that
/// generation with the snapshot under one lock so Restore, New and Open
/// still use the correct replacement guard.
#[tauri::command]
pub fn initial_session(state: State<'_, AppState>) -> Result<(u64, Option<SessionState>), String> {
    let session = lock(&state)?;
    Ok((session.generation(), session.state()))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ReplacementDecision {
    Discard {
        target: ReplacementTarget,
    },
    Save {
        path: Option<String>,
        target: ReplacementTarget,
    },
}

impl ReplacementDecision {
    fn target(&self) -> &ReplacementTarget {
        match self {
            Self::Discard { target } | Self::Save { target, .. } => target,
        }
    }
}

// A confirmation applies only to the snapshot the user actually saw.
fn lock_replacement<'a>(
    state: &'a AppState,
    expected: Option<u64>,
    sequence: Option<u64>,
    decision: Option<&ReplacementDecision>,
    target: ReplacementTarget,
) -> Result<std::sync::MutexGuard<'a, Session>, String> {
    let session = lock(state)?;
    if expected.is_some_and(|id| session.generation() != id)
        || sequence.is_some_and(|seq| !session.matches_project_snapshot(seq))
    {
        return Err(format!("{SESSION_MISMATCH}: project changed, please retry"));
    }
    if (session.is_dirty() && decision.is_none())
        || decision.is_some_and(|choice| {
            expected.is_none() || sequence.is_none() || choice.target() != &target
        })
    {
        return Err("studio.confirmation_required: Save or discard the current edits first".into());
    }
    Ok(session)
}

fn save_before_replacement(
    state: &AppState,
    session: &mut Session,
    decision: Option<ReplacementDecision>,
) -> Result<(), String> {
    if let Some(ReplacementDecision::Save { path, .. }) = decision {
        save_locked(state, session, path, true)?;
    }
    Ok(())
}

fn assets_available(recipe: &crate::forge3d::SceneRecipe) -> bool {
    use crate::forge3d::RecipeLayer;
    recipe.layers.iter().all(|layer| match layer {
        RecipeLayer::Imagery { relative, .. }
        | RecipeLayer::Vector { relative, .. }
        | RecipeLayer::Labels { relative, .. } => resolve_asset(relative).is_some(),
        _ => true,
    })
}

/// Starter scenes offered by the New Project dialog.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenePreset {
    pub id: String,
    pub name: String,
    pub description: String,
    pub dem_name: Option<String>,
    pub grid: Option<[u32; 2]>,
    pub elevation_range: Option<[f32; 2]>,
    pub world_span: Option<[f64; 2]>,
    /// False when the DEM is missing from this checkout; the UI disables it.
    pub available: bool,
    pub reason: Option<String>,
    pub download_bytes: Option<u64>,
}

#[tauri::command(async)]
pub fn scene_presets(
    forge: State<'_, Forge3dState>,
    availability_only: Option<bool>,
) -> Vec<ScenePreset> {
    let mut presets = Vec::new();
    for recipe in &crate::forge3d::SCENE_PRESETS {
        // File availability must not wait for the engine or the DEM sampler.
        let dem = crate::forge3d::resolve_dem(recipe.dem);
        let seed = if availability_only == Some(true) || dem.is_none() {
            None
        } else {
            forge.terrain_seed(Some(recipe.id)).ok().flatten()
        };
        let reason = if dem.is_none() {
            Some("Elevation file missing".to_owned())
        } else if !assets_available(recipe) {
            Some("Required map layer missing".to_owned())
        } else if availability_only != Some(true) && seed.is_none() {
            Some("Cannot read elevation file".to_owned())
        } else {
            None
        };
        presets.push(ScenePreset {
            id: recipe.id.to_owned(),
            name: recipe.name.to_owned(),
            description: recipe.description.to_owned(),
            dem_name: seed.as_ref().map(|seed| seed.name.clone()),
            grid: seed.as_ref().and_then(|seed| seed.dimensions),
            elevation_range: seed.as_ref().and_then(|seed| seed.elevation_range),
            world_span: seed.as_ref().and_then(|seed| seed.world_span_xz),
            available: reason.is_none(),
            download_bytes: crate::starters::download_bytes(recipe),
            reason,
        });
    }
    presets
}

#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn new_project(
    forge: State<'_, Forge3dState>,
    render: State<'_, RenderState>,
    state: State<'_, AppState>,
    name: Option<String>,
    preset: Option<String>,
    expected_session: Option<u64>,
    expected_sequence: Option<u64>,
    decision: Option<ReplacementDecision>,
    terrain_resolution: Option<u32>,
) -> Result<SessionState, String> {
    // The engine check needs about 750 MB for a few seconds. Beside a loading
    // scene that would pass Eco's 1.5 GB limit.
    if render.low_ram() {
        forge.finish_running_probe();
    }
    // The viewport asks for this grid once the project opens. Sample it
    // alongside the metadata, since both decode the whole DEM.
    if let (Some(resolution), Some(dem)) = (
        terrain_resolution,
        preset
            .as_deref()
            .and_then(|id| forge.scene_recipe(Some(id)))
            .and_then(|recipe| crate::forge3d::resolve_dem(recipe.dem)),
    ) {
        crate::terrain_samples::prefetch(
            forge.data_engine(),
            dem.to_string_lossy().into_owned(),
            resolution,
        );
    }
    // A new project starts from the chosen bundled DEM (Bryce by default); the
    // core falls back to the primitive starter when none can be found.
    let mut seed = match preset.as_deref() {
        // The dialog's "Empty scene" really is empty: no DEM.
        Some("empty") => None,
        other => forge.terrain_seed(other)?,
    };
    let recipe = forge.scene_recipe(preset.as_deref());
    if preset.as_deref().is_some_and(|p| p != "empty") && seed.is_none()
        || recipe.as_ref().is_some_and(|r| !assets_available(r))
    {
        return Err("The selected starter is missing required assets".into());
    }
    if let Some(seed) = &mut seed {
        seed.path = crate::starters::project_reference(&seed.path)?;
    }
    let target = ReplacementTarget::New {
        name: name.clone(),
        preset,
    };
    let candidate = Session::prepare_project_with_recipe(name, seed, |snapshot| {
        let Some(recipe) = recipe else {
            return Ok(Vec::new());
        };
        let mut commands = recipe_commands(recipe, snapshot);
        let layers = commands
            .iter()
            .filter(|c| matches!(c, Command::AddCartographyLayer { .. }))
            .count();
        let camera = commands
            .iter()
            .any(|c| matches!(c, Command::SetCamera { .. }));
        if layers != recipe.layers.len() || (recipe.camera.is_some() && !camera) {
            return Err(studio_core::StudioError::invalid(
                "Starter assets or camera are unavailable",
            ));
        }
        for item in &mut commands {
            if let Command::AddAsset { asset } = item {
                asset.path = crate::starters::project_reference(&asset.path)
                    .map_err(studio_core::StudioError::invalid)?;
            }
        }
        Ok(commands)
    })
    .map_err(|error| error.to_string())?;
    let mut session = lock_replacement(
        &state,
        expected_session,
        expected_sequence,
        decision.as_ref(),
        target,
    )?;
    save_before_replacement(&state, &mut session, decision)?;
    Ok(session.publish_project(candidate))
}

/// The commands that build a starter scene's cartography.
///
/// The recipe's files become assets and layers (one command each, so the whole
/// recipe is one undo step), and the camera and the sun are placed where the
/// gallery's recipe says.
fn recipe_commands(
    recipe: &crate::forge3d::SceneRecipe,
    snapshot: &SessionState,
) -> Vec<studio_core::Command> {
    use studio_core::cartography::{CartographyLayer, CartographyLayerKind};
    use studio_core::command::Command;
    use studio_core::ids::new_id;
    use studio_core::project::AssetKind;

    let project = &snapshot.project;
    let mut commands = Vec::new();

    // The layers, back to front. A file the checkout does not have is skipped
    // rather than faked: the scene is the data it has.
    let mut vector_layer_id: Option<studio_core::cartography::CartographyLayerId> = None;
    for layer in recipe.layers {
        match layer {
            crate::forge3d::RecipeLayer::Imagery {
                relative,
                opacity,
                preserve_colors,
                despeckle,
            } => {
                let Some(file) = resolve_asset(relative) else {
                    continue;
                };
                let asset_id = new_id();
                commands.push(Command::AddAsset {
                    asset: studio_core::Asset {
                        id: asset_id,
                        name: file.name.clone(),
                        path: file.path.clone(),
                        kind: AssetKind::Orthophoto,
                        byte_size: file.byte_size,
                    },
                });
                commands.push(Command::AddCartographyLayer {
                    layer: CartographyLayer::new(CartographyLayerKind::Imagery {
                        asset: asset_id,
                        opacity: *opacity,
                        preserve_colors: *preserve_colors,
                        despeckle: *despeckle,
                    }),
                    index: None,
                });
            }
            crate::forge3d::RecipeLayer::Vector {
                relative,
                colour,
                width_px,
            } => {
                let Some(file) = resolve_asset(relative) else {
                    continue;
                };
                let asset_id = new_id();
                commands.push(Command::AddAsset {
                    asset: studio_core::Asset {
                        id: asset_id,
                        name: file.name.clone(),
                        path: file.path.clone(),
                        kind: AssetKind::Vector,
                        byte_size: file.byte_size,
                    },
                });
                // The layer's id is minted here so the label layer below can
                // name this one: a label layer without its source is dropped.
                let id = new_id();
                let mut layer = CartographyLayer::new(CartographyLayerKind::Vector {
                    asset: asset_id,
                    colour: *colour,
                    width_px: *width_px,
                    legend_field: None,
                });
                layer.id = id;
                commands.push(Command::AddCartographyLayer { layer, index: None });
                vector_layer_id = Some(id);
            }
            crate::forge3d::RecipeLayer::Labels {
                relative,
                field,
                colour,
                size_px,
            } => {
                let Some(file) = resolve_asset(relative) else {
                    continue;
                };
                // The labels name the vector layer's features: the file is the
                // same one, so the asset is reused when it is already there.
                let asset_id = project
                    .assets
                    .iter()
                    .find(|asset| asset.path == file.path)
                    .map(|asset| asset.id)
                    .unwrap_or_else(new_id);
                if project.asset(asset_id).is_none() {
                    commands.push(Command::AddAsset {
                        asset: studio_core::Asset {
                            id: asset_id,
                            name: file.name.clone(),
                            path: file.path.clone(),
                            kind: AssetKind::Vector,
                            byte_size: file.byte_size,
                        },
                    });
                }
                let Some(source) = vector_layer_id else {
                    continue;
                };
                commands.push(Command::AddCartographyLayer {
                    layer: CartographyLayer::new(CartographyLayerKind::Labels {
                        source,
                        field: (*field).to_owned(),
                        colour: *colour,
                        size_px: *size_px,
                    }),
                    index: None,
                });
            }
            crate::forge3d::RecipeLayer::Plate { title, caption } => {
                commands.push(Command::AddCartographyLayer {
                    layer: CartographyLayer::new(CartographyLayerKind::Plate {
                        title: (*title).to_owned(),
                        caption: (*caption).to_owned(),
                        north_arrow: true,
                        scale_bar: true,
                        legend: true,
                    }),
                    index: None,
                });
            }
        }
    }

    // The camera and the sun.
    if let (Some((azimuth, polar)), Some(terrain)) = (recipe.camera, project.terrain_object()) {
        let Some(terrain) = terrain.terrain() else {
            return commands;
        };
        let Some(camera) = project.scene.camera() else {
            return commands;
        };
        let studio_core::ObjectKind::Camera(camera_kind) = camera.kind else {
            return commands;
        };
        let Some((transform, fov)) = studio_core::workspace::map_camera_transform(
            terrain,
            azimuth,
            polar,
            f64::from(camera_kind.fov_deg),
        ) else {
            return commands;
        };
        commands.push(Command::SetTransform {
            id: camera.id,
            transform,
        });
        commands.push(Command::SetCamera {
            id: camera.id,
            camera: studio_core::CameraObject {
                fov_deg: fov,
                ..camera_kind
            },
        });
    }
    if let Some((azimuth, elevation)) = recipe.sun {
        if let Some(sun) = project.scene.objects.iter().find(|object| {
            matches!(&object.kind, studio_core::ObjectKind::Light(light) if light.kind == studio_core::LightKind::Directional)
        }) {
            commands.push(Command::SetTransform {
                id: sun.id,
                transform: studio_core::Transform {
                    translation: sun.transform.translation,
                    rotation_deg: studio_core::workspace::sun_rotation(
                        studio_core::workspace::map_sun_direction(azimuth, elevation),
                    ),
                    scale: sun.transform.scale,
                },
            });
        }
    }
    commands
}

/// A bundled file, resolved against the checkout.
struct BundledFile {
    name: String,
    path: String,
    byte_size: u64,
}

fn resolve_asset(relative: &str) -> Option<BundledFile> {
    let path = crate::forge3d::resolve_bundled(relative)?;
    let metadata = std::fs::metadata(&path).ok()?;
    if metadata.len() == 0 {
        return None;
    }
    Some(BundledFile {
        name: path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| relative.to_owned()),
        path: path.to_string_lossy().into_owned(),
        byte_size: metadata.len(),
    })
}

#[tauri::command(async)]
pub fn open_project(
    state: State<'_, AppState>,
    path: String,
    expected_session: Option<u64>,
    expected_sequence: Option<u64>,
    decision: Option<ReplacementDecision>,
) -> Result<SessionState, String> {
    open_replacement(&state, &path, expected_session, expected_sequence, decision)
}

fn open_replacement(
    state: &AppState,
    path: &str,
    expected_session: Option<u64>,
    expected_sequence: Option<u64>,
    decision: Option<ReplacementDecision>,
) -> Result<SessionState, String> {
    let path = Path::new(path);
    validate_local_path(path)?;
    let candidate = studio_core::Editor::open(path).map_err(|error| error.to_string())?;
    let mut session = lock_replacement(
        state,
        expected_session,
        expected_sequence,
        decision.as_ref(),
        ReplacementTarget::Open {
            path: path.to_string_lossy().into_owned(),
        },
    )?;
    let reopen_after_save = matches!(decision, Some(ReplacementDecision::Save { path: None, .. }))
        && session.path().is_some_and(|source| {
            source == path
                || source
                    .canonicalize()
                    .is_ok_and(|source| path.canonicalize().is_ok_and(|target| source == target))
        });
    save_before_replacement(state, &mut session, decision)?;
    let candidate = if reopen_after_save {
        let saved = session.state().expect("a successful save has a snapshot");
        studio_core::Editor::opened(saved.project, path)
    } else {
        candidate
    };
    Ok(session.publish_project(candidate))
}

#[tauri::command(async)]
pub fn save_project(
    state: State<'_, AppState>,
    path: Option<String>,
    session_id: Option<u64>,
    exclusive: Option<bool>,
    expected_sequence: Option<u64>,
) -> Result<SessionState, String> {
    let mut session = lock_project(&state, session_id)?;
    if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
        return Err(format!("{SESSION_MISMATCH}: project changed before save"));
    }
    if exclusive == Some(true) && path.is_none() {
        return Err("Missing project path".into());
    }
    save_locked(&state, &mut session, path, exclusive.unwrap_or(false))
}

fn save_locked(
    state: &AppState,
    session: &mut Session,
    path: Option<String>,
    copy_without_overwrite: bool,
) -> Result<SessionState, String> {
    // A caller cannot turn a supplied path into overwrite permission by
    // omitting the optional flag. Saving in place uses the session path.
    let exclusive = path.is_some()
        && (copy_without_overwrite || session.path() != path.as_deref().map(Path::new));
    if let Some(path) = path.as_deref() {
        validate_destination_location(Path::new(path), "studio3d")?;
    }
    let saved = session
        .save_with_policy(path.map(PathBuf::from), exclusive)
        .map_err(|error| error.to_string())?;

    // The file on disk is now current: snapshots for it are stale.
    if let Some(saved_path) = saved.path.clone() {
        if let Err(error) = session.prune_recovery_for(&state.autosave, Path::new(&saved_path)) {
            log::warn!("failed to prune recovery snapshots: {error}");
        }
    }
    Ok(saved)
}

#[tauri::command]
pub fn close_project(
    state: State<'_, AppState>,
    with_session_id: Option<bool>,
    expected_session: Option<u64>,
    expected_sequence: Option<u64>,
    decision: Option<ReplacementDecision>,
) -> Result<Option<u64>, String> {
    let mut session = lock_replacement(
        &state,
        expected_session,
        expected_sequence,
        decision.as_ref(),
        ReplacementTarget::Close,
    )?;
    save_before_replacement(&state, &mut session, decision)?;
    let id = session.close_project();
    // Existing IPC callers receive null. Studio uses the ID to order a Close against an Open.
    Ok(with_session_id.unwrap_or(false).then_some(id))
}

#[tauri::command(async)]
#[expect(
    clippy::too_many_arguments,
    reason = "Keep the named Tauri IPC arguments compatible with existing clients"
)]
pub fn apply_command(
    state: State<'_, AppState>,
    command: Command,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
    detailed: Option<bool>,
    expected_asset_sha256: Option<String>,
    measure: Option<bool>,
) -> Result<Option<EditResult>, serde_json::Value> {
    let started = measure.unwrap_or(false).then(std::time::Instant::now);
    let reject = |message: String| {
        if detailed == Some(true) {
            serde_json::json!({"message":message,"code":"rejected"})
        } else {
            serde_json::Value::String(message)
        }
    };
    // Keep a validated file pinned until the same-session, same-sequence
    // history commit. The user may replace the file while previewing it.
    let _asset = if let Command::SetAssetPath {
        id,
        path,
        byte_size,
    } = &command
    {
        let project = lock_project(&state, session_id)
            .map_err(reject)?
            .state()
            .ok_or_else(|| reject("No project is open".into()))?
            .project;
        let asset = project
            .assets
            .iter()
            .find(|asset| asset.id == *id)
            .ok_or_else(|| reject("The selected asset no longer exists".into()))?;
        if expected_asset_sha256.is_none() && (path != &asset.path || *byte_size != asset.byte_size)
        {
            return Err(reject(
                "Validate the relink source before changing the project".into(),
            ));
        }
        Some(
            checked_relink(
                path,
                asset.kind,
                *byte_size,
                expected_asset_sha256.as_deref(),
            )
            .map_err(reject)?,
        )
    } else {
        if contains_relink(&command) {
            return Err(reject(
                "A relink requires its own validated file operation".into(),
            ));
        }
        None
    };
    apply_project_command_inner(
        &state,
        command,
        session_id,
        terrain_generation,
        expected_sequence,
        started,
    )
    .map_err(|error| {
        if detailed == Some(true) {
            serde_json::json!(&error)
        } else {
            serde_json::Value::String(error.message)
        }
    })
}

fn contains_relink(command: &Command) -> bool {
    match command {
        Command::SetAssetPath { .. } => true,
        Command::Batch { commands } => commands.iter().any(contains_relink),
        _ => false,
    }
}

struct ValidatedInput {
    _directory: DirectoryGuard,
    _file: std::fs::File,
    bytes: u64,
    sha256: String,
}

fn inspect_input(path: &Path) -> Result<ValidatedInput, String> {
    use sha2::{Digest, Sha256};
    validate_local_path(path)?;
    let directory = DirectoryGuard::open(path.parent().ok_or("Missing source folder")?)
        .map_err(|e| e.to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1).custom_flags(0x0020_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    if !path.symlink_metadata().is_ok_and(|m| m.is_file())
        || crate::render::is_reparse_or_symlink(path)
    {
        return Err("Choose an existing, regular local file".into());
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err("Choose a regular file".into());
    }
    let mut hash = Sha256::new();
    let bytes = std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if bytes == 0 {
        return Err("The selected file is empty".into());
    }
    directory.verify().map_err(|e| e.to_string())?;
    validate_local_path(path)?;
    if bytes != metadata.len() {
        return Err("The selected file changed during validation".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let current = path.symlink_metadata().map_err(|e| e.to_string())?;
        if (metadata.dev(), metadata.ino()) != (current.dev(), current.ino()) {
            return Err("The selected file changed during validation".into());
        }
    }
    Ok(ValidatedInput {
        _directory: directory,
        _file: file,
        bytes,
        sha256: format!("{:x}", hash.finalize()),
    })
}

#[tauri::command(async)]
pub fn asset_fingerprint(path: String) -> Result<String, String> {
    Ok(inspect_input(Path::new(&path))?.sha256)
}

fn checked_relink(
    path: &str,
    kind: AssetKind,
    size: u64,
    expected: Option<&str>,
) -> Result<ValidatedInput, String> {
    let path = Path::new(path);
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let matching = if kind == AssetKind::Orthophoto {
        matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "tif" | "tiff")
    } else {
        AssetKind::from_path(path) == Some(kind)
    };
    if !matching {
        return Err("Choose a file matching the original asset type".into());
    }
    let input = inspect_input(path)?;
    if input.bytes != size || expected.is_some_and(|digest| digest != input.sha256) {
        return Err("The relink source changed during validation. Select it again.".into());
    }
    Ok(input)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditRejection {
    code: &'static str,
    message: String,
    child_index: Option<usize>,
}

impl From<String> for EditRejection {
    fn from(message: String) -> Self {
        let code = if message.starts_with(SESSION_MISMATCH) {
            "stale"
        } else {
            "rejected"
        };
        Self {
            code,
            message,
            child_index: None,
        }
    }
}

#[cfg(test)]
fn apply_project_command(
    state: &AppState,
    command: Command,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<Option<EditResult>, String> {
    apply_project_command_inner(
        state,
        command,
        session_id,
        terrain_generation,
        expected_sequence,
        None,
    )
    .map_err(|error| error.message)
}

fn apply_project_command_inner(
    state: &AppState,
    command: Command,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
    started: Option<std::time::Instant>,
) -> Result<Option<EditResult>, EditRejection> {
    if terrain_generation.is_some() && session_id.is_none() {
        return Err("a terrain choice requires its project session ID"
            .to_owned()
            .into());
    }
    let mut session = lock_project(state, session_id)?;
    // The same lock covers the comparison and history mutation. Undo, seeks,
    // selection and project replacement may already have won the IPC race.
    if expected_sequence.is_some_and(|sequence| !session.matches_project_snapshot(sequence)) {
        return Ok(None);
    }
    if terrain_generation
        .is_some_and(|generation| session.terrain_source_generation() != Some(generation))
    {
        return Ok(None);
    }
    let _inputs = inputs::check_command(&session, &command)?;
    let start =
        log::log_enabled!(target: "studio_commit", log::Level::Debug).then(std::time::Instant::now);
    let committing = started.map(|_| std::time::Instant::now());
    let (applied, snapshot) = session.apply(command).map_err(|error| {
        let child_index = match &error {
            studio_core::StudioError::Command(studio_core::CommandError::BatchChild {
                index,
                ..
            }) => Some(*index),
            _ => None,
        };
        EditRejection {
            code: "invalid",
            message: error.to_string(),
            child_index,
        }
    })?;
    let timing = started.zip(committing).map(|(start, commit)| {
        let finished = std::time::Instant::now();
        EditTiming {
            native_ms: finished.duration_since(start).as_secs_f64() * 1000.0,
            commit_ms: finished.duration_since(commit).as_secs_f64() * 1000.0,
        }
    });
    if let Some(start) = start {
        log::debug!(target: "studio_commit", "session={} sequence={} commit_ns={}",
            snapshot.session_id, snapshot.project_sequence, start.elapsed().as_nanos());
    }
    Ok(Some(EditResult {
        applied,
        state: snapshot,
        timing,
    }))
}

#[tauri::command]
pub fn undo(state: State<'_, AppState>, session_id: Option<u64>) -> Result<EditResult, String> {
    let (applied, snapshot) = lock_project(&state, session_id)?
        .undo()
        .map_err(|error| error.to_string())?;
    Ok(EditResult {
        applied,
        state: snapshot,
        timing: None,
    })
}

#[tauri::command]
pub fn redo(state: State<'_, AppState>, session_id: Option<u64>) -> Result<EditResult, String> {
    let (applied, snapshot) = lock_project(&state, session_id)?
        .redo()
        .map_err(|error| error.to_string())?;
    Ok(EditResult {
        applied,
        state: snapshot,
        timing: None,
    })
}

#[tauri::command]
pub fn set_selection(
    state: State<'_, AppState>,
    ids: Vec<ObjectId>,
    session_id: Option<u64>,
    selection_order: Option<u64>,
    expected_revision: Option<u64>,
) -> Result<SessionState, String> {
    lock_project(&state, session_id)?
        .set_selection_ordered(ids, selection_order, expected_revision)
        .map_err(|error| error.to_string())
}

/// Move the playhead and evaluate the timeline into the project (view state:
/// not undoable, no autosave). Returns the snapshot so the UI re-renders with
/// the evaluated transforms, plus the clamped frame that was applied.
#[tauri::command]
pub fn set_playhead(
    state: State<'_, AppState>,
    frame: f32,
    session_id: Option<u64>,
) -> Result<PlayheadResult, String> {
    let (frame, project_state) = lock_project(&state, session_id)?
        .set_playhead(frame)
        .map_err(|error| error.to_string())?;
    Ok(PlayheadResult {
        frame,
        state: project_state,
    })
}

/// What `set_playhead` returns: the new snapshot plus the clamped frame.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayheadResult {
    pub frame: f32,
    pub state: SessionState,
}

/// Check every referenced asset against the filesystem.
///
/// Read-only: the UI shows "missing"/"changed" next to each asset and offers
/// Relink; nothing here modifies the project. The pure half lives in
/// `studio_core::integrity`, so the rules are testable without disk.
#[tauri::command(async)]
pub fn check_assets(
    state: State<'_, AppState>,
) -> Result<Vec<studio_core::AssetIntegrity>, String> {
    // Clone the snapshot, then drop the guard: statting N assets (possibly on a
    // network mount) must not block every other command.
    let snapshot = lock(&state)?
        .state()
        .ok_or_else(|| "no project is open".to_owned())?;
    Ok(studio_core::asset_integrity(
        &snapshot.project,
        |path| match std::fs::metadata(path) {
            Ok(metadata) if metadata.is_file() => Ok(metadata.len()),
            Ok(_) => Err(format!("{path} is not a file")),
            Err(error) => Err(format!("{path}: {error}")),
        },
    ))
}

/// Place the directional light from the engine's ephemeris.
///
/// One undoable `SetTransform`: the date, place and UTC timestamp are an input
/// to the calculation, not project state. The light's rotation is what both
/// the Solid/Material viewport and the Rendered handoff read.
// Keep the existing flat IPC fields while adding the optional snapshot guard.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn set_sun_from_solar(
    forge: State<'_, Forge3dState>,
    state: State<'_, AppState>,
    id: ObjectId,
    latitude: f64,
    longitude: f64,
    datetime_utc: String,
    session_id: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<SolarResult, String> {
    if !latitude.is_finite() || !(-90.0..=90.0).contains(&latitude) {
        return Err("latitude must be between -90 and 90 degrees".to_owned());
    }
    if !longitude.is_finite() || !(-180.0..=180.0).contains(&longitude) {
        return Err("longitude must be between -180 and 180 degrees".to_owned());
    }
    let datetime_utc = datetime_utc.trim();
    if datetime_utc.is_empty() {
        return Err("a UTC date and time is required".to_owned());
    }

    let issuing_session = {
        let session = lock(&state)?;
        let id = require_session(&session, session_id)?;
        if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
            return Err(format!(
                "{SESSION_MISMATCH}: project changed before solar placement"
            ));
        }
        id
    };
    let engine = forge.solar_engine()?;
    let solar = crate::forge3d::solar_position(&engine, latitude, longitude, datetime_utc)?;
    let mut session = lock_project(&state, Some(issuing_session))?;
    if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
        return Err(format!(
            "{SESSION_MISMATCH}: project changed during solar placement"
        ));
    }
    let project = session
        .project()
        .ok_or_else(|| "no project is open".to_owned())?;
    let transform = solar_transform(project, id, solar.direction)?;
    let (_applied, snapshot) = session
        .apply(Command::SetTransform { id, transform })
        .map_err(|error| error.to_string())?;

    Ok(SolarResult {
        azimuth_deg: solar.azimuth_deg,
        elevation_deg: solar.elevation_deg,
        daytime: solar.daytime,
        rotation_deg: transform.rotation_deg,
        state: snapshot,
    })
}

fn solar_transform(
    project: &studio_core::Project,
    id: ObjectId,
    direction: [f32; 3],
) -> Result<Transform, String> {
    let object = project
        .scene
        .object(id)
        .ok_or_else(|| format!("object {id} does not exist"))?;
    match &object.kind {
        ObjectKind::Light(light) if light.kind == LightKind::Directional => {}
        _ => return Err("solar placement needs a directional light".to_owned()),
    }
    if object.locked {
        return Err("The directional light is locked".to_owned());
    }
    Ok(Transform {
        rotation_deg: studio_core::workspace::local_sun_rotation(&project.scene, object, direction)
            .ok_or_else(|| "The parent transform or sun's forward axis is singular".to_owned())?,
        ..object.transform
    })
}

/// What `set_sun_from_solar` returns: where the sun is and the new snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SolarResult {
    /// Engine azimuth, north toward east, for display.
    pub azimuth_deg: f64,
    pub elevation_deg: f64,
    pub daytime: bool,
    /// The rotation written to the light (degrees, ZYX).
    pub rotation_deg: studio_core::Vec3,
    pub state: SessionState,
}

#[tauri::command(async)]
pub fn autosave_now(state: State<'_, AppState>) -> Result<Option<AutosaveReport>, String> {
    lock(&state)?
        .autosave_if_needed(&state.autosave)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn autosave_status(state: State<'_, AppState>) -> Result<AutosaveStatus, String> {
    let session = lock(&state)?;
    Ok(AutosaveStatus {
        interval_seconds: AUTOSAVE_INTERVAL_SECONDS,
        last_write_unix_ms: session.last_report().map(|report| report.written_unix_ms),
        last_error: session.last_error().map(str::to_owned),
        directory: state.autosave.dir().display().to_string(),
    })
}

#[tauri::command(async)]
pub fn list_recovery(state: State<'_, AppState>) -> Result<Vec<RecoveryEntry>, String> {
    state.autosave.list().map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn restore_recovery(
    state: State<'_, AppState>,
    id: String,
    expected_session: Option<u64>,
    expected_sequence: Option<u64>,
    decision: Option<ReplacementDecision>,
) -> Result<SessionState, String> {
    let mut session = lock_replacement(
        &state,
        expected_session,
        expected_sequence,
        decision.as_ref(),
        ReplacementTarget::Restore { id: id.clone() },
    )?;
    let project = state
        .autosave
        .load(&id)
        .map_err(|error| error.to_string())?;
    let entries = state.autosave.list().map_err(|error| error.to_string())?;
    let entry = entries
        .into_iter()
        .find(|entry| entry.id == id)
        .ok_or_else(|| format!("recovery snapshot {id} no longer exists"))?;
    let candidate = Session::prepare_recovery(&entry, project);
    save_before_replacement(&state, &mut session, decision)?;
    Ok(session.publish_project(candidate))
}

#[tauri::command(async)]
pub fn discard_recovery(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let _session = lock(&state)?;
    state
        .autosave
        .discard(&id)
        .map_err(|error| error.to_string())
}

/// Imports are read whole into memory. Phase 5 streams large assets; until
/// then the cap bounds the base64 IPC copy (~170 MB at this limit) while
/// letting city-scale GLBs through. A 2 GB file still fails fast.
const MAX_MESH_BYTES: u64 = 128 * 1024 * 1024;
/// Cap on an HDRI pulled across IPC for the Material preview (base64 adds a
/// third, so this is a real memory bound).
const MAX_HDR_BYTES: u64 = 64 * 1024 * 1024;

/// A mesh file the viewport can parse with GLTFLoader.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshFilePayload {
    pub path: String,
    pub name: String,
    pub kind: AssetKind,
    pub byte_size: u64,
    /// Base64 of the file bytes. IPC carries JSON, and glTF must reach the
    /// webview intact; the cap above bounds the cost.
    pub base64: String,
}

/// What produced a still: the renderer payload (the single source of truth for
/// the framing, sun and settings) plus the provenance only the shell knows.
///
/// Extracted from the command so the recorded shape is testable without a Tauri
/// app or a GPU.
fn still_sidecar(
    request: &RenderRequest,
    mut description: serde_json::Value,
    handoff: &studio_core::Handoff,
    frame_ms: f64,
) -> serde_json::Value {
    if let Some(map) = description.as_object_mut() {
        map.remove("output");
        map.remove("id");
        map.remove("measureRelief");
        map.insert(
            "renderer".into(),
            serde_json::json!("forge3d.mapscene.render"),
        );
        map.insert(
            "stillAov".into(),
            serde_json::json!({
                "albedo": request.aov_albedo,
                "normal": request.aov_normal,
                "depth": request.aov_depth,
            }),
        );
        map.insert(
            "stillDenoise".into(),
            serde_json::json!(request.still_denoise),
        );
        map.insert("frameMs".into(), serde_json::json!(frame_ms));
        map.insert("revision".into(), serde_json::json!(handoff.revision));
        map.insert(
            "handoffKey".into(),
            serde_json::json!(handoff.idempotency_key),
        );
    }
    description
}

/// Read a file for the webview, with the one size ceiling every asset shares.
///
/// Kind validation stays in the command — "this is not a glTF" and "this is not
/// a Radiance .hdr" are different sentences — but the metadata checks, the cap
/// and the base64 encode are identical for all of them.
fn read_file_capped(path: &str, limit: u64, note: &str) -> Result<Vec<u8>, String> {
    read_file_capped_with(path, limit, note, |file, limit| {
        let mut bytes = Vec::new();
        file.take(limit + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > limit {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "file exceeded the size cap while reading",
            ));
        }
        Ok(bytes)
    })
}

/// Open a path for reading without blocking on special files.
///
/// A FIFO with no writer blocks `File::open` until a writer appears, so the
/// regular-file check could never run. `O_NONBLOCK` makes the open return
/// immediately on Unix and the type check on the opened handle rejects it.
fn open_for_read(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    options.open(path)
}

/// Same contract, with the read injected so a test can prove an oversized
/// file is rejected before any byte is read.
fn read_file_capped_with<F>(path: &str, limit: u64, note: &str, read: F) -> Result<Vec<u8>, String>
where
    F: FnOnce(std::fs::File, u64) -> std::io::Result<Vec<u8>>,
{
    let file = PathBuf::from(path);
    validate_local_path(&file)?;
    let handle = open_for_read(&file).map_err(|error| format!("could not read {path}: {error}"))?;
    let metadata = handle
        .metadata()
        .map_err(|error| format!("could not read {path}: {error}"))?;
    if !metadata.is_file() {
        return Err(format!("{path} is not a file"));
    }
    if metadata.len() == 0 {
        return Err(format!("{path} is empty"));
    }
    if metadata.len() > limit {
        return Err(format!(
            "{path} is {:.1} MB; {note} {} MB",
            metadata.len() as f64 / (1024.0 * 1024.0),
            limit / (1024 * 1024)
        ));
    }
    read(handle, limit).map_err(|error| format!("could not read {path}: {error}"))
}

/// The IPC shape for "here are the bytes and their identity".
fn payload(path: String, kind: AssetKind, fallback_name: &str, bytes: Vec<u8>) -> MeshFilePayload {
    let name = std::path::Path::new(&path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| fallback_name.to_owned());
    MeshFilePayload {
        path,
        name,
        kind,
        byte_size: bytes.len() as u64,
        base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
    }
}

/// Read a `.gltf`/`.glb` file for import.
///
/// The UI parses the bytes before registering anything, so a corrupt file
/// never reaches the project model.
#[tauri::command(async)]
pub fn read_mesh_file(path: String) -> Result<MeshFilePayload, String> {
    let path = PathBuf::from(path);
    let kind = AssetKind::from_path(&path).ok_or_else(|| {
        format!(
            "{} is not a glTF file; import .gltf or .glb",
            path.display()
        )
    })?;
    // `.hdr` is an asset kind too (the environment map); it is not a mesh.
    if !matches!(kind, AssetKind::Gltf | AssetKind::Glb) {
        return Err(format!(
            "{} is not a glTF file; import .gltf or .glb",
            path.display()
        ));
    }

    let bytes = read_file_capped(
        &path.to_string_lossy(),
        MAX_MESH_BYTES,
        "imports are limited to",
    )?;
    Ok(payload(
        path.to_string_lossy().into_owned(),
        kind,
        "imported",
        bytes,
    ))
}

/// Sample a DEM into a heightfield for the Studio viewport.
///
/// The sample is a preview, not the render: Forge3D still receives the original
/// GeoTIFF. Returns the sampler's JSON so the UI reads exactly what was measured
/// (dimensions, elevation range, extent, heights).
#[tauri::command(async)]
pub fn terrain_preview(
    forge: State<'_, Forge3dState>,
    path: String,
    resolution: Option<u32>,
) -> Result<serde_json::Value, String> {
    validate_local_path(Path::new(&path))?;
    let engine = forge.data_engine();
    crate::terrain_samples::sample(&engine, &path, resolution.unwrap_or(96))
}

/// A polygon layer: filled areas draped on the terrain, holes and all.
#[tauri::command(async)]
pub fn add_polygon_layer(
    state: State<'_, AppState>,
    path: Option<String>,
    colour: Option<Vec<f32>>,
    session_id: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<SessionState, String> {
    let mut session = lock_project_at(&state, session_id, expected_sequence)?;
    let snapshot = session
        .state()
        .ok_or_else(|| "no project is open".to_owned())?;
    let path = path.ok_or_else(|| "no file was chosen".to_owned())?;
    let source = inputs::open(&path, AssetKind::Vector, None)?;
    let existing = snapshot
        .project
        .assets
        .iter()
        .find(|asset| asset.path == path && asset.kind == AssetKind::Vector)
        .cloned();
    let asset = existing.unwrap_or_else(|| studio_core::Asset {
        id: studio_core::ids::new_id(),
        name: std::path::Path::new(&path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "polygons.gpkg".to_owned()),
        path: path.clone(),
        kind: studio_core::AssetKind::Vector,
        byte_size: source.size,
    });
    let mut commands = Vec::new();
    if !snapshot
        .project
        .assets
        .iter()
        .any(|entry| entry.id == asset.id)
    {
        commands.push(Command::AddAsset {
            asset: asset.clone(),
        });
    }
    let colour = colour
        .filter(|channels| channels.len() == 4)
        .map(|channels| [channels[0], channels[1], channels[2], channels[3]])
        .unwrap_or([0.2, 0.55, 0.75, 0.7]);
    commands.push(Command::AddCartographyLayer {
        layer: studio_core::CartographyLayer::new(studio_core::CartographyLayerKind::Polygon {
            asset: asset.id,
            colour,
        }),
        index: None,
    });

    session
        .apply(Command::Batch { commands })
        .map_err(|error| error.to_string())?;
    session
        .state()
        .ok_or_else(|| "no project is open".to_owned())
}

/// The vector layer's feature lines (and, with a label field, its labelled
/// points), in the DEM's own frame, normalised to the preview's 0..1 lattice.
/// The still and the preview read the same file through the same reader.
#[tauri::command(async)]
pub fn vector_geometry(
    forge: State<'_, Forge3dState>,
    dem_path: String,
    vector_path: String,
    label_field: Option<String>,
    legend_field: Option<String>,
) -> Result<serde_json::Value, String> {
    validate_local_path(Path::new(&vector_path))?;
    validate_local_path(Path::new(&dem_path))?;
    let engine = forge.data_engine();
    crate::forge3d::vector_geometry(
        &engine,
        &dem_path,
        &vector_path,
        label_field.as_deref().unwrap_or(""),
        legend_field.as_deref().unwrap_or(""),
    )
}

/// The polygon layer's rings (exteriors and holes), in the DEM's own frame,
/// normalised to the preview's 0..1 lattice. Shares the vector reader with
/// the still.
#[tauri::command(async)]
pub fn polygon_geometry(
    forge: State<'_, Forge3dState>,
    dem_path: String,
    vector_path: String,
) -> Result<serde_json::Value, String> {
    validate_local_path(Path::new(&vector_path))?;
    validate_local_path(Path::new(&dem_path))?;
    let engine = forge.data_engine();
    crate::forge3d::polygon_geometry(&engine, &dem_path, &vector_path)
}

/// The graticule for the DEM's CRS and bounds, from the engine's own
/// `generate_graticule`. Coordinate annotations ride the same call.
#[tauri::command(async)]
pub fn graticule_geometry(
    forge: State<'_, Forge3dState>,
    dem_path: String,
    interval_deg: f64,
    labels: Option<bool>,
) -> Result<serde_json::Value, String> {
    if !interval_deg.is_finite() || interval_deg <= 0.0 {
        return Err("the graticule interval must be a positive number of degrees".to_owned());
    }
    let engine = forge.data_engine();
    crate::forge3d::graticule_geometry(&engine, &dem_path, interval_deg, labels.unwrap_or(true))
}

/// Probe a remote DEM with the engine's native COG reader. The dialog shows
/// the result before anything downloads.
#[tauri::command(async)]
pub fn remote_cog_info(
    forge: State<'_, Forge3dState>,
    url: String,
) -> Result<crate::forge3d::RemoteCogInfo, String> {
    let engine = forge.data_engine();
    crate::forge3d::remote_cog_info(&engine, &url)
}

/// A remote DEM's preview, read through the engine's range reader: the
/// ladder's first rung. The dialog shows the terrain before the file lands.
#[tauri::command(async)]
pub fn remote_cog_preview(
    forge: State<'_, Forge3dState>,
    url: String,
    resolution: Option<u32>,
) -> Result<serde_json::Value, String> {
    let engine = forge.data_engine();
    crate::forge3d::remote_cog_preview(&engine, &url, resolution.unwrap_or(96))
}

/// The engine's dataset registry (bundled + downloadable samples).
/// The gallery section needs only metadata; fetches happen on demand.
#[tauri::command(async)]
pub fn dataset_list(
    forge: State<'_, Forge3dState>,
) -> Result<Vec<crate::forge3d::DatasetInfo>, String> {
    let engine = forge.probe(false);
    crate::forge3d::dataset_list(&engine)
}

/// The engine's colormap, sampled into the stops the Material preview paints.
#[tauri::command(async)]
pub fn colormap_stops(
    forge: State<'_, Forge3dState>,
    name: String,
) -> Result<Vec<[f64; 3]>, String> {
    let engine = forge.probe(false);
    crate::forge3d::colormap_stops(&engine, &name)
}

/// Per-parameter capability table: what each material/light/camera parameter
/// actually reaches in the current renderers (studio-core is the one source).
#[tauri::command]
pub fn capability_table() -> studio_core::CapabilityTable {
    studio_core::parameter_capabilities()
}

/// Cheap health check used by the UI on boot; also proves the bridge works.
#[tauri::command]
pub fn shell_info() -> ShellInfo {
    ShellInfo {
        name: "Forge3D Studio".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        native_source_sha256: env!("STUDIO_NATIVE_SOURCE_SHA256"),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub name: String,
    pub version: String,
    pub native_source_sha256: &'static str,
}

// ---------------------------------------------------------------------- Forge3D

/// Probe the Forge3D engine without opening anything.
#[tauri::command(async)]
pub fn forge3d_probe(
    forge: State<'_, Forge3dState>,
    render: State<'_, RenderState>,
    force: Option<bool>,
) -> EngineStatus {
    // The probe spawns a Python interpreter, so it must not run on the UI
    // thread. The command is `async`; this line makes the context observable
    // in the shell log (`tokio-runtime-worker`, never `main`).
    log::debug!(
        "engine probe running on thread {:?}",
        std::thread::current().name()
    );
    let status = forge.probe(force.unwrap_or(false));
    render.invalidate_for_engine(status.fingerprint().filter(|_| status.available));
    log::debug!(
        "engine probe: available={} adapter={} detail={}",
        status.available,
        status.adapter_profile.as_str(),
        status.detail
    );
    status
}

/// Resolve a dataset from the engine's registry to a local path.
///
/// One IPC for every import site: the DEM, the imagery overlay and the
/// vector layer all resolve their file this way, so the engine's registry
/// (hash-verified fetch, cached under `~/.forge3d/datasets`) is the only
/// place a dataset is fetched. A missing `pooch` fails here with the
/// engine's own install instructions.
#[tauri::command(async)]
pub fn dataset_path(forge: State<'_, Forge3dState>, name: String) -> Result<String, String> {
    let engine = forge.probe(false);
    crate::forge3d::dataset_fetch(&engine, &name)
}

// ---------------------------------------------------------------------- render

/// Reserve a terrain choice before resolving its file so lookup and stat completion order cannot
/// change which choice is current. For a relink, confirm that the asset is still the active DEM.
#[tauri::command]
pub fn reserve_terrain_source_change(
    state: State<'_, AppState>,
    session_id: u64,
    asset_id: Option<studio_core::ids::AssetId>,
) -> Result<Option<u64>, String> {
    lock_project(&state, Some(session_id))?
        .reserve_terrain_source_change(asset_id)
        .map_err(|error| error.to_string())
}

/// Replace the scene terrain's DEM with a raster the user picked; on an empty
/// scene, create the terrain (so the Add menu can start from a DEM too).
/// Return no snapshot if a newer terrain source choice superseded the sample.
#[tauri::command(async)]
pub fn import_terrain_dem(
    forge: State<'_, Forge3dState>,
    state: State<'_, AppState>,
    path: String,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<Option<SessionState>, String> {
    validate_local_path(Path::new(&path))?;
    let _source = inputs::open(&path, AssetKind::Dem, None)?;
    import_dem_with_snapshot(
        &state,
        path,
        session_id,
        terrain_generation,
        expected_sequence,
        |path| {
            let engine = forge.data_engine();
            crate::forge3d::sample_terrain(&engine, path, 48)
        },
    )
}

#[cfg(test)]
fn import_dem_with_sampler(
    state: &AppState,
    path: String,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    sample: impl FnOnce(&str) -> Result<serde_json::Value, String>,
) -> Result<Option<SessionState>, String> {
    import_dem_with_snapshot(state, path, session_id, terrain_generation, None, sample)
}

fn import_dem_with_snapshot(
    state: &AppState,
    path: String,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
    sample: impl FnOnce(&str) -> Result<serde_json::Value, String>,
) -> Result<Option<SessionState>, String> {
    if terrain_generation.is_some() && session_id.is_none() {
        return Err("a terrain choice requires its project session ID".to_owned());
    }
    let (issuing_session, generation) = {
        let mut session = lock(state)?;
        let issuing_session = require_session(&session, session_id)?;
        if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
            return Ok(None);
        }
        let generation = match terrain_generation {
            Some(generation) if session.terrain_source_generation() == Some(generation) => {
                Some(generation)
            }
            Some(_) => None,
            None => session
                .reserve_terrain_source_change(None)
                .map_err(|error| error.to_string())?,
        };
        let Some(generation) = generation else {
            return Ok(None);
        };
        (issuing_session, generation)
    };
    let sampled = sample(&path).and_then(|info| {
        let metadata = std::fs::metadata(&path).map_err(|error| format!("{path}: {error}"))?;
        Ok((info, metadata))
    });

    let mut session = lock_project(state, Some(issuing_session))?;
    if session.terrain_source_generation() != Some(generation)
        || expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq))
    {
        return Ok(None);
    }
    let (info, metadata) = sampled?;
    let snapshot = session
        .state()
        .ok_or_else(|| "no project is open".to_owned())?;

    let pair_f64 = |key: &str| -> Option<[f64; 2]> {
        let values = info.get(key)?.as_array()?;
        Some([values.first()?.as_f64()?, values.get(1)?.as_f64()?])
    };
    let dimensions = info
        .get("width")
        .and_then(|value| value.as_u64())
        .zip(info.get("height").and_then(|value| value.as_u64()))
        .map(|(width, height)| [width as u32, height as u32]);
    let elevation_range = info
        .get("minElevation")
        .and_then(|value| value.as_f64())
        .zip(info.get("maxElevation").and_then(|value| value.as_f64()))
        .map(|(low, high)| [low as f32, high as f32]);
    let asset = studio_core::Asset {
        id: studio_core::ids::new_id(),
        name: std::path::Path::new(&path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "terrain.tif".to_owned()),
        path: path.clone(),
        kind: studio_core::AssetKind::Dem,
        byte_size: metadata.len(),
    };

    let mut commands = vec![Command::AddAsset {
        asset: asset.clone(),
    }];
    let span_metres_per_unit = crate::forge3d::non_metre_ground_unit(&info);
    match snapshot.project.terrain_object() {
        Some(terrain) => commands.push(Command::SetTerrainDem {
            id: terrain.id,
            asset: asset.id,
            dimensions,
            elevation_range,
            world_origin_xz: pair_f64("originXz"),
            world_span_xz: pair_f64("spanXz"),
            span_metres_per_unit,
            // The new DEM's own relief decides the vertical scale.
            z_scale: None,
        }),
        None => {
            let mut terrain = studio_core::TerrainObject::new(asset.id);
            if let (Some(dimensions), Some(elevation_range)) = (dimensions, elevation_range) {
                terrain = terrain.with_dem_info(
                    dimensions,
                    elevation_range,
                    pair_f64("originXz"),
                    pair_f64("spanXz"),
                    span_metres_per_unit,
                );
            }
            let name = std::path::Path::new(&path)
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
                .filter(|stem| !stem.trim().is_empty())
                .unwrap_or_else(|| "Terrain".to_owned());
            commands.push(Command::CreateObject {
                object: studio_core::SceneObject {
                    id: studio_core::ids::new_id(),
                    name,
                    parent: None,
                    transform: studio_core::Transform::default(),
                    visible: true,
                    locked: false,
                    kind: studio_core::ObjectKind::Terrain(terrain),
                },
                index: Some(0),
            });
        }
    };

    session
        .apply(Command::Batch { commands })
        .map(|(_, snapshot)| Some(snapshot))
        .map_err(|error| error.to_string())
}

/// Size of a file on disk. The webview cannot stat, and asset registration
/// validates that files are non-empty (`byte_size == 0` reads as "empty file").
#[tauri::command]
pub fn file_size(path: String) -> Result<u64, String> {
    validate_local_path(Path::new(&path))?;
    let metadata = std::fs::metadata(&path).map_err(|error| format!("{path}: {error}"))?;
    if metadata.is_dir() {
        return Err(format!("{path} is a directory, not a file"));
    }
    Ok(metadata.len())
}

/// Add an imagery layer to the map's stack.
///
/// The file is registered as an asset and the layer goes on top of the stack,
/// where the author can move it and give it a name.
#[tauri::command]
pub fn add_imagery_layer(
    state: State<'_, AppState>,
    path: Option<String>,
    opacity: Option<f32>,
    session_id: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<SessionState, String> {
    let mut session = lock_project_at(&state, session_id, expected_sequence)?;
    let snapshot = session
        .state()
        .ok_or_else(|| "no project is open".to_owned())?;
    let opacity = opacity.unwrap_or(0.82).clamp(0.0, 1.0);
    let path = path.ok_or_else(|| "no file was chosen".to_owned())?;

    let source = inputs::open(&path, AssetKind::Orthophoto, None)?;
    let existing = snapshot
        .project
        .assets
        .iter()
        .find(|asset| asset.path == path && asset.kind == AssetKind::Orthophoto)
        .cloned();
    let asset = existing.unwrap_or_else(|| studio_core::Asset {
        id: studio_core::ids::new_id(),
        name: std::path::Path::new(&path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "overlay.tif".to_owned()),
        path: path.clone(),
        kind: studio_core::AssetKind::Orthophoto,
        byte_size: source.size,
    });
    let mut commands = Vec::new();
    if !snapshot
        .project
        .assets
        .iter()
        .any(|entry| entry.id == asset.id)
    {
        commands.push(Command::AddAsset {
            asset: asset.clone(),
        });
    }
    commands.push(Command::AddCartographyLayer {
        layer: studio_core::CartographyLayer::new(studio_core::CartographyLayerKind::Imagery {
            asset: asset.id,
            opacity,
            preserve_colors: true,
            // Inert until the raster is a class raster; the Inspector
            // toggles it on the layer afterwards.
            despeckle: false,
        }),
        index: None,
    });

    session
        .apply(Command::Batch { commands })
        .map_err(|error| error.to_string())?;
    session
        .state()
        .ok_or_else(|| "no project is open".to_owned())
}

/// Add a vector layer to the map's stack.
///
/// The file is a GeoPackage or GeoJSON of lines; the layer keeps its colour and
/// the line's symbol width in pixels. The service reads the file and projects
/// the lines through the engine's own camera, so nothing here parses geometry.
#[tauri::command]
pub fn add_vector_layer(
    state: State<'_, AppState>,
    path: Option<String>,
    colour: Option<Vec<f32>>,
    width_px: Option<f32>,
    session_id: Option<u64>,
    expected_sequence: Option<u64>,
) -> Result<SessionState, String> {
    let mut session = lock_project_at(&state, session_id, expected_sequence)?;
    let snapshot = session
        .state()
        .ok_or_else(|| "no project is open".to_owned())?;
    let path = path.ok_or_else(|| "no file was chosen".to_owned())?;
    let source = inputs::open(&path, AssetKind::Vector, None)?;
    let existing = snapshot
        .project
        .assets
        .iter()
        .find(|asset| asset.path == path && asset.kind == AssetKind::Vector)
        .cloned();
    let asset = existing.unwrap_or_else(|| studio_core::Asset {
        id: studio_core::ids::new_id(),
        name: std::path::Path::new(&path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "vector.gpkg".to_owned()),
        path: path.clone(),
        kind: studio_core::AssetKind::Vector,
        byte_size: source.size,
    });
    let mut commands = Vec::new();
    if !snapshot
        .project
        .assets
        .iter()
        .any(|entry| entry.id == asset.id)
    {
        commands.push(Command::AddAsset {
            asset: asset.clone(),
        });
    }
    let colour = colour
        .filter(|channels| channels.len() == 4)
        .map(|channels| [channels[0], channels[1], channels[2], channels[3]])
        .unwrap_or([0.9, 0.29, 0.1, 1.0]);
    // The layer's label settings are edited in the Inspector (one command
    // each); a new layer starts without labels.
    commands.push(Command::AddCartographyLayer {
        layer: studio_core::CartographyLayer::new(studio_core::CartographyLayerKind::Vector {
            asset: asset.id,
            colour,
            width_px: width_px.unwrap_or(2.0).clamp(1.0, 20.0),
            legend_field: None,
        }),
        index: None,
    });

    session
        .apply(Command::Batch { commands })
        .map_err(|error| error.to_string())?;
    session
        .state()
        .ok_or_else(|| "no project is open".to_owned())
}

/// Read an image asset (PNG/JPEG) for the Solid viewport's textures.
#[tauri::command(async)]
pub fn read_image_asset(path: String) -> Result<MeshFilePayload, String> {
    let lower = path.to_ascii_lowercase();
    if !(lower.ends_with(".png") || lower.ends_with(".jpg") || lower.ends_with(".jpeg")) {
        return Err(format!(
            "{path} is not a PNG/JPEG image; GeoTIFF textures are not yet decoded in the viewport"
        ));
    }
    let bytes = read_file_capped(&path, MAX_HDR_BYTES, "images are limited to")?;
    Ok(payload(
        path,
        studio_core::AssetKind::Orthophoto,
        "texture",
        bytes,
    ))
}

/// Raw bytes of a Radiance `.hdr` environment for the Material preview.
///
/// The webview cannot display RGBE with an `<img>`, so the shell reads the file
/// and the viewport parses it with three's `HDRLoader` before pre-filtering it
/// with PMREM. Rendered frames do not go through here: the engine reads the
/// path itself (`IBL.from_hdr`).
#[tauri::command(async)]
pub fn read_hdr(path: String) -> Result<MeshFilePayload, String> {
    if AssetKind::from_path(std::path::Path::new(&path)) != Some(AssetKind::Hdr) {
        return Err(format!(
            "{path} is not a Radiance .hdr environment — export the HDRI as .hdr"
        ));
    }
    let bytes = read_file_capped(&path, MAX_HDR_BYTES, "the environment map limit is")?;
    Ok(payload(path, AssetKind::Hdr, "environment.hdr", bytes))
}

/// Decoded, downsampled PNG of a raster overlay for the Material preview's
/// terrain drape — the webview cannot decode GeoTIFF, so the engine python
/// does it and hands back a PNG the canvas can display.
#[tauri::command(async)]
pub fn raster_preview(
    forge: State<'_, Forge3dState>,
    path: String,
    width: Option<u32>,
) -> Result<MeshFilePayload, String> {
    validate_local_path(Path::new(&path))?;
    let engine = forge.data_engine();
    let width = width.unwrap_or(2048).clamp(64, 4096);
    let bytes = crate::forge3d::raster_preview_png(&engine, &path, width)?;
    Ok(payload(
        path,
        studio_core::AssetKind::Orthophoto,
        "overlay",
        bytes,
    ))
}

/// Visible meshes for the render payload. Hidden objects are intentionally
/// excluded before request assembly (A04 §5.2).
/// Visible meshes carry stable `objectId` and `name` so every requested
/// subject receives an exact disposition (B03); a missing asset record is
/// preserved with an empty path rather than silently dropped.
fn scene_meshes(project: &studio_core::Project) -> Vec<crate::render::MeshHandoff> {
    let Some((terrain, placement)) = project
        .visible_terrain_object()
        .and_then(|node| node.terrain().map(|terrain| (terrain, &node.transform)))
    else {
        return Vec::new();
    };
    project
        .scene
        .visible_objects()
        .filter_map(|object| {
            let ObjectKind::Mesh(mesh) = &object.kind else {
                return None;
            };
            let (path, node, size, base_color) = match &mesh.source {
                studio_core::MeshSource::Gltf { asset, node } => {
                    let path = project
                        .assets
                        .iter()
                        .find(|item| item.id == *asset)
                        .map(|item| item.path.clone())
                        .unwrap_or_default();
                    (path, node.clone(), 1.0, None)
                }
                // The service builds the unit shape; its size rides the matrix.
                studio_core::MeshSource::Primitive { primitive } => {
                    let shape = match primitive {
                        studio_core::Primitive::Cube { .. } => "primitive:cube",
                        studio_core::Primitive::Sphere { .. } => "primitive:sphere",
                        studio_core::Primitive::Plane { .. } => "primitive:plane",
                    };
                    let colour = Some(mesh.material.base_color);
                    (shape.to_owned(), None, primitive.extent(), colour)
                }
            };
            let mut transform = studio_core::workspace::mesh_render_matrix_in_scene(
                &project.scene,
                object,
                terrain,
                placement,
            )
            .unwrap_or([
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ]);
            for (index, value) in transform.iter_mut().enumerate() {
                // The fourth column is the position, which the size must not move.
                if index % 4 != 3 {
                    *value *= size;
                }
            }
            Some(crate::render::MeshHandoff {
                object_id: object.id.to_string(),
                name: object.name.clone(),
                path,
                transform,
                node,
                base_color,
            })
        })
        .collect()
}

/// Enforce allowed `(kind, quality)` pairs at the native IPC boundary (B02).
/// File-export kinds (`still`, `keyed-frame`) strictly require `"final"` so a
/// crafted IPC cannot pass `"preview"` to suppress AOV, denoise, or plate
/// requirements while still writing output files.
fn validate_render_quality(kind: &str, quality: Option<&str>) -> Result<&'static str, String> {
    match kind {
        "still" | "keyed-frame" => match quality {
            None | Some("final") => Ok("final"),
            Some(other) => Err(format!(
                "malformed_reply: file export '{kind}' requires quality='final' (got '{other}'); cannot suppress AOV, denoise, or plate requirements"
            )),
        },
        "preview" => match quality {
            None | Some("preview") => Ok("preview"),
            Some("final") => Ok("final"),
            Some(other) => Err(format!(
                "malformed_reply: unsupported render quality '{other}' for preview"
            )),
        },
        other => Err(format!("malformed_reply: unsupported render kind '{other}'")),
    }
}

/// Shared native render admission check (B02): derives capabilities from the
/// exact frozen project request and checks them against the verified live
/// engine identity before enqueueing or dispatching.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn check_render_admission(
    forge: State<'_, Forge3dState>,
    render: State<'_, RenderState>,
    state: State<'_, AppState>,
    session_id: u64,
    kind: String,
    quality: Option<String>,
    expected_sequence: Option<u64>,
    expected_engine_fingerprint: Option<String>,
    job_id: Option<String>,
    request_id: Option<String>,
    reserve: Option<bool>,
) -> Result<crate::render::RenderAdmissionResult, String> {
    let _admitting = render.admission()?;
    let (handoff, settings, meshes, revision, sequence) = {
        let session = lock_project(&state, Some(session_id))?;
        if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
            return Err(format!(
                "{SESSION_MISMATCH}: project changed before render admission"
            ));
        }
        let snapshot = session
            .state()
            .ok_or_else(|| "no project is open".to_owned())?;
        let meshes = scene_meshes(&snapshot.project);
        (
            studio_core::workspace::handoff(
                &snapshot.project,
                snapshot.revision,
                Workspace::Forge3d,
            ),
            snapshot.project.render,
            meshes,
            snapshot.revision,
            snapshot.project_sequence,
        )
    };
    let request = build_request(
        &handoff,
        &settings,
        settings.width,
        settings.height,
        None,
        meshes,
    )?;
    let quality = validate_render_quality(&kind, quality.as_deref())?;
    let ctx = crate::render::ReceiptContext {
        job_id: job_id.unwrap_or_else(|| studio_core::ids::new_id().to_string()),
        request_id: request_id.unwrap_or_else(|| studio_core::ids::new_id().to_string()),
        session_id,
        revision,
        sequence,
        kind: kind.clone(),
        sequence_id: None,
        frame_index: None,
        expected_files: Vec::new(),
    };
    let engine = match forge.verify_engine_for_admission(expected_engine_fingerprint.as_deref()) {
        Ok(engine) => {
            render.invalidate_for_engine(engine.fingerprint().filter(|_| engine.available));
            engine
        }
        Err(boxed) => {
            let (engine, _) = *boxed;
            render.invalidate_for_engine(engine.fingerprint().filter(|_| engine.available));
            return Ok(crate::render::admit_render_request(
                &engine,
                &request,
                &kind,
                quality,
                expected_engine_fingerprint.as_deref(),
                &ctx,
            ));
        }
    };
    let admission = crate::render::admit_render_request(
        &engine,
        &request,
        &kind,
        quality,
        expected_engine_fingerprint.as_deref(),
        &ctx,
    );
    if reserve == Some(true) && admission.admitted {
        let session = lock_project(&state, Some(session_id))?;
        if !session.matches_project_snapshot(sequence) {
            return Err(format!(
                "{SESSION_MISMATCH}: project changed during admission"
            ));
        }
        let last = session
            .state()
            .ok_or("Project closed")?
            .project
            .timeline
            .length;
        render.reserve_job(
            &ctx,
            admission
                .engine_fingerprint
                .as_deref()
                .ok_or("Missing verified engine identity")?,
            last.into(),
        )?;
    }
    Ok(admission)
}

#[tauri::command(async)]
pub fn render_job_control(
    render: State<'_, RenderState>,
    session_id: u64,
    job_id: String,
    action: String,
) -> Result<bool, String> {
    match action.as_str() {
        "cancel" => render.cancel_job(session_id, &job_id),
        "release" => render.release_job(session_id, &job_id),
        _ => Err("Invalid render job action".into()),
    }
}

/// One render request from a handoff — the single place the payload's camera,
/// sun and settings are assembled, so a still, a viewport frame and an exported
/// sequence frame cannot drift apart.
fn build_request(
    handoff: &studio_core::Handoff,
    settings: &studio_core::RenderSettings,
    width: u32,
    height: u32,
    view: Option<&RenderView>,
    meshes: Vec<crate::render::MeshHandoff>,
) -> Result<RenderRequest, String> {
    Ok(RenderRequest::from_handoff(handoff, width, height, view)?
        .with_settings(settings)
        .with_meshes(meshes))
}

#[tauri::command(async)]
pub fn render_frame(
    render: State<'_, RenderState>,
    forge: State<'_, Forge3dState>,
    state: State<'_, AppState>,
    width: Option<u32>,
    height: Option<u32>,
    quality: Option<String>,
    view: Option<RenderView>,
) -> Result<RenderFrame, String> {
    render_frame_inner(&render, &forge, &state, width, height, quality, view)
}

#[allow(clippy::too_many_arguments)]
fn render_frame_inner(
    render: &RenderState,
    forge: &Forge3dState,
    state: &AppState,
    width: Option<u32>,
    height: Option<u32>,
    quality: Option<String>,
    view: Option<RenderView>,
) -> Result<RenderFrame, String> {
    let cancellation = render.cancel_epoch();
    let _admitting = render.admission()?;
    let (handoff, settings, meshes, source, session_id, revision, sequence) = {
        let session = lock(state)?;
        let snapshot = session
            .state()
            .ok_or_else(|| "no project is open".to_owned())?;
        let meshes = scene_meshes(&snapshot.project);
        let source = snapshot.project.visible_terrain_object().map(|terrain| {
            crate::render::RenderFrameSource {
                session_id: snapshot.session_id,
                terrain_id: terrain.id,
            }
        });
        (
            studio_core::workspace::handoff(
                &snapshot.project,
                snapshot.revision,
                Workspace::Forge3d,
            ),
            snapshot.project.render,
            meshes,
            source,
            snapshot.session_id,
            snapshot.revision,
            snapshot.project_sequence,
        )
    };
    #[cfg(test)]
    render.test_boundary("admission");
    let engine = forge.ready_render_engine().inspect_err(|_| {
        render.invalidate_for_engine(None);
    })?;
    render.invalidate_for_engine(engine.fingerprint());
    let request = build_request(
        &handoff,
        &settings,
        width.unwrap_or(960).clamp(64, 4096),
        height.unwrap_or(600).clamp(64, 4096),
        view.as_ref(),
        meshes,
    )?;
    let quality = validate_render_quality("preview", quality.as_deref().or(Some("final")))?;
    let ctx = crate::render::ReceiptContext {
        job_id: studio_core::ids::new_id().to_string(),
        request_id: studio_core::ids::new_id().to_string(),
        session_id,
        revision,
        sequence,
        kind: "preview".to_owned(),
        sequence_id: None,
        frame_index: None,
        expected_files: Vec::new(),
    };
    let admission =
        crate::render::admit_render_request(&engine, &request, "preview", quality, None, &ctx);
    if !admission.admitted {
        let err = admission
            .error
            .as_ref()
            .map(|e| format!("{}: {}", e.code, e.message))
            .unwrap_or_else(|| "render rejected by admission guard".to_owned());
        return Err(err);
    }
    let mut frame = render
        .render_if_idle(
            cancellation,
            &engine,
            &request.dem,
            &mut request.to_payload(quality, None),
            crate::render::PREVIEW_TIMEOUT,
        )
        .map_err(|err| {
            if let Some(code) = err.error_code {
                format!("{code}: {}", err.message)
            } else {
                err.message
            }
        })?;
    if let Err((code, msg)) = crate::render::validate_mesh_report_for_request(
        &request.meshes,
        frame.mesh_report.as_ref(),
        false,
    ) {
        return Err(format!("{code}: {msg}"));
    }
    let session = lock(state)?;
    let _publication = render.lock_publish_gate();
    #[cfg(test)]
    render.test_boundary("publication");
    if render.cancel_epoch() != cancellation
        || render.current_generation() != frame.render_generation
    {
        return Err("cancelled: preview retired before delivery".into());
    }
    if !session.state().is_some_and(|s| {
        s.session_id == session_id && s.revision == revision && s.project_sequence == sequence
    }) {
        return Err("stale_session_or_engine: project changed during preview".into());
    }
    frame.source = source;
    frame.receipt = Some(crate::render::build_job_receipt(
        &ctx,
        &engine,
        request.required_capabilities("preview", quality),
        Vec::new(),
        "ok",
        frame.mesh_report.clone(),
        None,
    ));
    Ok(frame)
}

// Interactive commands accept local absolute paths with an existing parent.
// Unattended remote filesystem access remains disabled.
fn validate_local_path(path: &Path) -> Result<(), String> {
    use std::path::Component;
    if !path.is_absolute()
        || path.to_string_lossy().replace('\\', "/").starts_with("//")
        || path.components().any(|part| match part {
            Component::ParentDir => true,
            Component::Normal(name) => {
                let name = name.to_string_lossy();
                name.contains(':')
                    || name.chars().any(char::is_control)
                    || (cfg!(windows) && reserved_windows_component(&name))
            }
            _ => false,
        })
    {
        return Err("Choose an absolute local path".into());
    }
    studio_core::publication::check_components(path)
        .and_then(|_| studio_core::local_output::require_local(path))
        .map_err(|e| e.to_string())
}

fn reserved_windows_component(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    name.ends_with([' ', '.'])
        || matches!(
            stem.as_str(),
            "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
        )
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|number| {
                matches!(
                    number,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

fn validate_destination(path: &Path, extension: &str) -> Result<(), String> {
    validate_destination_location(path, extension)?;
    match path.symlink_metadata() {
        Ok(_) => Err(format!("Output already exists: {}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot inspect {}: {error}", path.display())),
    }
}

fn validate_destination_location(path: &Path, extension: &str) -> Result<(), String> {
    validate_local_path(path)?;
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        || !path.parent().is_some_and(Path::is_dir)
    {
        return Err(format!(
            "Choose an absolute local .{extension} path in an existing folder"
        ));
    }
    Ok(())
}

/// Exact file manifest computed from a frozen render request (B05).
///
/// Every expected file (beauty, JSON sidecar when applicable, `_albedo.png`,
/// `_normal.png`, `_depth.png`, `_plate.png`) is enumerated before admission
/// and validated before publication.
struct OutputManifest {
    required: Vec<PathBuf>,
    plate: Option<PathBuf>,
}

impl OutputManifest {
    fn for_render(
        target: &Path,
        request: &RenderRequest,
        still: bool,
        final_quality: bool,
    ) -> Result<Self, String> {
        let stem = target
            .file_stem()
            .and_then(|name| name.to_str())
            .ok_or("Invalid output name")?;
        let companion = |channel: &str| target.with_file_name(format!("{stem}_{channel}.png"));
        let mut required = vec![target.to_owned()];
        if still {
            required.push(target.with_extension("json"));
        }
        for (channel, enabled) in [
            ("albedo", final_quality && request.aov_albedo),
            ("normal", final_quality && request.aov_normal),
            (
                "depth",
                final_quality && (request.aov_depth || request.has_plate()),
            ),
        ] {
            if enabled {
                required.push(companion(channel));
            }
        }
        let plate_path = (final_quality && request.has_plate()).then(|| companion("plate"));
        if let Some(ref plate) = plate_path {
            required.push(plate.clone());
        }
        // Reject duplicate destinations (case-insensitive on Windows).
        let mut seen = std::collections::HashSet::new();
        for path in &required {
            let key = if cfg!(windows) {
                path.to_string_lossy().to_ascii_lowercase()
            } else {
                path.to_string_lossy().into_owned()
            };
            if !seen.insert(key) {
                return Err(format!(
                    "Duplicate output destination in manifest: {}",
                    path.display()
                ));
            }
        }
        let manifest = Self {
            required,
            plate: plate_path,
        };
        manifest.preflight()?;
        Ok(manifest)
    }

    // Only the shell creates the JSON sidecar. Every other staged file must
    // have been declared by the child exactly once, in this request directory.
    fn verify_produced(&self, root: &Path, produced: &[PathBuf]) -> Result<(), String> {
        let expected: std::collections::BTreeSet<_> = self
            .required
            .iter()
            .filter(|path| path.extension().is_none_or(|ext| ext != "json"))
            .map(|path| root.join(path.file_name().unwrap_or_default()))
            .collect();
        let actual: std::collections::BTreeSet<_> = produced.iter().cloned().collect();
        if actual.len() != produced.len() || actual != expected {
            return Err(format!(
                "malformed_reply: producedFiles mismatch: expected {expected:?}, got {produced:?}"
            ));
        }
        Ok(())
    }

    fn expected_file_strings(&self) -> Vec<String> {
        let mut out = Vec::new();
        for path in self.required.iter().chain(self.plate.iter()) {
            let s = path.display().to_string();
            if !out.contains(&s) {
                out.push(s);
            }
        }
        out
    }

    fn preflight(&self) -> Result<(), String> {
        for path in self.required.iter().chain(self.plate.iter()) {
            let extension = if path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            {
                "json"
            } else {
                "png"
            };
            validate_destination(path, extension)?;
            if let Some(parent) = path.parent() {
                if crate::render::is_reparse_or_symlink(parent) {
                    return Err(format!(
                        "Refusing redirected output folder (symlink or junction): {}",
                        parent.display()
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Optional deep-content validation expectations enforced before publishing (B05).
struct StagedValidation<'a> {
    expected_width: u32,
    expected_height: u32,
    returned_frame: Option<&'a RenderFrame>,
    expected_job_id: &'a str,
    expected_request_id: &'a str,
    expected_session_id: u64,
    expected_revision: u64,
    expected_sequence: u64,
}

fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

/// Validate a staged PNG's signature, chunk CRCs, IDAT presence, full zlib
/// pixel decode, dimensions, channel encoding, and IEND trailer before
/// publication (B05 DoD #1).
fn validate_png_artifact(
    path: &Path,
    expected_dims: Option<(u32, u32)>,
    allow_grayscale: bool,
    reported: Option<&str>,
) -> Result<(), String> {
    const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1A, b'\n'];
    let bytes = std::fs::read(path)
        .map_err(|err| format!("Cannot read staged PNG {}: {err}", path.display()))?;
    if let Some(reported) = reported {
        let payload = base64::engine::general_purpose::STANDARD
            .decode(reported)
            .map_err(|_| "malformed_reply: invalid PNG payload".to_owned())?;
        if bytes != payload {
            return Err("malformed_reply: staged beauty differs from the returned image".into());
        }
    }
    if bytes.len() < 33 || bytes[..8] != PNG_SIG {
        return Err(format!(
            "Malformed PNG signature in staged file {}",
            path.display()
        ));
    }
    let ihdr_len = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if ihdr_len != 13 || &bytes[12..16] != b"IHDR" {
        return Err(format!(
            "Malformed PNG IHDR chunk in staged file {}",
            path.display()
        ));
    }
    // Walk every chunk, verifying CRC32, requiring at least one non-empty IDAT
    // chunk before a valid 0-length IEND trailer with no truncated chunks.
    let mut offset: usize = 8;
    let mut saw_idat = false;
    let mut saw_iend = false;
    while offset + 12 <= bytes.len() {
        let len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let kind = &bytes[offset + 4..offset + 8];
        let next = offset
            .checked_add(12)
            .and_then(|v| v.checked_add(len))
            .ok_or_else(|| format!("Malformed PNG chunk length in {}", path.display()))?;
        if next > bytes.len() {
            return Err(format!("Truncated PNG chunk in {}", path.display()));
        }
        let crc_start = offset + 8 + len;
        let stored_crc = u32::from_be_bytes([
            bytes[crc_start],
            bytes[crc_start + 1],
            bytes[crc_start + 2],
            bytes[crc_start + 3],
        ]);
        let computed_crc = crc32_ieee(&bytes[offset + 4..crc_start]);
        if stored_crc != computed_crc {
            return Err(format!(
                "Corrupt PNG chunk CRC ({}) in staged file {}",
                String::from_utf8_lossy(kind),
                path.display()
            ));
        }
        if kind == b"IDAT" && len > 0 {
            saw_idat = true;
        }
        if kind == b"IEND" {
            if len != 0 || next != bytes.len() {
                return Err(format!(
                    "Malformed or non-terminal PNG IEND chunk in {}",
                    path.display()
                ));
            }
            saw_iend = true;
            break;
        }
        offset = next;
    }
    if !saw_idat {
        return Err(format!(
            "Malformed PNG missing IDAT image data in {}",
            path.display()
        ));
    }
    if !saw_iend {
        return Err(format!(
            "Malformed PNG missing IEND trailer in {}",
            path.display()
        ));
    }

    // Full PNG decode (decompresses IDAT zlib stream & validates scanline filters).
    let mut decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
    decoder.ignore_checksums(false);
    let mut reader = decoder
        .read_info()
        .map_err(|err| format!("Malformed PNG header/chunks in {}: {err}", path.display()))?;
    let info = reader.info();
    let width = info.width;
    let height = info.height;
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return Err(format!(
            "Invalid PNG dimensions {width}x{height} in {}",
            path.display()
        ));
    }
    if let Some((exp_w, exp_h)) = expected_dims {
        if width != exp_w || height != exp_h {
            return Err(format!(
                "PNG dimension mismatch in {}: expected {exp_w}x{exp_h}, got {width}x{height}",
                path.display()
            ));
        }
    }
    let depth_ok = matches!(
        info.bit_depth,
        png::BitDepth::Eight | png::BitDepth::Sixteen
    );
    let color_ok = if allow_grayscale {
        matches!(
            info.color_type,
            png::ColorType::Grayscale
                | png::ColorType::Rgb
                | png::ColorType::GrayscaleAlpha
                | png::ColorType::Rgba
        )
    } else {
        matches!(info.color_type, png::ColorType::Rgb | png::ColorType::Rgba)
    };
    if !depth_ok || !color_ok {
        return Err(format!(
            "Unsupported PNG channel encoding (bitDepth={:?}, colorType={:?}) in {}",
            info.bit_depth,
            info.color_type,
            path.display()
        ));
    }
    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| format!("Invalid PNG output buffer size in {}", path.display()))?;
    let mut buf = Vec::new();
    buf.try_reserve_exact(buf_size)
        .map_err(|_| format!("Cannot allocate PNG decoder for {}", path.display()))?;
    buf.resize(buf_size, 0);
    let frame_info = reader.next_frame(&mut buf).map_err(|err| {
        format!(
            "Corrupt or truncated PNG image data in {}: {err}",
            path.display()
        )
    })?;
    if frame_info.width != width || frame_info.height != height || frame_info.buffer_size() == 0 {
        return Err(format!("Decoded PNG frame mismatch in {}", path.display()));
    }
    Ok(())
}

/// Validate staged JSON sidecar identity against the frozen job context (B05 DoD #1).
fn validate_sidecar_artifact(path: &Path, check: &StagedValidation<'_>) -> Result<(), String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|err| format!("Cannot read staged sidecar {}: {err}", path.display()))?;
    let val: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|err| format!("Malformed JSON sidecar {}: {err}", path.display()))?;
    let Some(obj) = val.as_object() else {
        return Err(format!("Sidecar {} is not a JSON object", path.display()));
    };
    if obj.get("contractVersion").and_then(|v| v.as_str())
        != Some(studio_core::renderer_contract::CONTRACT_VERSION)
    {
        return Err(format!(
            "Sidecar {} contractVersion mismatch",
            path.display()
        ));
    }
    if obj.get("jobId").and_then(|v| v.as_str()) != Some(check.expected_job_id)
        || obj.get("requestId").and_then(|v| v.as_str()) != Some(check.expected_request_id)
        || obj.get("sessionId").and_then(|v| v.as_u64()) != Some(check.expected_session_id)
        || obj.get("revision").and_then(|v| v.as_u64()) != Some(check.expected_revision)
        || obj.get("sequence").and_then(|v| v.as_u64()) != Some(check.expected_sequence)
        || obj.get("width").and_then(|v| v.as_u64()) != Some(u64::from(check.expected_width))
        || obj.get("height").and_then(|v| v.as_u64()) != Some(u64::from(check.expected_height))
    {
        return Err(format!(
            "Sidecar {} identity mismatch against frozen render request",
            path.display()
        ));
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct StructuredOutputFailure {
    pub code: String,
    pub status: String,
    pub message: String,
    #[serde(rename = "outputFiles")]
    pub output_files: Vec<String>,
    #[serde(rename = "missingCapabilities", skip_serializing_if = "Vec::is_empty")]
    pub missing_capabilities: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    #[serde(rename = "meshReport", skip_serializing_if = "Option::is_none")]
    pub mesh_report: Option<crate::render::MeshReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<crate::render::JobReceipt>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum OutputFailure {
    Message(String),
    Partial {
        message: String,
        #[serde(rename = "outputFiles")]
        output_files: Vec<String>,
    },
    Structured(Box<StructuredOutputFailure>),
}

impl From<String> for OutputFailure {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&str> for OutputFailure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

/// Staging keeps command exports private until every file has been produced and
/// validated. Tracks parent directory canonical identity to detect parent
/// junction swaps before publication (B05 DoD #3).
struct StillOutput {
    root: PathBuf,
    parent: PathBuf,
    parent_canonical: PathBuf,
    parent_guard: DirectoryGuard,
    root_guard: Option<DirectoryGuard>,
    owned: Vec<PathBuf>,
    changed: std::cell::RefCell<std::collections::HashSet<PathBuf>>,
}

struct PreparedOutput {
    source: PathBuf,
    dest: PathBuf,
    file: StagedFile,
}

impl StillOutput {
    #[cfg(test)]
    fn create(target: &Path) -> Result<Self, String> {
        let stem = target
            .file_stem()
            .ok_or("Missing output name")?
            .to_string_lossy();
        let mut files = vec![target.to_owned(), target.with_extension("json")];
        for suffix in ["albedo", "normal", "depth", "plate"] {
            files.push(target.with_file_name(format!("{stem}_{suffix}.png")));
        }
        Self::for_manifest(&OutputManifest {
            required: files,
            plate: None,
        })
    }

    fn for_manifest(manifest: &OutputManifest) -> Result<Self, String> {
        let target = manifest.required.first().ok_or("Missing primary output")?;
        let parent = target
            .parent()
            .ok_or("Missing output folder")?
            .to_path_buf();
        if crate::render::is_reparse_or_symlink(&parent) {
            return Err(format!(
                "Refusing redirected output folder (symlink or junction): {}",
                parent.display()
            ));
        }
        let parent_guard = DirectoryGuard::open(&parent).map_err(|e| e.to_string())?;
        parent_guard
            .check_publication(true)
            .map_err(|e| e.to_string())?;
        let parent_canonical = std::fs::canonicalize(&parent)
            .map_err(|err| format!("Cannot resolve {}: {err}", parent.display()))?;
        let root = parent.join(format!(".forge-export-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).map_err(|e| e.to_string())?;
        let root_guard = Some(DirectoryGuard::open(&root).map_err(|e| e.to_string())?);
        let owned = manifest
            .required
            .iter()
            .chain(manifest.plate.iter())
            .filter_map(|path| path.file_name().map(|name| root.join(name)))
            .collect();
        Ok(Self {
            root,
            parent,
            parent_canonical,
            parent_guard,
            root_guard,
            owned,
            changed: Default::default(),
        })
    }

    fn verify_parent_identity(&self) -> Result<(), String> {
        self.parent_guard
            .verify()
            .and_then(|_| {
                self.root_guard
                    .as_ref()
                    .ok_or_else(|| std::io::Error::other("Staging closed"))?
                    .verify()
            })
            .map_err(|e| format!("stale_session_or_engine: output identity changed: {e}"))?;
        if crate::render::is_reparse_or_symlink(&self.parent) {
            return Err(format!(
                "stale_session_or_engine: output folder became a symlink or junction before commit: {}",
                self.parent.display()
            ));
        }
        let current = std::fs::canonicalize(&self.parent)
            .map_err(|err| format!("Cannot re-resolve {}: {err}", self.parent.display()))?;
        if current != self.parent_canonical {
            return Err(format!(
                "stale_session_or_engine: output folder identity changed before commit ({} != {})",
                current.display(),
                self.parent_canonical.display()
            ));
        }
        Ok(())
    }

    #[cfg(test)]
    fn publish(&self, manifest: &OutputManifest) -> Result<Vec<String>, OutputFailure> {
        self.publish_with(manifest, |src, dst| std::fs::hard_link(src, dst))
    }

    /// Phase 1 (unlocked): validate staged files, CRCs, full PNG decode,
    /// sidecar identity, and fsync every staged artifact before taking the
    /// project lock for commit.
    fn prepare_staged(
        &self,
        manifest: &OutputManifest,
        validation: Option<&StagedValidation<'_>>,
    ) -> Result<Vec<PreparedOutput>, OutputFailure> {
        self.verify_parent_identity()?;
        let target = &manifest.required[0];
        let mut files = Vec::new();
        let mut seen_dests = std::collections::HashSet::new();
        for entry in std::fs::read_dir(&self.root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let staged_path = entry.path();
            if crate::render::is_reparse_or_symlink(&staged_path) {
                return Err(format!(
                    "malformed_reply: refusing symlinked staged file {}",
                    staged_path.display()
                )
                .into());
            }
            let destination = target.with_file_name(entry.file_name());
            let dest_key = if cfg!(windows) {
                destination.to_string_lossy().to_ascii_lowercase()
            } else {
                destination.to_string_lossy().into_owned()
            };
            if !entry.file_type().map_err(|e| e.to_string())?.is_file()
                || !seen_dests.insert(dest_key)
                || (!manifest.required.contains(&destination)
                    && manifest.plate.as_ref() != Some(&destination))
                || destination.symlink_metadata().is_ok()
            {
                return Err(format!("Cannot publish output: {}", destination.display()).into());
            }
            let file = StagedFile::open(&staged_path, false)
                .map_err(|e| format!("Cannot pin staged output: {e}"))?;
            files.push(PreparedOutput {
                source: staged_path,
                dest: destination,
                file,
            });
        }
        for expected in &manifest.required {
            if !files.iter().any(|item| &item.dest == expected) {
                return Err(format!("Renderer did not produce {}", expected.display()).into());
            }
        }
        if let Some(check) = validation {
            if check.returned_frame.is_some_and(|frame| {
                frame.width != check.expected_width
                    || frame.height != check.expected_height
                    || !frame.ms.is_finite()
                    || frame.ms < 0.
                    || frame.plate_composited != manifest.plate.is_some()
            }) {
                return Err(
                    "malformed_reply: dimensions, time or plate disagree with the request".into(),
                );
            }
            for PreparedOutput { source, dest, .. } in &files {
                let is_json = dest
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
                if is_json {
                    validate_sidecar_artifact(source, check)?;
                } else {
                    let is_plate = manifest.plate.as_ref() == Some(dest);
                    let is_depth = dest != target
                        && dest
                            .file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.to_ascii_lowercase().ends_with("_depth.png"));
                    let expected_dims = if is_plate {
                        None
                    } else {
                        Some((check.expected_width, check.expected_height))
                    };
                    let reported = check
                        .returned_frame
                        .filter(|_| dest == target)
                        .map(|frame| frame.png.as_str());
                    validate_png_artifact(source, expected_dims, is_depth, reported)?;
                }
            }
        }
        for PreparedOutput { source, file, .. } in &files {
            file.verify(source)
                .and_then(|_| file.file().sync_all())
                .map_err(|error| format!("Cannot flush {}: {error}", source.display()))?;
        }
        files.sort_by_key(|item| (&item.dest == target, item.dest.clone()));
        Ok(files)
    }

    /// Phase 2 (called while holding the project session lock): re-verify
    /// parent directory identity immediately prior to linking and publish
    /// companions before the primary target. Re-checks the render generation
    /// under `RenderState::lock_publish_gate()` before EVERY file link so
    /// cancellation cannot be acknowledged while subsequent files are still
    /// being published (D04).
    fn commit_prepared_with_cancel_guard(
        &self,
        files: Vec<PreparedOutput>,
        cancel_guard: Option<(&RenderState, u64)>,
        job: Option<&crate::render::OfflineJob>,
        frame: Option<u64>,
        still: Option<&crate::render::ReceiptContext>,
        link: impl Fn(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<Vec<String>, OutputFailure> {
        self.verify_parent_identity()?;
        let mut published = Vec::new();
        let total = files.len();
        for PreparedOutput { source, dest, file } in files {
            let _pub_gate = cancel_guard.map(|(rs, _)| rs.lock_publish_gate());
            if let Some((rs, expected_gen)) = cancel_guard {
                if rs.current_generation() != expected_gen
                    || job.is_some_and(|job| job.cancelled())
                    || still.is_some_and(|ctx| rs.still_cancelled(ctx))
                {
                    let message = if published.is_empty() {
                        "Render was cancelled before publication commit; zero files published"
                            .to_owned()
                    } else {
                        format!(
                            "Render was cancelled during publication after {} file(s); stopped before {}",
                            published.len(),
                            dest.display()
                        )
                    };
                    return Err(if published.is_empty() {
                        OutputFailure::Message(format!("cancelled: {message}"))
                    } else {
                        OutputFailure::Partial {
                            message: format!("cancelled: {message}"),
                            output_files: published,
                        }
                    });
                }
            }
            let verified = self
                .verify_parent_identity()
                .map_err(std::io::Error::other)
                .and_then(|_| file.verify(&source));
            if verified.is_err() {
                self.changed.borrow_mut().insert(source.clone());
            }
            if let Err(error) = verified.and_then(|_| link(&source, &dest)) {
                let message = format!("Cannot publish {}: {error}", dest.display());
                return Err(if published.is_empty() {
                    message.into()
                } else {
                    OutputFailure::Partial {
                        message,
                        output_files: published,
                    }
                });
            }
            published.push(dest.display().to_string());
            if published.len() == total {
                if let Some(job) = job {
                    job.finish_frame(frame);
                }
                if let (Some((rs, _)), Some(ctx)) = (cancel_guard, still) {
                    rs.finish_still(ctx);
                }
            }
            #[cfg(test)]
            if let Some((render, _)) = cancel_guard {
                if published.len() == 1 {
                    render.test_boundary("publication");
                }
            }
        }
        Ok(published)
    }

    #[cfg(test)]
    fn commit_prepared_with(
        &self,
        files: Vec<PreparedOutput>,
        link: impl Fn(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<Vec<String>, OutputFailure> {
        self.commit_prepared_with_cancel_guard(files, None, None, None, None, link)
    }

    #[cfg(test)]
    fn publish_validated(
        &self,
        manifest: &OutputManifest,
        validation: &StagedValidation<'_>,
    ) -> Result<Vec<String>, OutputFailure> {
        self.publish_validated_with(manifest, Some(validation), |src, dst| {
            std::fs::hard_link(src, dst)
        })
    }

    #[cfg(test)]
    fn publish_with(
        &self,
        manifest: &OutputManifest,
        link: impl Fn(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<Vec<String>, OutputFailure> {
        self.publish_validated_with(manifest, None, link)
    }

    #[cfg(test)]
    fn publish_validated_with(
        &self,
        manifest: &OutputManifest,
        validation: Option<&StagedValidation<'_>>,
        link: impl Fn(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<Vec<String>, OutputFailure> {
        let files = self.prepare_staged(manifest, validation)?;
        self.commit_prepared_with(files, link)
    }
}

/// Commit staged files ONLY while holding the authoritative project session
/// lock, revalidating session ID, project revision, sequence, engine binary
/// freshness, render generation (cancellation barrier), and destination parent
/// identity immediately before linking (B05 / D04).
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn publish_under_project_lock_with(
    state: &AppState,
    forge: &Forge3dState,
    engine: &crate::forge3d::EngineStatus,
    staging: &StillOutput,
    manifest: &OutputManifest,
    validation: &StagedValidation<'_>,
    ctx: &crate::render::ReceiptContext,
    required_capabilities: &[String],
    mesh_report: Option<crate::render::MeshReport>,
    expected_sequence: Option<u64>,
    link: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<Vec<String>, OutputFailure> {
    publish_under_project_lock_guarded(
        state,
        forge,
        engine,
        staging,
        manifest,
        validation,
        ctx,
        required_capabilities,
        mesh_report,
        expected_sequence,
        None,
        link,
    )
}

#[allow(clippy::too_many_arguments)]
fn publish_under_project_lock_guarded(
    state: &AppState,
    forge: &Forge3dState,
    engine: &crate::forge3d::EngineStatus,
    staging: &StillOutput,
    manifest: &OutputManifest,
    validation: &StagedValidation<'_>,
    ctx: &crate::render::ReceiptContext,
    required_capabilities: &[String],
    mesh_report: Option<crate::render::MeshReport>,
    expected_sequence: Option<u64>,
    expected_render_generation: Option<(&RenderState, u64)>,
    link: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<Vec<String>, OutputFailure> {
    let map_failure = |err: OutputFailure, mesh_rep: Option<crate::render::MeshReport>| match err {
        OutputFailure::Partial {
            message,
            output_files,
        } => {
            let code = if message.starts_with("cancelled:") {
                "cancelled"
            } else if message.contains("exists") || message.contains("AlreadyExists") {
                "destination_collision"
            } else {
                "publication_io_error"
            };
            structured_output_failure(
                ctx,
                engine,
                required_capabilities.to_vec(),
                "partial",
                code,
                message,
                output_files,
                Vec::new(),
                None,
                mesh_rep,
            )
        }
        OutputFailure::Message(message) => {
            let (status, code) = if message.starts_with("cancelled:") {
                ("cancelled", "cancelled")
            } else if message.contains("stale_session_or_engine") {
                ("stale", "stale_session_or_engine")
            } else if message.contains("malformed")
                || message.contains("Malformed")
                || message.contains("mismatch")
                || message.contains("Corrupt")
                || message.contains("Truncated")
                || message.contains("Unsupported PNG")
            {
                ("malformed", "malformed_reply")
            } else if message.contains("already exists") || message.contains("AlreadyExists") {
                ("failed", "destination_collision")
            } else {
                ("failed", "publication_io_error")
            };
            structured_output_failure(
                ctx,
                engine,
                required_capabilities.to_vec(),
                status,
                code,
                message,
                Vec::new(),
                Vec::new(),
                None,
                mesh_rep,
            )
        }
        other => other,
    };

    // 1. Validate PNGs/sidecar and fsync staged files before acquiring the lock.
    let job = if let Some((render, _)) = expected_render_generation {
        render.find_job(ctx.session_id, &ctx.job_id)?
    } else {
        None
    };
    let prepared = match staging.prepare_staged(manifest, Some(validation)) {
        Ok(files) => files,
        Err(err) => return Err(map_failure(err, mesh_report)),
    };

    // 2. Acquire the authoritative project lock and hold it through ALL
    //    revalidation checks AND every hard-link commit so no concurrent
    //    replacement or edit can interleave between check and publication.
    let session = lock_project(state, Some(ctx.session_id)).map_err(|msg| {
        structured_output_failure(
            ctx,
            engine,
            required_capabilities.to_vec(),
            "stale",
            "stale_session_or_engine",
            msg,
            Vec::new(),
            Vec::new(),
            None,
            mesh_report.clone(),
        )
    })?;
    let rev_matches = session
        .state()
        .is_some_and(|snap| snap.revision == ctx.revision);
    let seq_matches = expected_sequence.is_none_or(|seq| session.matches_project_snapshot(seq));
    if !rev_matches || !seq_matches {
        return Err(structured_output_failure(
            ctx,
            engine,
            required_capabilities.to_vec(),
            "stale",
            "stale_session_or_engine",
            format!("{SESSION_MISMATCH}: project changed before publication commit"),
            Vec::new(),
            Vec::new(),
            None,
            mesh_report,
        ));
    }
    if !Forge3dState::is_status_fresh(engine) {
        forge.invalidate();
        return Err(structured_output_failure(
            ctx,
            engine,
            required_capabilities.to_vec(),
            "stale",
            "stale_session_or_engine",
            "Engine binaries changed on disk before publication commit".to_owned(),
            Vec::new(),
            Vec::new(),
            None,
            mesh_report,
        ));
    }
    if let Some((render_state, expected_gen)) = expected_render_generation {
        if render_state.current_generation() != expected_gen
            || render_state.still_cancelled(ctx)
            || job.as_ref().is_some_and(|job| job.cancelled())
        {
            return Err(structured_output_failure(
                ctx,
                engine,
                required_capabilities.to_vec(),
                "cancelled",
                "cancelled",
                "Render was cancelled before publication commit; zero files published".to_owned(),
                Vec::new(),
                Vec::new(),
                None,
                mesh_report,
            ));
        }
    }

    // 3. Link every validated staged file while holding `session`, re-checking
    //    `expected_render_generation` under `publish_gate` before EVERY file link
    //    so zero writes occur after `RenderState::stop()` returns (D04).
    let published = match staging.commit_prepared_with_cancel_guard(
        prepared,
        expected_render_generation,
        job.as_deref(),
        ctx.frame_index,
        Some(ctx),
        link,
    ) {
        Ok(files) => files,
        Err(err) => return Err(map_failure(err, mesh_report)),
    };
    drop(session);
    Ok(published)
}
impl Drop for StillOutput {
    fn drop(&mut self) {
        if self.verify_parent_identity().is_err() {
            return;
        }
        for path in &self.owned {
            if !self.changed.get_mut().contains(path)
                && path.symlink_metadata().is_ok_and(|m| m.is_file())
                && !crate::render::is_reparse_or_symlink(path)
            {
                let _ = std::fs::remove_file(path);
            }
        }
        drop(self.root_guard.take());
        let _ = std::fs::remove_dir(&self.root);
    }
}

/// Shared native export admission guard exercised by both `render_still` /
/// `render_animation_frame` and end-to-end native negative tests (B02).
#[allow(clippy::too_many_arguments)]
fn admit_export_for_session(
    forge: &Forge3dState,
    render: &RenderState,
    request: &RenderRequest,
    kind: &str,
    quality_arg: Option<&str>,
    expected_engine_fingerprint: Option<&str>,
    ctx: &crate::render::ReceiptContext,
) -> Result<(crate::forge3d::EngineStatus, &'static str, Vec<String>), OutputFailure> {
    let quality = match validate_render_quality(kind, quality_arg) {
        Ok(q) => q,
        Err(msg) => {
            let engine = forge.probe(false);
            let req_caps = request.required_capabilities(kind, "final");
            return Err(structured_output_failure(
                ctx,
                &engine,
                req_caps,
                "malformed",
                "malformed_reply",
                msg,
                Vec::new(),
                Vec::new(),
                Some("File exports require quality='final'.".to_owned()),
                None,
            ));
        }
    };
    let engine = match forge.verify_engine_for_admission(expected_engine_fingerprint) {
        Ok(engine) => engine,
        Err(boxed) => {
            let (engine, _) = *boxed;
            render.invalidate_for_engine(engine.fingerprint().filter(|_| engine.available));
            let admission = crate::render::admit_render_request(
                &engine,
                request,
                kind,
                quality,
                expected_engine_fingerprint,
                ctx,
            );
            let err = admission.error.unwrap();
            return Err(OutputFailure::Structured(Box::new(
                StructuredOutputFailure {
                    code: err.code,
                    status: admission.status,
                    message: err.message,
                    output_files: Vec::new(),
                    missing_capabilities: admission.missing_capabilities,
                    remediation: err.remediation,
                    mesh_report: None,
                    receipt: admission.receipt,
                },
            )));
        }
    };
    render.invalidate_for_engine(engine.fingerprint().filter(|_| engine.available));
    let admission = crate::render::admit_render_request(
        &engine,
        request,
        kind,
        quality,
        expected_engine_fingerprint,
        ctx,
    );
    if !admission.admitted {
        let err = admission.error.unwrap();
        return Err(OutputFailure::Structured(Box::new(
            StructuredOutputFailure {
                code: err.code,
                status: admission.status,
                message: err.message,
                output_files: Vec::new(),
                missing_capabilities: admission.missing_capabilities,
                remediation: err.remediation,
                mesh_report: None,
                receipt: admission.receipt,
            },
        )));
    }
    Ok((engine, quality, admission.required_capabilities))
}

#[allow(clippy::too_many_arguments)]
fn structured_output_failure(
    ctx: &crate::render::ReceiptContext,
    engine: &crate::forge3d::EngineStatus,
    required_capabilities: Vec<String>,
    status: &str,
    code: &str,
    message: String,
    published_files: Vec<String>,
    missing_capabilities: Vec<String>,
    remediation: Option<String>,
    mesh_report: Option<crate::render::MeshReport>,
) -> OutputFailure {
    let err_info = crate::render::RenderErrorInfo {
        code: code.to_owned(),
        message: message.clone(),
        retryable: matches!(status, "stale" | "cancelled")
            || matches!(code, "renderer_crashed" | "renderer_busy"),
        missing_capabilities: (!missing_capabilities.is_empty())
            .then_some(missing_capabilities.clone()),
        remediation: remediation.clone(),
    };
    let receipt = crate::render::build_job_receipt(
        ctx,
        engine,
        required_capabilities,
        published_files.clone(),
        status,
        mesh_report.clone(),
        Some(err_info),
    );
    OutputFailure::Structured(Box::new(StructuredOutputFailure {
        code: code.to_owned(),
        status: status.to_owned(),
        message,
        output_files: published_files,
        missing_capabilities,
        remediation,
        mesh_report,
        receipt: Some(receipt),
    }))
}

// Synchronize local writes with stop's acknowledgement, including staging
// before the renderer has a generation and the shell's metadata write.
fn export_write_guard<'a>(
    render: &'a RenderState,
    epoch: u64,
    ctx: &crate::render::ReceiptContext,
    engine: &crate::forge3d::EngineStatus,
    capabilities: &[String],
) -> Result<std::sync::MutexGuard<'a, ()>, OutputFailure> {
    let job = render.find_job(ctx.session_id, &ctx.job_id)?;
    let gate = render.lock_publish_gate();
    if render.cancel_epoch() != epoch
        || render.still_cancelled(ctx)
        || job.is_some_and(|j| j.cancelled())
    {
        return Err(structured_output_failure(
            ctx,
            engine,
            capabilities.to_vec(),
            "cancelled",
            "cancelled",
            "Render stopped before export write".into(),
            vec![],
            vec![],
            None,
            None,
        ));
    }
    Ok(gate)
}

/// Render a final still at the project's configured resolution and write it to
/// `path` (the shell picks the path with a save dialog).
// Each field is part of the Tauri wire contract, including the stale-project guard.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn render_still(
    render: State<'_, RenderState>,
    forge: State<'_, Forge3dState>,
    state: State<'_, AppState>,
    path: Option<String>,
    view: Option<RenderView>,
    session_id: u64,
    exclusive: Option<bool>,
    expected_sequence: Option<u64>,
    expected_engine_fingerprint: Option<String>,
    job_id: Option<String>,
    request_id: Option<String>,
) -> Result<RenderFrame, OutputFailure> {
    render_still_inner(
        &render,
        &forge,
        &state,
        path,
        view,
        session_id,
        exclusive,
        expected_sequence,
        expected_engine_fingerprint,
        job_id,
        request_id,
    )
}

#[allow(clippy::too_many_arguments)]
fn render_still_inner(
    render: &RenderState,
    forge: &Forge3dState,
    state: &AppState,
    path: Option<String>,
    view: Option<RenderView>,
    session_id: u64,
    exclusive: Option<bool>,
    expected_sequence: Option<u64>,
    expected_engine_fingerprint: Option<String>,
    job_id: Option<String>,
    request_id: Option<String>,
) -> Result<RenderFrame, OutputFailure> {
    let cancellation = render.cancel_epoch();
    let job_id = job_id.unwrap_or_else(|| studio_core::ids::new_id().to_string());
    let _admitting = render.admission()?;
    if exclusive == Some(false) {
        return Err("Choose a new destination for the render".into());
    }
    if let Some(ref output) = path {
        validate_destination(Path::new(output), "png")?;
    }
    let (handoff, settings, project_name, project_path, meshes, revision, sequence) = {
        let session = lock_project(state, Some(session_id))?;
        if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
            return Err(
                format!("{SESSION_MISMATCH}: project changed after render was queued").into(),
            );
        }
        let snapshot = session
            .state()
            .ok_or_else(|| "no project is open".to_owned())?;
        let meshes = scene_meshes(&snapshot.project);
        (
            studio_core::workspace::handoff(
                &snapshot.project,
                snapshot.revision,
                Workspace::Forge3d,
            ),
            snapshot.project.render,
            snapshot.project.name.clone(),
            snapshot.path.clone(),
            meshes,
            snapshot.revision,
            snapshot.project_sequence,
        )
    };

    let request = build_request(
        &handoff,
        &settings,
        settings.width,
        settings.height,
        view.as_ref(),
        meshes,
    )?;

    let request_id = request_id.unwrap_or_else(|| studio_core::ids::new_id().to_string());

    // B02: Native admission guard runs BEFORE creating directories, staging
    // folders, PNGs, or sidecars.
    let pre_ctx = crate::render::ReceiptContext {
        job_id: job_id.clone(),
        request_id: request_id.clone(),
        session_id,
        revision,
        sequence,
        kind: "still".to_owned(),
        sequence_id: None,
        frame_index: None,
        expected_files: Vec::new(),
    };
    #[cfg(test)]
    render.test_boundary("admission");
    let bound = render.bind_job(&pre_ctx, expected_engine_fingerprint.as_deref())?;
    let direct = if bound.is_none() {
        Some(render.begin_still(session_id, &job_id)?)
    } else {
        None
    };
    let (engine, _quality, required_capabilities) = admit_export_for_session(
        forge,
        render,
        &request,
        "still",
        Some("final"),
        expected_engine_fingerprint.as_deref(),
        &pre_ctx,
    )?;
    let staging_gate = export_write_guard(
        render,
        cancellation,
        &pre_ctx,
        &engine,
        &required_capabilities,
    )?;

    // Default output lives with the project, under renders/, and carries a
    // sidecar describing exactly what produced it.
    let default_folder = path.is_none();
    let target = match path {
        Some(path) => std::path::PathBuf::from(path),
        None => {
            let base = project_path
                .as_deref()
                .map(std::path::Path::new)
                .and_then(|path| path.parent())
                .map(|dir| dir.join("renders"))
                .unwrap_or_else(|| std::env::temp_dir().join("forge3d-studio/renders"));
            let stamp = studio_core::now_unix_ms();
            let safe: String = project_name
                .chars()
                .map(|ch| {
                    if ch.is_alphanumeric() || ch == '-' || ch == '_' {
                        ch
                    } else {
                        '-'
                    }
                })
                .collect();
            base.join(format!("{safe}-{stamp}.png"))
        }
    };
    let _folder = DirectoryGuard::acquire(
        target.parent().ok_or("Missing output folder")?,
        default_folder,
    )
    .map_err(|error| error.to_string())?;

    let manifest = OutputManifest::for_render(&target, &request, true, true)?;
    let ctx = crate::render::ReceiptContext {
        job_id: job_id.clone(),
        request_id: request_id.clone(),
        session_id,
        revision,
        sequence,
        kind: "still".to_owned(),
        sequence_id: None,
        frame_index: None,
        expected_files: manifest.expected_file_strings(),
    };
    let staging = StillOutput::for_manifest(&manifest)?;
    drop(staging_gate);
    let output = staging
        .root
        .join(target.file_name().ok_or("Missing file name")?);
    let mut payload = request.to_payload("final", Some(&output.to_string_lossy()));
    let mut frame = match render.render_admitted_job(
        cancellation,
        &engine,
        &request.dem,
        &mut payload,
        crate::render::still_timeout(engine.software),
        bound.as_ref().map(|lease| &lease.job),
        direct.as_ref(),
    ) {
        Ok(frame) => frame,
        Err(err) => {
            let code = match err.error_code.as_deref() {
                Some(explicit) => explicit,
                None if err.message.contains("mesh_missing_or_failed") => "mesh_missing_or_failed",
                None if err.message.contains("malformed_reply") => "malformed_reply",
                None if err.message.contains("stopped") => "cancelled",
                None => "renderer_failed",
            };
            let status = if code == "cancelled" {
                "cancelled"
            } else if code == "malformed_reply" {
                "malformed"
            } else {
                "failed"
            };
            return Err(structured_output_failure(
                &ctx,
                &engine,
                required_capabilities,
                status,
                code,
                err.message,
                Vec::new(),
                Vec::new(),
                None,
                err.mesh_report.map(|b| *b),
            ));
        }
    };

    // B03: Strict final-boundary mesh disposition verification before publication.
    if let Err(message) = manifest.verify_produced(&staging.root, &frame.produced_files) {
        return Err(structured_output_failure(
            &ctx,
            &engine,
            required_capabilities,
            "malformed",
            "malformed_reply",
            message,
            Vec::new(),
            Vec::new(),
            None,
            frame.mesh_report,
        ));
    }

    if let Err((code, msg)) = crate::render::validate_mesh_report_for_request(
        &request.meshes,
        frame.mesh_report.as_ref(),
        true,
    ) {
        let status = if code == "malformed_reply" {
            "malformed"
        } else {
            "failed"
        };
        return Err(structured_output_failure(
            &ctx,
            &engine,
            required_capabilities,
            status,
            code,
            msg,
            Vec::new(),
            Vec::new(),
            None,
            frame.mesh_report,
        ));
    }
    if request.has_plate() && (!frame.plate_composited || frame.plate_skipped_for.is_some()) {
        return Err(structured_output_failure(
            &ctx,
            &engine,
            required_capabilities,
            "failed",
            "plate_depth_unavailable",
            format!(
                "Requested map plate was not composited ({})",
                frame
                    .plate_skipped_for
                    .as_deref()
                    .unwrap_or("depth AOV missing")
            ),
            Vec::new(),
            Vec::new(),
            None,
            frame.mesh_report,
        ));
    }

    frame.path = Some(target.display().to_string());

    let sidecar = output.with_extension("json");
    let mut description = still_sidecar(&request, payload, &handoff, frame.ms);
    if let Some(map) = description.as_object_mut() {
        map.insert(
            "contractVersion".into(),
            serde_json::json!(studio_core::renderer_contract::CONTRACT_VERSION),
        );
        map.insert("jobId".into(), serde_json::json!(ctx.job_id));
        map.insert("requestId".into(), serde_json::json!(ctx.request_id));
        map.insert("sessionId".into(), serde_json::json!(ctx.session_id));
        map.insert("sequence".into(), serde_json::json!(ctx.sequence));
        map.insert(
            "engineIdentity".into(),
            engine.contract_engine_identity_json(),
        );
        map.insert(
            "requiredCapabilities".into(),
            serde_json::json!(required_capabilities),
        );
        map.insert(
            "expectedFiles".into(),
            serde_json::json!(ctx.expected_files),
        );
        if let Some(ref mr) = frame.mesh_report {
            map.insert("meshReport".into(), serde_json::json!(mr));
        }
    }
    let bytes = serde_json::to_vec_pretty(&description)
        .map_err(|error| format!("Could not encode render metadata: {error}"))?;
    let metadata_gate =
        export_write_guard(render, cancellation, &ctx, &engine, &required_capabilities)?;
    std::fs::File::create_new(&sidecar)
        .and_then(|mut file| std::io::Write::write_all(&mut file, &bytes))
        .map_err(|error| {
            structured_output_failure(
                &ctx,
                &engine,
                required_capabilities.clone(),
                "failed",
                "publication_io_error",
                format!("Could not write render metadata: {error}"),
                Vec::new(),
                Vec::new(),
                None,
                frame.mesh_report.clone(),
            )
        })?;
    drop(metadata_gate);

    let validation = StagedValidation {
        expected_width: request.width,
        expected_height: request.height,
        returned_frame: Some(&frame),
        expected_job_id: &ctx.job_id,
        expected_request_id: &ctx.request_id,
        expected_session_id: ctx.session_id,
        expected_revision: ctx.revision,
        expected_sequence: ctx.sequence,
    };
    let published = publish_under_project_lock_guarded(
        state,
        forge,
        &engine,
        &staging,
        &manifest,
        &validation,
        &ctx,
        &required_capabilities,
        frame.mesh_report.clone(),
        expected_sequence,
        Some((render, frame.render_generation)),
        |src, dst| std::fs::hard_link(src, dst),
    )?;

    let receipt = crate::render::build_job_receipt(
        &ctx,
        &engine,
        required_capabilities,
        published.clone(),
        "ok",
        frame.mesh_report.clone(),
        None,
    );
    frame.output_files = published;
    frame.receipt = Some(receipt);
    Ok(frame)
}

#[tauri::command]
pub fn render_status(render: State<'_, RenderState>) -> RenderStatus {
    render.status()
}

/// One frame of an offline sequence export: what the frontend's per-frame
/// loop calls. The shell evaluates the timeline on a **clone** at `frame`,
/// hands the evaluated camera to Forge3D, renders, and writes `output`.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn render_animation_frame(
    render: State<'_, RenderState>,
    forge: State<'_, Forge3dState>,
    state: State<'_, AppState>,
    frame: f32,
    width: u32,
    height: u32,
    quality: Option<String>,
    output: String,
    session_id: u64,
    expected_sequence: Option<u64>,
    expected_engine_fingerprint: Option<String>,
    job_id: Option<String>,
    request_id: Option<String>,
    sequence_id: Option<String>,
    total_frames: Option<u32>,
) -> Result<WrittenFrame, OutputFailure> {
    render_animation_frame_inner(
        &render,
        &forge,
        &state,
        frame,
        width,
        height,
        quality,
        output,
        session_id,
        expected_sequence,
        expected_engine_fingerprint,
        job_id,
        request_id,
        sequence_id,
        total_frames,
    )
}

#[allow(clippy::too_many_arguments)]
fn render_animation_frame_inner(
    render: &RenderState,
    forge: &Forge3dState,
    state: &AppState,
    frame: f32,
    width: u32,
    height: u32,
    quality: Option<String>,
    output: String,
    session_id: u64,
    expected_sequence: Option<u64>,
    expected_engine_fingerprint: Option<String>,
    job_id: Option<String>,
    request_id: Option<String>,
    sequence_id: Option<String>,
    total_frames: Option<u32>,
) -> Result<WrittenFrame, OutputFailure> {
    let cancellation = render.cancel_epoch();
    let _admitting = render.admission()?;
    let (mut project, revision, sequence) = {
        let session = lock_project(state, Some(session_id))?;
        if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
            return Err(
                format!("{SESSION_MISMATCH}: project changed after sequence was queued").into(),
            );
        }
        let snapshot = session
            .state()
            .ok_or_else(|| "no project is open".to_owned())?;
        (
            snapshot.project,
            snapshot.revision,
            snapshot.project_sequence,
        )
    };
    let frame = studio_core::timeline::evaluate(&mut project, frame);
    let frame_index = frame.max(0.0).round() as u64;

    let handoff = studio_core::workspace::handoff(&project, revision, Workspace::Forge3d);
    let view = studio_core::workspace::camera_render_view(&project);
    let request = build_request(
        &handoff,
        &project.render,
        width.clamp(64, 4096),
        height.clamp(64, 4096),
        view.as_ref(),
        scene_meshes(&project),
    )?;

    let job_id = job_id.unwrap_or_else(|| studio_core::ids::new_id().to_string());
    let request_id = request_id.unwrap_or_else(|| studio_core::ids::new_id().to_string());
    let sequence_id = sequence_id.unwrap_or_else(|| job_id.clone());

    let pre_ctx = crate::render::ReceiptContext {
        job_id: job_id.clone(),
        request_id: request_id.clone(),
        session_id,
        revision,
        sequence,
        kind: "keyed-frame".to_owned(),
        sequence_id: Some(sequence_id.clone()),
        frame_index: Some(frame_index),
        expected_files: Vec::new(),
    };
    #[cfg(test)]
    render.test_boundary("admission");
    let bound = render.bind_job(&pre_ctx, expected_engine_fingerprint.as_deref())?;
    if bound.is_some() && total_frames != Some(project.timeline.length + 1) {
        return Err("stale_session_or_engine: sequence length changed".into());
    }
    let (engine, quality, required_capabilities) = admit_export_for_session(
        forge,
        render,
        &request,
        "keyed-frame",
        quality.as_deref(),
        expected_engine_fingerprint.as_deref(),
        &pre_ctx,
    )?;
    let staging_gate = export_write_guard(
        render,
        cancellation,
        &pre_ctx,
        &engine,
        &required_capabilities,
    )?;

    let target = std::path::PathBuf::from(&output);
    validate_local_path(&target)?;
    let _folder = DirectoryGuard::acquire(target.parent().ok_or("Missing output folder")?, true)
        .map_err(|error| error.to_string())?;

    validate_destination(&target, "png")?;
    let manifest = OutputManifest::for_render(&target, &request, false, true)?;
    let ctx = crate::render::ReceiptContext {
        job_id: job_id.clone(),
        request_id: request_id.clone(),
        session_id,
        revision,
        sequence,
        kind: "keyed-frame".to_owned(),
        sequence_id: Some(sequence_id),
        frame_index: Some(frame_index),
        expected_files: manifest.expected_file_strings(),
    };
    if expected_sequence.is_some() && frame == 0.0 {
        let parent = target.parent().ok_or("Missing output folder")?;
        let names = std::fs::read_dir(parent)
            .map_err(|e| e.to_string())?
            .map(|entry| entry.map(|item| item.file_name().to_string_lossy().to_ascii_lowercase()))
            .collect::<Result<std::collections::HashSet<_>, _>>()
            .map_err(|e| e.to_string())?;
        for name in names {
            let Some(rest) = name.strip_prefix("frame_") else {
                continue;
            };
            let digits = rest.trim_end_matches(|ch: char| !ch.is_ascii_digit());
            let Ok(index) = digits.parse::<u64>() else {
                continue;
            };
            if index > project.timeline.length as u64 || digits != format!("{index:04}") {
                continue;
            }
            let suffix = &rest[digits.len()..];
            if manifest
                .required
                .iter()
                .chain(manifest.plate.iter())
                .any(|path| {
                    path.file_name()
                        .and_then(|s| s.to_str())
                        .and_then(|s| s.strip_prefix("frame_0000"))
                        == Some(suffix)
                })
            {
                return Err(structured_output_failure(
                    &ctx,
                    &engine,
                    required_capabilities,
                    "failed",
                    "destination_collision",
                    format!(
                        "Sequence output already exists: {}",
                        parent.join(name).display()
                    ),
                    Vec::new(),
                    Vec::new(),
                    None,
                    None,
                ));
            }
        }
    }
    let staged = StillOutput::for_manifest(&manifest)?;
    drop(staging_gate);
    let output_path = staged
        .root
        .join(target.file_name().ok_or("Missing file name")?);
    let written = match render.render_admitted(
        cancellation,
        &engine,
        &request.dem,
        &mut request.to_payload(quality, Some(&output_path.to_string_lossy())),
        crate::render::still_timeout(engine.software),
        bound.as_ref().map(|lease| &lease.job),
    ) {
        Ok(frame) => frame,
        Err(err) => {
            let code = match err.error_code.as_deref() {
                Some(explicit) => explicit,
                None if err.message.contains("mesh_missing_or_failed") => "mesh_missing_or_failed",
                None if err.message.contains("malformed_reply") => "malformed_reply",
                None if err.message.contains("stopped") => "cancelled",
                None => "renderer_failed",
            };
            let status = if code == "cancelled" {
                "cancelled"
            } else if code == "malformed_reply" {
                "malformed"
            } else {
                "failed"
            };
            return Err(structured_output_failure(
                &ctx,
                &engine,
                required_capabilities,
                status,
                code,
                err.message,
                Vec::new(),
                Vec::new(),
                None,
                err.mesh_report.map(|b| *b),
            ));
        }
    };

    if let Err(message) = manifest.verify_produced(&staged.root, &written.produced_files) {
        return Err(structured_output_failure(
            &ctx,
            &engine,
            required_capabilities,
            "malformed",
            "malformed_reply",
            message,
            Vec::new(),
            Vec::new(),
            None,
            written.mesh_report,
        ));
    }

    if let Err((code, msg)) = crate::render::validate_mesh_report_for_request(
        &request.meshes,
        written.mesh_report.as_ref(),
        true,
    ) {
        let status = if code == "malformed_reply" {
            "malformed"
        } else {
            "failed"
        };
        return Err(structured_output_failure(
            &ctx,
            &engine,
            required_capabilities,
            status,
            code,
            msg,
            Vec::new(),
            Vec::new(),
            None,
            written.mesh_report,
        ));
    }

    if request.has_plate() && (!written.plate_composited || written.plate_skipped_for.is_some()) {
        return Err(structured_output_failure(
            &ctx,
            &engine,
            required_capabilities,
            "failed",
            "plate_depth_unavailable",
            format!(
                "Requested map plate was not composited ({})",
                written
                    .plate_skipped_for
                    .as_deref()
                    .unwrap_or("depth AOV missing")
            ),
            Vec::new(),
            Vec::new(),
            None,
            written.mesh_report,
        ));
    }

    let validation = StagedValidation {
        expected_width: request.width,
        expected_height: request.height,
        returned_frame: Some(&written),
        expected_job_id: &ctx.job_id,
        expected_request_id: &ctx.request_id,
        expected_session_id: ctx.session_id,
        expected_revision: ctx.revision,
        expected_sequence: ctx.sequence,
    };
    let output_files = publish_under_project_lock_guarded(
        state,
        forge,
        &engine,
        &staged,
        &manifest,
        &validation,
        &ctx,
        &required_capabilities,
        written.mesh_report.clone(),
        expected_sequence,
        Some((render, written.render_generation)),
        |src, dst| std::fs::hard_link(src, dst),
    )?;
    let receipt = crate::render::build_job_receipt(
        &ctx,
        &engine,
        required_capabilities,
        output_files.clone(),
        "ok",
        written.mesh_report.clone(),
        None,
    );

    Ok(WrittenFrame {
        path: target.display().to_string(),
        ms: written.ms,
        evaluated_frame: frame,
        output_files,
        mesh_report: written.mesh_report,
        receipt: Some(receipt),
    })
}

/// One rendered frame of a sequence: where it landed and how long it took.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenFrame {
    pub path: String,
    pub ms: f64,
    /// The clamped timeline frame actually rendered (differs from the
    /// request only when the request was out of range).
    pub evaluated_frame: f32,
    pub output_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mesh_report: Option<crate::render::MeshReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<crate::render::JobReceipt>,
}

#[tauri::command(async)]
pub fn cancel_still(render: State<'_, RenderState>, session_id: u64, job_id: String) -> bool {
    render.cancel_still(session_id, &job_id)
}

#[tauri::command(async)]
pub fn render_policy(
    render: State<'_, RenderState>,
    low_ram: bool,
    reserved: bool,
) -> Result<u64, String> {
    render.configure(low_ram, reserved)
}

#[tauri::command(async)]
pub fn render_hibernate(
    render: State<'_, RenderState>,
    state: State<'_, AppState>,
    epoch: u64,
    manual: bool,
) -> Result<bool, String> {
    render_hibernate_inner(&render, &state, epoch, manual)
}

#[allow(clippy::too_many_arguments)]
fn render_hibernate_inner(
    render: &RenderState,
    state: &AppState,
    epoch: u64,
    manual: bool,
) -> Result<bool, String> {
    let session = lock(state)?;
    if session
        .state()
        .is_some_and(|s| s.project.viewport.mode == studio_core::ViewportMode::Rendered)
    {
        return Ok(false);
    }
    render.hibernate(epoch, manual)
}

#[tauri::command(async)]
pub fn render_stop(render: State<'_, RenderState>) -> RenderStatus {
    render.stop();
    render.status()
}

#[cfg(test)]
mod release_matrix;

#[cfg(test)]
mod tests {
    use super::*;
    use studio_core::project::{Project, Workspace};

    #[test]
    fn publication_refuses_a_replaced_parent_and_does_not_clean_a_foreign_directory() {
        let root =
            std::env::temp_dir().join(format!("studio-parent-{}", studio_core::ids::new_id()));
        let parent = root.join("active");
        let parked = root.join("parked");
        std::fs::create_dir_all(&parent).unwrap();
        let target = parent.join("test.png");
        let stage = StillOutput::create(&target).unwrap();
        let source = stage.root.join("test.png");
        std::fs::write(&source, b"owned").unwrap();
        let foreign = stage.root.join("external.dat");
        let moved = std::fs::rename(&parent, &parked).is_ok();
        if moved {
            std::fs::create_dir_all(&stage.root).unwrap();
            std::fs::write(&source, b"wrong source").unwrap();
        }
        std::fs::write(&foreign, b"not ours").unwrap();
        let file = StagedFile::open(&source, false).unwrap();
        let prepared = vec![PreparedOutput {
            source,
            dest: target.clone(),
            file,
        }];
        let outcome = stage.commit_prepared_with(prepared, |a, b| std::fs::hard_link(a, b));
        drop(stage);
        let unexpected = moved && (outcome.is_ok() || target.exists());
        let survived = std::fs::read(&foreign).ok();
        std::fs::remove_dir_all(&root).unwrap();
        assert!(!unexpected, "replacement folder accepted");
        assert_eq!(
            survived.as_deref(),
            Some(b"not ours".as_slice()),
            "foreign file removed"
        );
    }

    #[test]
    fn still_publication_protects_existing_companions() {
        let root = std::env::temp_dir().join(format!("studio-test-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).unwrap();
        let target = root.join("map.png");
        let sidecar = root.join("map.json");
        let manifest = OutputManifest {
            required: vec![target.clone(), sidecar.clone()],
            plate: None,
        };
        let staged = StillOutput::create(&target).unwrap();
        std::fs::write(staged.root.join("map.png"), b"image").unwrap();
        std::fs::write(staged.root.join("map.json"), b"metadata").unwrap();
        std::fs::write(&sidecar, b"original").unwrap();
        assert!(staged.publish(&manifest).is_err());
        assert!(!target.exists());
        assert_eq!(std::fs::read(&sidecar).unwrap(), b"original");
        std::fs::remove_file(&sidecar).unwrap();
        staged.publish(&manifest).unwrap();
        drop(staged);
        assert_eq!(std::fs::read(&target).unwrap(), b"image");
        assert_eq!(std::fs::read(&sidecar).unwrap(), b"metadata");
        std::fs::remove_file(&target).unwrap();
        std::fs::remove_file(&sidecar).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn export_manifest_rejects_missing_unexpected_and_racing_files() {
        let root = std::env::temp_dir().join(format!("studio-test-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).unwrap();
        let target = root.join("scene.png");
        let depth = root.join("scene_depth.png");
        let manifest = OutputManifest {
            required: vec![target.clone(), depth.clone()],
            plate: None,
        };
        let stage = StillOutput::create(&target).unwrap();
        std::fs::write(stage.root.join("scene.png"), b"new").unwrap();
        assert!(matches!(stage.publish(&manifest),
            Err(OutputFailure::Message(message)) if message.contains("did not produce")));
        std::fs::write(stage.root.join("scene_depth.png"), b"depth").unwrap();
        let extra = stage.root.join("other.png");
        std::fs::write(&extra, b"unrelated").unwrap();
        assert!(stage.publish(&manifest).is_err());
        assert!(!target.exists() && !depth.exists());
        std::fs::remove_file(extra).unwrap();
        manifest.preflight().unwrap();
        let error = stage
            .publish_with(&manifest, |src, dst| {
                if dst == target {
                    std::fs::write(dst, b"concurrent writer")?;
                }
                std::fs::hard_link(src, dst)
            })
            .unwrap_err();
        let OutputFailure::Partial {
            message,
            output_files,
        } = error
        else {
            panic!("expected a partial publication receipt");
        };
        assert!(message.contains("scene.png"));
        assert_eq!(output_files, vec![depth.display().to_string()]);
        assert_eq!(std::fs::read(&target).unwrap(), b"concurrent writer");
        assert_eq!(std::fs::read(&depth).unwrap(), b"depth");
        assert!(manifest.preflight().is_err());
        drop(stage);
        std::fs::remove_file(target).unwrap();
        std::fs::remove_file(depth).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    fn terrain_import_fixture() -> (AppState, SessionState, String, String) {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let state = AppState::new(PathBuf::new());
        let original = lock(&state)
            .unwrap()
            .open_project(&root.join("samples/bryce-terrain.studio3d"))
            .unwrap();
        let path = |name| {
            root.join("assets/tif")
                .join(name)
                .to_string_lossy()
                .into_owned()
        };
        (
            state,
            original,
            path("Bryce_Canyon_1024.tif"),
            path("Bryce_Canyon.tif"),
        )
    }

    #[test]
    fn replaced_project_errors_carry_a_stable_session_mismatch_marker() {
        let (state, first, _, _) = terrain_import_fixture();
        let second = lock(&state)
            .unwrap()
            .open_project(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join("../samples/bryce-terrain.studio3d"),
            )
            .unwrap();
        assert_ne!(first.session_id, second.session_id);
        let error = lock_project(&state, Some(first.session_id))
            .err()
            .expect("stale session must be rejected");
        assert!(error.starts_with(SESSION_MISMATCH), "{error}");
    }

    #[test]
    fn asset_edits_reject_unsafe_missing_malformed_and_changed_inputs_without_mutation() {
        let root =
            std::env::temp_dir().join(format!("studio-inputs-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).unwrap();
        let mut rejected = vec![];
        for variant in [
            "missing",
            "traversal",
            "mismatched",
            "wrong_kind",
            "malformed",
            "device",
            "network",
        ] {
            let (app, before, valid, _) = terrain_import_fixture();
            let id = before
                .project
                .terrain_object()
                .unwrap()
                .terrain()
                .unwrap()
                .asset;
            let alias = root.join("alias.tif");
            let wrong = root.join("other.hdr");
            std::fs::write(&alias, b"bad").unwrap();
            std::fs::write(&wrong, b"hdr").unwrap();
            let path = match variant {
                "missing" => root.join("absent.tif"),
                "traversal" => root.join("x/../alias.tif"),
                "mismatched" => PathBuf::from(valid),
                "wrong_kind" => wrong,
                "malformed" => alias,
                "device" => PathBuf::from(r"C:\CON.tif"),
                _ => PathBuf::from(r"\\example.invalid\data\bad.tif"),
            };
            let result = apply_project_command_inner(
                &app,
                Command::Batch {
                    commands: vec![
                        Command::RenameObject {
                            id: before.project.scene.active_camera.unwrap(),
                            name: "Discard me".into(),
                        },
                        Command::SetAssetPath {
                            id,
                            path: path.display().to_string(),
                            byte_size: 3,
                        },
                    ],
                },
                Some(before.session_id),
                None,
                Some(before.project_sequence),
                None,
            );
            if let Err(e) = result {
                assert_eq!(e.child_index, Some(1));
                assert_eq!(
                    serde_json::to_value(lock(&app).unwrap().state()).unwrap(),
                    serde_json::to_value(&before).unwrap()
                );
                rejected.push(variant);
            }
        }
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(rejected.len(), 7, "rejected cases: {rejected:?}");
    }

    #[test]
    fn local_asset_reader_refuses_traversal_and_preserves_a_regular_file() {
        let root = std::env::temp_dir().join(format!("studio-read-{}", studio_core::ids::new_id()));
        std::fs::create_dir_all(root.join("sub")).unwrap();
        let asset = root.join("map.png");
        let bytes = make_valid_png(4, 4, 2, 8);
        std::fs::write(&asset, &bytes).unwrap();
        let traversal = root.join("sub/../map.png").display().to_string();
        let result = read_image_asset(traversal);
        assert!(read_image_asset(asset.display().to_string()).is_ok());
        assert_eq!(std::fs::read(asset).unwrap(), bytes);
        std::fs::remove_dir_all(&root).unwrap();
        assert!(result.is_err(), "read a path containing parent traversal");
    }

    #[test]
    fn locked_or_protected_objects_cannot_be_deleted_or_duplicated_through_ipc() {
        for layout in [None, Some("A"), Some("B")] {
            let protected = layout.is_some();
            for duplicate in [false, true] {
                let (app, initial, _, _) = terrain_import_fixture();
                let mut session = lock(&app).unwrap();
                let id = if let Some(layout) = layout {
                    let a = Path::new(env!("CARGO_MANIFEST_DIR"))
                        .parent()
                        .unwrap()
                        .join(format!("docs/vp18-fixtures/{layout}.studio3d"));
                    let snap = session.open_project(&a).unwrap();
                    assert!(snap.terrain_compatibility.unwrap().save_requires_copy);
                    snap.project
                        .scene
                        .objects
                        .iter()
                        .find(|o| o.terrain().is_some())
                        .unwrap()
                        .id
                } else {
                    let camera = initial.project.scene.active_camera.unwrap();
                    session
                        .apply(Command::SetLocked {
                            id: camera,
                            locked: true,
                        })
                        .unwrap();
                    camera
                };
                let before = session.state().unwrap();
                drop(session);
                let command = if duplicate {
                    Command::DuplicateObject { id, name: None }
                } else {
                    Command::DeleteObject { id }
                };
                let result = apply_project_command_inner(
                    &app,
                    command,
                    Some(before.session_id),
                    None,
                    Some(before.project_sequence),
                    None,
                );
                assert!(
                    result.is_err(),
                    "protected={protected} duplicate={duplicate}"
                );
                let error = result.err().unwrap();
                if protected && duplicate {
                    assert!(
                        error.message.contains("use Change DEM to replace it"),
                        "{layout:?} lost terrain guidance: {error:?}"
                    );
                }
                assert_eq!(
                    serde_json::to_value(lock(&app).unwrap().state()).unwrap(),
                    serde_json::to_value(&before).unwrap()
                );
            }
        }
    }

    #[test]
    fn concurrent_groups_commit_once_and_redo_preserves_duplicate_and_relink() {
        let (state, first, _, path) = terrain_import_fixture();
        let dem = first
            .project
            .terrain_object()
            .unwrap()
            .terrain()
            .unwrap()
            .asset;
        let camera = first.project.scene.active_camera.unwrap();
        let batch = Command::Batch {
            commands: vec![
                Command::SetAssetPath {
                    id: dem,
                    byte_size: std::fs::metadata(&path).unwrap().len(),
                    path,
                },
                Command::DuplicateObject {
                    id: camera,
                    name: Some("Second camera".into()),
                },
            ],
        };
        let snapshot = |state: &SessionState| serde_json::to_value(state).unwrap();
        assert!(apply_project_command(
            &state,
            Command::Batch { commands: vec![] },
            Some(first.session_id),
            None,
            Some(first.project_sequence),
        )
        .is_err());
        assert_eq!(
            snapshot(&lock(&state).unwrap().state().unwrap()),
            snapshot(&first)
        );

        let start = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let apply = || {
                start.wait();
                apply_project_command(
                    &state,
                    batch.clone(),
                    Some(first.session_id),
                    None,
                    Some(first.project_sequence),
                )
                .unwrap()
            };
            let left = scope.spawn(apply);
            let right = scope.spawn(apply);
            [left.join().unwrap(), right.join().unwrap()]
        });
        let [committed]: [EditResult; 1] = results
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .try_into()
            .expect("exactly one matching group commits");
        assert_eq!(committed.state.revision, first.revision + 1);
        assert_eq!(committed.state.history_len, first.history_len + 1);
        assert_eq!(committed.state.project_sequence, first.project_sequence + 1);
        let prior = snapshot(&committed.state);
        let generation = lock(&state).unwrap().terrain_source_generation();
        assert!(apply_project_command(
            &state,
            batch,
            Some(first.session_id),
            None,
            Some(first.project_sequence)
        )
        .unwrap()
        .is_none());
        assert_eq!(snapshot(&lock(&state).unwrap().state().unwrap()), prior);
        assert_eq!(
            lock(&state).unwrap().terrain_source_generation(),
            generation
        );
        let mut session = lock(&state).unwrap();
        let generation = session.terrain_source_generation().unwrap();
        let (_, undone) = session.undo().unwrap();
        assert_eq!(undone.project.scene, first.project.scene);
        assert_eq!(undone.project.assets, first.project.assets);
        let (_, redone) = session.redo().unwrap();
        assert_eq!(redone.project.scene, committed.state.project.scene);
        assert_eq!(redone.project.assets, committed.state.project.assets);
        assert_eq!(session.terrain_source_generation(), Some(generation + 2));
    }

    #[test]
    fn a_dirty_project_cannot_be_replaced_without_a_bound_decision() {
        let (state, before, _, _) = terrain_import_fixture();
        let dirty = lock(&state)
            .unwrap()
            .apply(Command::RenameObject {
                id: before.project.scene.active_camera.unwrap(),
                name: "Unsaved camera".into(),
            })
            .unwrap()
            .1;
        assert!(lock_replacement(&state, None, None, None, ReplacementTarget::Close).is_err());
        assert!(lock_replacement(
            &state,
            Some(dirty.session_id),
            Some(dirty.project_sequence),
            None,
            ReplacementTarget::Close
        )
        .is_err());
        assert_eq!(
            serde_json::to_value(lock(&state).unwrap().state().unwrap()).unwrap(),
            serde_json::to_value(dirty).unwrap()
        );
    }

    #[test]
    fn a_close_decision_cannot_authorize_open_or_another_destination() {
        let (state, first, _, _) = terrain_import_fixture();
        let before = lock(&state)
            .unwrap()
            .apply(Command::RenameObject {
                id: first.project.scene.active_camera.unwrap(),
                name: "Keep unsaved work".into(),
            })
            .unwrap()
            .1;
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("samples/cube-animation.studio3d");
        validate_local_path(&path).unwrap();
        studio_core::load(&path).unwrap();
        for target in [
            serde_json::json!({"action":"close"}),
            serde_json::json!({"action":"open","path":"C:/another.studio3d"}),
            serde_json::json!({"action":"restore","id":"another"}),
            serde_json::json!({"action":"new","preset":"empty"}),
        ] {
            let decision =
                serde_json::from_value(serde_json::json!({"kind":"discard","target":target}))
                    .unwrap();
            let result = open_replacement(
                &state,
                path.to_str().unwrap(),
                Some(before.session_id),
                Some(before.project_sequence),
                Some(decision),
            );
            let reason = result.expect_err("accepted a decision for a different operation");
            assert!(
                reason.starts_with("studio.confirmation_required:"),
                "{reason}"
            );
            assert_eq!(
                serde_json::to_value(lock(&state).unwrap().state()).unwrap(),
                serde_json::to_value(&before).unwrap()
            );
        }
    }

    #[test]
    fn solar_placement_matches_world_direction_under_a_reflected_parent_and_honors_locks() {
        use studio_core::{workspace::sun_angles, Project, Vec3};
        let mut project = Project::new("Solar");
        let id = project
            .scene
            .objects
            .iter()
            .find(|o| {
                matches!(&o.kind,
            ObjectKind::Light(light) if light.kind == LightKind::Directional)
            })
            .unwrap()
            .id;
        let parent = project.scene.active_camera.unwrap();
        let direction = [0.0, 0.5, -(3.0_f32).sqrt() / 2.0];
        let camera = project.scene.object_mut(parent).unwrap();
        camera.transform.rotation_deg = Vec3::new(21., -75., -4.);
        camera.transform.scale = Vec3::new(-1., 2., 3.);
        let light = project.scene.object_mut(id).unwrap();
        light.parent = Some(parent);
        light.transform.scale.z = -1.;
        let transform = solar_transform(&project, id, direction).unwrap();
        project.scene.object_mut(id).unwrap().transform = transform;
        let observed = sun_angles(&project).unwrap();
        assert!((observed.azimuth_deg - 90.).abs() < 0.001, "{observed:?}");
        assert!((observed.elevation_deg - 30.).abs() < 0.001, "{observed:?}");
        project.scene.object_mut(id).unwrap().locked = true;
        assert!(solar_transform(&project, id, direction)
            .unwrap_err()
            .contains("locked"));
        project.scene.object_mut(id).unwrap().locked = false;
        project.scene.object_mut(parent).unwrap().transform.scale.x = 0.;
        assert!(solar_transform(&project, id, direction)
            .unwrap_err()
            .contains("singular"));
    }

    #[test]
    fn save_and_open_stages_replacement_before_writing_and_reopens_the_saved_edit() {
        let root = std::env::temp_dir().join(format!("studio-test-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("current.studio3d");
        let path = path.to_str().unwrap();
        let state = AppState::new(root.join("recovery"));
        let dirty = {
            let mut session = lock(&state).unwrap();
            let initial = session.new_project(None);
            session.save_project(Some(PathBuf::from(path))).unwrap();
            session
                .apply(Command::RenameObject {
                    id: initial.project.scene.objects[0].id,
                    name: "Saved on reopen".into(),
                })
                .unwrap()
                .1
        };
        let before = std::fs::read(path).unwrap();
        let open = |target: &str, save_path: Option<String>| {
            open_replacement(
                &state,
                target,
                Some(dirty.session_id),
                Some(dirty.project_sequence),
                Some(ReplacementDecision::Save {
                    path: save_path,
                    target: ReplacementTarget::Open {
                        path: target.to_owned(),
                    },
                }),
            )
        };
        assert!(open(root.join("missing.studio3d").to_str().unwrap(), None).is_err());
        assert!(open(path, Some(path.to_owned())).is_err());
        assert_eq!(std::fs::read(path).unwrap(), before);
        assert_eq!(
            serde_json::to_value(lock(&state).unwrap().state().unwrap()).unwrap(),
            serde_json::to_value(&dirty).unwrap()
        );

        let reopened = open(path, None).unwrap();
        assert_ne!(reopened.session_id, dirty.session_id);
        assert!(!reopened.dirty);
        assert_eq!(reopened.project.scene.objects[0].name, "Saved on reopen");
        assert_eq!(
            studio_core::load(Path::new(path)).unwrap().scene,
            reopened.project.scene
        );
        assert!(open(path, None).is_err());
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn late_lookup_and_stat_cannot_replace_a_newer_reserved_terrain_choice() {
        let (state, original, older, newer) = terrain_import_fixture();
        let session_id = Some(original.session_id);
        let dem = original
            .project
            .terrain_object()
            .unwrap()
            .terrain()
            .unwrap()
            .asset;
        let (old_import, old_relink, new_relink) = {
            let mut session = lock(&state).unwrap();
            (
                session.reserve_terrain_source_change(None).unwrap(),
                session.reserve_terrain_source_change(Some(dem)).unwrap(),
                session.reserve_terrain_source_change(Some(dem)).unwrap(),
            )
        };
        let relink = |path| Command::SetAssetPath {
            id: dem,
            byte_size: std::fs::metadata(&path).unwrap().len(),
            path,
        };

        // A reservation supersedes older choices even while its own file stat is pending.
        assert!(
            import_dem_with_sampler(&state, older.clone(), session_id, old_import, |_| {
                panic!("an outdated choice must be dropped before sampling");
            })
            .unwrap()
            .is_none()
        );
        assert!(
            apply_project_command(&state, relink(older), session_id, old_relink, None)
                .unwrap()
                .is_none()
        );
        assert_eq!(lock(&state).unwrap().state().unwrap().revision, 0);

        let committed =
            apply_project_command(&state, relink(newer.clone()), session_id, new_relink, None)
                .unwrap()
                .expect("the latest reserved relink commits");
        assert_eq!(committed.state.revision, 1);
        assert_eq!(
            committed
                .state
                .project
                .assets
                .iter()
                .find(|asset| asset.id == dem)
                .unwrap()
                .path,
            newer
        );
    }

    #[test]
    fn newer_terrain_reservation_cancels_a_dem_already_sampling() {
        let (state, original, older, _) = terrain_import_fixture();
        let session_id = Some(original.session_id);
        let generation = lock(&state)
            .unwrap()
            .reserve_terrain_source_change(None)
            .unwrap();
        let superseded = import_dem_with_sampler(&state, older, session_id, generation, |_| {
            lock(&state)?
                .reserve_terrain_source_change(None)
                .map_err(|error| error.to_string())?;
            Ok(serde_json::json!({}))
        })
        .unwrap();

        assert!(superseded.is_none());
        let snapshot = lock(&state).unwrap().state().unwrap();
        assert_eq!(snapshot.revision, 0);
        assert_eq!(snapshot.project.assets, original.project.assets);
    }

    #[test]
    fn older_dem_import_cannot_overwrite_a_newer_import() {
        let (state, original, older, newer) = terrain_import_fixture();
        let session_id = Some(original.session_id);
        let superseded = import_dem_with_sampler(&state, older, session_id, None, |_| {
            let committed =
                import_dem_with_sampler(&state, newer.clone(), session_id, None, |_| {
                    Ok(serde_json::json!({}))
                })?;
            assert!(committed.is_some());
            Ok(serde_json::json!({}))
        })
        .unwrap();
        assert!(superseded.is_none());

        let snapshot = lock(&state).unwrap().state().unwrap();
        assert_eq!(snapshot.revision, 1);
        assert_eq!(
            snapshot.project.assets.len(),
            original.project.assets.len() + 1
        );
        let dem = snapshot
            .project
            .terrain_object()
            .unwrap()
            .terrain()
            .unwrap()
            .asset;
        assert_eq!(
            snapshot
                .project
                .assets
                .iter()
                .find(|asset| asset.id == dem)
                .unwrap()
                .path,
            newer
        );
    }

    #[test]
    fn older_dem_import_cannot_overwrite_an_identical_path_and_size_relink() {
        let (state, original, older, _) = terrain_import_fixture();
        let dem = original
            .project
            .terrain_object()
            .unwrap()
            .terrain()
            .unwrap()
            .asset;
        let asset = original
            .project
            .assets
            .iter()
            .find(|asset| asset.id == dem)
            .unwrap();
        let superseded =
            import_dem_with_sampler(&state, older, Some(original.session_id), None, |_| {
                lock(&state)?
                    .apply(Command::Batch {
                        commands: vec![Command::Batch {
                            commands: vec![Command::SetAssetPath {
                                id: asset.id,
                                path: asset.path.clone(),
                                byte_size: asset.byte_size,
                            }],
                        }],
                    })
                    .map_err(|error| error.to_string())?;
                Ok(serde_json::json!({}))
            })
            .unwrap();
        assert!(superseded.is_none());

        let snapshot = lock(&state).unwrap().state().unwrap();
        assert_eq!(snapshot.revision, 1);
        assert_eq!(snapshot.project.assets, original.project.assets);
        assert_eq!(
            snapshot
                .project
                .terrain_object()
                .unwrap()
                .terrain()
                .unwrap()
                .asset,
            dem
        );
    }

    #[test]
    fn dem_import_preserves_an_intervening_visibility_edit() {
        let (state, original, path, _) = terrain_import_fixture();
        let terrain = original.project.terrain_object().unwrap().id;
        let committed = import_dem_with_sampler(
            &state,
            path.clone(),
            Some(original.session_id),
            None,
            |_| {
                lock(&state)?
                    .apply(Command::SetVisibility {
                        id: terrain,
                        visible: false,
                    })
                    .map_err(|error| error.to_string())?;
                Ok(serde_json::json!({}))
            },
        )
        .unwrap()
        .expect("visibility edits leave the DEM import current");

        let terrain = committed.project.terrain_object().unwrap();
        assert!(!terrain.visible);
        let dem = terrain.terrain().unwrap().asset;
        assert_eq!(
            committed
                .project
                .assets
                .iter()
                .find(|asset| asset.id == dem)
                .unwrap()
                .path,
            path
        );
        assert_eq!(committed.revision, 2);
    }

    #[test]
    fn dem_import_cannot_commit_to_a_reopened_copy_of_the_same_project() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let project = root.join("samples/bryce-terrain.studio3d");
        let dem = root.join("assets/tif/Bryce_Canyon_1024.tif");
        let state = AppState::new(PathBuf::new());
        let first = lock(&state).unwrap().open_project(&project).unwrap();
        let result = import_dem_with_sampler(
            &state,
            dem.to_string_lossy().into_owned(),
            None,
            None,
            |_| {
                // Reopening even the very same file replaces the editor while sampling.
                let mut session = state
                    .session
                    .try_lock()
                    .expect("sampling must release the lock");
                session.open_project(&project).unwrap();
                Ok(serde_json::json!({}))
            },
        );
        assert!(result.unwrap_err().contains("project changed"));
        let reopened = lock(&state).unwrap().state().unwrap();
        assert_eq!(reopened.project.id, first.project.id);
        assert_eq!(reopened.revision, 0);
        assert_eq!(reopened.project.assets, first.project.assets);
        assert!(!reopened.dirty);
    }

    #[test]
    fn still_sidecar_carries_the_payload_and_the_provenance() {
        let project = Project::starter(
            "Sidecar",
            Some(studio_core::project::TerrainSeed {
                title: None,
                name: "dem.tif".to_owned(),
                path: "/data/dem.tif".to_owned(),
                byte_size: 1,
                dimensions: Some([64, 64]),
                elevation_range: Some([0.0, 100.0]),
                world_origin_xz: Some([0.0, 0.0]),
                world_span_xz: Some([640.0, 640.0]),
                span_metres_per_unit: None,
                overlay: None,
            }),
        );
        let handoff = studio_core::workspace::handoff(&project, 4, Workspace::Forge3d);
        let request = RenderRequest::from_handoff(&handoff, 640, 400, None)
            .expect("the starter scene has terrain")
            .with_settings(&project.render);
        let sidecar = still_sidecar(&request, request.to_payload("final", None), &handoff, 12.5);

        // One payload producer: these must be the renderer's own keys.
        assert_eq!(sidecar["width"], 640);
        assert_eq!(sidecar["quality"]["aov"]["albedo"], false);
        assert_eq!(sidecar["camera"]["phiDeg"], request.phi_deg);
        assert_eq!(sidecar["sun"]["intensity"], request.sun_intensity);
        assert!(
            sidecar.get("output").is_none(),
            "output is not a render setting"
        );

        // Provenance only the shell knows.
        assert_eq!(sidecar["renderer"], "forge3d.mapscene.render");
        assert_eq!(sidecar["stillDenoise"], false);
        assert_eq!(sidecar["frameMs"], 12.5);
        assert_eq!(sidecar["revision"], 4);
        assert_eq!(sidecar["handoffKey"], handoff.idempotency_key);

        assert_eq!(sidecar["renderer"], "forge3d.mapscene.render");
    }
    /// A starter scene builds its cartography: the gallery's recipes become
    /// layers, and the camera and the sun are placed where the recipe says.
    #[test]
    fn a_starter_scene_carries_its_layers_camera_and_sun() {
        let project = studio_core::Project::starter(
            "Swiss",
            Some(studio_core::TerrainSeed {
                title: Some("Swiss Alps".to_owned()),
                name: "switzerland_dem.tif".to_owned(),
                path: "/data/switzerland_dem.tif".to_owned(),
                byte_size: 1,
                dimensions: Some([1024, 1024]),
                elevation_range: Some([400.0, 4000.0]),
                world_origin_xz: Some([0.0, 0.0]),
                world_span_xz: Some([352_000.0, 226_000.0]),
                span_metres_per_unit: None,
                overlay: None,
            }),
        );
        let snapshot = SessionState {
            session_id: 1,
            project,
            revision: 0,
            snapshot_sequence: 0,
            project_sequence: 0,
            selection_order: 0,
            dirty: false,
            path: None,
            terrain_compatibility: None,
            can_undo: false,
            can_redo: false,
            undo_label: None,
            redo_label: None,
            history_len: 0,
        };

        let recipe = crate::forge3d::SCENE_PRESETS
            .iter()
            .find(|recipe| recipe.id == "swiss-landcover")
            .expect("the land-cover recipe");
        let commands = recipe_commands(recipe, &snapshot);
        let kinds: Vec<String> = commands
            .iter()
            .filter_map(|command| match command {
                studio_core::Command::AddCartographyLayer { layer, .. } => Some(
                    format!("{:?}", layer.kind)
                        .split(['(', ' '])
                        .next()
                        .unwrap_or("")
                        .to_owned(),
                ),
                _ => None,
            })
            .collect();
        // The land cover is an imagery layer and the plate is a plate layer;
        // the camera and the sun are transforms.
        assert!(
            kinds.iter().any(|kind| kind.contains("Imagery")),
            "the land cover must be a layer: {kinds:?}"
        );
        assert!(
            kinds.iter().any(|kind| kind.contains("Plate")),
            "the plate must be a layer: {kinds:?}"
        );
        assert!(
            commands
                .iter()
                .any(|command| matches!(command, studio_core::Command::SetTransform { .. })),
            "the recipe places the camera and the sun"
        );
    }

    /// The Fujiyama recipe names the vector layer's features with a label
    /// layer: the label layer's source is the vector layer's id.
    #[test]
    fn the_label_layer_names_the_vector_layers_features() {
        let project = studio_core::Project::starter(
            "Fuji",
            Some(studio_core::TerrainSeed {
                title: Some("Mount Fuji".to_owned()),
                name: "Mount_Fuji_30m.tif".to_owned(),
                path: "/data/Mount_Fuji_30m.tif".to_owned(),
                byte_size: 1,
                dimensions: Some([2594, 2594]),
                elevation_range: Some([300.0, 3775.0]),
                world_origin_xz: Some([0.0, 0.0]),
                world_span_xz: Some([18_000.0, 18_000.0]),
                span_metres_per_unit: None,
                overlay: None,
            }),
        );
        let snapshot = SessionState {
            session_id: 1,
            project,
            revision: 0,
            snapshot_sequence: 0,
            project_sequence: 0,
            selection_order: 0,
            dirty: false,
            path: None,
            terrain_compatibility: None,
            can_undo: false,
            can_redo: false,
            undo_label: None,
            redo_label: None,
            history_len: 0,
        };
        let recipe = crate::forge3d::SCENE_PRESETS
            .iter()
            .find(|recipe| recipe.id == "fuji-labels")
            .expect("the labels recipe");
        let commands = recipe_commands(recipe, &snapshot);
        let mut vector_id = None;
        let mut label_source = None;
        for command in &commands {
            if let studio_core::Command::AddCartographyLayer { layer, .. } = command {
                match &layer.kind {
                    studio_core::CartographyLayerKind::Vector { .. } => vector_id = Some(layer.id),
                    studio_core::CartographyLayerKind::Labels { source, field, .. } => {
                        label_source = Some((*source, field.clone()))
                    }
                    _ => {}
                }
            }
        }
        assert_eq!(
            label_source.as_ref().map(|(_, field)| field.clone()),
            Some("name.en".to_owned())
        );
        assert_eq!(
            label_source.as_ref().map(|(source, _)| *source),
            vector_id,
            "the label layer must name the vector layer above it"
        );
    }

    struct SparseGlb(std::path::PathBuf);

    impl SparseGlb {
        fn new(bytes: u64) -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "studio-mesh-cap-{}-{}-{}.glb",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .unwrap();
            // Own the path before resizing: a failed set_len must still clean up.
            let guard = Self(path.clone());
            file.set_len(bytes).unwrap();
            guard
        }
    }

    impl Drop for SparseGlb {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o600));
            }
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn mesh_import_accepts_above_the_old_cap_and_rejects_oversized_before_reading() {
        // The old 32 MiB cap would reject this through the real command.
        let old_cap_plus_one = 32 * 1024 * 1024 + 1;
        let file = SparseGlb::new(old_cap_plus_one);
        let reply = read_mesh_file(file.0.to_string_lossy().into_owned())
            .expect("a mesh just above the old cap must import");
        assert_eq!(reply.byte_size, old_cap_plus_one);

        // Oversized: a recording reader proves the cap check precedes any
        // read, on Windows and Linux alike, without relying on permissions.
        let oversized = SparseGlb::new(MAX_MESH_BYTES + 1);
        let mut reads = 0;
        let error = read_file_capped_with(
            &oversized.0.to_string_lossy(),
            MAX_MESH_BYTES,
            "imports are limited to",
            |_file, _limit| {
                reads += 1;
                Ok(Vec::new())
            },
        )
        .expect_err("a file over the cap must be rejected");
        assert_eq!(
            reads, 0,
            "the oversized file must be rejected before reading"
        );
        assert!(
            error.contains("128 MB"),
            "the error must name the cap: {error}"
        );
    }

    /// A FIFO has no size and no writer; opening it for reading blocks until a
    /// writer appears, so the regular-file check must happen on a handle that
    /// was opened non-blocking. A regression here hangs, which is why the call
    /// runs on a thread with a deadline.
    #[cfg(unix)]
    #[test]
    fn a_fifo_is_rejected_promptly_without_reading() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::time::Duration;

        let path = std::env::temp_dir().join(format!(
            "studio-fifo-{}-{}.glb",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        // SAFETY: `c_path` is a valid NUL-terminated path for the duration.
        let created = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
        assert_eq!(
            created,
            0,
            "mkfifo failed: {}",
            std::io::Error::last_os_error()
        );

        let probe = path.clone();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut reads = 0;
            let outcome = read_file_capped_with(
                &probe.to_string_lossy(),
                MAX_MESH_BYTES,
                "imports are limited to",
                |_file, _limit| {
                    reads += 1;
                    Ok(Vec::new())
                },
            );
            let _ = sender.send((outcome, reads));
        });

        let (outcome, reads) = receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("a FIFO must be rejected promptly, not block on open");
        let error = outcome.expect_err("a FIFO is not an importable file");
        assert!(error.contains("is not a file"), "{error}");
        assert_eq!(reads, 0, "a non-regular file must be rejected unread");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_visible_imported_mesh_reaches_the_serialized_request() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let state = AppState::new(PathBuf::new());
        let snapshot = lock(&state)
            .unwrap()
            .open_project(&root.join("samples/bryce-terrain.studio3d"))
            .unwrap();
        let mut project = snapshot.project;

        let asset = studio_core::Asset {
            id: studio_core::ids::new_id(),
            name: "campus.glb".to_owned(),
            path: "assets/models/campus.glb".to_owned(),
            kind: AssetKind::Glb,
            byte_size: 1024,
        };
        let object = studio_core::SceneObject {
            id: studio_core::ids::new_id(),
            name: "Imported".to_owned(),
            parent: None,
            // A deliberately visible, off-centre transform; the Python gate
            // renders exactly these serialized values.
            transform: studio_core::Transform {
                translation: studio_core::Vec3::new(0.0, 0.0, -7.0),
                rotation_deg: studio_core::Vec3::ZERO,
                scale: studio_core::Vec3::new(6.0, 6.0, 6.0),
            },
            visible: true,
            locked: false,
            kind: ObjectKind::Mesh(studio_core::MeshObject::gltf(asset.id, None)),
        };
        project.assets.push(asset);
        project.scene.objects.push(object);

        let meshes = scene_meshes(&project);
        assert_eq!(meshes.len(), 1, "a visible import must reach the handoff");
        let expected_id = meshes[0].object_id.clone();
        assert!(!expected_id.is_empty(), "objectId must be populated (B03)");
        assert_eq!(meshes[0].name, "Imported");
        let handoff = studio_core::workspace::handoff(&project, 1, Workspace::Forge3d);
        let request = build_request(&handoff, &project.render, 256, 256, None, meshes).unwrap();
        let payload = request.to_payload("final", None);
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/mesh-handoff.json")).unwrap();
        let actual = payload["meshes"][0].as_object().unwrap();
        let expected = fixture[0].as_object().unwrap();
        assert_eq!(
            actual.get("objectId").and_then(|v| v.as_str()),
            Some(expected_id.as_str())
        );
        assert_eq!(
            actual.get("name").and_then(|v| v.as_str()),
            Some("Imported")
        );
        assert_eq!(actual.get("path"), expected.get("path"));
        assert_eq!(actual.get("node"), expected.get("node"));
        assert_eq!(actual.get("transform"), expected.get("transform"));
    }

    fn make_valid_png(width: u32, height: u32, color_type: u8, bit_depth: u8) -> Vec<u8> {
        let mut out = Vec::new();
        let ct = match color_type {
            0 => png::ColorType::Grayscale,
            2 => png::ColorType::Rgb,
            4 => png::ColorType::GrayscaleAlpha,
            6 => png::ColorType::Rgba,
            other => panic!("unsupported test color_type {other}"),
        };
        let bd = match bit_depth {
            8 => png::BitDepth::Eight,
            16 => png::BitDepth::Sixteen,
            other => panic!("unsupported test bit_depth {other}"),
        };
        let channels: usize = match ct {
            png::ColorType::Grayscale => 1,
            png::ColorType::Rgb => 3,
            png::ColorType::GrayscaleAlpha => 2,
            png::ColorType::Rgba => 4,
            _ => unreachable!(),
        };
        let bytes_per_sample: usize = if bit_depth == 16 { 2 } else { 1 };
        let mut pixels =
            vec![0u8; (width as usize) * (height as usize) * channels * bytes_per_sample];
        for (idx, b) in pixels.iter_mut().enumerate() {
            *b = ((idx * 37 + 13) % 251) as u8;
        }
        {
            let mut encoder = png::Encoder::new(&mut out, width, height);
            encoder.set_color(ct);
            encoder.set_depth(bd);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&pixels).unwrap();
        }
        out
    }

    fn make_idatless_png_45b(width: u32, height: u32, color_type: u8, bit_depth: u8) -> Vec<u8> {
        let mut out = vec![0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1A, b'\n'];
        let mut ihdr = Vec::with_capacity(17);
        ihdr.extend_from_slice(b"IHDR");
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.push(bit_depth);
        ihdr.push(color_type);
        ihdr.push(0);
        ihdr.push(0);
        ihdr.push(0);
        let ihdr_crc = crc32_ieee(&ihdr);
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(&ihdr);
        out.extend_from_slice(&ihdr_crc.to_be_bytes());
        let iend_crc = crc32_ieee(b"IEND");
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&iend_crc.to_be_bytes());
        out
    }

    #[test]
    fn publication_rejects_trailing_data_or_reply_pixels_inconsistent_with_staging() {
        let root =
            std::env::temp_dir().join(format!("studio-pixels-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("image.png");
        let image = make_valid_png(32, 24, 2, 8);
        std::fs::write(&path, &image).unwrap();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&image);
        assert!(validate_png_artifact(&path, Some((32, 24)), false, Some(&encoded)).is_ok());
        for bad in ["***", "eA==", ""] {
            assert!(validate_png_artifact(&path, Some((32, 24)), false, Some(bad)).is_err());
        }
        let mut tainted = image.clone();
        tainted.extend_from_slice(b"trailing bytes");
        std::fs::write(&path, &tainted).unwrap();
        let rejected = validate_png_artifact(&path, Some((32, 24)), false, None);
        std::fs::remove_dir_all(&root).unwrap();
        assert!(
            rejected.is_err(),
            "unvalidated bytes were accepted after IEND"
        );
    }

    #[test]
    fn b05_manifest_validates_png_sidecar_and_injects_collisions_at_every_index() {
        let root = std::env::temp_dir().join(format!(
            "studio-b05-manifest-{}",
            studio_core::ids::new_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("still.png");
        let sidecar = root.join("still.json");
        let albedo = root.join("still_albedo.png");
        let normal = root.join("still_normal.png");
        let depth = root.join("still_depth.png");
        let plate = root.join("still_plate.png");

        let manifest = OutputManifest {
            required: vec![
                target.clone(),
                sidecar.clone(),
                albedo.clone(),
                normal.clone(),
                depth.clone(),
                plate.clone(),
            ],
            plate: Some(plate.clone()),
        };
        let validation = StagedValidation {
            expected_width: 32,
            expected_height: 24,
            returned_frame: None,
            expected_job_id: "job-b05",
            expected_request_id: "req-b05",
            expected_session_id: 7,
            expected_revision: 4,
            expected_sequence: 9,
        };
        let valid_sidecar = serde_json::json!({
            "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
            "jobId": "job-b05",
            "requestId": "req-b05",
            "sessionId": 7,
            "revision": 4,
            "sequence": 9,
            "width": 32,
            "height": 24,
        });

        let beauty_bytes = make_valid_png(32, 24, 2, 8);
        let sidecar_bytes = serde_json::to_vec(&valid_sidecar).unwrap();
        let albedo_bytes = make_valid_png(32, 24, 2, 8);
        let normal_bytes = make_valid_png(32, 24, 2, 8);
        let depth_bytes = make_valid_png(32, 24, 0, 16);
        let plate_bytes = make_valid_png(48, 36, 2, 8);
        let expected_by_name: std::collections::HashMap<&str, &[u8]> =
            std::collections::HashMap::from([
                ("still.png", beauty_bytes.as_slice()),
                ("still.json", sidecar_bytes.as_slice()),
                ("still_albedo.png", albedo_bytes.as_slice()),
                ("still_normal.png", normal_bytes.as_slice()),
                ("still_depth.png", depth_bytes.as_slice()),
                ("still_plate.png", plate_bytes.as_slice()),
            ]);

        let populate = |stage: &StillOutput| {
            std::fs::write(stage.root.join("still.png"), &beauty_bytes).unwrap();
            std::fs::write(stage.root.join("still.json"), &sidecar_bytes).unwrap();
            std::fs::write(stage.root.join("still_albedo.png"), &albedo_bytes).unwrap();
            std::fs::write(stage.root.join("still_normal.png"), &normal_bytes).unwrap();
            std::fs::write(stage.root.join("still_depth.png"), &depth_bytes).unwrap();
            std::fs::write(stage.root.join("still_plate.png"), &plate_bytes).unwrap();
        };

        // 1a. Corrupt PNG signature rejected before publishing anything
        let stage = StillOutput::create(&target).unwrap();
        populate(&stage);
        std::fs::write(stage.root.join("still_albedo.png"), b"not a png").unwrap();
        assert!(stage.publish_validated(&manifest, &validation).is_err());
        assert!(!target.exists() && !sidecar.exists());

        // 1b. Malformed 45-byte IHDR+IEND-only PNG (missing IDAT) MUST BE REJECTED
        let idatless = make_idatless_png_45b(32, 24, 2, 8);
        assert_eq!(idatless.len(), 45);
        std::fs::write(stage.root.join("still_albedo.png"), &idatless).unwrap();
        let err_idat = stage.publish_validated(&manifest, &validation).unwrap_err();
        assert!(
            format!("{err_idat:?}").contains("IDAT"),
            "expected IDAT rejection, got {err_idat:?}"
        );
        assert!(!target.exists());

        // 1c. Truncated / corrupt IDAT payload MUST BE REJECTED
        let mut corrupt_idat = albedo_bytes.clone();
        let mid = corrupt_idat.len() / 2;
        corrupt_idat[mid] ^= 0xFF;
        std::fs::write(stage.root.join("still_albedo.png"), &corrupt_idat).unwrap();
        assert!(stage.publish_validated(&manifest, &validation).is_err());
        assert!(!target.exists());

        // 1d. Grayscale rejected on beauty/albedo (only depth allows grayscale)
        std::fs::write(
            stage.root.join("still_albedo.png"),
            make_valid_png(32, 24, 0, 8),
        )
        .unwrap();
        assert!(stage.publish_validated(&manifest, &validation).is_err());
        assert!(!target.exists());

        // 2. Wrong dimensions on beauty/AOV rejected before publication
        std::fs::write(
            stage.root.join("still_albedo.png"),
            make_valid_png(64, 48, 2, 8),
        )
        .unwrap();
        assert!(stage.publish_validated(&manifest, &validation).is_err());
        assert!(!target.exists());

        // 3. Mismatched sidecar identity rejected before publication
        std::fs::write(stage.root.join("still_albedo.png"), &albedo_bytes).unwrap();
        std::fs::write(
            stage.root.join("still.json"),
            serde_json::to_vec(&serde_json::json!({
                "contractVersion": "1.0.0",
                "jobId": "wrong-job",
                "requestId": "req-b05",
                "sessionId": 7,
                "revision": 4,
                "sequence": 9,
                "width": 32,
                "height": 24,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(stage.publish_validated(&manifest, &validation).is_err());
        assert!(!target.exists());
        drop(stage);

        // 4. Inject BOTH AlreadyExists collision AND independent I/O error at EVERY index 0..6,
        //    verifying exact published prefix and byte-exact hash preservation of both
        //    pre-existing sentinels and every already-published file.
        let sha256_bytes = |data: &[u8]| -> String {
            use sha2::Digest;
            let digest = sha2::Sha256::digest(data);
            digest.iter().map(|b| format!("{b:02x}")).collect()
        };
        let sentinel_bytes = b"pre-existing-sentinel-must-never-change";
        let sentinel_hash = sha256_bytes(sentinel_bytes);

        for (mode, err_kind) in [
            ("collision", std::io::ErrorKind::AlreadyExists),
            ("io-denied", std::io::ErrorKind::PermissionDenied),
            ("disk-full", std::io::ErrorKind::StorageFull),
            ("unsupported", std::io::ErrorKind::Unsupported),
        ] {
            for fail_idx in 0..6usize {
                let sub = root.join(format!("{mode}-idx-{fail_idx}"));
                std::fs::create_dir_all(&sub).unwrap();
                let sub_target = sub.join("still.png");
                let sub_manifest = OutputManifest {
                    required: vec![
                        sub.join("still.png"),
                        sub.join("still.json"),
                        sub.join("still_albedo.png"),
                        sub.join("still_normal.png"),
                        sub.join("still_depth.png"),
                        sub.join("still_plate.png"),
                    ],
                    plate: Some(sub.join("still_plate.png")),
                };
                let st = StillOutput::create(&sub_target).unwrap();
                populate(&st);
                let call = std::cell::Cell::new(0usize);
                let colliding_dst = std::cell::RefCell::new(None::<PathBuf>);
                let err = st
                    .publish_validated_with(&sub_manifest, Some(&validation), |src, dst| {
                        let current = call.get();
                        call.set(current + 1);
                        if current == fail_idx {
                            if err_kind == std::io::ErrorKind::AlreadyExists {
                                std::fs::write(dst, sentinel_bytes)?;
                                *colliding_dst.borrow_mut() = Some(dst.to_path_buf());
                            }
                            return Err(std::io::Error::new(
                                err_kind,
                                format!("injected {mode} at {fail_idx}"),
                            ));
                        }
                        std::fs::hard_link(src, dst)
                    })
                    .unwrap_err();
                if fail_idx == 0 {
                    assert!(matches!(err, OutputFailure::Message(_)));
                } else {
                    let OutputFailure::Partial { output_files, .. } = err else {
                        panic!("expected Partial at {mode} index {fail_idx}");
                    };
                    assert_eq!(output_files.len(), fail_idx);
                    for f in &output_files {
                        let fname = Path::new(f).file_name().unwrap().to_str().unwrap();
                        let on_disk = std::fs::read(f).unwrap();
                        assert_eq!(
                            sha256_bytes(&on_disk),
                            sha256_bytes(expected_by_name[fname]),
                            "already-published file hash drifted at {mode} idx={fail_idx} file={fname}"
                        );
                    }
                }
                if err_kind == std::io::ErrorKind::AlreadyExists {
                    let colliding_path = colliding_dst
                        .borrow()
                        .clone()
                        .expect("collision path recorded");
                    let actual_sentinel = std::fs::read(&colliding_path).unwrap();
                    assert_eq!(
                        sha256_bytes(&actual_sentinel),
                        sentinel_hash,
                        "pre-existing sentinel was modified at idx={fail_idx}"
                    );
                }
                drop(st);
            }
        }

        // 5. Later sequence frame failure preserves earlier published frames byte-for-byte
        let seq_dir = root.join("sequence-later-frame");
        std::fs::create_dir_all(&seq_dir).unwrap();
        let mut prior_frame_hashes: Vec<(PathBuf, String)> = Vec::new();
        for frame_no in 0..2u32 {
            let f_png = seq_dir.join(format!("frame_{frame_no:04}.png"));
            let f_albedo = seq_dir.join(format!("frame_{frame_no:04}_albedo.png"));
            let f_manifest = OutputManifest {
                required: vec![f_png.clone(), f_albedo.clone()],
                plate: None,
            };
            let st = StillOutput::create(&f_png).unwrap();
            std::fs::write(
                st.root.join(format!("frame_{frame_no:04}.png")),
                &beauty_bytes,
            )
            .unwrap();
            std::fs::write(
                st.root.join(format!("frame_{frame_no:04}_albedo.png")),
                &albedo_bytes,
            )
            .unwrap();
            let published = st.publish_validated(&f_manifest, &validation).unwrap();
            assert_eq!(published.len(), 2);
            for p in &published {
                let pb = PathBuf::from(p);
                prior_frame_hashes.push((pb.clone(), sha256_bytes(&std::fs::read(&pb).unwrap())));
            }
            drop(st);
        }
        // Frame 2 fails on companion AOV index 1 with an I/O error
        let f2_png = seq_dir.join("frame_0002.png");
        let f2_albedo = seq_dir.join("frame_0002_albedo.png");
        let f2_manifest = OutputManifest {
            required: vec![f2_png.clone(), f2_albedo.clone()],
            plate: None,
        };
        let st2 = StillOutput::create(&f2_png).unwrap();
        std::fs::write(st2.root.join("frame_0002.png"), &beauty_bytes).unwrap();
        std::fs::write(st2.root.join("frame_0002_albedo.png"), &albedo_bytes).unwrap();
        let call2 = std::cell::Cell::new(0usize);
        let err2 = st2
            .publish_validated_with(&f2_manifest, Some(&validation), |src, dst| {
                let c = call2.get();
                call2.set(c + 1);
                if c == 1 {
                    return Err(std::io::Error::other("simulated disk full on frame 2"));
                }
                std::fs::hard_link(src, dst)
            })
            .unwrap_err();
        let OutputFailure::Partial { output_files, .. } = err2 else {
            panic!("expected Partial on later sequence frame 2");
        };
        // Companions publish before the primary beauty target so beauty never appears incomplete.
        assert_eq!(output_files, vec![f2_albedo.to_string_lossy().into_owned()]);
        assert_eq!(
            sha256_bytes(&std::fs::read(&f2_albedo).unwrap()),
            sha256_bytes(&albedo_bytes)
        );
        assert!(!f2_png.exists());
        // Earlier frames 0 and 1 must be byte-identical
        for (p, expected_hash) in &prior_frame_hashes {
            let actual_hash = sha256_bytes(&std::fs::read(p).unwrap());
            assert_eq!(
                &actual_hash,
                expected_hash,
                "earlier sequence frame mutated: {}",
                p.display()
            );
        }
        drop(st2);

        // 6. Full valid publication succeeds with all 6 real PNG + sidecar files
        let final_stage = StillOutput::create(&target).unwrap();
        populate(&final_stage);
        let published = final_stage
            .publish_validated(&manifest, &validation)
            .unwrap();
        assert_eq!(published.len(), 6);
        for p in &published {
            let fname = Path::new(p).file_name().unwrap().to_str().unwrap();
            assert_eq!(
                sha256_bytes(&std::fs::read(p).unwrap()),
                sha256_bytes(expected_by_name[fname])
            );
        }
        drop(final_stage);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn b05_parent_junction_swap_is_rejected_before_publication() {
        let root = std::env::temp_dir().join(format!(
            "studio-b05-junction-{}",
            studio_core::ids::new_id()
        ));
        let dir_a = root.join("dir_a");
        let dir_b = root.join("dir_b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let target = dir_a.join("map.png");
        let manifest = OutputManifest {
            required: vec![target.clone()],
            plate: None,
        };
        let stage = StillOutput::create(&target).unwrap();
        std::fs::write(stage.root.join("map.png"), make_valid_png(64, 64, 2, 8)).unwrap();

        // Simulate a parent directory identity swap by mutating parent_canonical
        // OR swapping the parent folder with a junction pointing to dir_b.
        let mut stage = stage;
        let original = std::mem::replace(
            &mut stage.parent_canonical,
            std::fs::canonicalize(&dir_b).unwrap(),
        );
        let err = stage.publish(&manifest).unwrap_err();
        let OutputFailure::Message(msg) = err else {
            panic!("expected stale_session_or_engine rejection on parent swap");
        };
        assert!(msg.contains("stale_session_or_engine"), "{msg}");
        assert!(!target.exists(), "no file may be written after parent swap");
        stage.parent_canonical = original;
        drop(stage);

        // Also test actual Windows NTFS junction parent rejected at StillOutput::create
        let junction = root.join("junction_parent");
        let status = std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                junction.to_str().unwrap(),
                dir_b.to_str().unwrap(),
            ])
            .status()
            .unwrap();
        if status.success() {
            let j_target = junction.join("map.png");
            let j_err = StillOutput::create(&j_target)
                .err()
                .expect("junction parent must fail");
            assert!(j_err.contains("symlink or junction"), "{j_err}");
            let _ = std::process::Command::new("cmd")
                .args(["/c", "rmdir", junction.to_str().unwrap()])
                .status();
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn by_id_stop_waits_for_the_current_link_and_prevents_every_later_link() {
        use std::{
            sync::{mpsc, Arc},
            time::{Duration, Instant},
        };
        let names = [
            "beauty.png",
            "beauty.json",
            "beauty_albedo.png",
            "beauty_normal.png",
            "beauty_depth.png",
            "beauty_plate.png",
        ];
        for prefix in 1..=names.len() {
            let root =
                std::env::temp_dir().join(format!("studio-stop-{}", studio_core::ids::new_id()));
            std::fs::create_dir(&root).unwrap();
            let stage = StillOutput::create(&root.join(names[0])).unwrap();
            for name in names {
                std::fs::write(stage.root.join(name), name).unwrap();
            }
            let manifest = OutputManifest {
                required: names[..5].iter().map(|name| root.join(name)).collect(),
                plate: Some(root.join(names[5])),
            };
            let prepared = stage.prepare_staged(&manifest, None).unwrap();
            let order: Vec<_> = prepared
                .iter()
                .map(|p| p.dest.display().to_string())
                .collect();
            assert_eq!(
                order.last(),
                Some(&root.join(names[0]).display().to_string())
            );
            let render = Arc::new(RenderState::new());
            let ctx = crate::render::ReceiptContext {
                session_id: 1,
                revision: 0,
                sequence: 0,
                kind: "still".into(),
                job_id: "A".into(),
                request_id: "R".into(),
                sequence_id: None,
                frame_index: None,
                expected_files: order.clone(),
            };
            render.reserve_job(&ctx, "engine", 0).unwrap();
            render
                .reserve_job(
                    &crate::render::ReceiptContext {
                        job_id: "B".into(),
                        ..ctx.clone()
                    },
                    "engine",
                    0,
                )
                .unwrap();
            let bound = render.bind_job(&ctx, Some("engine")).unwrap().unwrap();
            let (send, recv) = mpsc::channel::<()>();
            let stop = render.clone();
            let targets = order.clone();
            let worker = std::thread::spawn(move || {
                recv.recv_timeout(Duration::from_secs(10)).unwrap();
                let accepted = stop.cancel_job(1, "A").unwrap();
                (
                    accepted,
                    targets
                        .into_iter()
                        .filter(|p| Path::new(p).exists())
                        .collect::<Vec<_>>(),
                )
            });
            let count = std::cell::Cell::new(0);
            let waiting = std::cell::Cell::new(false);
            let result = stage.commit_prepared_with_cancel_guard(
                prepared,
                Some((&render, render.current_generation())),
                Some(&bound.job),
                None,
                None,
                |src, dst| {
                    std::fs::hard_link(src, dst)?;
                    count.set(count.get() + 1);
                    if count.get() == prefix {
                        send.send(()).unwrap();
                        // Hold this link until cancellation intent is visible.
                        // The cancelling thread must not acknowledge it yet.
                        let deadline = Instant::now() + Duration::from_secs(3);
                        while !bound.job.cancelled() && Instant::now() < deadline {
                            std::thread::yield_now();
                        }
                        waiting.set(bound.job.cancelled() && !worker.is_finished());
                    }
                    Ok(())
                },
            );
            let (accepted, at_ack) = worker.join().unwrap();
            assert!(
                waiting.get(),
                "job cancellation must be visible while waiting for the publication gate"
            );
            let durable = &order[..prefix];
            assert_eq!(at_ack, durable);
            if prefix == names.len() {
                assert!(!accepted && !bound.job.cancelled());
                assert_eq!(result.unwrap(), durable);
            } else {
                assert!(accepted && bound.job.cancelled());
                match result.unwrap_err() {
                    OutputFailure::Partial {
                        message,
                        output_files,
                    } => {
                        assert!(message.starts_with("cancelled:"));
                        assert_eq!(output_files, durable);
                    }
                    other => panic!("expected a cancelled prefix: {other:?}"),
                }
            }
            assert!(!render.find_job(1, "B").unwrap().unwrap().cancelled());
            drop(bound);
            assert!(render.release_job(1, "A").unwrap());
            assert!(render.release_job(1, "B").unwrap());
            drop(stage);
            for name in names {
                let file = root.join(name);
                assert_eq!(file.exists(), durable.contains(&file.display().to_string()));
                if file.exists() {
                    assert_eq!(std::fs::read_to_string(file).unwrap(), name);
                }
            }
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[test]
    fn publication_rejects_replaced_parent_stage_and_validated_files() {
        for swap in ["parent", "stage", "file"] {
            let root = std::env::temp_dir()
                .join(format!("studio-publication-{}", studio_core::ids::new_id()));
            let parent = root.join("output");
            std::fs::create_dir_all(&parent).unwrap();
            let target = parent.join("scene.png");
            let manifest = OutputManifest {
                required: vec![target.clone()],
                plate: None,
            };
            let stage = StillOutput::create(&target).unwrap();
            let file = stage.root.join("scene.png");
            std::fs::write(&file, b"checked").unwrap();
            let prepared = stage.prepare_staged(&manifest, None).unwrap();
            let replace = match swap {
                "stage" => &stage.root,
                "parent" => &parent,
                _ => &file,
            };
            let swapped = std::fs::rename(replace, root.join("original")).is_ok();
            if swapped {
                std::fs::create_dir_all(&stage.root).unwrap();
                std::fs::write(&file, b"foreign").unwrap();
            }
            let result =
                stage.commit_prepared_with(prepared, |src, dst| std::fs::hard_link(src, dst));
            drop(stage);
            if swapped {
                assert!(result.is_err(), "published from a replaced {swap}");
                assert!(!target.exists());
                assert_eq!(
                    std::fs::read(&file).unwrap(),
                    b"foreign",
                    "cleaned a foreign {swap}"
                );
            } else {
                result.unwrap();
                assert_eq!(std::fs::read(&target).unwrap(), b"checked");
                assert!(!file.exists());
            }
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[test]
    fn b02_native_admission_blocks_crafted_ipc_and_preserves_directory_and_revision() {
        // 1. Crafted IPC quality downgrades on file exports MUST be rejected
        assert!(validate_render_quality("keyed-frame", Some("preview")).is_err());
        assert!(validate_render_quality("still", Some("preview")).is_err());
        assert!(validate_render_quality("keyed-frame", Some("bogus")).is_err());
        assert!(validate_render_quality("unknown", None).is_err());
        assert_eq!(
            validate_render_quality("keyed-frame", None).unwrap(),
            "final"
        );
        assert_eq!(
            validate_render_quality("keyed-frame", Some("final")).unwrap(),
            "final"
        );
        assert_eq!(
            validate_render_quality("preview", Some("preview")).unwrap(),
            "preview"
        );

        // 2. Native session + frozen request + output directory invariance on public 1.53.1
        let root =
            std::env::temp_dir().join(format!("studio-b02-native-{}", studio_core::ids::new_id()));
        std::fs::create_dir_all(&root).unwrap();
        let sentinel = root.join("keep-sentinel.txt");
        std::fs::write(&sentinel, b"untouched").unwrap();
        let before_dir: Vec<String> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();

        let mut session = studio_core::Session::new();
        let seed = studio_core::TerrainSeed {
            title: Some("Bryce".to_owned()),
            name: "Bryce".to_owned(),
            path: root.join("dem.tif").to_string_lossy().into_owned(),
            byte_size: 4096,
            overlay: None,
            dimensions: Some([64, 64]),
            elevation_range: Some([0.0, 100.0]),
            world_origin_xz: Some([0.0, 0.0]),
            world_span_xz: Some([400.0, 400.0]),
            span_metres_per_unit: None,
        };
        session.new_project_seeded(Some("B02 Test".to_owned()), Some(seed));
        let snap_before = session.state().unwrap();
        let rev_before = snap_before.revision;
        let seq_before = snap_before.project_sequence;

        let public_1531 = crate::forge3d::engine_status_from_probe(
            "python.exe",
            None,
            &serde_json::json!({
                "ok": true,
                "readiness": "limited",
                "version": "1.53.1",
                "adapter": "RTX 3070",
                "backend": "Vulkan",
                "capabilities": {
                    "render.terrain_still": { "status": "verified", "probeKind": "import_and_gpu_device", "detail": "ok" },
                    "render.keyed_frame": { "status": "verified", "probeKind": "contract_policy", "detail": "ok" },
                    "frame.terrain_projection": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                    "mesh.camera_projection": { "status": "unsupported", "probeKind": "signature_and_behavior", "detail": "no camera" },
                    "io.write_hdr": { "status": "unsupported", "probeKind": "symbol_and_bytes", "detail": "absent" },
                    "sky.hdri_backdrop": { "status": "unsupported", "probeKind": "validation_and_behavior", "detail": "no hdri" },
                    "lighting.ibl_intensity": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "hardcoded 1.0" },
                    "frame.in_memory_aov": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                    "aov.albedo": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                    "aov.normal": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                    "aov.depth": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                    "denoise.oidn_runtime": { "status": "unsupported", "probeKind": "runtime_probe", "detail": "absent" }
                }
            }),
        );

        // Basic qualified terrain still is admitted on public 1.53.1
        let handoff = studio_core::workspace::handoff(
            &snap_before.project,
            snap_before.revision,
            Workspace::Forge3d,
        );
        let mut req = build_request(
            &handoff,
            &snap_before.project.render,
            320,
            240,
            None,
            Vec::new(),
        )
        .unwrap();
        let ctx = crate::render::ReceiptContext {
            job_id: "job-b02".to_owned(),
            request_id: "req-b02".to_owned(),
            session_id: snap_before.session_id,
            revision: rev_before,
            sequence: seq_before,
            kind: "still".to_owned(),
            sequence_id: None,
            frame_index: None,
            expected_files: vec![root.join("out.png").to_string_lossy().into_owned()],
        };
        let admitted = crate::render::admit_render_request(
            &public_1531,
            &req,
            "still",
            "final",
            public_1531.fingerprint(),
            &ctx,
        );
        assert!(admitted.admitted, "basic terrain still must pass on 1.53.1");

        // Requesting AOVs / denoise / engine-switch MUST be rejected with zero filesystem or revision side effects
        req.still_denoise = true;
        let denied = crate::render::admit_render_request(
            &public_1531,
            &req,
            "keyed-frame",
            "final",
            public_1531.fingerprint(),
            &ctx,
        );
        assert!(!denied.admitted);
        assert_eq!(denied.status, "unsupported");
        assert!(denied.receipt.is_some());
        assert_eq!(denied.receipt.as_ref().unwrap().published_files.len(), 0);

        let stale = crate::render::admit_render_request(
            &public_1531,
            &req,
            "still",
            "final",
            Some("stale-engine-fingerprint"),
            &ctx,
        );
        assert!(!stale.admitted);
        assert_eq!(stale.status, "stale");
        assert_eq!(
            stale.error.as_ref().unwrap().code,
            "stale_session_or_engine"
        );

        // Verify directory inventory and project revision are completely unchanged
        let snap_after = session.state().unwrap();
        assert_eq!(snap_after.revision, rev_before);
        assert_eq!(snap_after.project_sequence, seq_before);
        let after_dir: Vec<String> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(before_dir, after_dir);
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"untouched");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn b02_end_to_end_engine_switch_and_rejected_exports_emit_indexed_receipts() {
        let root =
            std::env::temp_dir().join(format!("studio-b02-e2e-{}", studio_core::ids::new_id()));
        let out_dir = root.join("exports");
        std::fs::create_dir_all(&out_dir).unwrap();
        let sentinel = out_dir.join("existing-keep.txt");
        std::fs::write(&sentinel, b"must-not-change").unwrap();
        let dir_inventory = || -> Vec<String> {
            let mut entries: Vec<String> = std::fs::read_dir(&out_dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            entries.sort();
            entries
        };
        let before_dir = dir_inventory();

        let state = AppState::new(root.join("autosave"));
        {
            let mut session = state.session.lock().unwrap();
            let seed = studio_core::TerrainSeed {
                title: Some("Bryce".to_owned()),
                name: "Bryce".to_owned(),
                path: root.join("dem.tif").to_string_lossy().into_owned(),
                byte_size: 4096,
                overlay: None,
                dimensions: Some([64, 64]),
                elevation_range: Some([0.0, 100.0]),
                world_origin_xz: Some([0.0, 0.0]),
                world_span_xz: Some([400.0, 400.0]),
                span_metres_per_unit: None,
            };
            session.new_project_seeded(Some("B02 E2E".to_owned()), Some(seed));
        }
        let snap0 = state.session.lock().unwrap().state().unwrap();

        // Create real dummy interpreter + native extension files on disk so
        // Forge3dState::is_status_fresh verifies real SHA-256 hashes.
        let fake_py = root.join("python_a.exe");
        let fake_ext = root.join("_forge3d.pyd");
        let fake_init = root.join("__init__.py");
        std::fs::write(&fake_py, b"python-a-bytes").unwrap();
        std::fs::write(&fake_ext, b"ext-control-1490-bytes").unwrap();
        std::fs::write(&fake_init, b"__version__ = '1.49.0'\n").unwrap();
        let py_sha = crate::forge3d::sha256_file(&fake_py).unwrap();
        let ext_a_sha = crate::forge3d::sha256_file(&fake_ext).unwrap();

        let all_verified = serde_json::json!({
            "ok": true,
            "readiness": "verified",
            "version": "1.49.0",
            "adapter": "RTX 3070",
            "backend": "Vulkan",
            "pythonExecutable": fake_py.to_string_lossy(),
            "pythonExecutableSha256": py_sha,
            "forge3dFile": fake_init.to_string_lossy(),
            "nativeExtensionPath": fake_ext.to_string_lossy(),
            "nativeExtensionSha256": ext_a_sha,
            "capabilities": {
                "render.terrain_still": { "status": "verified", "probeKind": "import_and_gpu_device", "detail": "ok" },
                "render.keyed_frame": { "status": "verified", "probeKind": "contract_policy", "detail": "ok" },
                "frame.terrain_projection": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "mesh.camera_projection": { "status": "verified", "probeKind": "signature_and_behavior", "detail": "ok" },
                "io.write_hdr": { "status": "verified", "probeKind": "symbol_and_bytes", "detail": "ok" },
                "sky.hdri_backdrop": { "status": "verified", "probeKind": "validation_and_behavior", "detail": "ok" },
                "lighting.ibl_intensity": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "frame.in_memory_aov": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "aov.albedo": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "aov.normal": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "aov.depth": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "denoise.oidn_runtime": { "status": "verified", "probeKind": "runtime_probe", "detail": "ok" }
            }
        });
        let eng_control = crate::forge3d::engine_status_from_probe(
            &fake_py.to_string_lossy(),
            None,
            &all_verified,
        );
        let control_fp = eng_control.fingerprint().unwrap().to_owned();

        let fake_ext_b = root.join("_forge3d_1531.pyd");
        std::fs::write(&fake_ext_b, b"ext-public-1531-bytes").unwrap();
        let ext_b_sha = crate::forge3d::sha256_file(&fake_ext_b).unwrap();
        let limited_1531_json = serde_json::json!({
            "ok": true,
            "readiness": "limited",
            "version": "1.53.1",
            "adapter": "RTX 3070",
            "backend": "Vulkan",
            "pythonExecutable": fake_py.to_string_lossy(),
            "pythonExecutableSha256": py_sha,
            "forge3dFile": fake_init.to_string_lossy(),
            "nativeExtensionPath": fake_ext_b.to_string_lossy(),
            "nativeExtensionSha256": ext_b_sha,
            "capabilities": {
                "render.terrain_still": { "status": "verified", "probeKind": "import_and_gpu_device", "detail": "ok" },
                "render.keyed_frame": { "status": "verified", "probeKind": "contract_policy", "detail": "ok" },
                "frame.terrain_projection": { "status": "verified", "probeKind": "behavior_probe", "detail": "ok" },
                "mesh.camera_projection": { "status": "unsupported", "probeKind": "signature_and_behavior", "detail": "no camera" },
                "io.write_hdr": { "status": "unsupported", "probeKind": "symbol_and_bytes", "detail": "absent" },
                "sky.hdri_backdrop": { "status": "unsupported", "probeKind": "validation_and_behavior", "detail": "no hdri" },
                "lighting.ibl_intensity": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "hardcoded 1.0" },
                "frame.in_memory_aov": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                "aov.albedo": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                "aov.normal": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                "aov.depth": { "status": "unsupported", "probeKind": "behavior_probe", "detail": "absent" },
                "denoise.oidn_runtime": { "status": "unsupported", "probeKind": "runtime_probe", "detail": "absent" }
            }
        });
        let eng_1531 = crate::forge3d::engine_status_from_probe(
            &fake_py.to_string_lossy(),
            None,
            &limited_1531_json,
        );
        let fp_1531 = eng_1531.fingerprint().unwrap().to_owned();
        assert_ne!(control_fp, fp_1531);

        let forge = Forge3dState::new();
        // Enqueue against control engine, then switch engine to public 1.53.1 before dispatch!
        forge.set_cached_engine_for_test(eng_control);
        let handoff =
            studio_core::workspace::handoff(&snap0.project, snap0.revision, Workspace::Forge3d);
        let base_req =
            build_request(&handoff, &snap0.project.render, 320, 240, None, Vec::new()).unwrap();
        let make_ctx = |idx: usize, kind: &str| crate::render::ReceiptContext {
            job_id: format!("job-b02-{idx:02}"),
            request_id: format!("req-b02-{idx:02}"),
            session_id: snap0.session_id,
            revision: snap0.revision,
            sequence: snap0.project_sequence,
            kind: kind.to_owned(),
            sequence_id: None,
            frame_index: None,
            expected_files: vec![out_dir
                .join(format!("out_{idx:02}.png"))
                .to_string_lossy()
                .into_owned()],
        };

        // Switch cached engine before dispatch -> MUST reject with stale_session_or_engine
        forge.set_cached_engine_for_test(eng_1531);
        let mut recorded_receipts: Vec<serde_json::Value> = Vec::new();
        let switch_err = admit_export_for_session(
            &forge,
            &RenderState::new(),
            &base_req,
            "still",
            Some("final"),
            Some(&control_fp),
            &make_ctx(0, "still"),
        )
        .unwrap_err();
        let switch_json = serde_json::to_value(&switch_err).unwrap();
        assert_eq!(switch_json["code"], "stale_session_or_engine");
        assert_eq!(switch_json["status"], "stale");
        assert_eq!(switch_json["receipt"]["jobId"], "job-b02-00");
        recorded_receipts.push(serde_json::json!({
            "case": "engine_switch_between_enqueue_and_dispatch",
            "expectedCode": "stale_session_or_engine",
            "failure": switch_json,
            "dirDiff": [],
        }));

        // Crafted IPC quality="preview" on keyed-frame export -> MUST reject
        let crafted_err = admit_export_for_session(
            &forge,
            &RenderState::new(),
            &base_req,
            "keyed-frame",
            Some("preview"),
            Some(&fp_1531),
            &make_ctx(1, "keyed-frame"),
        )
        .unwrap_err();
        let crafted_json = serde_json::to_value(&crafted_err).unwrap();
        assert_eq!(crafted_json["code"], "malformed_reply");
        recorded_receipts.push(serde_json::json!({
            "case": "crafted_ipc_preview_quality_on_keyed_frame_export",
            "expectedCode": "malformed_reply",
            "failure": crafted_json,
            "dirDiff": [],
        }));

        // Basic qualified terrain still on public 1.53.1 -> ADMITTED
        let ok_basic = admit_export_for_session(
            &forge,
            &RenderState::new(),
            &base_req,
            "still",
            Some("final"),
            Some(&fp_1531),
            &make_ctx(2, "still"),
        );
        assert!(
            ok_basic.is_ok(),
            "basic qualified terrain still must pass on 1.53.1"
        );

        // Every unsupported feature case on public 1.53.1 -> REJECTED with indexed receipt & zero files
        let mut cases: Vec<(&str, RenderRequest, &str)> = Vec::new();
        let mut r_mesh = base_req.clone();
        r_mesh.meshes.push(crate::render::MeshHandoff {
            object_id: "mesh-1".to_owned(),
            name: "Tower".to_owned(),
            path: root.join("tower.glb").to_string_lossy().into_owned(),
            node: None,
            base_color: None,
            transform: [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ],
        });
        cases.push(("mesh_only_on_1531", r_mesh, "capability_unsupported"));

        let mut r_hdri = base_req.clone();
        r_hdri.environment = Some(root.join("sky.hdr").to_string_lossy().into_owned());
        cases.push(("hdri_only_on_1531", r_hdri, "capability_unsupported"));

        let mut r_ibl = base_req.clone();
        r_ibl.ibl_intensity = 0.0;
        cases.push(("ibl_zero_on_1531", r_ibl, "capability_unsupported"));

        let mut r_plate = base_req.clone();
        r_plate
            .cartography
            .push(studio_core::workspace::CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Plate".to_owned(),
                visible: true,
                kind: studio_core::workspace::CartographyLayerHandoffKind::Plate {
                    title: "T".to_owned(),
                    caption: "C".to_owned(),
                    north_arrow: true,
                    scale_bar: true,
                    legend: true,
                },
            });
        cases.push((
            "visible_plate_depth_unchecked_on_1531",
            r_plate,
            "plate_depth_unavailable",
        ));

        let mut r_denoise = base_req.clone();
        r_denoise.still_denoise = true;
        cases.push(("denoise_aovs_off_on_1531", r_denoise, "denoise_unavailable"));

        let mut r_combo = base_req.clone();
        r_combo.environment = Some(root.join("sky.hdr").to_string_lossy().into_owned());
        r_combo.meshes.push(crate::render::MeshHandoff {
            object_id: "mesh-2".to_owned(),
            name: "Cabin".to_owned(),
            path: root.join("cabin.glb").to_string_lossy().into_owned(),
            node: None,
            base_color: None,
            transform: [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
            ],
        });
        r_combo
            .cartography
            .push(studio_core::workspace::CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Plate".to_owned(),
                visible: true,
                kind: studio_core::workspace::CartographyLayerHandoffKind::Plate {
                    title: "T".to_owned(),
                    caption: "C".to_owned(),
                    north_arrow: true,
                    scale_bar: true,
                    legend: true,
                },
            });
        cases.push((
            "mesh_plus_plate_plus_hdri_on_1531",
            r_combo,
            "plate_depth_unavailable",
        ));

        for (offset, (label, req_case, exp_code)) in cases.into_iter().enumerate() {
            let idx = 3 + offset;
            let err = admit_export_for_session(
                &forge,
                &RenderState::new(),
                &req_case,
                "still",
                Some("final"),
                Some(&fp_1531),
                &make_ctx(idx, "still"),
            )
            .unwrap_err();
            let j = serde_json::to_value(&err).unwrap();
            assert_eq!(j["code"], exp_code, "case {label}: {j}");
            assert_eq!(j["outputFiles"].as_array().unwrap().len(), 0);
            assert_eq!(j["receipt"]["publishedFiles"].as_array().unwrap().len(), 0);
            assert!(j["remediation"].as_str().is_some_and(|s| !s.is_empty()));
            recorded_receipts.push(serde_json::json!({
                "case": label,
                "expectedCode": exp_code,
                "failure": j,
                "dirDiff": [],
            }));
        }

        // Assert exact zero filesystem mutations and zero project revision/history mutations
        let after_dir = dir_inventory();
        assert_eq!(before_dir, after_dir);
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"must-not-change");
        let snap1 = state.session.lock().unwrap().state().unwrap();
        assert_eq!(snap1.revision, snap0.revision);
        assert_eq!(snap1.project_sequence, snap0.project_sequence);
        assert_eq!(snap1.history_len, snap0.history_len);

        if let Ok(out_path) = std::env::var("FORGE3D_B02_EVIDENCE_OUT") {
            let payload = serde_json::json!({
                "beforeDir": before_dir,
                "afterDir": after_dir,
                "revisionBefore": snap0.revision,
                "revisionAfter": snap1.revision,
                "sequenceBefore": snap0.project_sequence,
                "sequenceAfter": snap1.project_sequence,
                "historyLenBefore": snap0.history_len,
                "historyLenAfter": snap1.history_len,
                "receipts": recorded_receipts,
            });
            std::fs::write(out_path, serde_json::to_vec_pretty(&payload).unwrap()).unwrap();
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn b05_commit_races_cancel_replacement_revision_change_and_emits_structured_receipts() {
        let root =
            std::env::temp_dir().join(format!("studio-b05-races-{}", studio_core::ids::new_id()));
        std::fs::create_dir_all(&root).unwrap();
        let sha256_bytes = |data: &[u8]| -> String {
            use sha2::Digest;
            let digest = sha2::Sha256::digest(data);
            digest.iter().map(|b| format!("{b:02x}")).collect()
        };

        let fake_py = root.join("py.exe");
        let fake_ext = root.join("_forge3d.pyd");
        let fake_init = root.join("__init__.py");
        std::fs::write(&fake_py, b"py-bytes").unwrap();
        std::fs::write(&fake_ext, b"ext-v1-bytes").unwrap();
        std::fs::write(&fake_init, b"__version__='1.49.0'\n").unwrap();
        let engine = crate::forge3d::engine_status_from_probe(
            &fake_py.to_string_lossy(),
            None,
            &serde_json::json!({
                "ok": true,
                "readiness": "verified",
                "version": "1.49.0",
                "adapter": "RTX 3070",
                "backend": "Vulkan",
                "pythonExecutable": fake_py.to_string_lossy(),
                "pythonExecutableSha256": crate::forge3d::sha256_file(&fake_py).unwrap(),
                "forge3dFile": fake_init.to_string_lossy(),
                "nativeExtensionPath": fake_ext.to_string_lossy(),
                "nativeExtensionSha256": crate::forge3d::sha256_file(&fake_ext).unwrap(),
            }),
        );
        let forge = Forge3dState::new();
        let req_caps = vec!["render.terrain_still".to_owned()];
        let beauty_bytes = make_valid_png(32, 24, 2, 8);
        let albedo_bytes = make_valid_png(32, 24, 2, 8);

        let setup_stage = |sub: &Path, job_id: &str, snap: &studio_core::SessionState| {
            std::fs::create_dir_all(sub).unwrap();
            let target = sub.join("still.png");
            let sidecar = sub.join("still.json");
            let albedo = sub.join("still_albedo.png");
            let manifest = OutputManifest {
                required: vec![target.clone(), sidecar.clone(), albedo.clone()],
                plate: None,
            };
            let ctx = crate::render::ReceiptContext {
                job_id: job_id.to_owned(),
                request_id: format!("req-{job_id}"),
                session_id: snap.session_id,
                revision: snap.revision,
                sequence: snap.project_sequence,
                kind: "still".to_owned(),
                sequence_id: None,
                frame_index: None,
                expected_files: manifest.expected_file_strings(),
            };
            let stage = StillOutput::create(&target).unwrap();
            std::fs::write(stage.root.join("still.png"), &beauty_bytes).unwrap();
            std::fs::write(stage.root.join("still_albedo.png"), &albedo_bytes).unwrap();
            let sc = serde_json::json!({
                "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
                "jobId": ctx.job_id,
                "requestId": ctx.request_id,
                "sessionId": ctx.session_id,
                "revision": ctx.revision,
                "sequence": ctx.sequence,
                "width": 32,
                "height": 24,
            });
            std::fs::write(
                stage.root.join("still.json"),
                serde_json::to_vec(&sc).unwrap(),
            )
            .unwrap();
            (target, manifest, ctx, stage)
        };

        let mut recorded: Vec<serde_json::Value> = Vec::new();

        // Race 1: Project replaced between render and locked commit -> stale_session_or_engine, 0 files
        {
            let state = AppState::new(root.join("autosave"));
            let snap = state
                .session
                .lock()
                .unwrap()
                .new_project(Some("Original".into()));
            let sub = root.join("race-replacement");
            let (target, manifest, ctx, stage) = setup_stage(&sub, "job-race-replace", &snap);
            let validation = StagedValidation {
                expected_width: 32,
                expected_height: 24,
                returned_frame: None,
                expected_job_id: &ctx.job_id,
                expected_request_id: &ctx.request_id,
                expected_session_id: ctx.session_id,
                expected_revision: ctx.revision,
                expected_sequence: ctx.sequence,
            };
            // Replace session before commit
            state
                .session
                .lock()
                .unwrap()
                .new_project(Some("Replaced".into()));
            let err = publish_under_project_lock_with(
                &state,
                &forge,
                &engine,
                &stage,
                &manifest,
                &validation,
                &ctx,
                &req_caps,
                None,
                Some(snap.project_sequence),
                |s, d| std::fs::hard_link(s, d),
            )
            .unwrap_err();
            let j = serde_json::to_value(&err).unwrap();
            assert_eq!(j["code"], "stale_session_or_engine");
            assert_eq!(j["status"], "stale");
            assert!(!target.exists());
            recorded.push(serde_json::json!({
                "case": "project_replacement_race_at_commit",
                "failure": j,
                "targetExists": target.exists(),
            }));
        }

        // Race 2: Project edited (revision bumped) between render and locked commit -> stale_session_or_engine, 0 files
        {
            let state = AppState::new(root.join("autosave"));
            let snap = state
                .session
                .lock()
                .unwrap()
                .new_project(Some("Editable".into()));
            let sub = root.join("race-revision");
            let (target, manifest, ctx, stage) = setup_stage(&sub, "job-race-rev", &snap);
            let validation = StagedValidation {
                expected_width: 32,
                expected_height: 24,
                returned_frame: None,
                expected_job_id: &ctx.job_id,
                expected_request_id: &ctx.request_id,
                expected_session_id: ctx.session_id,
                expected_revision: ctx.revision,
                expected_sequence: ctx.sequence,
            };
            // Edit project render settings to bump revision
            let mut next_render = snap.project.render.clone();
            next_render.exposure = 2.0;
            state
                .session
                .lock()
                .unwrap()
                .apply(studio_core::Command::SetRenderSettings {
                    render: next_render,
                })
                .unwrap();
            let err = publish_under_project_lock_with(
                &state,
                &forge,
                &engine,
                &stage,
                &manifest,
                &validation,
                &ctx,
                &req_caps,
                None,
                None,
                |s, d| std::fs::hard_link(s, d),
            )
            .unwrap_err();
            let j = serde_json::to_value(&err).unwrap();
            assert_eq!(j["code"], "stale_session_or_engine");
            assert!(!target.exists());
            recorded.push(serde_json::json!({
                "case": "project_revision_edit_race_at_commit",
                "failure": j,
                "targetExists": target.exists(),
            }));
        }

        // Race 3: Multi-threaded concurrent replacement MUST block while publish_under_project_lock_with holds lock
        {
            let state = std::sync::Arc::new(AppState::new(root.join("autosave")));
            let snap = state
                .session
                .lock()
                .unwrap()
                .new_project(Some("Concurrent".into()));
            let sub = root.join("race-multithreaded-lock");
            let (target, manifest, ctx, stage) = setup_stage(&sub, "job-race-mt", &snap);
            let validation = StagedValidation {
                expected_width: 32,
                expected_height: 24,
                returned_frame: None,
                expected_job_id: &ctx.job_id,
                expected_request_id: &ctx.request_id,
                expected_session_id: ctx.session_id,
                expected_revision: ctx.revision,
                expected_sequence: ctx.sequence,
            };
            let entered_link = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let replaced_during_link =
                std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let entered_clone = entered_link.clone();
            let replaced_clone = replaced_during_link.clone();
            let state_clone = state.clone();
            let replacer = std::thread::spawn(move || {
                while !entered_clone.load(std::sync::atomic::Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                state_clone
                    .session
                    .lock()
                    .unwrap()
                    .new_project(Some("ReplacementAfterCommit".into()));
                replaced_clone.store(true, std::sync::atomic::Ordering::SeqCst);
            });
            let published = publish_under_project_lock_with(
                &state,
                &forge,
                &engine,
                &stage,
                &manifest,
                &validation,
                &ctx,
                &req_caps,
                None,
                Some(snap.project_sequence),
                |s, d| {
                    entered_link.store(true, std::sync::atomic::Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_millis(40));
                    assert!(
                        !replaced_during_link.load(std::sync::atomic::Ordering::SeqCst),
                        "concurrent session replacement must NOT run while publication holds project lock"
                    );
                    std::fs::hard_link(s, d)
                },
            )
            .unwrap();
            replacer.join().unwrap();
            assert_eq!(published.len(), 3);
            assert!(target.is_file());
            assert!(replaced_during_link.load(std::sync::atomic::Ordering::SeqCst));
            let hashes: std::collections::BTreeMap<String, String> = published
                .iter()
                .map(|p| {
                    (
                        Path::new(p)
                            .file_name()
                            .unwrap()
                            .to_string_lossy()
                            .into_owned(),
                        sha256_bytes(&std::fs::read(p).unwrap()),
                    )
                })
                .collect();
            recorded.push(serde_json::json!({
                "case": "multithreaded_lock_serialized_commit_vs_replacement",
                "publishedCount": published.len(),
                "hashes": hashes,
            }));
        }

        // Race 4: Structured partial failure receipt with exact filesystem hashes (collision & I/O error)
        {
            let state = AppState::new(root.join("autosave"));
            let snap = state
                .session
                .lock()
                .unwrap()
                .new_project(Some("Partial".into()));
            let sub = root.join("race-partial-receipt");
            let (_target, manifest, ctx, stage) = setup_stage(&sub, "job-race-partial", &snap);
            let validation = StagedValidation {
                expected_width: 32,
                expected_height: 24,
                returned_frame: None,
                expected_job_id: &ctx.job_id,
                expected_request_id: &ctx.request_id,
                expected_session_id: ctx.session_id,
                expected_revision: ctx.revision,
                expected_sequence: ctx.sequence,
            };
            let sentinel = b"pre-existing-companion-must-survive";
            let sentinel_sha = sha256_bytes(sentinel);
            let call = std::cell::Cell::new(0usize);
            let colliding_path = std::cell::RefCell::new(None::<PathBuf>);
            let err = publish_under_project_lock_with(
                &state,
                &forge,
                &engine,
                &stage,
                &manifest,
                &validation,
                &ctx,
                &req_caps,
                None,
                Some(snap.project_sequence),
                |s, d| {
                    let c = call.get();
                    call.set(c + 1);
                    if c == 1 {
                        std::fs::write(d, sentinel)?;
                        *colliding_path.borrow_mut() = Some(d.to_path_buf());
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::AlreadyExists,
                            "destination already exists",
                        ));
                    }
                    std::fs::hard_link(s, d)
                },
            )
            .unwrap_err();
            let j = serde_json::to_value(&err).unwrap();
            assert_eq!(j["status"], "partial");
            assert_eq!(j["code"], "destination_collision");
            let published_arr = j["outputFiles"].as_array().unwrap();
            assert_eq!(published_arr.len(), 1);
            let p0 = published_arr[0].as_str().unwrap();
            let p0_sha = sha256_bytes(&std::fs::read(p0).unwrap());
            let col_p = colliding_path.borrow().clone().unwrap();
            let col_sha = sha256_bytes(&std::fs::read(&col_p).unwrap());
            assert_eq!(col_sha, sentinel_sha);
            recorded.push(serde_json::json!({
                "case": "structured_partial_publication_collision_receipt",
                "failure": j,
                "publishedFileSha256": { p0: p0_sha },
                "preExistingSentinelSha256Before": sentinel_sha,
                "preExistingSentinelSha256After": col_sha,
            }));
        }

        // Race 5: Engine native extension bytes mutated on disk before commit -> stale_session_or_engine, 0 files
        {
            let state = AppState::new(root.join("autosave"));
            let snap = state
                .session
                .lock()
                .unwrap()
                .new_project(Some("EngineMutated".into()));
            let sub = root.join("race-engine-bytes");
            let (target, manifest, ctx, stage) = setup_stage(&sub, "job-race-eng", &snap);
            let validation = StagedValidation {
                expected_width: 32,
                expected_height: 24,
                returned_frame: None,
                expected_job_id: &ctx.job_id,
                expected_request_id: &ctx.request_id,
                expected_session_id: ctx.session_id,
                expected_revision: ctx.revision,
                expected_sequence: ctx.sequence,
            };
            std::fs::write(&fake_ext, b"ext-v1-MODIFIED-BYTES").unwrap();
            let err = publish_under_project_lock_with(
                &state,
                &forge,
                &engine,
                &stage,
                &manifest,
                &validation,
                &ctx,
                &req_caps,
                None,
                Some(snap.project_sequence),
                |s, d| std::fs::hard_link(s, d),
            )
            .unwrap_err();
            let j = serde_json::to_value(&err).unwrap();
            assert_eq!(j["code"], "stale_session_or_engine");
            assert!(!target.exists());
            recorded.push(serde_json::json!({
                "case": "engine_binary_byte_change_before_commit",
                "failure": j,
                "targetExists": target.exists(),
            }));
        }

        if let Ok(out_path) = std::env::var("FORGE3D_B05_EVIDENCE_OUT") {
            std::fs::write(
                out_path,
                serde_json::to_vec_pretty(&serde_json::json!({ "races": recorded })).unwrap(),
            )
            .unwrap();
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d01_upgrade_and_rollback_preserve_saves_assets_history_and_quality() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-d01-upgrade-rollback-{}",
            studio_core::ids::new_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let save_path = root.join("alps-project.f3d");
        let hdr_path = root.join("studio.hdr");
        let mesh_path = root.join("chalet.glb");
        std::fs::write(
            &hdr_path,
            b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n\x00\x00\x00\x00",
        )
        .unwrap();
        std::fs::write(&mesh_path, b"glTF-placeholder").unwrap();

        let state = AppState::new(root.join("autosave"));
        let mut project = studio_core::Project::new("UpgradeRollback");
        let hdr_asset = studio_core::Asset {
            id: studio_core::ids::new_id(),
            name: "studio.hdr".to_owned(),
            path: hdr_path.to_string_lossy().into_owned(),
            kind: studio_core::AssetKind::Hdr,
            byte_size: 48,
        };
        let mesh_asset = studio_core::Asset {
            id: studio_core::ids::new_id(),
            name: "chalet.glb".to_owned(),
            path: mesh_path.to_string_lossy().into_owned(),
            kind: studio_core::AssetKind::Glb,
            byte_size: 16,
        };
        project.assets.push(hdr_asset.clone());
        project.assets.push(mesh_asset.clone());
        project.render.environment = Some(hdr_asset.id);
        project.render.ibl_intensity = 0.65;
        project.render.sky = true;
        project.render.sky_model = studio_core::SkyModel::Preetham;
        project.render.shadows = true;
        project.render.still_denoise = true;
        project.render.still_aov.albedo = true;
        project.render.still_aov.normal = true;
        project.render.still_aov.depth = true;

        let orig_exposure = project.render.exposure;
        let mut render_next = project.render.clone();
        render_next.exposure = orig_exposure + 0.45;

        {
            let mut sess = state.session.lock().unwrap();
            sess.publish_project(studio_core::Editor::new(project.clone()));
            sess.apply(studio_core::Command::SetRenderSettings {
                render: render_next.clone(),
            })
            .unwrap();
            sess.save_project(Some(save_path.clone())).unwrap();
        }
        let saved_bytes_before = std::fs::read(&save_path).unwrap();

        // Helper to build distinct verified candidate, pinned control, and limited statuses
        // using the REAL bound native extension SHA-256 digests (D01).
        let make_status = |profile: &str, version: &str, native_sha: &str, full: bool| {
            let mut caps = serde_json::Map::new();
            for cap in crate::forge3d::CONTRACT_CAPABILITIES {
                let st = if full || matches!(cap, "render.terrain_still" | "render.keyed_frame") {
                    "verified"
                } else {
                    "unsupported"
                };
                caps.insert(
                    cap.to_owned(),
                    serde_json::json!({"status": st, "probeKind": "behavior_probe", "detail": st}),
                );
            }
            crate::forge3d::engine_status_from_probe(
                &format!("C:/envs/{profile}/python.exe"),
                None,
                &serde_json::json!({
                    "ok": true,
                    "version": version,
                    "adapterProfile": format!("forge3d.adapter.v1/{profile}"),
                    "nativeExtensionPath": format!("C:/envs/{profile}/_forge3d.pyd"),
                    "nativeExtensionSha256": native_sha,
                    "adapter": "RTX 5060",
                    "backend": "Vulkan",
                    "capabilities": caps,
                    "detail": profile
                }),
            )
        };

        let candidate = make_status(
            "candidate-mapscene-frame",
            "1.53.1",
            crate::forge3d::C07_CANDIDATE_NATIVE_SHA256,
            true,
        );
        let limited = make_status(
            "public-1.53-limited",
            "1.53.1",
            crate::forge3d::PUBLIC_1531_NATIVE_SHA256,
            false,
        );
        let control = make_status(
            "pinned-control",
            "1.49.0",
            crate::forge3d::PINNED_CONTROL_NATIVE_SHA256,
            true,
        );
        assert_eq!(
            candidate.readiness,
            crate::forge3d::EngineReadiness::Verified
        );
        assert_eq!(limited.readiness, crate::forge3d::EngineReadiness::Limited);
        assert_eq!(control.readiness, crate::forge3d::EngineReadiness::Verified);

        let (handoff, snap_settings, snap_rev, snap_seq, snap_sid) = {
            let sess = state.session.lock().unwrap();
            let snap = sess.state().unwrap();
            (
                studio_core::workspace::handoff(&snap.project, snap.revision, Workspace::Forge3d),
                snap.project.render.clone(),
                snap.revision,
                snap.project_sequence,
                snap.session_id,
            )
        };
        assert!(handoff.environment.is_some());

        // Switching from candidate -> limited -> control exercises real admission policy:
        // downgrade NEVER inherits capabilities and NEVER silently switches engines.
        let req_caps = [
            "render.terrain_still",
            "sky.hdri_backdrop",
            "lighting.ibl_intensity",
            "denoise.oidn_runtime",
            "aov.albedo",
        ];
        for cap in &req_caps[1..] {
            assert!(
                !limited.is_capability_verified(cap),
                "downgrade to limited engine must NOT inherit {cap}"
            );
        }
        let mut fake_req = build_request(
            &studio_core::workspace::handoff(
                &studio_core::Project::starter(
                    "Dem",
                    Some(studio_core::TerrainSeed {
                        title: Some("Dem".to_owned()),
                        name: "d.tif".to_owned(),
                        path: root.join("d.tif").to_string_lossy().into_owned(),
                        byte_size: 1024,
                        dimensions: Some([64, 64]),
                        elevation_range: Some([0.0, 100.0]),
                        world_origin_xz: None,
                        world_span_xz: Some([1000.0, 1000.0]),
                        span_metres_per_unit: None,
                        overlay: None,
                    }),
                ),
                snap_rev,
                Workspace::Forge3d,
            ),
            &snap_settings,
            256,
            256,
            None,
            Vec::new(),
        )
        .unwrap();
        fake_req.environment = handoff.environment.as_ref().map(|e| e.path.clone());
        let admit_ctx = crate::render::ReceiptContext {
            job_id: "job-d01-switch".to_owned(),
            request_id: "req-d01-switch".to_owned(),
            session_id: snap_sid,
            revision: snap_rev,
            sequence: snap_seq,
            kind: "still".to_owned(),
            sequence_id: None,
            frame_index: None,
            expected_files: vec!["still.png".to_owned()],
        };
        assert!(
            crate::render::admit_render_request(
                &candidate,
                &fake_req,
                "still",
                "final",
                candidate.fingerprint(),
                &admit_ctx,
            )
            .admitted
        );
        let downgraded_stale = crate::render::admit_render_request(
            &limited,
            &fake_req,
            "still",
            "final",
            candidate.fingerprint(),
            &admit_ctx,
        );
        assert!(!downgraded_stale.admitted);
        assert_eq!(
            downgraded_stale.error.as_ref().unwrap().code,
            "stale_session_or_engine"
        );
        let downgraded_cap = crate::render::admit_render_request(
            &limited,
            &fake_req,
            "still",
            "final",
            limited.fingerprint(),
            &admit_ctx,
        );
        assert!(!downgraded_cap.admitted);
        assert_eq!(
            downgraded_cap.error.as_ref().unwrap().code,
            "denoise_unavailable"
        );
        assert!(
            downgraded_cap
                .missing_capabilities
                .contains(&"denoise.oidn_runtime".to_owned()),
            "missing capabilities must enumerate unverified features: {:?}",
            downgraded_cap.missing_capabilities
        );
        assert!(
            crate::render::admit_render_request(
                &control,
                &fake_req,
                "still",
                "final",
                control.fingerprint(),
                &admit_ctx,
            )
            .admitted
        );
        assert_ne!(candidate.fingerprint(), limited.fingerprint());
        assert_ne!(candidate.fingerprint(), control.fingerprint());

        // Undo & redo history survives intact across upgrade/rollback and reopen.
        {
            let mut sess = state.session.lock().unwrap();
            sess.undo().unwrap();
            assert!((sess.state().unwrap().project.render.exposure - orig_exposure).abs() < 1e-6);
            sess.redo().unwrap();
            assert!(
                (sess.state().unwrap().project.render.exposure - (orig_exposure + 0.45)).abs()
                    < 1e-6
            );
        }

        // Reopen from disk: exact project settings, assets, and bytes preserved.
        let reopened_state = AppState::new(root.join("autosave2"));
        {
            let mut sess = reopened_state.session.lock().unwrap();
            sess.open_project(&save_path).unwrap();
            let snap = sess.state().unwrap();
            assert_eq!(snap.project.assets.len(), 2);
            assert_eq!(
                snap.project.render.sky_model,
                studio_core::SkyModel::Preetham
            );
            assert!((snap.project.render.ibl_intensity - 0.65).abs() < 1e-6);
            assert!(snap.project.render.still_denoise);
            assert!(snap.project.render.still_aov.albedo);
            assert!(snap.project.render.still_aov.normal);
            assert!(snap.project.render.still_aov.depth);
            assert!((snap.project.render.exposure - (orig_exposure + 0.45)).abs() < 1e-6);
        }
        assert_eq!(std::fs::read(&save_path).unwrap(), saved_bytes_before);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d02_scene_meshes_honors_transformed_parent_and_excludes_hidden_parent_or_subject() {
        let mut project = studio_core::Project::starter(
            "ParentChainMeshes",
            Some(studio_core::TerrainSeed {
                title: Some("Anvil".to_owned()),
                name: "dem.tif".to_owned(),
                path: "C:/assets/dem.tif".to_owned(),
                byte_size: 1024,
                dimensions: Some([512, 512]),
                elevation_range: Some([0.0, 100.0]),
                world_origin_xz: None,
                world_span_xz: Some([1000.0, 1000.0]),
                span_metres_per_unit: None,
                overlay: None,
            }),
        );
        let mesh_asset = studio_core::Asset {
            id: studio_core::ids::new_id(),
            name: "tower.glb".to_owned(),
            path: "C:/assets/tower.glb".to_owned(),
            kind: studio_core::AssetKind::Glb,
            byte_size: 128,
        };
        project.assets.push(mesh_asset.clone());

        let visible_parent = studio_core::ids::new_id();
        let hidden_parent = studio_core::ids::new_id();
        let child_visible = studio_core::ids::new_id();
        let child_under_hidden = studio_core::ids::new_id();
        let self_hidden = studio_core::ids::new_id();

        project.scene.objects.push(studio_core::SceneObject {
            id: visible_parent,
            name: "VisibleParent".to_owned(),
            kind: studio_core::ObjectKind::Mesh(studio_core::MeshObject::primitive(
                studio_core::Primitive::Cube { size: 1.0 },
            )),
            parent: None,
            visible: true,
            locked: false,
            transform: studio_core::Transform {
                translation: studio_core::Vec3::new(5.0, 1.0, -2.0),
                rotation_deg: studio_core::Vec3::new(0.0, 90.0, 0.0),
                scale: studio_core::Vec3::ONE,
            },
        });
        project.scene.objects.push(studio_core::SceneObject {
            id: hidden_parent,
            name: "HiddenParent".to_owned(),
            kind: studio_core::ObjectKind::Mesh(studio_core::MeshObject::primitive(
                studio_core::Primitive::Cube { size: 1.0 },
            )),
            parent: None,
            visible: false,
            locked: false,
            transform: studio_core::Transform::default(),
        });
        project.scene.objects.push(studio_core::SceneObject {
            id: child_visible,
            name: "VisibleChild".to_owned(),
            kind: studio_core::ObjectKind::Mesh(studio_core::MeshObject::gltf(mesh_asset.id, None)),
            parent: Some(visible_parent),
            visible: true,
            locked: false,
            transform: studio_core::Transform {
                translation: studio_core::Vec3::new(2.0, 0.0, 0.0),
                rotation_deg: studio_core::Vec3::ZERO,
                scale: studio_core::Vec3::ONE,
            },
        });
        project.scene.objects.push(studio_core::SceneObject {
            id: child_under_hidden,
            name: "UnderHiddenParent".to_owned(),
            kind: studio_core::ObjectKind::Mesh(studio_core::MeshObject::gltf(mesh_asset.id, None)),
            parent: Some(hidden_parent),
            visible: true,
            locked: false,
            transform: studio_core::Transform::default(),
        });
        project.scene.objects.push(studio_core::SceneObject {
            id: self_hidden,
            name: "SelfHidden".to_owned(),
            kind: studio_core::ObjectKind::Mesh(studio_core::MeshObject::gltf(mesh_asset.id, None)),
            parent: Some(visible_parent),
            visible: false,
            locked: false,
            transform: studio_core::Transform::default(),
        });

        let meshes = scene_meshes(&project);
        if let Some(dir) = std::env::var_os("STUDIO_D_CAPTURES") {
            // Keep the hidden subjects in the scene. The translated parent
            // separates two visible quads in the Fuji contract camera.
            let mut pair_project = project.clone();
            for object in &mut pair_project.scene.objects {
                if object.id == visible_parent {
                    object.transform.translation = studio_core::Vec3::new(-24.0, 0.0, -28.0);
                    object.transform.rotation_deg = studio_core::Vec3::ZERO;
                } else if object.id == child_visible {
                    object.transform.translation = studio_core::Vec3::ZERO;
                    object.transform.scale = studio_core::Vec3::new(24.0, 24.0, 24.0);
                }
            }
            let mut twin = pair_project.scene.object(child_visible).unwrap().clone();
            twin.id = studio_core::ids::new_id();
            twin.transform.translation.x = 48.0;
            pair_project.scene.objects.push(twin);
            let mut pair = scene_meshes(&pair_project);
            pair.retain(|mesh| mesh.object_id != visible_parent.to_string());
            assert_eq!(pair.len(), 2);
            std::fs::write(
                Path::new(&dir).join("parent-meshes.json"),
                serde_json::to_vec_pretty(&pair).unwrap(),
            )
            .unwrap();
        }
        assert_eq!(
            meshes
                .iter()
                .map(|mesh| mesh.object_id.clone())
                .collect::<Vec<_>>(),
            [visible_parent.to_string(), child_visible.to_string()],
            "hidden subject and hidden parent descendants must be excluded"
        );
        let terrain_obj = project.visible_terrain_object().unwrap();
        let expected = studio_core::workspace::mesh_render_matrix_in_scene(
            &project.scene,
            project.scene.object(child_visible).unwrap(),
            terrain_obj.terrain().unwrap(),
            &terrain_obj.transform,
        )
        .unwrap();
        let local_only = studio_core::workspace::mesh_render_matrix_with_placement(
            &project.scene.object(child_visible).unwrap().transform,
            terrain_obj.terrain().unwrap(),
            &terrain_obj.transform,
        )
        .unwrap();
        assert_eq!(meshes[1].transform, expected);
        assert_ne!(
            meshes[1].transform, local_only,
            "parent transform must be reflected in handoff matrix"
        );
    }

    #[test]
    fn built_in_shapes_are_handed_over_with_their_size_and_colour() {
        use studio_core::{MeshObject, ObjectKind, Primitive};

        let mut project = studio_core::Project::starter(
            "Shapes",
            Some(studio_core::TerrainSeed {
                title: None,
                name: "dem.tif".to_owned(),
                path: "C:/assets/dem.tif".to_owned(),
                byte_size: 1024,
                dimensions: Some([512, 512]),
                elevation_range: Some([0.0, 100.0]),
                world_origin_xz: None,
                world_span_xz: Some([1200.0, 1200.0]),
                span_metres_per_unit: None,
                overlay: None,
            }),
        );
        for primitive in [
            Primitive::Cube { size: 2.0 },
            Primitive::Sphere { radius: 1.5 },
            Primitive::Plane { size: 4.0 },
        ] {
            project.scene.objects.push(studio_core::SceneObject {
                id: studio_core::ids::new_id(),
                name: "Shape".to_owned(),
                kind: ObjectKind::Mesh(MeshObject {
                    material: studio_core::Material {
                        base_color: [0.8, 0.1, 0.05],
                        ..Default::default()
                    },
                    ..MeshObject::primitive(primitive)
                }),
                parent: None,
                visible: true,
                locked: false,
                transform: studio_core::Transform {
                    translation: studio_core::Vec3::new(1.0, 0.0, 0.0),
                    ..Default::default()
                },
            });
        }

        // 1200 m across 12 viewport units: one unit is 100 m.
        let meshes = scene_meshes(&project);
        assert_eq!(
            serde_json::to_value(&meshes[0]).unwrap()["baseColor"],
            serde_json::json!([0.8_f32, 0.1_f32, 0.05_f32])
        );
        let handed: Vec<_> = meshes
            .into_iter()
            .map(|mesh| (mesh.path, mesh.transform[0], mesh.transform[3]))
            .collect();
        assert_eq!(
            handed,
            [
                ("primitive:cube".to_owned(), 200.0, 100.0),
                ("primitive:sphere".to_owned(), 300.0, 100.0),
                ("primitive:plane".to_owned(), 400.0, 100.0),
            ],
            "the size scales the shape, not its position"
        );
    }

    #[test]
    fn d02_preview_still_saved_reopened_and_keyed_frame_carry_identical_pose_and_lighting() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-d02-consistency-{}",
            studio_core::ids::new_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let save_path = root.join("consistent.f3d");

        let mut project = studio_core::Project::starter(
            "Consistent",
            Some(studio_core::TerrainSeed {
                title: Some("Anvil".to_owned()),
                name: "dem.tif".to_owned(),
                path: root.join("dem.tif").to_string_lossy().into_owned(),
                byte_size: 1024,
                dimensions: Some([512, 512]),
                elevation_range: Some([200.0, 2200.0]),
                world_origin_xz: None,
                world_span_xz: Some([10_000.0, 10_000.0]),
                span_metres_per_unit: None,
                overlay: None,
            }),
        );
        let hdr_asset = studio_core::Asset {
            id: studio_core::ids::new_id(),
            name: "env.hdr".to_owned(),
            path: root.join("env.hdr").to_string_lossy().into_owned(),
            kind: studio_core::AssetKind::Hdr,
            byte_size: 64,
        };
        project.assets.push(hdr_asset.clone());
        project.render.environment = Some(hdr_asset.id);
        project.render.ibl_intensity = 0.85;
        project.render.sky = true;
        project.render.sky_model = studio_core::SkyModel::Hosek;
        project.render.exposure = 1.15;

        let make_payload = |p: &studio_core::Project, quality: &str, out: Option<&str>| {
            let h = studio_core::workspace::handoff(p, 1, Workspace::Forge3d);
            let v = studio_core::workspace::camera_render_view(p);
            let req = build_request(&h, &p.render, 320, 200, v.as_ref(), scene_meshes(p)).unwrap();
            req.to_payload(quality, out)
        };

        // Add a real keyframe track moving the sun at frame 15 while keeping frame 0 at the base pose.
        let sun_id = project
            .scene
            .objects
            .iter()
            .find(|o| matches!(o.kind, studio_core::ObjectKind::Light(_)))
            .unwrap()
            .id;
        let base_sun_rot_y = project
            .scene
            .object(sun_id)
            .unwrap()
            .transform
            .rotation_deg
            .y;
        project
            .timeline
            .tracks
            .push(studio_core::timeline::ObjectTrack {
                object_id: sun_id,
                channels: vec![studio_core::timeline::ChannelKeys {
                    channel: studio_core::timeline::Channel::RotationY,
                    keys: vec![
                        studio_core::timeline::Keyframe {
                            frame: 0,
                            value: base_sun_rot_y,
                            interpolation: studio_core::timeline::Interpolation::Linear,
                        },
                        studio_core::timeline::Keyframe {
                            frame: 15,
                            value: base_sun_rot_y + 45.0,
                            interpolation: studio_core::timeline::Interpolation::Linear,
                        },
                    ],
                }],
            });

        // Distinct quality modes: preview uses "preview" (no output file), final paths use "final" (with output file).
        let preview_payload = make_payload(&project, "preview", None);
        let still_payload = make_payload(&project, "final", Some("C:/out/still.png"));
        assert_eq!(preview_payload["quality"]["mode"], "preview");
        assert_eq!(still_payload["quality"]["mode"], "final");

        // Save and reopen
        {
            let state = AppState::new(root.join("autosave"));
            let mut sess = state.session.lock().unwrap();
            sess.publish_project(studio_core::Editor::new(project.clone()));
            sess.save_project(Some(save_path.clone())).unwrap();
        }
        let reopened = {
            let state = AppState::new(root.join("autosave2"));
            let mut sess = state.session.lock().unwrap();
            sess.open_project(&save_path).unwrap();
            sess.state().unwrap().project
        };
        let reopened_payload = make_payload(&reopened, "final", Some("C:/out/reopened.png"));

        // Keyed frame 0 (must match preview/still/reopened) and keyed frame 15 (must advance sun azimuth)
        let mut keyed0 = reopened.clone();
        studio_core::timeline::evaluate(&mut keyed0, 0.0);
        let keyed0_payload = make_payload(&keyed0, "final", Some("C:/out/frame_0000.png"));

        let mut keyed15 = reopened.clone();
        studio_core::timeline::evaluate(&mut keyed15, 15.0);
        let keyed15_payload = make_payload(&keyed15, "final", Some("C:/out/frame_0015.png"));

        for key in [
            "camera",
            "sun",
            "environmentBackgroundIntensity",
            "environment",
            "iblIntensity",
            "exposure",
            "meshes",
        ] {
            assert_eq!(
                preview_payload[key], still_payload[key],
                "preview vs still mismatch on {key}"
            );
            assert_eq!(
                still_payload[key], reopened_payload[key],
                "still vs reopened mismatch on {key}"
            );
            assert_eq!(
                still_payload[key], keyed0_payload[key],
                "still vs keyed0 mismatch on {key}"
            );
        }
        for field in [
            "sky",
            "skyModel",
            "skyExposure",
            "skyTurbidity",
            "skyGroundAlbedo",
        ] {
            let expected = &still_payload["quality"][field];
            assert!(!expected.is_null(), "missing quality.{field}");
            for payload in [&preview_payload, &reopened_payload, &keyed0_payload] {
                assert_eq!(&payload["quality"][field], expected);
            }
        }
        if let Some(dir) = std::env::var_os("STUDIO_D_CAPTURES") {
            std::fs::write(Path::new(&dir).join("poses.json"), serde_json::to_vec_pretty(
                &serde_json::json!({"preview":preview_payload, "still":still_payload,
                    "reopened":reopened_payload, "keyed":keyed0_payload, "animated":keyed15_payload})
            ).unwrap()).unwrap();
        }
        assert_ne!(
            keyed0_payload["sun"], keyed15_payload["sun"],
            "keyed frame 15 must advance animated sun lighting"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d03_separate_plate_and_aov_publication_validates_distinct_dimensions_and_atomic_commit() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-d03-separate-pub-{}",
            studio_core::ids::new_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let fake_py = root.join("python.exe");
        let fake_pkg = root.join("__init__.py");
        let fake_ext = root.join("_forge3d.pyd");
        std::fs::write(&fake_py, b"py").unwrap();
        std::fs::write(&fake_pkg, b"__version__ = '1.53.1'\n").unwrap();
        std::fs::write(&fake_ext, b"ext").unwrap();
        let engine = crate::forge3d::engine_status_from_probe(
            fake_py.to_str().unwrap(),
            None,
            &serde_json::json!({
                "ok": true,
                "version": "1.53.1",
                "pythonExecutable": fake_py.to_str().unwrap(),
                "forge3dFile": fake_pkg.to_str().unwrap(),
                "nativeExtensionPath": fake_ext.to_str().unwrap(),
                "adapter": "TestGPU",
                "backend": "Vulkan",
                "detail": "ok"
            }),
        );
        let forge = Forge3dState::new();
        let render = RenderState::new();
        let state = AppState::new(root.join("autosave"));
        let snap = state
            .session
            .lock()
            .unwrap()
            .new_project(Some("PlateAovPub".into()));

        let dest_dir = root.join("exports");
        std::fs::create_dir_all(&dest_dir).unwrap();
        let target = dest_dir.join("scene.png");
        let manifest = OutputManifest {
            required: vec![
                target.clone(),
                dest_dir.join("scene.json"),
                dest_dir.join("scene_albedo.png"),
                dest_dir.join("scene_normal.png"),
                dest_dir.join("scene_depth.png"),
            ],
            plate: Some(dest_dir.join("scene_plate.png")),
        };
        let stage = StillOutput::create(&target).unwrap();
        let ctx = crate::render::ReceiptContext {
            job_id: "job-d03-pub".to_owned(),
            request_id: "req-d03-pub".to_owned(),
            session_id: snap.session_id,
            revision: snap.revision,
            sequence: snap.project_sequence,
            kind: "still".to_owned(),
            sequence_id: None,
            frame_index: None,
            expected_files: manifest.expected_file_strings(),
        };
        let beauty_png = make_valid_png(64, 48, 2, 8);
        let plate_png = make_valid_png(80, 68, 2, 8); // distinct larger cartographic plate canvas
        std::fs::write(stage.root.join("scene.png"), &beauty_png).unwrap();
        std::fs::write(stage.root.join("scene_albedo.png"), &beauty_png).unwrap();
        std::fs::write(stage.root.join("scene_normal.png"), &beauty_png).unwrap();
        std::fs::write(stage.root.join("scene_depth.png"), &beauty_png).unwrap();
        std::fs::write(stage.root.join("scene_plate.png"), &plate_png).unwrap();
        std::fs::write(
            stage.root.join("scene.json"),
            serde_json::to_vec(&serde_json::json!({
                "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
                "jobId": ctx.job_id,
                "requestId": ctx.request_id,
                "sessionId": ctx.session_id,
                "revision": ctx.revision,
                "sequence": ctx.sequence,
                "width": 64,
                "height": 48,
            }))
            .unwrap(),
        )
        .unwrap();

        let validation = StagedValidation {
            expected_width: 64,
            expected_height: 48,
            returned_frame: None,
            expected_job_id: &ctx.job_id,
            expected_request_id: &ctx.request_id,
            expected_session_id: ctx.session_id,
            expected_revision: ctx.revision,
            expected_sequence: ctx.sequence,
        };
        let req_caps = vec![
            "render.terrain_still".to_owned(),
            "aov.albedo".to_owned(),
            "aov.normal".to_owned(),
            "aov.depth".to_owned(),
        ];
        let published = publish_under_project_lock_guarded(
            &state,
            &forge,
            &engine,
            &stage,
            &manifest,
            &validation,
            &ctx,
            &req_caps,
            None,
            Some(snap.project_sequence),
            Some((&render, render.current_generation())),
            |s, d| std::fs::hard_link(s, d),
        )
        .expect("beauty + 3 AOVs + sidecar + separate larger plate must publish cleanly");
        assert_eq!(published.len(), 6);
        assert!(dest_dir.join("scene.png").is_file());
        assert!(dest_dir.join("scene_albedo.png").is_file());
        assert!(dest_dir.join("scene_normal.png").is_file());
        assert!(dest_dir.join("scene_depth.png").is_file());
        assert!(dest_dir.join("scene_plate.png").is_file());
        assert!(dest_dir.join("scene.json").is_file());

        // Mismatched AOV dimension must fail validation with ZERO files published!
        let bad_dir = root.join("exports_bad");
        std::fs::create_dir_all(&bad_dir).unwrap();
        let bad_target = bad_dir.join("bad.png");
        let bad_manifest = OutputManifest {
            required: vec![
                bad_target.clone(),
                bad_dir.join("bad.json"),
                bad_dir.join("bad_depth.png"),
            ],
            plate: None,
        };
        let bad_stage = StillOutput::create(&bad_target).unwrap();
        std::fs::write(bad_stage.root.join("bad.png"), &beauty_png).unwrap();
        std::fs::write(bad_stage.root.join("bad_depth.png"), &plate_png).unwrap(); // wrong dims (80x68 != 64x48)
        std::fs::write(
            bad_stage.root.join("bad.json"),
            serde_json::to_vec(&serde_json::json!({
                "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
                "jobId": ctx.job_id,
                "requestId": ctx.request_id,
                "sessionId": ctx.session_id,
                "revision": ctx.revision,
                "sequence": ctx.sequence,
                "width": 64,
                "height": 48,
            }))
            .unwrap(),
        )
        .unwrap();
        let bad_err = publish_under_project_lock_guarded(
            &state,
            &forge,
            &engine,
            &bad_stage,
            &bad_manifest,
            &validation,
            &ctx,
            &req_caps,
            None,
            Some(snap.project_sequence),
            Some((&render, render.current_generation())),
            |s, d| std::fs::hard_link(s, d),
        )
        .unwrap_err();
        let bad_j = serde_json::to_value(&bad_err).unwrap();
        assert_eq!(bad_j["code"], "malformed_reply");
        drop(bad_stage);
        assert!(
            std::fs::read_dir(&bad_dir).unwrap().next().is_none(),
            "mismatched AOV dimensions must publish zero files"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d04_cancellation_during_publication_blocks_writes_and_retry_policy() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-d04-pub-cancel-{}",
            studio_core::ids::new_id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let fake_py = root.join("python.exe");
        let fake_pkg = root.join("__init__.py");
        let fake_ext = root.join("_forge3d.pyd");
        std::fs::write(&fake_py, b"py").unwrap();
        std::fs::write(&fake_pkg, b"__version__ = '1.53.1'\n").unwrap();
        std::fs::write(&fake_ext, b"ext").unwrap();
        let engine = crate::forge3d::engine_status_from_probe(
            fake_py.to_str().unwrap(),
            None,
            &serde_json::json!({
                "ok": true,
                "version": "1.53.1",
                "pythonExecutable": fake_py.to_str().unwrap(),
                "forge3dFile": fake_pkg.to_str().unwrap(),
                "nativeExtensionPath": fake_ext.to_str().unwrap(),
                "adapter": "TestGPU",
                "backend": "Vulkan",
                "detail": "ok"
            }),
        );
        let forge = Forge3dState::new();
        let render = RenderState::new();
        let state = AppState::new(root.join("autosave"));
        let snap = state
            .session
            .lock()
            .unwrap()
            .new_project(Some("CancelPub".into()));

        let dest_dir = root.join("exports");
        std::fs::create_dir_all(&dest_dir).unwrap();
        let target = dest_dir.join("cancelled.png");
        let sidecar = dest_dir.join("cancelled.json");
        let albedo = dest_dir.join("cancelled_albedo.png");
        let manifest = OutputManifest {
            required: vec![target.clone(), sidecar.clone(), albedo.clone()],
            plate: None,
        };
        let stage = StillOutput::create(&target).unwrap();
        let ctx = crate::render::ReceiptContext {
            job_id: "job-cancel-pub".to_owned(),
            request_id: "req-cancel-pub".to_owned(),
            session_id: snap.session_id,
            revision: snap.revision,
            sequence: snap.project_sequence,
            kind: "still".to_owned(),
            sequence_id: None,
            frame_index: None,
            expected_files: manifest.expected_file_strings(),
        };
        let png = make_valid_png(32, 24, 2, 8);
        std::fs::write(stage.root.join("cancelled.png"), &png).unwrap();
        std::fs::write(stage.root.join("cancelled_albedo.png"), &png).unwrap();
        std::fs::write(
            stage.root.join("cancelled.json"),
            serde_json::to_vec(&serde_json::json!({
                "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
                "jobId": ctx.job_id,
                "requestId": ctx.request_id,
                "sessionId": ctx.session_id,
                "revision": ctx.revision,
                "sequence": ctx.sequence,
                "width": 32,
                "height": 24,
            }))
            .unwrap(),
        )
        .unwrap();

        let captured_gen = render.current_generation();
        // Cancel arrives right before publication commit!
        render.stop();
        let validation = StagedValidation {
            expected_width: 32,
            expected_height: 24,
            returned_frame: None,
            expected_job_id: &ctx.job_id,
            expected_request_id: &ctx.request_id,
            expected_session_id: ctx.session_id,
            expected_revision: ctx.revision,
            expected_sequence: ctx.sequence,
        };
        let req_caps = vec!["render.terrain_still".to_owned()];
        let err = publish_under_project_lock_guarded(
            &state,
            &forge,
            &engine,
            &stage,
            &manifest,
            &validation,
            &ctx,
            &req_caps,
            None,
            Some(snap.project_sequence),
            Some((&render, captured_gen)),
            |s, d| std::fs::hard_link(s, d),
        )
        .unwrap_err();
        let j = serde_json::to_value(&err).unwrap();
        assert_eq!(j["code"], "cancelled");
        assert_eq!(j["status"], "cancelled");
        assert!(!target.exists(), "cancelled publish must write ZERO files");
        assert!(!dest_dir.join("cancelled.json").exists());
        assert!(!dest_dir.join("cancelled_albedo.png").exists());

        // Case B (D04 Defect 2): Multi-threaded cancellation MID-PUBLICATION LOOP!
        // File 1 links while holding `publish_gate`; another thread calls `render.stop()` and
        // waits for `publish_gate` before returning cancel ACK. ZERO new files may be written
        // AFTER `stop()` returns, and the receipt preserves the exact partial file already linked!
        {
            let render_arc = std::sync::Arc::new(RenderState::new());
            let mid_dir = root.join("exports_mid_cancel");
            std::fs::create_dir_all(&mid_dir).unwrap();
            let mid_target = mid_dir.join("mid.png");
            let mid_sidecar = mid_dir.join("mid.json");
            let mid_albedo = mid_dir.join("mid_albedo.png");
            let mid_manifest = OutputManifest {
                required: vec![mid_target.clone(), mid_sidecar.clone(), mid_albedo.clone()],
                plate: None,
            };
            let mid_stage = StillOutput::create(&mid_target).unwrap();
            std::fs::write(mid_stage.root.join("mid.png"), &png).unwrap();
            std::fs::write(mid_stage.root.join("mid_albedo.png"), &png).unwrap();
            std::fs::write(
                mid_stage.root.join("mid.json"),
                serde_json::to_vec(&serde_json::json!({
                    "contractVersion": studio_core::renderer_contract::CONTRACT_VERSION,
                    "jobId": ctx.job_id,
                    "requestId": ctx.request_id,
                    "sessionId": ctx.session_id,
                    "revision": ctx.revision,
                    "sequence": ctx.sequence,
                    "width": 32,
                    "height": 24,
                }))
                .unwrap(),
            )
            .unwrap();

            let gen_at_start = render_arc.current_generation();
            let (linked_first, first_link) = std::sync::mpsc::channel();
            let render_bg = render_arc.clone();
            let mid_dir_bg = mid_dir.clone();
            let files_at_cancel_ack =
                std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
            let files_at_ack_bg = files_at_cancel_ack.clone();

            let canceller = std::thread::spawn(move || {
                // A failed first link must fail this probe instead of leaving
                // the test suite waiting forever for a signal it cannot get.
                first_link
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .expect("first publication link did not succeed");
                render_bg.stop();
                // Snapshot destination directory IMMEDIATELY upon cancel acknowledgment!
                let mut names: Vec<String> = std::fs::read_dir(&mid_dir_bg)
                    .unwrap()
                    .filter_map(|e| e.ok())
                    .filter(|e| e.path().is_file())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                names.sort();
                *files_at_ack_bg.lock().unwrap() = names;
            });

            let link_count = std::cell::Cell::new(0usize);
            let mid_err = publish_under_project_lock_guarded(
                &state,
                &forge,
                &engine,
                &mid_stage,
                &mid_manifest,
                &validation,
                &ctx,
                &req_caps,
                None,
                Some(snap.project_sequence),
                Some((&render_arc, gen_at_start)),
                |s, d| {
                    let idx = link_count.get();
                    link_count.set(idx + 1);
                    std::fs::hard_link(s, d)?;
                    if idx == 0 {
                        // Signal canceller while STILL inside the publish_gate for file 1!
                        linked_first.send(()).unwrap();
                        std::thread::sleep(std::time::Duration::from_millis(60));
                    }
                    Ok(())
                },
            )
            .unwrap_err();
            drop(linked_first);
            canceller.join().unwrap();

            let mut files_after_publish: Vec<String> = std::fs::read_dir(&mid_dir)
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.path().is_file())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            files_after_publish.sort();

            let ack_files = files_at_cancel_ack.lock().unwrap().clone();
            assert_eq!(
                ack_files.len(),
                1,
                "only the single in-flight file before cancel may exist at ack: {ack_files:?}"
            );
            assert_eq!(
                files_after_publish, ack_files,
                "ZERO new destination writes may occur after stop() returns cancel ack!"
            );
            assert!(
                !mid_target.exists(),
                "primary target must NOT be published after mid-loop cancel"
            );

            let mid_j = serde_json::to_value(&mid_err).unwrap();
            assert_eq!(mid_j["code"], "cancelled");
            assert_eq!(mid_j["status"], "partial");
            let published_list = mid_j["outputFiles"].as_array().unwrap();
            assert_eq!(published_list.len(), 1);
            let receipt_files = mid_j["receipt"]["publishedFiles"].as_array().unwrap();
            assert_eq!(receipt_files, published_list);
        }

        // Verify structured_output_failure retry policy for crash/busy vs capability errors
        let crash_fail = structured_output_failure(
            &ctx,
            &engine,
            req_caps.clone(),
            "failed",
            "renderer_crashed",
            "child crashed".to_owned(),
            Vec::new(),
            Vec::new(),
            None,
            None,
        );
        let crash_json = serde_json::to_value(&crash_fail).unwrap();
        assert_eq!(crash_json["receipt"]["error"]["retryable"], true);

        let busy_fail = structured_output_failure(
            &ctx,
            &engine,
            req_caps.clone(),
            "failed",
            "renderer_busy",
            "busy".to_owned(),
            Vec::new(),
            Vec::new(),
            None,
            None,
        );
        let busy_json = serde_json::to_value(&busy_fail).unwrap();
        assert_eq!(busy_json["receipt"]["error"]["retryable"], true);

        let cap_fail = structured_output_failure(
            &ctx,
            &engine,
            req_caps,
            "failed",
            "capability_unverified",
            "missing cap".to_owned(),
            Vec::new(),
            vec!["mesh.camera_projection".to_owned()],
            None,
            None,
        );
        let cap_json = serde_json::to_value(&cap_fail).unwrap();
        assert_eq!(cap_json["receipt"]["error"]["retryable"], false);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d04_child_crash_preserves_saved_and_autosaved_project_recovery() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-d04-autosave-recovery-{}",
            studio_core::ids::new_id()
        ));
        let autosave_dir = root.join("autosave");
        let scratch_dir = root.join("scratch");
        std::fs::create_dir_all(&scratch_dir).unwrap();
        let save_path = root.join("saved.f3d");

        // 1. Save a project, apply an unsaved edit, and capture an autosave recovery snapshot.
        let state = AppState::new(autosave_dir.clone());
        let (orig_exposure, edited_exposure) = {
            let mut sess = state.session.lock().unwrap();
            let snap0 = sess.new_project(Some("CrashSafeProject".into()));
            sess.save_project(Some(save_path.clone())).unwrap();
            let orig = snap0.project.render.exposure;
            let mut edited_render = snap0.project.render.clone();
            edited_render.exposure = orig + 0.55;
            sess.apply(studio_core::Command::SetRenderSettings {
                render: edited_render,
            })
            .unwrap();
            let report = sess
                .autosave_if_needed(&state.autosave)
                .expect("autosave succeeds")
                .expect("dirty edit triggers autosave snapshot");
            assert!(!report.id.is_empty());
            (orig, orig + 0.55)
        };
        let saved_bytes_before_crash = std::fs::read(&save_path).unwrap();

        // 2. Crash a real Python render child mid-render while this project is open.
        let crash_script = root.join("crash_once.py");
        std::fs::write(
            &crash_script,
            r#"
import json, os, sys
cfg = json.loads(sys.stdin.readline())
print(json.dumps({"event": "ready", "range": [0.0, 100.0]}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    if req.get("cmd") == "close":
        break
    if req.get("crashNow"):
        os._exit(99)
    print(json.dumps({"id": req["id"], "ok": True, "width": 64, "height": 64, "ms": 1.0, "renderPath": "recovered", "temporal": False, "png": ""}), flush=True)
"#,
        )
        .unwrap();
        let py = [
            r"D:\forge3d\cache\phase-c-envs\candidate-c07r2\Scripts\python.exe",
            r"D:\forge3d\.venv\Scripts\python.exe",
            "python",
            "python3",
        ]
        .into_iter()
        .find(|p| {
            std::process::Command::new(p)
                .arg("--version")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        })
        .expect("python interpreter for recovery test");
        let mut fake_eng = crate::forge3d::engine_status_from_probe(
            py,
            None,
            &serde_json::json!({
                "ok": true,
                "version": "1.53.1",
                "pythonExecutable": py,
                "adapter": "TestGPU",
                "backend": "Vulkan",
                "detail": "ok"
            }),
        );
        fake_eng.available = true;
        let render = RenderState::new_for_test(crash_script, scratch_dir);
        let mut crash_req = serde_json::json!({"zScale": 1.0, "crashNow": true});
        let err = render
            .render_structured(
                &fake_eng,
                "dem.tif",
                &mut crash_req,
                std::time::Duration::from_secs(15),
            )
            .expect_err("mid-render crash must fail");
        assert_eq!(err.error_code.as_deref(), Some("renderer_crashed"));

        // 3. Verify saved .f3d on disk and live session state/undo stack survived untouched.
        assert_eq!(std::fs::read(&save_path).unwrap(), saved_bytes_before_crash);
        {
            let mut sess = state.session.lock().unwrap();
            assert!((sess.state().unwrap().project.render.exposure - edited_exposure).abs() < 1e-6);
            sess.undo().unwrap();
            assert!((sess.state().unwrap().project.render.exposure - orig_exposure).abs() < 1e-6);
            sess.redo().unwrap();
            assert!((sess.state().unwrap().project.render.exposure - edited_exposure).abs() < 1e-6);
        }

        // 4. Simulate full app restart & recover unsaved edits from autosave store + reopen saved file + render cleanly!
        let recovered_state = AppState::new(autosave_dir);
        let entries = recovered_state.autosave.list().expect("list recovery");
        assert_eq!(entries.len(), 1, "expected 1 recovery snapshot");
        let entry = entries[0].clone();
        let recovered_project = recovered_state
            .autosave
            .load(&entry.id)
            .expect("load recovery snapshot");
        {
            let mut sess = recovered_state.session.lock().unwrap();
            let restored = sess.restore_recovery(&entry, recovered_project);
            assert!(
                (restored.project.render.exposure - edited_exposure).abs() < 1e-6,
                "autosave recovery must restore unsaved exposure edit"
            );
            // Saved .f3d also opens cleanly at its last committed state.
            let opened = sess.open_project(&save_path).expect("reopen saved .f3d");
            assert!((opened.project.render.exposure - orig_exposure).abs() < 1e-6);
        }

        // Subsequent render after crash recovery succeeds on a fresh child process!
        let mut ok_req = serde_json::json!({"zScale": 1.0, "crashNow": false});
        let ok_frame = render
            .render_structured(
                &fake_eng,
                "dem.tif",
                &mut ok_req,
                std::time::Duration::from_secs(15),
            )
            .expect("render after crash recovery must succeed");
        assert_eq!(ok_frame.render_path, "recovered");

        render.stop();
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod phase_d;
