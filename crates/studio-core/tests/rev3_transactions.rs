use studio_core::{
    ids, Asset, AssetKind, AutosaveStore, Command, Editor, ObjectKind, Project, Session,
    SessionState, TerrainObject, TerrainSeed,
};

fn snapshot(state: &SessionState) -> serde_json::Value {
    serde_json::to_value(state).unwrap()
}

fn rename(project: &Project, name: &str) -> Command {
    Command::RenameObject {
        id: project.scene.objects[0].id,
        name: name.into(),
    }
}

fn invalid_terrain_batch(project: &Project) -> Command {
    let asset = Asset {
        id: ids::new_id(),
        name: "Drape".into(),
        path: "drape.tif".into(),
        kind: AssetKind::Orthophoto,
        byte_size: 16,
    };
    let mut terrain = project.scene.objects[0].clone();
    terrain.id = ids::new_id();
    terrain.kind = ObjectKind::Terrain(TerrainObject::new(asset.id));
    Command::Batch {
        commands: vec![
            rename(project, "Uncommitted"),
            Command::Batch {
                commands: vec![
                    Command::AddAsset { asset },
                    Command::CreateObject {
                        object: terrain,
                        index: None,
                    },
                ],
            },
        ],
    }
}

#[test]
fn an_asset_of_the_wrong_kind_cannot_be_committed_as_terrain() {
    let mut project = Project::new("Terrain rollback");
    let original = project.clone();
    let batch = invalid_terrain_batch(&project);
    assert!(batch.apply(&mut project).is_err());
    assert_eq!(project, original);

    let mut editor = Editor::new(original);
    let before = snapshot(&editor.state());
    assert!(editor.apply(batch).is_err());
    assert_eq!(snapshot(&editor.state()), before);

    let mut session = Session::new();
    let start = session.new_project(None);
    let generation = session.terrain_source_generation();
    assert!(session
        .apply(invalid_terrain_batch(&start.project))
        .is_err());
    assert_eq!(snapshot(&session.state().unwrap()), snapshot(&start));
    assert_eq!(session.terrain_source_generation(), generation);
}

#[test]
fn invalid_settings_at_each_batch_position_keep_complete_session_and_undo_redo() {
    for history in ["clean", "dirty", "redo"] {
        for index in 0..3 {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("project.studio3d");
            let mut session = Session::new();
            let start = session.new_project(None);
            session.save_project(Some(path.clone())).unwrap();
            if history != "clean" {
                session.apply(rename(&start.project, "Kept")).unwrap();
            }
            if history == "redo" {
                session.undo().unwrap();
            }
            let before = session.state().unwrap();
            let generation = session.terrain_source_generation();
            let saved = std::fs::read(&path).unwrap();
            let mut render = before.project.render.clone();
            render.width = 0;
            let mut commands = vec![rename(&before.project, "Uncommitted"); 2];
            commands.insert(index, Command::SetRenderSettings { render });
            let batch = Command::Batch {
                commands: vec![Command::Batch { commands }],
            };
            let mut raw = before.project.clone();
            assert!(batch.apply(&mut raw).is_err());
            assert_eq!(raw, before.project);
            let mut editor = Editor::opened(before.project.clone(), path.clone());
            let editor_before = editor.state();
            assert!(editor.apply(batch.clone()).is_err());
            assert_eq!(snapshot(&editor.state()), snapshot(&editor_before));

            assert!(session.apply(batch).is_err());
            assert_eq!(snapshot(&session.state().unwrap()), snapshot(&before));
            assert_eq!(session.terrain_source_generation(), generation);
            assert_eq!(std::fs::read(&path).unwrap(), saved);
            match history {
                "redo" => assert_eq!(
                    session.redo().unwrap().1.project.scene.objects[0].name,
                    "Kept"
                ),
                "dirty" => assert_eq!(
                    session.undo().unwrap().1.project.scene.objects[0].name,
                    "Cube"
                ),
                _ => assert!(session.undo().is_err()),
            }
        }
    }
}

#[test]
fn invalid_starter_preserves_saved_path_dirty_edits_and_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("saved.studio3d");
    let store = AutosaveStore::new(dir.path().join("recovery"));
    let mut session = Session::new();
    let start = session.new_project(None);
    session.save_project(Some(path.clone())).unwrap();
    session.apply(rename(&start.project, "Unsaved")).unwrap();
    let saved_file = std::fs::read(&path).unwrap();
    let report = session.autosave_if_needed(&store).unwrap().unwrap();
    let recovery = store.load(&report.id).unwrap();
    assert!(session.autosave_if_needed(&store).unwrap().is_none());
    let before = snapshot(&session.state().unwrap());
    let invalid_seed = TerrainSeed {
        title: None,
        name: "Empty terrain".into(),
        path: "empty.tif".into(),
        byte_size: 0,
        overlay: None,
        dimensions: None,
        elevation_range: None,
        world_origin_xz: None,
        world_span_xz: None,
        span_metres_per_unit: None,
    };
    assert!(session
        .new_project_with_recipe(None, Some(invalid_seed), |_| Ok(vec![]))
        .is_err());
    assert_eq!(snapshot(&session.state().unwrap()), before);
    assert_eq!(std::fs::read(path).unwrap(), saved_file);
    assert_eq!(store.load(&report.id).unwrap(), recovery);
    assert_eq!(session.last_report().unwrap().id, report.id);
}
