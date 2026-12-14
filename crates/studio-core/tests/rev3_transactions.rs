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
        for nested in [false, true] {
            for missing_id in [false, true] {
                for index in 0..3 {
                    let dir = tempfile::tempdir().unwrap();
                    let path = dir.path().join("project.studio3d");
                    let mut session = Session::new();
                    let start = session.new_project(None);
                    session.save_project(Some(path.clone())).unwrap();
                    let mut editor = Editor::opened(start.project.clone(), path.clone());
                    let selected = vec![start.project.scene.objects[0].id];
                    editor.set_selection(selected.clone()).unwrap();
                    session.set_selection(selected).unwrap();
                    if history != "clean" {
                        for name in ["First", "Kept", "Latest"] {
                            editor.apply(rename(&start.project, name)).unwrap();
                            session.apply(rename(&start.project, name)).unwrap();
                        }
                    }
                    if history == "redo" {
                        for _ in 0..2 {
                            session.undo().unwrap();
                            editor.undo().unwrap();
                        }
                    }
                    let before = session.state().unwrap();
                    let generation = session.terrain_source_generation();
                    let saved = std::fs::read(&path).unwrap();
                    let mut render = before.project.render.clone();
                    render.width = 0;
                    let mut commands = vec![rename(&before.project, "Uncommitted"); 2];
                    commands.insert(
                        index,
                        if missing_id {
                            Command::DeleteObject { id: ids::new_id() }
                        } else {
                            Command::SetRenderSettings { render }
                        },
                    );
                    let mut batch = Command::Batch { commands };
                    if nested {
                        let mut commands = vec![rename(&before.project, "Outside"); 2];
                        commands.insert(index, batch);
                        batch = Command::Batch { commands };
                    }
                    let mut raw = before.project.clone();
                    assert!(batch.apply(&mut raw).is_err());
                    assert_eq!(raw, before.project);
                    let editor_before = editor.state();
                    assert!(editor.apply(batch.clone()).is_err());
                    assert_eq!(snapshot(&editor.state()), snapshot(&editor_before));

                    assert!(session.apply(batch).is_err());
                    assert_eq!(snapshot(&session.state().unwrap()), snapshot(&before));
                    assert_eq!(session.terrain_source_generation(), generation);
                    assert_eq!(std::fs::read(&path).unwrap(), saved);
                    if history == "redo" {
                        for name in ["Kept", "Latest"] {
                            editor.redo().unwrap();
                            let project = session.redo().unwrap().1.project;
                            assert_eq!(project.scene.objects[0].name, name);
                            assert_eq!(editor.project().scene, project.scene);
                        }
                    }
                    assert!(editor.redo().is_err() && session.redo().is_err());
                    if history != "clean" {
                        for name in ["Kept", "First", "Cube"] {
                            editor.undo().unwrap();
                            let project = session.undo().unwrap().1.project;
                            assert_eq!(project.scene.objects[0].name, name);
                            assert_eq!(editor.project().scene, project.scene);
                            assert_eq!(editor.project().selection, project.selection);
                        }
                    }
                    assert!(editor.undo().is_err() && session.undo().is_err());
                }
            }
        }
    }
}

#[test]
fn nested_group_inverse_and_redo_preserve_created_ids_at_history_limit() {
    let source = Project::new("Revision");
    let mut created = source.scene.objects[0].clone();
    created.id = ids::new_id();
    let id = created.id;
    let group = Command::Batch {
        commands: vec![
            rename(&source, "first"),
            Command::Batch {
                commands: vec![
                    Command::CreateObject {
                        object: created,
                        index: Some(0),
                    },
                    Command::RenameObject {
                        id,
                        name: "second".into(),
                    },
                ],
            },
        ],
    };
    let mut raw = source.clone();
    let inverse = group.apply(&mut raw).unwrap();
    let expected = raw.clone();
    let redo = inverse.apply(&mut raw).unwrap();
    assert_eq!(raw, source);
    redo.apply(&mut raw).unwrap();
    assert_eq!(raw, expected);
    let mut editor = Editor::with_history_limit(source.clone(), 2);
    editor.apply(rename(&source, "Evicted")).unwrap();
    editor.apply(group).unwrap();
    editor.apply(rename(&source, "Last")).unwrap();
    editor.undo().unwrap();
    assert_eq!(editor.project().scene, expected.scene);
    editor.undo().unwrap();
    assert_eq!(editor.project().scene.objects[0].name, "Evicted");
    assert!(editor.undo().is_err());
    editor.redo().unwrap();
    assert_eq!(editor.project().scene, expected.scene);
    assert_eq!(editor.project().scene.objects[0].id, id);
    editor.redo().unwrap();
    assert_eq!(editor.project().scene.objects[1].name, "Last");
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
