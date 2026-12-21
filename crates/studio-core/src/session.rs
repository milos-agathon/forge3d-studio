//! The shell session: at most one open editor, plus recovery bookkeeping.
//!
//! This lives in the core crate rather than the Tauri crate so the whole
//! open → edit → save → recover flow is testable without a window, a webview, or
//! a GPU. The Tauri layer only adds a mutex and IPC.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::autosave::{AutosaveStore, RecoveryEntry};
use crate::command::Command;
use crate::editor::{Applied, Editor, SessionState, TerrainCompatibilityReason};
use crate::error::StudioError;
use crate::ids::{AssetId, ObjectId};
use crate::project::{Project, TerrainSeed, UNTITLED};

/// How often the desktop shell considers writing a recovery snapshot.
pub const AUTOSAVE_INTERVAL_SECONDS: u64 = 30;

/// Result of an autosave attempt, surfaced to the status bar.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutosaveReport {
    pub id: String,
    pub written_unix_ms: u64,
    pub source_path: Option<PathBuf>,
}

pub struct Session {
    editor: Option<Editor>,
    /// Advances under the shell lock on every successful replacement, including close.
    session_id: u64,
    /// Revision of the last snapshot, so an idle session stops writing.
    last_snapshot_revision: Option<u64>,
    last_report: Option<AutosaveReport>,
    /// Last autosave failure, kept so the UI can show it instead of hiding it.
    last_error: Option<String>,
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}

impl Session {
    pub fn new() -> Self {
        Self {
            editor: None,
            session_id: 0,
            last_snapshot_revision: None,
            last_report: None,
            last_error: None,
        }
    }

    pub fn state(&self) -> Option<SessionState> {
        self.editor
            .as_ref()
            .map(|editor| editor.state_for_session(self.session_id))
    }

    /// Borrow the current document for native preflight under the session
    /// lock. Building a full UI snapshot for every batch child is expensive.
    pub fn project(&self) -> Option<&Project> {
        self.editor.as_ref().map(Editor::project)
    }

    pub fn save_requires_copy(&self) -> bool {
        self.editor.as_ref().is_some_and(Editor::save_requires_copy)
    }

    /// Identifies this open editor even when the same project file is reopened.
    pub fn active_id(&self) -> Option<u64> {
        self.editor.as_ref().map(|_| self.session_id)
    }

    /// Also distinguishes successive empty sessions after closing a project.
    pub fn generation(&self) -> u64 {
        self.session_id
    }

    pub fn is_dirty(&self) -> bool {
        self.editor.as_ref().is_some_and(Editor::is_dirty)
    }

    pub fn path(&self) -> Option<&Path> {
        self.editor.as_ref().and_then(Editor::path)
    }

    pub fn matches_project_snapshot(&self, sequence: u64) -> bool {
        self.editor
            .as_ref()
            .is_some_and(|editor| editor.matches_project_snapshot(sequence))
    }

    /// Reserve a DEM import or a relink of the currently active DEM asset.
    pub fn reserve_terrain_source_change(
        &mut self,
        asset: Option<AssetId>,
    ) -> Result<Option<u64>, StudioError> {
        self.editor
            .as_mut()
            .map(|editor| editor.reserve_terrain_source_change(asset))
            .ok_or_else(|| StudioError::invalid("no project is open"))
    }

    pub fn terrain_source_generation(&self) -> Option<u64> {
        self.editor.as_ref().map(Editor::terrain_source_generation)
    }

    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    pub fn last_report(&self) -> Option<&AutosaveReport> {
        self.last_report.as_ref()
    }

    /// Start a new unsaved project, discarding the current session.
    pub fn new_project(&mut self, name: Option<String>) -> SessionState {
        self.new_project_seeded(name, None)
    }

    /// Start a new project with a terrain starter when a DEM was resolved.
    pub fn new_project_seeded(
        &mut self,
        name: Option<String>,
        terrain: Option<TerrainSeed>,
    ) -> SessionState {
        let project = Project::starter(name.unwrap_or_else(|| UNTITLED.to_owned()), terrain);
        self.publish_project(Editor::new(project))
    }

    /// Publish the new session only after all starter edits have succeeded.
    pub fn new_project_with_recipe(
        &mut self,
        name: Option<String>,
        terrain: Option<TerrainSeed>,
        recipe: impl FnOnce(&SessionState) -> Result<Vec<Command>, StudioError>,
    ) -> Result<SessionState, StudioError> {
        let candidate = Self::prepare_project_with_recipe(name, terrain, recipe)?;
        Ok(self.publish_project(candidate))
    }

    /// Build and validate a starter before a replacement can write any files.
    pub fn prepare_project_with_recipe(
        name: Option<String>,
        terrain: Option<TerrainSeed>,
        recipe: impl FnOnce(&SessionState) -> Result<Vec<Command>, StudioError>,
    ) -> Result<Editor, StudioError> {
        let project = Project::starter(name.unwrap_or_else(|| UNTITLED.to_owned()), terrain);
        project.validate().map_err(StudioError::invalid)?;
        let mut candidate = Editor::new(project);
        let commands = recipe(&candidate.state())?;
        if !commands.is_empty() {
            candidate.apply(Command::Batch { commands })?;
        }
        Ok(candidate)
    }

    /// Load a project file. The current session is only replaced on success.
    pub fn open_project(&mut self, path: &Path) -> Result<SessionState, StudioError> {
        Ok(self.publish_project(Editor::open(path)?))
    }

    /// Save to `path`, or to the session's path when omitted.
    pub fn save_project(&mut self, path: Option<PathBuf>) -> Result<SessionState, StudioError> {
        self.save_with_policy(path, false)
    }

    pub fn save_with_policy(
        &mut self,
        path: Option<PathBuf>,
        exclusive: bool,
    ) -> Result<SessionState, StudioError> {
        let editor = self
            .editor
            .as_mut()
            .ok_or_else(|| StudioError::invalid("no project is open"))?;
        let target = path
            .or_else(|| editor.path().map(Path::to_path_buf))
            .ok_or_else(|| {
                StudioError::invalid("this project has no path yet; choose a location first")
            })?;
        editor.check_save_target(&target)?;
        let location =
            crate::persist::save_with_check(&target, editor.project(), exclusive, || {
                editor.check_save_target(&target)
            })?;

        editor.published(target, location);
        editor.mark_saved();
        let state = editor.state_for_session(self.session_id);
        self.last_snapshot_revision = None;
        Ok(state)
    }

    pub fn apply(&mut self, command: Command) -> Result<(Applied, SessionState), StudioError> {
        let editor = self
            .editor
            .as_mut()
            .ok_or_else(|| StudioError::invalid("no project is open"))?;
        let applied = editor.apply(command)?;
        Ok((applied, editor.state_for_session(self.session_id)))
    }

    pub fn undo(&mut self) -> Result<(Applied, SessionState), StudioError> {
        let editor = self
            .editor
            .as_mut()
            .ok_or_else(|| StudioError::invalid("no project is open"))?;
        let applied = editor.undo()?;
        Ok((applied, editor.state_for_session(self.session_id)))
    }

    pub fn redo(&mut self) -> Result<(Applied, SessionState), StudioError> {
        let editor = self
            .editor
            .as_mut()
            .ok_or_else(|| StudioError::invalid("no project is open"))?;
        let applied = editor.redo()?;
        Ok((applied, editor.state_for_session(self.session_id)))
    }

    pub fn set_selection(&mut self, ids: Vec<ObjectId>) -> Result<SessionState, StudioError> {
        self.set_selection_ordered(ids, None, None)
    }

    pub fn set_selection_ordered(
        &mut self,
        ids: Vec<ObjectId>,
        order: Option<u64>,
        expected_revision: Option<u64>,
    ) -> Result<SessionState, StudioError> {
        let editor = self
            .editor
            .as_mut()
            .ok_or_else(|| StudioError::invalid("no project is open"))?;
        // A delayed request sampled before an edit (including undo) belongs to
        // a different scene, even when the object IDs still exist.
        if expected_revision.is_none_or(|revision| revision == editor.revision()) {
            editor.set_selection_ordered(ids, order)?;
        }
        Ok(editor.state_for_session(self.session_id))
    }

    /// Move the playhead and evaluate the timeline into the project (view
    /// state — not undoable, not a reason to autosave). Returns the new
    /// snapshot so the UI re-renders with the evaluated transforms, plus the
    /// clamped frame that was applied.
    pub fn set_playhead(&mut self, frame: f32) -> Result<(f32, SessionState), StudioError> {
        let editor = self
            .editor
            .as_mut()
            .ok_or_else(|| StudioError::invalid("no project is open"))?;
        let frame = editor.preview_playhead(frame);
        Ok((frame, editor.state_for_session(self.session_id)))
    }

    /// Swap in a recovered project. It stays dirty: the user still has to save.
    pub fn restore_recovery(&mut self, entry: &RecoveryEntry, project: Project) -> SessionState {
        self.publish_project(Self::prepare_recovery(entry, project))
    }

    pub fn prepare_recovery(entry: &RecoveryEntry, project: Project) -> Editor {
        let mut editor = Editor::new(project);
        if let Some(source) = entry.source_path.as_deref().map(Path::new) {
            // A path may now name a different project. Only grant in-place
            // save against the exact file we read and validated.
            let Ok((original, location)) = crate::persist::load_at_location(source) else {
                return editor;
            };
            if original.id != editor.project().id || entry.project_id != original.id.to_string() {
                return editor;
            }
            editor.published(source.into(), location);
            // The snapshot may hide a DEM that protects the original.
            if let Some(reason) = TerrainCompatibilityReason::for_project(&original) {
                editor.protect_terrain_source(reason);
            }
        }
        editor
    }

    pub fn close_project(&mut self) -> u64 {
        self.editor = None;
        self.session_id += 1;
        self.last_snapshot_revision = None;
        self.last_report = None;
        self.last_error = None;
        self.session_id
    }

    /// Write a snapshot when the project is dirty and changed since the last
    /// snapshot. Returns `None` when there is nothing new to write.
    pub fn autosave_if_needed(
        &mut self,
        store: &AutosaveStore,
    ) -> Result<Option<AutosaveReport>, StudioError> {
        let Some(editor) = self.editor.as_ref() else {
            return Ok(None);
        };
        if !editor.is_dirty() || self.last_snapshot_revision == Some(editor.revision()) {
            return Ok(None);
        }

        let revision = editor.revision();
        match store.write(editor.path(), editor.project()) {
            Ok(entry) => {
                let report = AutosaveReport {
                    id: entry.id,
                    written_unix_ms: entry.written_unix_ms,
                    source_path: entry.source_path.map(PathBuf::from),
                };
                self.last_snapshot_revision = Some(revision);
                self.last_report = Some(report.clone());
                self.last_error = None;
                Ok(Some(report))
            }
            Err(error) => {
                self.last_error = Some(error.to_string());
                Err(error)
            }
        }
    }

    /// Drop snapshots belonging to `path`, called after a successful save.
    pub fn prune_recovery_for(
        &mut self,
        store: &AutosaveStore,
        path: &Path,
    ) -> Result<usize, StudioError> {
        let target = path.to_string_lossy();
        let Some(project_id) = self.project().map(|project| project.id.to_string()) else {
            return Ok(0);
        };
        let mut removed = 0;
        for entry in store.list()? {
            if entry.project_id == project_id && entry.source_path.as_deref() == Some(&target) {
                store.discard(&entry.id)?;
                removed += 1;
            }
        }
        if removed > 0 {
            self.last_snapshot_revision = None;
        }
        Ok(removed)
    }

    /// Publish an editor that has already been prepared and validated.
    pub fn publish_project(&mut self, editor: Editor) -> SessionState {
        self.session_id += 1;
        let state = editor.state_for_session(self.session_id);
        self.editor = Some(editor);
        self.last_snapshot_revision = None;
        self.last_report = None;
        self.last_error = None;
        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::command::Command;
    use crate::math::Vec3;
    use crate::scene::ObjectKind;

    #[test]
    fn publication_remembers_the_opened_or_saved_file_across_a_dirty_decision() {
        for scenario in ["new", "opened", "resaved", "parent", "missing"] {
            let dir = tempfile::tempdir().unwrap();
            let parent = dir.path().join("live");
            let path = parent.join("edited.studio3d");
            let mut session = Session::new();
            session.new_project(None);
            session.save_project(Some(path.clone())).unwrap();
            match scenario {
                "opened" => {
                    session.open_project(&path).unwrap();
                }
                "resaved" => {
                    session.save_project(None).unwrap();
                }
                _ => {}
            }
            let original = std::fs::read(&path).unwrap();
            let cube = cube_id(&session);
            session
                .apply(Command::SetVisibility {
                    id: cube,
                    visible: false,
                })
                .unwrap();
            let before = serde_json::to_value(session.state()).unwrap();
            let retained = dir.path().join("previous");
            if scenario == "parent" {
                std::fs::rename(&parent, &retained).unwrap();
                std::fs::create_dir(&parent).unwrap();
                std::fs::hard_link(retained.join("edited.studio3d"), &path).unwrap();
            } else {
                std::fs::rename(&path, &retained).unwrap();
                if scenario != "missing" {
                    std::fs::write(&path, b"other project").unwrap();
                }
            }
            let other = std::fs::read(&path).ok();
            let error = session.save_project(None).expect_err(scenario);
            assert!(error.to_string().contains("Save As"), "{scenario}: {error}");
            assert_eq!(std::fs::read(&path).ok(), other);
            assert_eq!(before, serde_json::to_value(session.state()).unwrap());
            let source = if scenario == "parent" {
                retained.join("edited.studio3d")
            } else {
                retained
            };
            assert_eq!(std::fs::read(&source).unwrap(), original);
            let copy = dir.path().join("safe.studio3d");
            session.save_with_policy(Some(copy), true).unwrap();
            session.save_project(None).unwrap();
            assert_eq!(std::fs::read(&source).unwrap(), original);
        }
    }

    #[test]
    fn exclusive_save_keeps_existing_file_and_starter_failure_keeps_active_session() {
        let mut session = Session::new();
        let state = session.new_project(None);
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("existing.studio3d");
        std::fs::write(&target, b"original").unwrap();
        assert!(session
            .save_with_policy(Some(target.clone()), true)
            .is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        assert!(session
            .new_project_with_recipe(None, None, |_| Ok(vec![Command::DeleteObject {
                id: crate::ids::new_id()
            }]))
            .is_err());
        assert_eq!(session.active_id(), Some(state.session_id));
        assert!(session.state().unwrap().dirty);
        assert!(session.state().unwrap().path.is_none());
    }

    fn temp_store() -> (tempfile::TempDir, AutosaveStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = AutosaveStore::new(dir.path().join("recovery"));
        (dir, store)
    }

    fn cube_id(session: &Session) -> ObjectId {
        session
            .state()
            .expect("project open")
            .project
            .scene
            .objects
            .iter()
            .find(|object| object.is_mesh())
            .unwrap()
            .id
    }

    #[test]
    fn commands_require_an_open_project() {
        let mut session = Session::new();
        let error = session
            .apply(Command::SetActiveCamera { id: None })
            .unwrap_err()
            .to_string();
        assert!(error.contains("no project is open"), "{error}");
        assert!(session.state().is_none());
    }

    #[test]
    fn saving_without_a_path_is_refused_with_guidance() {
        let mut session = Session::new();
        session.new_project(None);
        let error = session.save_project(None).unwrap_err().to_string();
        assert!(error.contains("choose a location"), "{error}");
        // The session survives the refusal.
        assert!(session.state().is_some());
    }

    #[test]
    fn save_marks_clean_and_records_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("saved.studio3d");
        let mut session = Session::new();
        let initial = session.new_project(Some("Saved".to_owned()));
        assert!(initial.dirty);

        let saved = session.save_project(Some(path.clone())).unwrap();
        assert!(!saved.dirty);
        assert_eq!(saved.path.as_deref(), Some(path.to_str().unwrap()));
        assert_eq!(saved.revision, initial.revision);
        assert!(saved.snapshot_sequence > initial.snapshot_sequence);
        assert!(path.exists());
    }

    #[test]
    fn snapshot_sequence_orders_view_changes_and_edits_in_one_session() {
        let mut session = Session::new();
        let initial = session.new_project(None);
        let cube = cube_id(&session);
        let selected = session.set_selection(vec![cube]).unwrap();
        let (_, early) = session.set_playhead(12.0).unwrap();
        let (_, latest) = session.set_playhead(48.0).unwrap();
        let (_, edited) = session
            .apply(Command::SetVisibility {
                id: cube,
                visible: false,
            })
            .unwrap();

        assert_eq!(latest.revision, initial.revision);
        assert_eq!(edited.revision, initial.revision + 1);
        let sequences = [initial, selected, early, latest, edited].map(|s| s.snapshot_sequence);
        assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(session.state().unwrap().snapshot_sequence, sequences[4]);
    }

    #[test]
    fn a_delayed_click_on_a_previous_revision_preserves_the_current_selection() {
        let mut session = Session::new();
        let initial = session.new_project(None);
        let cube = cube_id(&session);
        let (_, edited) = session
            .apply(Command::SetLocked {
                id: cube,
                locked: true,
            })
            .unwrap();
        let late = session
            .set_selection_ordered(vec![cube], Some(1), Some(initial.revision))
            .unwrap();
        assert_eq!(late.snapshot_sequence, edited.snapshot_sequence);
        assert_eq!(late.project.selection, edited.project.selection);
    }

    #[test]
    fn a_failed_save_keeps_the_session_and_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("blocked.studio3d");
        std::fs::create_dir(&blocked).unwrap();

        let mut session = Session::new();
        session.new_project(None);
        assert!(session.save_project(Some(blocked.clone())).is_err());
        assert!(session.state().is_some(), "session was lost on failed save");
        assert!(session.state().unwrap().dirty);
    }

    #[test]
    fn autosave_skips_clean_projects_and_dedupes_revisions() {
        let (_dir, store) = temp_store();
        let mut session = Session::new();
        session.new_project(None);

        let first = session.autosave_if_needed(&store).unwrap();
        assert!(first.is_some(), "a brand new project is dirty");
        assert!(
            session.autosave_if_needed(&store).unwrap().is_none(),
            "same revision must not be written twice"
        );

        let cube = cube_id(&session);
        session
            .apply(Command::SetVisibility {
                id: cube,
                visible: false,
            })
            .unwrap();
        assert!(session.autosave_if_needed(&store).unwrap().is_some());

        let path = store.dir().join("does-not-matter.studio3d");
        std::fs::write(&path, "x").unwrap();
        let _ = path;
    }

    #[test]
    fn saving_prunes_recovery_snapshots_for_that_path() {
        let dir = tempfile::tempdir().unwrap();
        let project_path = dir.path().join("prunable.studio3d");
        let (store_dir, store) = temp_store();
        let mut session = Session::new();
        session.new_project(None);

        session.save_project(Some(project_path.clone())).unwrap();
        let cube = cube_id(&session);
        session
            .apply(Command::SetTransform {
                id: cube,
                transform: crate::math::Transform {
                    translation: Vec3::new(1.0, 0.0, 0.0),
                    ..Default::default()
                },
            })
            .unwrap();
        assert!(session.autosave_if_needed(&store).unwrap().is_some());
        assert_eq!(store.list().unwrap().len(), 1);

        session.save_project(None).unwrap();
        assert_eq!(
            session.prune_recovery_for(&store, &project_path).unwrap(),
            1
        );
        assert!(store.list().unwrap().is_empty());
        drop(store_dir);
    }

    #[test]
    fn recovery_isolated_by_project_even_if_paths_are_reused_or_absent() {
        let (dir, store) = temp_store();
        let path = dir.path().join("reused.studio3d");
        let mut session = Session::new();
        let first = session.new_project(None).project;
        let second = session.new_project(None).project;
        for source in [None, Some(path.as_path())] {
            store.write(source, &first).unwrap();
            store.write(source, &second).unwrap();
        }
        assert_eq!(store.prune(1).unwrap(), 0);
        session.save_project(Some(path.clone())).unwrap();
        assert_eq!(session.prune_recovery_for(&store, &path).unwrap(), 1);
        assert_eq!(store.list().unwrap().len(), 3);
    }

    #[test]
    fn stale_recovery_cannot_save_over_a_different_project() {
        let (dir, store) = temp_store();
        let source = dir.path().join("reused.studio3d");
        let mut session = Session::new();
        let first = session.new_project(None).project;
        let entry = store.write(Some(&source), &first).unwrap();
        session.new_project(None);
        session.save_project(Some(source.clone())).unwrap();
        let before = std::fs::read(&source).unwrap();
        session.restore_recovery(&entry, first.clone());
        assert!(session.save_project(None).is_err());
        assert_eq!(std::fs::read(&source).unwrap(), before);
        let copy = dir.path().join("restored.studio3d");
        session.save_project(Some(copy.clone())).unwrap();
        assert_eq!(crate::load(&copy).unwrap().id, first.id);
    }

    #[test]
    fn restored_projects_are_dirty_and_point_at_their_source() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("original.studio3d");
        let (store_dir, store) = temp_store();
        let mut session = Session::new();
        let original = session.new_project(Some("Recovered".to_owned()));
        session.save_project(Some(source.clone())).unwrap();

        let cube = cube_id(&session);
        session
            .apply(Command::SetVisibility {
                id: cube,
                visible: false,
            })
            .unwrap();
        let project = session.state().unwrap().project;
        let record = store.write(Some(&source), &project).unwrap();
        let loaded = store.load(&record.id).unwrap();
        let state = session.restore_recovery(&record, loaded);

        assert!(state.session_id > original.session_id);
        assert!(state.dirty, "recovered work must not look saved");
        assert_eq!(state.path.as_deref(), Some(source.to_str().unwrap()));
        assert!(!state.can_undo, "recovery starts a fresh history");
        drop(store_dir);
    }

    #[test]
    fn closing_discards_the_session_but_not_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kept.studio3d");
        let mut session = Session::new();
        let original = session.new_project(None);
        let saved = session.save_project(Some(path.clone())).unwrap();
        assert_eq!(saved.session_id, original.session_id);
        let closed = session.close_project();
        assert!(session.state().is_none());
        assert!(closed > saved.session_id);
        let reopened = session.open_project(&path).unwrap();
        assert_eq!(reopened.project.id, saved.project.id);
        assert!(reopened.session_id > closed);
    }

    #[test]
    fn opening_a_broken_file_keeps_the_current_project() {
        let dir = tempfile::tempdir().unwrap();
        let broken = dir.path().join("broken.studio3d");
        std::fs::write(&broken, "{ not a project").unwrap();

        let mut session = Session::new();
        session.new_project(Some("Still open".to_owned()));
        let before = session.state().unwrap();

        assert!(session.open_project(&broken).is_err());
        let after = session.state().unwrap();
        assert_eq!(after.session_id, before.session_id);
        assert_eq!(after.project.id, before.project.id);
    }

    #[test]
    fn scene_kind_check_survives_the_session_boundary() {
        let mut session = Session::new();
        session.new_project(None);
        let state = session.state().unwrap();
        assert!(matches!(
            state.project.scene.objects[0].kind,
            ObjectKind::Mesh(_)
        ));
    }
}
