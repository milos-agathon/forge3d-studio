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
use tauri::State;

use studio_core::{
    AutosaveReport, LightKind, ObjectKind, Session, Transform, Workspace, AUTOSAVE_INTERVAL_SECONDS,
};

use crate::forge3d::{EngineStatus, Forge3dState};
use crate::render::{RenderFrame, RenderRequest, RenderState, RenderStatus, RenderView};
use crate::session::AppState;

/// Edit result: what the command did, plus the new snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    pub applied: Applied,
    pub state: SessionState,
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

#[tauri::command]
pub fn project_state(state: State<'_, AppState>) -> Result<Option<SessionState>, String> {
    Ok(lock(&state)?.state())
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ReplacementDecision {
    Discard,
    Save { path: Option<String> },
}

// A confirmation applies only to the snapshot the user actually saw.
fn lock_replacement<'a>(
    state: &'a AppState,
    expected: Option<u64>,
    sequence: Option<u64>,
    decision: Option<&ReplacementDecision>,
) -> Result<std::sync::MutexGuard<'a, Session>, String> {
    let session = lock(state)?;
    if expected.is_some_and(|id| session.generation() != id)
        || sequence.is_some_and(|seq| !session.matches_project_snapshot(seq))
    {
        return Err(format!("{SESSION_MISMATCH}: project changed, please retry"));
    }
    if (session.is_dirty() && decision.is_none())
        || (decision.is_some() && (expected.is_none() || sequence.is_none()))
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
    if let Some(ReplacementDecision::Save { path }) = decision {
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

#[tauri::command(async)]
pub fn new_project(
    forge: State<'_, Forge3dState>,
    state: State<'_, AppState>,
    name: Option<String>,
    preset: Option<String>,
    expected_session: Option<u64>,
    expected_sequence: Option<u64>,
    decision: Option<ReplacementDecision>,
) -> Result<SessionState, String> {
    // A new project starts from the chosen bundled DEM (Bryce by default); the
    // core falls back to the primitive starter when none can be found.
    let seed = match preset.as_deref() {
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
    let candidate = Session::prepare_project_with_recipe(name, seed, |snapshot| {
        let Some(recipe) = recipe else {
            return Ok(Vec::new());
        };
        let commands = recipe_commands(recipe, snapshot);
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
        Ok(commands)
    })
    .map_err(|error| error.to_string())?;
    let mut session = lock_replacement(
        &state,
        expected_session,
        expected_sequence,
        decision.as_ref(),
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
    let opened = studio_core::load(path).map_err(|error| error.to_string())?;
    let candidate = studio_core::Editor::opened(opened, path);
    let mut session = lock_replacement(
        state,
        expected_session,
        expected_sequence,
        decision.as_ref(),
    )?;
    let reopen_after_save = matches!(decision, Some(ReplacementDecision::Save { path: None }))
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
    let exclusive = copy_without_overwrite && path.is_some();
    if let Some(path) = path.as_deref().filter(|_| exclusive) {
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
    )?;
    save_before_replacement(&state, &mut session, decision)?;
    let id = session.close_project();
    // Existing IPC callers receive null. Studio uses the ID to order a Close against an Open.
    Ok(with_session_id.unwrap_or(false).then_some(id))
}

#[tauri::command]
pub fn apply_command(
    state: State<'_, AppState>,
    command: Command,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
    detailed: Option<bool>,
) -> Result<Option<EditResult>, serde_json::Value> {
    apply_project_command_inner(
        &state,
        command,
        session_id,
        terrain_generation,
        expected_sequence,
    )
    .map_err(|error| {
        if detailed == Some(true) {
            serde_json::json!(&error)
        } else {
            serde_json::Value::String(error.message)
        }
    })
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
    )
    .map_err(|error| error.message)
}

fn apply_project_command_inner(
    state: &AppState,
    command: Command,
    session_id: Option<u64>,
    terrain_generation: Option<u64>,
    expected_sequence: Option<u64>,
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
    Ok(Some(EditResult {
        applied,
        state: snapshot,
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
    let rotation = studio_core::workspace::sun_rotation(solar.direction);

    let mut session = lock_project(&state, Some(issuing_session))?;
    if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
        return Err(format!(
            "{SESSION_MISMATCH}: project changed during solar placement"
        ));
    }
    let snapshot = session
        .state()
        .ok_or_else(|| "no project is open".to_owned())?;
    let object = snapshot
        .project
        .scene
        .object(id)
        .ok_or_else(|| format!("object {id} does not exist"))?;
    match &object.kind {
        ObjectKind::Light(light) if light.kind == LightKind::Directional => {}
        _ => return Err("solar placement needs a directional light".to_owned()),
    }
    let transform = Transform {
        rotation_deg: rotation,
        ..object.transform
    };
    let (_applied, snapshot) = session
        .apply(Command::SetTransform { id, transform })
        .map_err(|error| error.to_string())?;

    Ok(SolarResult {
        azimuth_deg: solar.azimuth_deg,
        elevation_deg: solar.elevation_deg,
        daytime: solar.daytime,
        rotation_deg: rotation,
        state: snapshot,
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
    let engine = forge.probe(false);
    crate::forge3d::sample_terrain(&engine, &path, resolution.unwrap_or(96))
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
    let metadata = std::fs::metadata(&path).map_err(|error| format!("{path}: {error}"))?;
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
        byte_size: metadata.len(),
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
    let engine = forge.probe(false);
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
    let engine = forge.probe(false);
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
    let engine = forge.probe(false);
    crate::forge3d::graticule_geometry(&engine, &dem_path, interval_deg, labels.unwrap_or(true))
}

/// Probe a remote DEM with the engine's native COG reader. The dialog shows
/// the result before anything downloads.
#[tauri::command(async)]
pub fn remote_cog_info(
    forge: State<'_, Forge3dState>,
    url: String,
) -> Result<crate::forge3d::RemoteCogInfo, String> {
    let engine = forge.probe(false);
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
    let engine = forge.probe(false);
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
pub fn forge3d_probe(forge: State<'_, Forge3dState>, force: Option<bool>) -> EngineStatus {
    // The probe spawns a Python interpreter, so it must not run on the UI
    // thread. The command is `async`; this line makes the context observable
    // in the shell log (`tokio-runtime-worker`, never `main`).
    log::debug!(
        "engine probe running on thread {:?}",
        std::thread::current().name()
    );
    let status = forge.probe(force.unwrap_or(false));
    log::debug!(
        "engine probe: available={} detail={}",
        status.available,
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
    import_dem_with_snapshot(
        &state,
        path,
        session_id,
        terrain_generation,
        expected_sequence,
        |path| {
            let engine = forge.probe(false);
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

    let metadata = std::fs::metadata(&path).map_err(|error| format!("{path}: {error}"))?;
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
        byte_size: metadata.len(),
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
    let metadata = std::fs::metadata(&path).map_err(|error| format!("{path}: {error}"))?;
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
        byte_size: metadata.len(),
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
    let engine = forge.probe(false);
    let width = width.unwrap_or(2048).clamp(64, 4096);
    let bytes = crate::forge3d::raster_preview_png(&engine, &path, width)?;
    Ok(payload(
        path,
        studio_core::AssetKind::Orthophoto,
        "overlay",
        bytes,
    ))
}

/// Visible imported meshes for the render payload. Primitives have no asset to
/// import; invisible objects are not rendered. Placement is converted once,
/// by the core's viewport -> render mapping, so the still and the Solid view
/// cannot disagree about where a model sits.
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
            let studio_core::MeshSource::Gltf { asset, node } = &mesh.source else {
                return None;
            };
            let path = project
                .assets
                .iter()
                .find(|item| item.id == *asset)
                .map(|item| item.path.clone())?;
            Some(crate::render::MeshHandoff {
                path,
                transform: studio_core::workspace::mesh_render_matrix_with_placement(
                    &object.transform,
                    terrain,
                    placement,
                )?,
                node: node.clone(),
            })
        })
        .collect()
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
    let (handoff, settings, meshes, source) = {
        let session = lock(&state)?;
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
        )
    };
    let engine = forge.ready_render_engine()?;
    let request = build_request(
        &handoff,
        &settings,
        width.unwrap_or(960).clamp(64, 4096),
        height.unwrap_or(600).clamp(64, 4096),
        view.as_ref(),
        meshes,
    )?;
    let quality = quality.unwrap_or_else(|| "final".to_owned());
    let mut frame = render.render(
        &engine,
        &request.dem,
        &mut request.to_payload(&quality, None),
        crate::render::PREVIEW_TIMEOUT,
    )?;
    frame.source = source;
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
    Ok(())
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

/// Files are known before admission. A plate can be skipped by the engine,
/// but its name must still be safe if the renderer produces it.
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
                (final_quality && request.aov_depth) || request.has_plate(),
            ),
        ] {
            if enabled {
                required.push(companion(channel));
            }
        }
        let manifest = Self {
            required,
            plate: request.has_plate().then(|| companion("plate")),
        };
        manifest.preflight()?;
        Ok(manifest)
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
        }
        Ok(())
    }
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

/// Staging keeps command exports private until every file has been produced.
/// The temporary folder is a fresh sibling, never a user-supplied directory.
struct StillOutput(PathBuf);
impl StillOutput {
    fn create(target: &Path) -> Result<Self, String> {
        let root = target
            .parent()
            .ok_or("Missing output folder")?
            .join(format!(".forge-export-{}", studio_core::ids::new_id()));
        std::fs::create_dir(&root).map_err(|e| e.to_string())?;
        Ok(Self(root))
    }

    fn publish(&self, manifest: &OutputManifest) -> Result<Vec<String>, OutputFailure> {
        self.publish_with(manifest, |src, dst| std::fs::hard_link(src, dst))
    }

    fn publish_with(
        &self,
        manifest: &OutputManifest,
        link: impl Fn(&Path, &Path) -> std::io::Result<()>,
    ) -> Result<Vec<String>, OutputFailure> {
        let target = &manifest.required[0];
        let mut files = Vec::new();
        for entry in std::fs::read_dir(&self.0).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let destination = target.with_file_name(entry.file_name());
            if !entry.file_type().map_err(|e| e.to_string())?.is_file()
                || (!manifest.required.contains(&destination)
                    && manifest.plate.as_ref() != Some(&destination))
                || destination.symlink_metadata().is_ok()
            {
                return Err(format!("Cannot publish output: {}", destination.display()).into());
            }
            files.push((entry.path(), destination));
        }
        for expected in &manifest.required {
            if !files.iter().any(|(_, dest)| dest == expected) {
                return Err(format!("Renderer did not produce {}", expected.display()).into());
            }
        }
        for (source, _) in &files {
            std::fs::OpenOptions::new()
                .write(true)
                .open(source)
                .and_then(|file| file.sync_all())
                .map_err(|error| format!("Cannot flush {}: {error}", source.display()))?;
        }
        files.sort_by_key(|(_, dest)| (dest == target, dest.clone()));
        let mut published = Vec::new();
        for (source, dest) in files {
            if let Err(error) = link(&source, &dest) {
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
        }
        Ok(published)
    }
}
impl Drop for StillOutput {
    fn drop(&mut self) {
        if let Ok(entries) = std::fs::read_dir(&self.0) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        let _ = std::fs::remove_dir(&self.0);
    }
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
) -> Result<RenderFrame, OutputFailure> {
    if exclusive == Some(false) {
        return Err("Choose a new destination for the render".into());
    }
    if let Some(ref output) = path {
        validate_destination(Path::new(output), "png")?;
    }
    let (handoff, settings, project_name, project_path, meshes) = {
        let session = lock_project(&state, Some(session_id))?;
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
        )
    };

    let engine = forge.ready_render_engine()?;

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
    if let Some(parent) = target.parent().filter(|_| default_folder) {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("could not create {}: {error}", parent.display()))?;
    }

    let request = build_request(
        &handoff,
        &settings,
        settings.width,
        settings.height,
        view.as_ref(),
        meshes,
    )?;
    let manifest = OutputManifest::for_render(&target, &request, true, true)?;
    let staging = StillOutput::create(&target)?;
    let output = staging
        .0
        .join(target.file_name().ok_or("Missing file name")?);
    let mut payload = request.to_payload("final", Some(&output.to_string_lossy()));
    let mut frame = render.render(
        &engine,
        &request.dem,
        &mut payload,
        crate::render::FRAME_TIMEOUT,
    )?;
    frame.path = Some(target.display().to_string());

    let sidecar = output.with_extension("json");
    let description = still_sidecar(&request, payload, &handoff, frame.ms);
    let bytes = serde_json::to_vec_pretty(&description)
        .map_err(|error| format!("Could not encode render metadata: {error}"))?;
    std::fs::write(&sidecar, bytes)
        .map_err(|error| format!("Could not write render metadata: {error}"))?;
    frame.output_files = staging.publish(&manifest)?;
    Ok(frame)
}

#[tauri::command]
pub fn render_status(render: State<'_, RenderState>) -> RenderStatus {
    render.status()
}

/// One frame of an offline sequence export: what the frontend's per-frame
/// loop calls. The shell evaluates the timeline on a **clone** at `frame`,
/// hands the evaluated camera to Forge3D, renders, and writes `output`.
///
/// The clone matters: exporting must not move the session's playhead or
/// dirty the project. Evaluation runs through the same
/// `studio_core::timeline::evaluate` the playhead uses, so the sequence is
/// byte-for-byte the state you scrubbed (the Phase 6 exit criterion).
///
/// One frame per IPC call keeps the command short-lived: the UI gets
/// progress and a working Stop for free, instead of one long blocking call.
// Tauri commands take their IPC fields as arguments; the wire schema is the
// point, so the argument count is not a code smell here.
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
) -> Result<WrittenFrame, OutputFailure> {
    // Evaluate a clone: the session's own playhead stays where the user left it.
    let (mut project, revision) = {
        let session = lock_project(&state, Some(session_id))?;
        if expected_sequence.is_some_and(|seq| !session.matches_project_snapshot(seq)) {
            return Err(
                format!("{SESSION_MISMATCH}: project changed after sequence was queued").into(),
            );
        }
        let snapshot = session
            .state()
            .ok_or_else(|| "no project is open".to_owned())?;
        (snapshot.project, snapshot.revision)
    };
    let engine = forge.ready_render_engine()?;
    let frame = studio_core::timeline::evaluate(&mut project, frame);

    let handoff = studio_core::workspace::handoff(&project, revision, Workspace::Forge3d);
    // The evaluated camera's own view, not the viewport's live orbit: a frame
    // must match a camera-view still of the same object (the export used to
    // fall back to `terrain_camera`, which ignores the camera's rotation and
    // distance). The view also carries the FOV and the terrain-centred aim.
    let view = studio_core::workspace::camera_render_view(&project);
    let request = build_request(
        &handoff,
        &project.render,
        width.clamp(64, 4096),
        height.clamp(64, 4096),
        view.as_ref(),
        scene_meshes(&project),
    )?;

    let target = std::path::PathBuf::from(&output);
    validate_local_path(&target)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("could not create {}: {error}", parent.display()))?;
    }

    let quality = quality.unwrap_or_else(|| "final".to_owned());
    validate_destination(&target, "png")?;
    let manifest = OutputManifest::for_render(&target, &request, false, quality == "final")?;
    if expected_sequence.is_some() && frame == 0.0 {
        // Check the complete sequence before spending time rendering frame zero.
        // Publication still uses exclusive links, including after this check.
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
                return Err(format!(
                    "Sequence output already exists: {}",
                    parent.join(name).display()
                )
                .into());
            }
        }
    }
    let staged = StillOutput::create(&target)?;
    let output = staged
        .0
        .join(target.file_name().ok_or("Missing file name")?);
    let written = render.render(
        &engine,
        &request.dem,
        &mut request.to_payload(&quality, Some(&output.to_string_lossy())),
        crate::render::FRAME_TIMEOUT,
    )?;
    let output_files = staged.publish(&manifest)?;

    Ok(WrittenFrame {
        path: target.display().to_string(),
        ms: written.ms,
        evaluated_frame: frame,
        output_files,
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
    let session = lock(&state)?;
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
mod tests {
    use super::*;
    use studio_core::project::{Project, Workspace};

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
        std::fs::write(staged.0.join("map.png"), b"image").unwrap();
        std::fs::write(staged.0.join("map.json"), b"metadata").unwrap();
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
        std::fs::write(stage.0.join("scene.png"), b"new").unwrap();
        assert!(matches!(stage.publish(&manifest),
            Err(OutputFailure::Message(message)) if message.contains("did not produce")));
        std::fs::write(stage.0.join("scene_depth.png"), b"depth").unwrap();
        let extra = stage.0.join("other.png");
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
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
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
                    path,
                    byte_size: 37088,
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
        assert!(lock_replacement(&state, None, None, None).is_err());
        assert!(lock_replacement(
            &state,
            Some(dirty.session_id),
            Some(dirty.project_sequence),
            None
        )
        .is_err());
        assert_eq!(
            serde_json::to_value(lock(&state).unwrap().state().unwrap()).unwrap(),
            serde_json::to_value(dirty).unwrap()
        );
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
                Some(ReplacementDecision::Save { path: save_path }),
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
            path,
            byte_size: 37088,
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
        let handoff = studio_core::workspace::handoff(&project, 1, Workspace::Forge3d);
        let request = build_request(&handoff, &project.render, 256, 256, None, meshes).unwrap();
        let payload = request.to_payload("final", None);
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/mesh-handoff.json")).unwrap();
        assert_eq!(
            payload["meshes"], fixture,
            "the serialized handoff must match the fixture Python renders"
        );
    }
}
