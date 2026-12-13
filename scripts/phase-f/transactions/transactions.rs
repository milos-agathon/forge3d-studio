use studio_core::{Command, Editor, Project, Session};

#[path = "../../../crates/studio-core/tests/performance.rs"]
mod performance;

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
struct Count;
static BYTES: AtomicUsize = AtomicUsize::new(0);
unsafe impl GlobalAlloc for Count {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = System.alloc(layout);
        if !ptr.is_null() {
            BYTES.fetch_add(layout.size(), Ordering::Relaxed);
        }
        ptr
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        BYTES.fetch_sub(layout.size(), Ordering::Relaxed);
        System.dealloc(ptr, layout);
    }
}
#[global_allocator]
static ALLOC: Count = Count;

#[test]
fn clone_largest_fixture() {
    // The build script copies the existing large_project constructor verbatim.
    let p = fixture::large_project(10_000, 2_000, 200);
    p.validate().unwrap();
    let start = std::time::Instant::now();
    let before = BYTES.load(Ordering::Relaxed);
    let copy = p.clone();
    let bytes = BYTES.load(Ordering::Relaxed) - before;
    let micros = start.elapsed().as_micros();
    assert_eq!(copy, p);
    assert!(bytes > 0);
    println!("10000 objects 2000 animated 200 keys clone_us={micros} heap_bytes={bytes}");
}
#[allow(unused_imports, dead_code)]
mod fixture {
    include!(concat!(env!("OUT_DIR"), "/fixture.rs"));
}

fn rename(p: &Project, name: &str) -> Command {
    Command::RenameObject {
        id: p.scene.objects[0].id,
        name: name.to_string(),
    }
}

// Successful editor operations touch the timestamp independently. Rejection
// comparisons below include the timestamp and every other serialized field.
fn assert_replayed(actual: Project, mut expected: Project) {
    assert!(actual.updated_unix_ms >= actual.created_unix_ms);
    assert!(expected.updated_unix_ms >= expected.created_unix_ms);
    expected.updated_unix_ms = actual.updated_unix_ms;
    assert_eq!(actual, expected);
}

#[test]
fn complete_rejection_and_history() {
    for history in ["clean", "dirty", "redo"] {
        for nested in [false, true] {
            for index in 0..3 {
                let tmp = tempfile::tempdir().unwrap();
                let file = tmp.path().join("test.studio3d");
                let mut session = Session::new();
                let p = session.new_project(None).project;
                session.save_project(Some(file.clone())).unwrap();
                let mut editor = Editor::opened(p.clone(), file.clone());
                let selection = vec![p.scene.objects[0].id];
                session.set_selection(selection.clone()).unwrap();
                editor.set_selection(selection).unwrap();
                if history != "clean" {
                    for name in ["one", "two", "three"] {
                        editor.apply(rename(&p, name)).unwrap();
                        session.apply(rename(&p, name)).unwrap();
                    }
                }
                if history == "redo" {
                    for _ in 0..2 {
                        editor.undo().unwrap();
                        session.undo().unwrap();
                    }
                }
                let before = session.state().unwrap();
                let generation = session.terrain_source_generation();
                let disk = std::fs::read(&file).unwrap();
                let prior = serde_json::to_vec(&editor.state()).unwrap();
                let mut render = p.render.clone();
                render.width = 0;
                let mut commands = vec![rename(&p, "a"), rename(&p, "b")];
                commands.insert(index, Command::SetRenderSettings { render });
                let mut batch = Command::Batch { commands };
                if nested {
                    let mut outer = vec![rename(&p, "outer"), rename(&p, "after")];
                    outer.insert(index, batch);
                    batch = Command::Batch { commands: outer };
                }
                let mut raw = before.project.clone();
                assert!(batch.apply(&mut raw).is_err());
                assert_eq!(raw, before.project);
                assert!(editor.apply(batch.clone()).is_err());
                assert_eq!(serde_json::to_vec(&editor.state()).unwrap(), prior);
                assert!(session.apply(batch).is_err());
                assert_eq!(
                    serde_json::to_vec(&session.state().unwrap()).unwrap(),
                    serde_json::to_vec(&before).unwrap()
                );
                assert_eq!(generation, session.terrain_source_generation());
                assert_eq!(disk, std::fs::read(&file).unwrap());
                if history == "redo" {
                    for name in ["two", "three"] {
                        editor.redo().unwrap();
                        assert_eq!(
                            session.redo().unwrap().1.project.scene.objects[0].name,
                            name
                        );
                        assert_replayed(editor.state().project, session.state().unwrap().project);
                    }
                }
                assert!(editor.redo().is_err() && session.redo().is_err());
                if history != "clean" {
                    for name in ["two", "one", "Cube"] {
                        editor.undo().unwrap();
                        assert_eq!(
                            session.undo().unwrap().1.project.scene.objects[0].name,
                            name
                        );
                        assert_replayed(editor.state().project, session.state().unwrap().project);
                    }
                }
                assert!(editor.undo().is_err() && session.undo().is_err());
                println!("verified raw editor session {history} nested={nested} index={index}");
            }
        }
    }
}

#[test]
fn canonical_inverse_round_trip_and_limit() {
    let p = Project::new("batch");
    let mut created = p.scene.objects[0].clone();
    created.id = studio_core::ids::new_id();
    created.name = "unique".into();
    let command = Command::Batch {
        commands: vec![
            rename(&p, "first"),
            Command::Batch {
                commands: vec![
                    Command::CreateObject {
                        object: created,
                        index: None,
                    },
                    rename(&p, "second"),
                ],
            },
        ],
    };
    let mut raw = p.clone();
    let inverse = command.apply(&mut raw).unwrap();
    let expected = raw.clone();
    let redo = inverse.apply(&mut raw).unwrap();
    assert_eq!(raw, p);
    redo.apply(&mut raw).unwrap();
    assert_eq!(raw, expected);
    let mut editor = Editor::with_history_limit(p.clone(), 2);
    editor.apply(rename(&p, "evicted")).unwrap();
    editor.apply(command).unwrap();
    editor.apply(rename(&p, "third")).unwrap();
    editor.undo().unwrap();
    assert_replayed(editor.state().project, expected.clone());
    editor.undo().unwrap();
    assert_eq!(editor.state().project.scene.objects[0].name, "evicted");
    assert!(editor.undo().is_err());
    editor.redo().unwrap();
    assert_replayed(editor.state().project, expected);
    editor.redo().unwrap();
    assert_eq!(editor.state().project.scene.objects[0].name, "third");
}
