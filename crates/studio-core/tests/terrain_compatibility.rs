use std::fs;
use std::path::{Path, PathBuf};

use studio_core::editor::TerrainCompatibilityReason::{MultipleTerrains, TerrainTransform};
use studio_core::{load, save_atomic, AutosaveStore, Command, Session, Vec3};

const A: &[u8] = include_bytes!("../../../docs/vp18-fixtures/A.studio3d");
const B: &[u8] = include_bytes!("../../../docs/vp18-fixtures/B.studio3d");
const C: &[u8] = include_bytes!("../../../docs/vp18-fixtures/C.studio3d");

fn write_fixture(dir: &Path, data: &[u8]) -> PathBuf {
    let path = dir.join("source.studio3d");
    fs::write(&path, data).unwrap();
    path
}

#[test]
fn protected_file_identity_survives_a_hard_link_and_the_original_being_renamed() {
    let dir = tempfile::tempdir().unwrap();
    let original = write_fixture(dir.path(), A);
    let alias = dir.path().join("alias.studio3d");
    fs::hard_link(&original, &alias).unwrap();
    let mut session = Session::new();
    let before = session.open_project(&original).unwrap();
    assert!(session.save_project(Some(alias.clone())).is_err());
    assert_eq!(fs::read(&alias).unwrap(), A);
    assert_eq!(fs::read(&original).unwrap(), A);
    let moved = dir.path().join("moved.studio3d");
    fs::rename(&original, &moved).unwrap();
    for target in [&moved, &alias] {
        assert!(session.save_project(Some(target.clone())).is_err());
        assert_eq!(fs::read(target).unwrap(), A);
    }
    assert_eq!(
        session.state().unwrap().snapshot_sequence,
        before.snapshot_sequence
    );
}

#[test]
fn exclusive_save_distinguishes_protected_originals_from_an_occupied_copy_path() {
    let dir = tempfile::tempdir().unwrap();
    let original = write_fixture(dir.path(), A);
    let alias = dir.path().join("alias.studio3d");
    let occupied = dir.path().join("existing.studio3d");
    fs::hard_link(&original, &alias).unwrap();
    fs::write(&occupied, b"existing output").unwrap();

    let mut session = Session::new();
    let opened = session.open_project(&original).unwrap();
    let before = serde_json::to_value(opened).unwrap();
    for path in [&original, &alias] {
        let error = session
            .save_with_policy(Some(path.to_path_buf()), true)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("Use Save As to preserve the original file"),
            "{error}"
        );
        assert_eq!(fs::read(path).unwrap(), A);
    }

    let error = session
        .save_with_policy(Some(occupied.clone()), true)
        .unwrap_err()
        .to_string();
    assert!(error.contains("Output already exists"), "{error}");
    assert_eq!(fs::read(occupied).unwrap(), b"existing output");
    assert_eq!(
        serde_json::to_value(session.state().unwrap()).unwrap(),
        before
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[test]
fn legacy_sources_require_save_as_and_stay_protected_after_saving_a_copy() {
    for (data, reason) in [(A, MultipleTerrains), (B, TerrainTransform)] {
        let dir = tempfile::tempdir().unwrap();
        let original = write_fixture(dir.path(), data);
        let alternate = dir.path().join("alternate");
        fs::create_dir(&alternate).unwrap();
        let alias = alternate.join("..").join(original.file_name().unwrap());
        let copy = alternate.join("copy.studio3d");
        let mut session = Session::new();
        let opened = session.open_project(&original).unwrap();
        let policy = opened.terrain_compatibility.unwrap();
        assert_eq!(policy.reason, reason);
        assert!(policy.save_requires_copy);
        assert_eq!(fs::read(&original).unwrap(), data);

        let cube = opened
            .project
            .scene
            .objects
            .iter()
            .find(|object| object.is_mesh())
            .unwrap()
            .id;
        let (_, edited) = session
            .apply(Command::SetVisibility {
                id: cube,
                visible: false,
            })
            .unwrap();
        for target in [None, Some(original.clone()), Some(alias)] {
            let error = session.save_project(target).unwrap_err().to_string();
            assert!(
                error.contains("Use Save As to preserve the original file"),
                "{error}"
            );
            let current = session.state().unwrap();
            assert_eq!(current.snapshot_sequence, edited.snapshot_sequence);
            assert!(current.dirty);
            assert_eq!(fs::read(&original).unwrap(), data);
        }

        let saved = session.save_project(Some(copy.clone())).unwrap();
        assert!(!saved.terrain_compatibility.unwrap().save_requires_copy);
        assert!(!saved.dirty);
        assert!(session.save_project(Some(original.clone())).is_err());
        session
            .apply(Command::SetVisibility {
                id: cube,
                visible: true,
            })
            .unwrap();
        let saved = session.save_project(None).unwrap();
        assert!(!saved.dirty);
        assert_eq!(fs::read(&original).unwrap(), data);

        let reopened = session.open_project(&copy).unwrap();
        assert_eq!(reopened.terrain_compatibility.unwrap(), policy);
        assert_eq!(reopened.project.scene.objects, saved.project.scene.objects);
        assert_eq!(reopened.project.assets, saved.project.assets);
        assert_eq!(reopened.project.cartography, saved.project.cartography);
    }
}

#[test]
fn other_saved_layouts_keep_ordinary_save() {
    let dir = tempfile::tempdir().unwrap();
    let original = write_fixture(dir.path(), C);
    let mut session = Session::new();
    assert!(session
        .open_project(&original)
        .unwrap()
        .terrain_compatibility
        .is_none());
    session.save_project(None).unwrap();

    for scale in [0.0, -2.0] {
        let mut project = load(&original).unwrap();
        let terrain = project
            .scene
            .objects
            .iter_mut()
            .find(|object| object.is_terrain())
            .unwrap();
        terrain.transform.scale = Vec3::new(scale, scale, scale);
        save_atomic(&original, &project).unwrap();
        assert!(session
            .open_project(&original)
            .unwrap()
            .terrain_compatibility
            .is_none());
        session.save_project(None).unwrap();
    }

    fs::write(&original, A).unwrap();
    let mut project = load(&original).unwrap();
    let hidden_camera = project
        .scene
        .objects
        .iter()
        .find(|object| !object.visible)
        .unwrap()
        .id;
    project
        .scene
        .objects
        .iter_mut()
        .filter(|object| object.is_terrain())
        .nth(1)
        .unwrap()
        .parent = Some(hidden_camera);
    save_atomic(&original, &project).unwrap();
    assert!(session
        .open_project(&original)
        .unwrap()
        .terrain_compatibility
        .is_none());
    session.save_project(None).unwrap();
}

#[test]
fn recovery_protects_the_original_even_if_the_snapshot_hides_a_dem() {
    let dir = tempfile::tempdir().unwrap();
    let original = write_fixture(dir.path(), A);
    let store = AutosaveStore::new(dir.path().join("recovery"));
    let mut session = Session::new();
    let opened = session.open_project(&original).unwrap();
    let east = opened
        .project
        .scene
        .objects
        .iter()
        .filter(|object| object.is_terrain())
        .nth(1)
        .unwrap()
        .id;
    session
        .apply(Command::SetVisibility {
            id: east,
            visible: false,
        })
        .unwrap();
    let snapshot = session.autosave_if_needed(&store).unwrap().unwrap();
    let entry = store
        .list()
        .unwrap()
        .into_iter()
        .find(|entry| entry.id == snapshot.id)
        .unwrap();
    let project = store.load(&entry.id).unwrap();

    let restored = session.restore_recovery(&entry, project);
    assert!(restored.dirty);
    assert_eq!(restored.terrain_compatibility, opened.terrain_compatibility);
    assert!(session.save_project(None).is_err());
    assert_eq!(fs::read(original).unwrap(), A);
}
