//! An editing session: the project, its revision, and the undo/redo stacks.
//!
//! The editor owns the only mutable copy of the project. Views (Tauri commands,
//! adapters, tests) receive [`SessionState`] snapshots and mutate through
//! [`Command`]s, which is what keeps "the renderer is a projection of state"
//! true in practice.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;

use crate::command::Command;
use crate::error::StudioError;
use crate::ids::{AssetId, ObjectId};
use crate::math::Vec3;
use crate::now_unix_ms;
use crate::project::Project;
use crate::publication::ProjectLocation;

/// Undo depth. Bounded so a long editing session cannot grow without limit;
/// the limit is a session policy, not a project-format concern.
pub const DEFAULT_HISTORY_LIMIT: usize = 256;

/// Result of an applied edit, returned to the UI and to adapters.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    /// Human-readable label, e.g. `Move Cube`.
    pub label: String,
    /// Monotonic session revision after the edit.
    pub revision: u64,
    /// Objects a viewport adapter must re-sync.
    pub affected: Vec<ObjectId>,
}

/// One undoable step. `inverse` is stored, so undo never reconstructs state.
#[derive(Debug, Clone)]
pub struct HistoryEntry {
    pub label: String,
    pub command: Command,
    pub inverse: Command,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TerrainCompatibilityReason {
    MultipleTerrains,
    TerrainTransform,
}

impl TerrainCompatibilityReason {
    pub(crate) fn for_project(project: &Project) -> Option<Self> {
        let scene = &project.scene;
        let mut terrains = scene.objects.iter().filter(|object| {
            object.is_terrain()
                && std::iter::successors(Some(*object), |object| {
                    object.parent.and_then(|id| scene.object(id))
                })
                .take(scene.objects.len())
                .all(|object| object.visible)
        });
        let terrain = terrains.next()?;
        if terrains.next().is_some() {
            return Some(Self::MultipleTerrains);
        }
        let transform = terrain.transform;
        let scale = transform.scale;
        (transform.rotation_deg != Vec3::ZERO || scale.x != scale.y || scale.x != scale.z)
            .then_some(Self::TerrainTransform)
    }
}

/// Policy for the opened file, carried in session snapshots only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerrainCompatibility {
    pub reason: TerrainCompatibilityReason,
    pub save_requires_copy: bool,
}

#[derive(Debug, Clone)]
struct ProtectedTerrainSource {
    reason: TerrainCompatibilityReason,
    path: PathBuf,
    canonical_path: Option<PathBuf>,
    identity: Option<Arc<same_file::Handle>>,
}

/// Everything the desktop shell needs to render the project.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    /// Identity of this open editor in the shell. Zero for a standalone editor.
    pub session_id: u64,
    pub project: Project,
    pub revision: u64,
    /// Advances on changes to the snapshot, including view state and save status.
    pub snapshot_sequence: u64,
    /// Last snapshot that changed project contents, selection or the playhead.
    pub project_sequence: u64,
    /// Last selection intent accepted by this editor, including in snapshots of later edits.
    pub selection_order: u64,
    pub dirty: bool,
    /// Saved file path, when the project has one.
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terrain_compatibility: Option<TerrainCompatibility>,
    pub can_undo: bool,
    pub can_redo: bool,
    pub undo_label: Option<String>,
    pub redo_label: Option<String>,
    pub history_len: usize,
}

#[derive(Debug, Clone)]
pub struct Editor {
    project: Project,
    revision: u64,
    snapshot_sequence: u64,
    project_sequence: u64,
    selection_order: u64,
    terrain_source_generation: u64,
    dirty: bool,
    path: Option<PathBuf>,
    location: Option<Arc<ProjectLocation>>,
    protected_terrain_source: Option<ProtectedTerrainSource>,
    undo: Vec<HistoryEntry>,
    redo: Vec<HistoryEntry>,
    limit: usize,
}

impl Editor {
    /// A new, never-saved project.
    pub fn new(project: Project) -> Self {
        Self::with_history_limit(project, DEFAULT_HISTORY_LIMIT)
    }

    pub fn with_history_limit(project: Project, limit: usize) -> Self {
        Self {
            project,
            revision: 0,
            snapshot_sequence: 0,
            project_sequence: 0,
            selection_order: 0,
            terrain_source_generation: 0,
            dirty: true,
            path: None,
            location: None,
            protected_terrain_source: None,
            undo: Vec::new(),
            redo: Vec::new(),
            limit: limit.max(1),
        }
    }

    /// A project loaded from `path`: clean, with an empty history.
    pub fn opened(project: Project, path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let location = ProjectLocation::read(&path).ok().map(Arc::new);
        Self::loaded(project, path, location)
    }

    pub fn open(path: &Path) -> Result<Self, StudioError> {
        let (project, location) = crate::persist::load_at_location(path)?;
        Ok(Self::loaded(project, path.into(), Some(Arc::new(location))))
    }

    fn loaded(project: Project, path: PathBuf, location: Option<Arc<ProjectLocation>>) -> Self {
        let mut editor = Self::new(project);
        editor.path = Some(path);
        editor.location = location;
        if let Some(reason) = TerrainCompatibilityReason::for_project(&editor.project) {
            editor.protect_terrain_source(reason);
        }
        editor.dirty = false;
        editor
    }

    pub fn project(&self) -> &Project {
        &self.project
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub(crate) fn reserve_terrain_source_change(&mut self, asset: Option<AssetId>) -> Option<u64> {
        if asset.is_some_and(|id| self.terrain_source().map(|(_, active)| active) != Some(id)) {
            return None;
        }
        self.terrain_source_generation += 1;
        Some(self.terrain_source_generation)
    }

    pub(crate) fn terrain_source_generation(&self) -> u64 {
        self.terrain_source_generation
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn set_path(&mut self, path: Option<PathBuf>) {
        self.location = path
            .as_deref()
            .and_then(|path| ProjectLocation::read(path).ok())
            .map(Arc::new);
        self.path = path;
        self.snapshot_sequence += 1;
    }

    pub(crate) fn published(&mut self, path: PathBuf, location: ProjectLocation) {
        self.path = Some(path);
        self.location = Some(Arc::new(location));
        self.snapshot_sequence += 1;
    }

    pub(crate) fn protect_terrain_source(&mut self, reason: TerrainCompatibilityReason) {
        self.protected_terrain_source = self.path.as_ref().map(|path| ProtectedTerrainSource {
            reason,
            path: path.clone(),
            canonical_path: path.canonicalize().ok(),
            identity: same_file::Handle::from_path(path).ok().map(Arc::new),
        });
    }

    pub(crate) fn save_requires_copy(&self) -> bool {
        self.protected_terrain_source
            .as_ref()
            .is_some_and(|source| self.path.as_ref() == Some(&source.path))
    }

    pub(crate) fn check_save_target(&self, target: &Path) -> Result<(), StudioError> {
        if let Some(source) = &self.protected_terrain_source {
            if target == source.path.as_path()
                || source.identity.as_ref().is_some_and(|identity| {
                    same_file::Handle::from_path(target).is_ok_and(|target| target == **identity)
                })
                || source.canonical_path.as_ref().is_some_and(|canonical| {
                    target
                        .canonicalize()
                        .is_ok_and(|target| target == *canonical)
                })
            {
                return Err(StudioError::invalid(
                    "Use Save As to preserve the original file. Choose a different path.",
                ));
            }
        }
        if self.path() == Some(target) {
            let unchanged = match &self.location {
                Some(location) => location.matches(target),
                None => {
                    matches!(std::fs::symlink_metadata(target), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
                }
            };
            if !unchanged {
                return Err(StudioError::invalid(
                    "The saved file or its folder has changed. Use Save As to choose a different path.",
                ));
            }
        }
        Ok(())
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn mark_saved(&mut self) {
        self.dirty = false;
        self.snapshot_sequence += 1;
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo_label(&self) -> Option<&str> {
        self.undo.last().map(|entry| entry.label.as_str())
    }

    pub fn redo_label(&self) -> Option<&str> {
        self.redo.last().map(|entry| entry.label.as_str())
    }

    pub fn state(&self) -> SessionState {
        self.state_for_session(0)
    }

    pub(crate) fn matches_project_snapshot(&self, sequence: u64) -> bool {
        (self.project_sequence..=self.snapshot_sequence).contains(&sequence)
    }

    fn project_changed(&mut self) {
        self.snapshot_sequence += 1;
        self.project_sequence = self.snapshot_sequence;
    }

    pub(crate) fn state_for_session(&self, session_id: u64) -> SessionState {
        SessionState {
            session_id,
            project: self.project.clone(),
            revision: self.revision,
            snapshot_sequence: self.snapshot_sequence,
            project_sequence: self.project_sequence,
            selection_order: self.selection_order,
            dirty: self.dirty,
            path: self
                .path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            terrain_compatibility: self.protected_terrain_source.as_ref().map(|source| {
                TerrainCompatibility {
                    reason: source.reason,
                    save_requires_copy: self.save_requires_copy(),
                }
            }),
            can_undo: self.can_undo(),
            can_redo: self.can_redo(),
            undo_label: self.undo_label().map(str::to_owned),
            redo_label: self.redo_label().map(str::to_owned),
            history_len: self.undo.len(),
        }
    }

    /// Apply a command, push it onto the undo stack, and drop the redo stack.
    ///
    /// The command stored for redo is the *canonical* one, derived by applying
    /// the inverse to a copy of the post-edit state. Without that step a
    /// `DuplicateObject` would mint a fresh UUID every time it re-ran, so redo
    /// would silently produce a different object than undo removed.
    pub fn apply(&mut self, command: Command) -> Result<Applied, StudioError> {
        let label = command.label(&self.project);
        let mut candidate = self.project.clone();
        let crate::command::Outcome { inverse, affected } = command.apply_inner(&mut candidate)?;
        candidate.validate().map_err(StudioError::invalid)?;
        // Derive a stable redo before publishing any part of this edit.
        let mut replay = candidate.clone();
        let canonical = inverse.apply_inner(&mut replay)?.inverse;
        if matches!(command, Command::Batch { .. }) {
            replay.validate().map_err(StudioError::invalid)?;
            canonical.apply_inner(&mut replay)?;
            if replay != candidate {
                return Err(StudioError::invalid(
                    "redo did not reproduce the edit group",
                ));
            }
        }
        self.commit_project(candidate, &command);
        self.after_edit();
        self.redo.clear();
        self.push_undo(HistoryEntry {
            label: label.clone(),
            command: canonical,
            inverse,
        });
        Ok(Applied {
            label,
            revision: self.revision,
            affected,
        })
    }

    /// Undo the last command by moving its entry to the redo stack and
    /// applying the stored inverse. The entry keeps both directions, so redo
    /// re-applies the original command rather than its inverse.
    pub fn undo(&mut self) -> Result<Applied, StudioError> {
        let entry = self.undo.last().ok_or(StudioError::NothingToUndo)?.clone();
        let mut candidate = self.project.clone();
        let affected = entry.inverse.apply_inner(&mut candidate)?.affected;
        candidate.validate().map_err(StudioError::invalid)?;
        self.commit_project(candidate, &entry.inverse);
        self.undo.pop();
        self.after_edit();
        self.redo.push(entry.clone());
        Ok(Applied {
            label: format!("Undo {}", entry.label),
            revision: self.revision,
            affected,
        })
    }

    /// Re-apply the last undone command.
    pub fn redo(&mut self) -> Result<Applied, StudioError> {
        let entry = self.redo.last().ok_or(StudioError::NothingToRedo)?.clone();
        let mut candidate = self.project.clone();
        let affected = entry.command.apply_inner(&mut candidate)?.affected;
        candidate.validate().map_err(StudioError::invalid)?;
        self.commit_project(candidate, &entry.command);
        self.redo.pop();
        self.after_edit();
        self.undo.push(entry.clone());
        Ok(Applied {
            label: format!("Redo {}", entry.label),
            revision: self.revision,
            affected,
        })
    }

    /// Replace the selection. Selection is view state: it is persisted with the
    /// project but is neither undoable nor a reason to mark the project dirty.
    pub fn set_selection(&mut self, ids: Vec<ObjectId>) -> Result<(), StudioError> {
        self.set_selection_ordered(ids, None)
    }

    pub(crate) fn set_selection_ordered(
        &mut self,
        ids: Vec<ObjectId>,
        order: Option<u64>,
    ) -> Result<(), StudioError> {
        let order = order.unwrap_or_else(|| self.selection_order.saturating_add(1));
        if order <= self.selection_order {
            return Ok(());
        }
        let mut unique = Vec::with_capacity(ids.len());
        for id in ids {
            if self.project.scene.object(id).is_none() {
                return Err(StudioError::Command(
                    crate::command::CommandError::ObjectNotFound { id },
                ));
            }
            if !unique.contains(&id) {
                unique.push(id);
            }
        }
        self.selection_order = order;
        self.project.selection = unique;
        self.project.touch();
        self.project_changed();
        Ok(())
    }

    /// Move the playhead: evaluate the timeline into the project's object
    /// state at `frame` and store it. Like selection this is **view state** —
    /// not an undoable edit, no revision bump, no dirty flag — so scrubbing
    /// never floods the undo stack or triggers autosave. The same
    /// [`crate::timeline::evaluate`] the frame-sequence export uses runs here,
    /// which is what keeps playback and rendering in step.
    ///
    /// Returns the clamped frame that was applied.
    pub fn preview_playhead(&mut self, frame: f32) -> f32 {
        let frame = crate::timeline::evaluate(&mut self.project, frame);
        self.project.touch();
        self.project_changed();
        frame
    }

    fn terrain_source(&self) -> Option<(ObjectId, AssetId)> {
        let object = self.project.terrain_object()?;
        Some((object.id, object.terrain()?.asset))
    }

    fn commit_project(&mut self, candidate: Project, command: &Command) {
        let source = self.terrain_source();
        self.project = candidate;
        // A relink can replace raster bytes without changing its path, size or asset ID.
        if source != self.terrain_source()
            || source.is_some_and(|(terrain, asset)| edits_terrain_source(command, terrain, asset))
        {
            self.terrain_source_generation += 1;
        }
    }

    fn push_undo(&mut self, entry: HistoryEntry) {
        self.undo.push(entry);
        let overflow = self.undo.len().saturating_sub(self.limit);
        if overflow > 0 {
            self.undo.drain(0..overflow);
        }
    }

    fn after_edit(&mut self) {
        self.project.touch();
        self.project.updated_unix_ms = now_unix_ms();
        self.revision += 1;
        self.project_changed();
        self.dirty = true;
    }
}

fn edits_terrain_source(command: &Command, terrain: ObjectId, asset: AssetId) -> bool {
    match command {
        Command::SetTerrainDem { id, .. } => *id == terrain,
        Command::SetAssetPath { id, .. } => *id == asset,
        Command::Batch { commands } => commands
            .iter()
            .any(|command| edits_terrain_source(command, terrain, asset)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::{Transform, Vec3};
    use crate::project::UNTITLED;

    fn cube_id(editor: &Editor) -> ObjectId {
        editor
            .project()
            .scene
            .objects
            .iter()
            .find(|object| object.is_mesh())
            .expect("starter scene has a cube")
            .id
    }

    #[test]
    fn rejected_batch_preserves_project_and_history() {
        let mut editor = Editor::opened(Project::new(UNTITLED), "probe.studio3d");
        let id = cube_id(&editor);
        let rename = Command::RenameObject {
            id,
            name: "Changed".into(),
        };
        let missing = Command::DeleteObject {
            id: crate::ids::new_id(),
        };
        for dirty in [false, true] {
            if dirty {
                editor.apply(rename.clone()).unwrap();
                editor
                    .apply(Command::SetVisibility { id, visible: false })
                    .unwrap();
                editor.undo().unwrap();
            }
            for index in 0..3 {
                let mut commands = vec![
                    Command::SetVisibility { id, visible: false },
                    rename.clone(),
                ];
                commands.insert(index, missing.clone());
                let batch = Command::Batch {
                    commands: vec![rename.clone(), Command::Batch { commands }],
                };
                let before = editor.state();
                let generation = editor.terrain_source_generation();
                let mut direct = before.project.clone();
                assert!(batch.apply(&mut direct).is_err());
                assert_eq!(direct, before.project);
                assert!(editor.apply(batch).is_err());
                assert_eq!(editor.terrain_source_generation(), generation);
                assert_eq!(
                    serde_json::to_value(editor.state()).unwrap(),
                    serde_json::to_value(before).unwrap()
                );
            }
        }
        editor.redo().unwrap();
        assert!(!editor.project.scene.object(id).unwrap().visible);
        assert!(editor.apply(Command::Batch { commands: vec![] }).is_err());
    }

    #[test]
    fn apply_marks_dirty_and_bumps_revision() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        assert!(editor.is_dirty());
        let applied = editor
            .apply(Command::RenameObject {
                id: cube_id(&editor),
                name: "Crate".to_owned(),
            })
            .unwrap();
        assert_eq!(applied.revision, 1);
        assert_eq!(applied.label, "Rename Cube");
        assert!(editor.can_undo());
        assert!(!editor.can_redo());
    }

    #[test]
    fn undo_and_redo_round_trip_transforms() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        let id = cube_id(&editor);
        let before = editor.project().scene.object(id).unwrap().transform;

        let moved = Transform {
            translation: Vec3::new(1.5, 0.0, -2.0),
            rotation_deg: Vec3::new(0.0, 45.0, 0.0),
            scale: Vec3::new(1.0, 2.0, 1.0),
        };
        editor
            .apply(Command::SetTransform {
                id,
                transform: moved,
            })
            .unwrap();
        assert_eq!(editor.project().scene.object(id).unwrap().transform, moved);

        editor.undo().unwrap();
        assert_eq!(editor.project().scene.object(id).unwrap().transform, before);

        editor.redo().unwrap();
        assert_eq!(editor.project().scene.object(id).unwrap().transform, moved);
    }

    #[test]
    fn new_command_clears_redo_stack() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        let id = cube_id(&editor);
        editor
            .apply(Command::SetVisibility { id, visible: false })
            .unwrap();
        editor.undo().unwrap();
        assert!(editor.can_redo());
        editor
            .apply(Command::SetLocked { id, locked: true })
            .unwrap();
        assert!(!editor.can_redo());
    }

    #[test]
    fn undo_without_history_reports_a_real_error() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        let error = editor.undo().unwrap_err().to_string();
        assert!(error.contains("nothing to undo"), "{error}");
        let error = editor.redo().unwrap_err().to_string();
        assert!(error.contains("nothing to redo"), "{error}");
    }

    #[test]
    fn history_limit_drops_the_oldest_entries() {
        let mut editor = Editor::with_history_limit(Project::new(UNTITLED), 2);
        let id = cube_id(&editor);
        for visible in [false, true, false] {
            editor
                .apply(Command::SetVisibility { id, visible })
                .unwrap();
        }
        assert_eq!(editor.state().history_len, 2);
    }

    #[test]
    fn selection_is_not_undoable_and_not_a_dirtying_edit() {
        let mut editor = Editor::opened(Project::new(UNTITLED), "example.studio3d");
        assert!(!editor.is_dirty());
        let id = cube_id(&editor);
        editor.set_selection(vec![id]).unwrap();
        assert_eq!(editor.project().selection, vec![id]);
        assert!(!editor.is_dirty());
        assert!(!editor.can_undo());
    }

    #[test]
    fn saved_snapshots_remain_valid_until_the_project_changes() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        editor.preview_playhead(2.0);
        let changed = editor.state().snapshot_sequence;
        editor.set_path(Some("example.studio3d".into()));
        editor.mark_saved();
        let saved = editor.state();
        assert_eq!(saved.project_sequence, changed);
        assert!(editor.matches_project_snapshot(changed));
        assert!(editor.matches_project_snapshot(saved.snapshot_sequence));
        assert!(!editor.matches_project_snapshot(saved.snapshot_sequence + 1));
        editor.set_selection(vec![cube_id(&editor)]).unwrap();
        assert!(!editor.matches_project_snapshot(saved.snapshot_sequence));
        assert!(editor.matches_project_snapshot(editor.state().project_sequence));
    }

    #[test]
    fn older_selection_request_cannot_replace_a_later_commit() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        let cube = cube_id(&editor);
        editor.set_selection_ordered(vec![cube], Some(2)).unwrap();
        let accepted = editor.state();
        editor.set_selection_ordered(vec![], Some(1)).unwrap();
        assert_eq!(editor.project().selection, vec![cube]);
        assert_eq!(editor.state().selection_order, 2);
        assert_eq!(editor.state().snapshot_sequence, accepted.snapshot_sequence);
    }

    #[test]
    fn selection_rejects_missing_objects() {
        let mut editor = Editor::new(Project::new(UNTITLED));
        assert!(editor.set_selection(vec![crate::ids::new_id()]).is_err());
    }
}
