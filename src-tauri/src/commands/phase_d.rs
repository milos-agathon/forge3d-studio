//! Hardware acceptance tests run by the Phase D and E evidence collectors.
use super::*;
use serde_json::{json, Value};
use std::fs;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

fn env_path(name: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(name).expect("run through the Phase D evidence collector"))
}

fn record(path: &Path, value: &impl Serialize) {
    fs::write(path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
}

fn fixture() -> studio_core::Project {
    let path = repo_path("assets/tif/Bryce_Canyon_1024.tif");
    let mut seed = terrain_seed("Bryce.tif", &path);
    seed.dimensions = Some([1024, 1024]);
    seed.elevation_range = Some([1800., 2800.]);
    let mut project = studio_core::Project::starter("Boundary", Some(seed));
    project.render.width = 128;
    project.render.height = 96;
    project.render.shadows = false;
    project.render.still_aov.depth = true;
    project
}

fn repo_path(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join(relative)
}

fn terrain_seed(name: &str, path: &Path) -> studio_core::TerrainSeed {
    studio_core::TerrainSeed {
        name: name.into(),
        title: None,
        path: path.display().to_string(),
        byte_size: path.metadata().unwrap().len(),
        dimensions: None,
        elevation_range: None,
        world_origin_xz: None,
        world_span_xz: Some([4000., 4000.]),
        span_metres_per_unit: None,
        overlay: None,
    }
}

#[test]
#[ignore = "requires an isolated wheel, profile and GPU"]
fn live_profile_roundtrip() {
    let dir = env_path("STUDIO_D_PROFILE");
    if std::env::var_os("STUDIO_E01_PUBLIC_NATIVE_SHA256").is_some() {
        verify_public_exports(&dir);
        return;
    }
    let path = dir.parent().unwrap().join("upgrade-rollback-project.f3d");
    let state = AppState::new(dir.join("autosave"));
    let mut session = lock(&state).unwrap();
    if !path.exists() {
        let mut p = fixture();
        p.render.still_aov.albedo = true;
        p.render.still_aov.normal = true;
        p.render.still_denoise = true;
        p.render.ibl_intensity = 0.75;
        session.publish_project(studio_core::Editor::new(p));
        session.save_project(Some(path.clone())).unwrap();
    }
    let before = crate::forge3d::sha256_file(&path).unwrap();
    let base = session.open_project(&path).unwrap();
    assert!(!base.project.assets.is_empty());
    let mut settings = base.project.render.clone();
    settings.exposure += 0.3;
    session
        .apply(Command::SetRenderSettings { render: settings })
        .unwrap();
    let edited = session.state().unwrap();
    assert!(edited.can_undo);
    let forge = Forge3dState::new();
    let engine = forge.ready_render_engine().unwrap();
    assert_eq!(
        engine.adapter_profile.as_str(),
        std::env::var("STUDIO_D_EXPECTED_PROFILE").unwrap()
    );
    assert!(engine.identity.as_ref().unwrap().wheel_sha256.is_some());
    let h = studio_core::workspace::handoff(&edited.project, edited.revision, Workspace::Forge3d);
    let req = build_request(
        &h,
        &edited.project.render,
        128,
        96,
        None,
        scene_meshes(&edited.project),
    )
    .unwrap();
    let ctx = crate::render::ReceiptContext {
        job_id: "upgrade".into(),
        request_id: "upgrade".into(),
        kind: "still".into(),
        session_id: edited.session_id,
        revision: edited.revision,
        sequence: edited.project_sequence,
        sequence_id: None,
        frame_index: None,
        expected_files: vec!["still.png".into()],
    };
    let admission = crate::render::admit_render_request(
        &engine,
        &req,
        "still",
        "final",
        engine.fingerprint(),
        &ctx,
    );
    assert_eq!(
        admission.admitted,
        engine.is_capability_verified("denoise.oidn_runtime")
            && engine.is_capability_verified("aov.depth")
    );
    let active = session.state().unwrap();
    assert_eq!(active.undo_label, edited.undo_label);
    assert_eq!(active.redo_label, edited.redo_label);
    assert_eq!(json!(active.project), json!(edited.project));
    // Undo and redo are edits and refresh the modification timestamp.
    // Compare every other field, and check the saved bytes separately.
    let check_edit = |mut actual: studio_core::Project, expected: &studio_core::Project| {
        actual.updated_unix_ms = expected.updated_unix_ms;
        assert_eq!(json!(actual), json!(expected));
    };
    session.undo().unwrap();
    check_edit(session.state().unwrap().project, &base.project);
    session.redo().unwrap();
    check_edit(session.state().unwrap().project, &edited.project);
    let after = crate::forge3d::sha256_file(&path).unwrap();
    assert_eq!(before, after);
    record(
        &dir.join("session.json"),
        &json!({
            "before":before, "after":after, "profile":engine.adapter_profile,
            "engine":engine.contract_engine_identity_json(), "assets":active.project.assets,
            "quality": active.project.render, "undo":active.undo_label, "redo":active.redo_label,
            "admitted":admission.admitted, "receipt":admission.receipt
        }),
    );
}

fn verify_public_exports(dir: &Path) {
    use studio_core::{Asset, CartographyLayer, CartographyLayerKind, MeshObject, MeshSource};

    let forge = Forge3dState::new();
    let engine = forge.ready_render_engine().unwrap();
    assert_eq!(
        engine.adapter_profile.as_str(),
        std::env::var("STUDIO_D_EXPECTED_PROFILE").unwrap()
    );
    assert_eq!(
        engine.identity.as_ref().unwrap().native_extension_sha256,
        std::env::var("STUDIO_E01_PUBLIC_NATIVE_SHA256").unwrap()
    );
    assert_eq!(engine.readiness, crate::forge3d::EngineReadiness::Limited);
    assert_eq!(engine.software, Some(false));
    assert!(engine.is_capability_verified("render.terrain_still"));
    let fingerprint = engine.fingerprint().unwrap().to_owned();

    let state = AppState::new(dir.join("autosave"));
    let render = RenderState::new();
    let export = |project, target: &Path| {
        let snapshot = {
            let mut session = lock(&state).unwrap();
            session.publish_project(studio_core::Editor::new(project));
            session.state().unwrap()
        };
        render_still_inner(
            &render,
            &forge,
            &state,
            Some(target.display().to_string()),
            None,
            snapshot.session_id,
            Some(true),
            Some(snapshot.project_sequence),
            Some(fingerprint.clone()),
            None,
            None,
        )
    };
    let mut bryce = fixture();
    bryce.render.width = 320;
    bryce.render.height = 240;
    bryce.render.still_aov.depth = false;
    let output = dir.join("exports");
    fs::create_dir(&output).unwrap();

    let mut mesh = bryce.clone();
    let asset_id = studio_core::ids::new_id();
    let mesh_path = repo_path("scripts/vp06/mip-cutout.glb");
    mesh.assets.push(Asset {
        id: asset_id,
        name: "mip-cutout.glb".into(),
        path: mesh_path.display().to_string(),
        kind: AssetKind::Glb,
        byte_size: mesh_path.metadata().unwrap().len(),
    });
    mesh.scene.objects.push(studio_core::SceneObject {
        id: studio_core::ids::new_id(),
        name: "Qualification mesh".into(),
        parent: None,
        transform: Default::default(),
        visible: true,
        locked: false,
        kind: studio_core::ObjectKind::Mesh(MeshObject {
            source: MeshSource::Gltf {
                asset: asset_id,
                node: None,
            },
            material: Default::default(),
        }),
    });

    let mut hdri = bryce.clone();
    let hdr_path = repo_path("samples/media/studio-sky.hdr");
    let hdr_id = studio_core::ids::new_id();
    hdri.assets.push(Asset {
        id: hdr_id,
        name: "studio-sky.hdr".into(),
        path: hdr_path.display().to_string(),
        kind: AssetKind::Hdr,
        byte_size: hdr_path.metadata().unwrap().len(),
    });
    hdri.render.environment = Some(hdr_id);
    hdri.render.sky = true;

    let mut ibl = bryce.clone();
    ibl.render.ibl_intensity = 0.0;
    let mut depth = bryce.clone();
    depth.render.still_aov.depth = true;
    let mut denoise = bryce.clone();
    denoise.render.still_denoise = true;
    let mut plate = bryce.clone();
    plate
        .cartography
        .push(CartographyLayer::new(CartographyLayerKind::Plate {
            title: "Qualification map".into(),
            caption: String::new(),
            north_arrow: true,
            scale_bar: true,
            legend: true,
        }));

    let mut refusals = serde_json::Map::new();
    for (name, project, code, missing) in [
        (
            "mesh",
            mesh,
            "capability_unsupported",
            "mesh.camera_projection",
        ),
        ("hdri", hdri, "capability_unsupported", "sky.hdri_backdrop"),
        (
            "ibl_off",
            ibl,
            "capability_unsupported",
            "lighting.ibl_intensity",
        ),
        ("depth", depth, "aov_unavailable", "aov.depth"),
        (
            "denoise",
            denoise,
            if engine.is_capability_verified("denoise.oidn_runtime") {
                "capability_unsupported"
            } else {
                "denoise_unavailable"
            },
            "frame.in_memory_aov",
        ),
        ("plate", plate, "plate_depth_unavailable", "aov.depth"),
    ] {
        let failure = export(project, &output.join(format!("{name}.png"))).unwrap_err();
        let OutputFailure::Structured(failure) = failure else {
            panic!("{name} did not return a typed capability refusal: {failure:?}");
        };
        assert_eq!(failure.status, "unsupported", "{name}: {failure:?}");
        assert_eq!(failure.code, code, "{name}: {failure:?}");
        assert!(failure
            .missing_capabilities
            .iter()
            .any(|key| key == missing));
        assert!(failure.output_files.is_empty());
        assert!(failure.receipt.as_ref().unwrap().published_files.is_empty());
        assert_eq!(fs::read_dir(&output).unwrap().count(), 0, "{name}");
        assert!(
            render.active_child_pid().is_none(),
            "{name} reached the renderer"
        );
        refusals.insert(name.into(), json!(failure));
    }

    let seed = forge
        .terrain_seed(Some("swiss"))
        .unwrap()
        .expect("the Swiss starter must be available");
    let mut swiss = studio_core::Project::starter("Swiss", Some(seed));
    swiss.render = bryce.render.clone();
    let mut stills = serde_json::Map::new();
    for (name, project) in [("swiss", swiss), ("bryce", bryce)] {
        let png_path = output.join(format!("{name}.png"));
        let sidecar = png_path.with_extension("json");
        let frame = export(project.clone(), &png_path).unwrap();
        assert_eq!((frame.width, frame.height), (320, 240));
        let sha = |file: &Path| crate::forge3d::sha256_file(file).unwrap();
        let png_sha = sha(&png_path);
        let json_sha = sha(&sidecar);
        let collision = export(project, &png_path).unwrap_err();
        assert!(
            matches!(&collision, OutputFailure::Message(message) if message.contains("already exists")),
            "unexpected collision error: {collision:?}"
        );
        assert_eq!(sha(&png_path), png_sha);
        assert_eq!(sha(&sidecar), json_sha);
        stills.insert(
            name.into(),
            json!({
                "dimensions": [frame.width, frame.height],
                "pngSha256": png_sha,
                "sidecarSha256": json_sha,
                "receipt": frame.receipt,
                "collision": collision
            }),
        );
    }
    render.stop();
    record(
        &dir.join("public-exports.json"),
        &json!({
            "engine": engine.contract_engine_identity_json(),
            "refusals": refusals,
            "stills": stills,
        }),
    );
}

#[test]
fn d03_reconcile_produced_files_before_publication() {
    let root = Path::new("stage");
    let manifest = OutputManifest {
        required: vec![
            "out/map.png".into(),
            "out/map.json".into(),
            "out/map_depth.png".into(),
        ],
        plate: None,
    };
    let mut produced = vec![root.join("map_depth.png"), root.join("map.png")];
    manifest.verify_produced(root, &produced).unwrap();
    assert!(manifest.verify_produced(root, &produced[..1]).is_err());
    produced.push(root.join("map.png"));
    assert!(manifest.verify_produced(root, &produced).is_err());
    produced[2] = root.join("extra.png");
    assert!(manifest.verify_produced(root, &produced).is_err());
}

fn wait_for(what: &str, check: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !check() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn inventory(dir: &Path) -> Vec<String> {
    let mut files: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.is_file())
        .map(|p| p.display().to_string())
        .collect();
    files.sort();
    files
}

fn preview(
    render: &RenderState,
    forge: &Forge3dState,
    app: &AppState,
) -> Result<RenderFrame, String> {
    render_frame_inner(
        render,
        forge,
        app,
        Some(128),
        Some(96),
        Some("preview".into()),
        None,
    )
}

fn change_project(app: &AppState, action: &str) {
    let mut session = lock(app).unwrap();
    if action == "replacement" {
        session.new_project(Some("Replacement".into()));
    } else {
        let mut viewport = session.state().unwrap().project.viewport;
        viewport.mode = studio_core::ViewportMode::Rendered;
        session.apply(Command::SetViewport { viewport }).unwrap();
    }
}

// Each queue entry freezes the project and engine at enqueue time. Dispatch
// through the same command bodies used by the desktop bridge.
struct QueuedJob {
    kind: &'static str,
    dir: PathBuf,
    session: u64,
    sequence: u64,
    fingerprint: String,
}

impl QueuedJob {
    fn dispatch(
        &self,
        render: &RenderState,
        forge: &Forge3dState,
        app: &AppState,
    ) -> Result<crate::render::JobReceipt, Value> {
        let path = |name: &str| self.dir.join(name).display().to_string();
        match self.kind {
            "preview" => preview(render, forge, app)
                .map(|frame| frame.receipt.unwrap())
                .map_err(Value::String),
            "still" => render_still_inner(
                render,
                forge,
                app,
                Some(path("still.png")),
                None,
                self.session,
                Some(true),
                Some(self.sequence),
                Some(self.fingerprint.clone()),
                Some("still".into()),
                None,
            )
            .map(|frame| {
                let mut names: Vec<_> = frame
                    .produced_files
                    .iter()
                    .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
                    .collect();
                names.sort();
                assert_eq!(names, ["still.png", "still_depth.png"]);
                record(
                    &self.dir.with_extension("produced.json"),
                    &frame.produced_files,
                );
                frame.receipt.unwrap()
            })
            .map_err(|failure| json!(failure)),
            "keyed-frame" => render_animation_frame_inner(
                render,
                forge,
                app,
                0.,
                128,
                96,
                Some("final".into()),
                path("frame_0000.png"),
                self.session,
                Some(self.sequence),
                Some(self.fingerprint.clone()),
                Some("sequence".into()),
                None,
                Some("sequence".into()),
                Some(1),
            )
            .map(|frame| frame.receipt.unwrap())
            .map_err(|failure| json!(failure)),
            _ => unreachable!(),
        }
    }
}

// Each group starts with its own renderer and exercises all seven actions.
// A failed group can be reproduced without replaying unrelated GPU work.
macro_rules! boundary_group {
    ($name:ident, $kind:literal, $boundary:literal) => {
        #[test]
        #[ignore = "requires an isolated qualified wheel and GPU"]
        fn $name() {
            run_boundary_group($kind, $boundary);
        }
    };
}

boundary_group!(
    live_boundary_matrix_keyed_accepted,
    "keyed-frame",
    "accepted"
);
boundary_group!(
    live_boundary_matrix_keyed_admission,
    "keyed-frame",
    "admission"
);
boundary_group!(
    live_boundary_matrix_keyed_publication,
    "keyed-frame",
    "publication"
);
boundary_group!(live_boundary_matrix_preview_accepted, "preview", "accepted");
boundary_group!(
    live_boundary_matrix_preview_admission,
    "preview",
    "admission"
);
boundary_group!(
    live_boundary_matrix_preview_publication,
    "preview",
    "publication"
);
boundary_group!(live_boundary_matrix_still_accepted, "still", "accepted");
boundary_group!(live_boundary_matrix_still_admission, "still", "admission");
boundary_group!(
    live_boundary_matrix_still_publication,
    "still",
    "publication"
);

#[test]
fn retirement_cannot_win_during_offline_admission_before_the_child_starts() {
    let root =
        std::env::temp_dir().join(format!("studio-admission-{}", studio_core::ids::new_id()));
    fs::create_dir_all(&root).unwrap();
    let app = AppState::new(root.join("autosave"));
    let snapshot = lock(&app)
        .unwrap()
        .publish_project(studio_core::Editor::new(fixture()));
    let render = Arc::new(RenderState::new());
    let epoch = render.configure(true, false).unwrap();
    let (arrive, arrived) = mpsc::sync_channel(0);
    let (release, resume) = mpsc::sync_channel(0);
    *render.boundary.lock().unwrap() = Some(("admission", arrive));
    *render.resume.lock().unwrap() = Some(resume);
    let job = QueuedJob {
        kind: "still",
        dir: root.clone(),
        session: snapshot.session_id,
        sequence: snapshot.project_sequence,
        fingerprint: "changed-engine".to_owned(),
    };
    let process = Arc::clone(&render);
    let thread = std::thread::spawn(move || {
        let forge = Forge3dState::new();
        forge.set_cached_engine_for_test(crate::forge3d::engine_status_from_probe(
            "missing-python",
            None,
            &json!({"ok":false,"detail":"offline"}),
        ));
        job.dispatch(&process, &forge, &app)
    });
    arrived.recv_timeout(Duration::from_secs(10)).unwrap();
    render.expire_idle_window();
    let automatic = render.hibernate(epoch, false).unwrap();
    let manual = render.hibernate(epoch, true).unwrap();
    release.send(()).unwrap();
    assert!(thread.join().unwrap().is_err());
    assert!(!root.join("still.png").exists());
    fs::remove_dir_all(&root).unwrap();
    assert_eq!(
        (automatic, manual),
        (false, false),
        "admission must hold retirement"
    );
    assert!(render.hibernate(epoch, true).unwrap());
}

fn run_boundary_group(kind: &'static str, boundary: &'static str) {
    let root = env_path("STUDIO_D_RUN").join("D04");
    let scratch = env_path("FORGE3D_STUDIO_SCRATCH_DIR");
    fs::create_dir_all(&scratch).unwrap();
    let service = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("scripts/phase-d/barrier_service.py");
    let render = Arc::new(RenderState::new_for_test(service, scratch.clone()));
    let forge = Arc::new(Forge3dState::new());
    let engine = forge.ready_render_engine().unwrap();
    let profile = std::env::var("STUDIO_D_EXPECTED_PROFILE")
        .unwrap_or_else(|_| "forge3d.adapter.v1/candidate-mapscene-frame".to_owned());
    assert!(matches!(
        profile.as_str(),
        "forge3d.adapter.v1/candidate-mapscene-frame" | "forge3d.adapter.v1/pinned-control"
    ));
    assert_eq!(engine.adapter_profile.as_str(), profile);
    let identity = engine.identity.as_ref().unwrap();
    assert!(identity.wheel_sha256.is_some());
    assert_eq!(
        identity.c07_native_match,
        profile == "forge3d.adapter.v1/candidate-mapscene-frame"
    );
    let mut events = Vec::new();
    let mut low_ram = true;
    let kinds = ["preview", "still", "keyed-frame"];
    let index = kinds.iter().position(|k| *k == kind).unwrap();
    for action in [
        "expiry",
        "manual",
        "tier",
        "mode",
        "cancel",
        "replacement",
        "crash",
    ] {
        let label = format!("{kind}-{boundary}-{action}");
        eprintln!("checking {label}");
        let dir = root.join(&label);
        fs::create_dir_all(&dir).unwrap();
        let app = Arc::new(AppState::new(dir.join("autosave")));
        let save = dir.join("saved.f3d");
        let snap = {
            let mut session = lock(&app).unwrap();
            session.publish_project(studio_core::Editor::new(fixture()));
            session.save_project(Some(save.clone())).unwrap();
            session.state().unwrap()
        };
        let hash = crate::forge3d::sha256_file(&save).unwrap();
        let export = dir.join("exports");
        fs::create_dir_all(&export).unwrap();
        if action == "expiry" {
            low_ram = true;
        }
        let epoch = render.configure(low_ram, boundary != "admission").unwrap();
        let pre = preview(&render, &forge, &app).unwrap();
        let start = render.current_generation();
        let pid = render.active_child_pid().unwrap();
        assert_eq!(pre.render_generation, start);
        let worker = fs::read_to_string(root.join("worker.pid")).unwrap();
        let (arrive, arrived) = mpsc::sync_channel(0);
        let (release, resume) = mpsc::sync_channel(0);
        *render.boundary.lock().unwrap() = Some((boundary, arrive));
        *render.resume.lock().unwrap() = Some(resume);
        if boundary == "accepted" {
            fs::write(root.join("hold"), b"").unwrap();
        }
        let (r, f, a) = (render.clone(), forge.clone(), app.clone());
        let mut queue = std::collections::VecDeque::new();
        for offset in 0..3 {
            let item = kinds[(index + offset) % 3];
            let destination = if offset == 0 {
                export.clone()
            } else {
                dir.join(item)
            };
            fs::create_dir_all(&destination).unwrap();
            queue.push_back(QueuedJob {
                kind: item,
                dir: destination,
                session: snap.session_id,
                sequence: snap.project_sequence,
                fingerprint: engine.fingerprint().unwrap().to_owned(),
            });
        }
        let active = queue.pop_front().unwrap();
        let running = std::thread::spawn(move || active.dispatch(&r, &f, &a));
        assert_eq!(
            arrived.recv_timeout(Duration::from_secs(120)).unwrap(),
            boundary
        );
        if boundary == "publication" && kind == "still" {
            // The first link is visible, but staging still holds the full
            // preflighted batch, including files that cancellation may skip.
            let stage = fs::read_dir(&export)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| path.is_dir())
                .unwrap();
            let staged = inventory(&stage);
            assert_eq!(staged.len(), 3);
            assert_eq!(inventory(&export).len(), 1);
            let bytes = fs::read(stage.join("still.json")).unwrap();
            let metadata: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(metadata["jobId"], "still");
            assert_eq!(metadata["sessionId"], snap.session_id);
            fs::write(dir.join("staged.json"), bytes).unwrap();
            record(&dir.join("staged-files.json"), &staged);
        }
        if boundary == "admission" {
            assert_eq!(fs::read_dir(&export).unwrap().count(), 0);
            assert_eq!(render.active_requests(), 0);
        }
        if boundary == "accepted" {
            wait_for("Python acceptance", || root.join("accepted").exists());
            assert_eq!(render.active_requests(), 1);
            let busy = preview(&render, &forge, &app).unwrap_err();
            assert!(busy.contains("renderer_busy"), "{busy}");
            assert_eq!(render.active_child_pid(), Some(pid));
        }
        let mut cancel = None;
        let mut edit = None;
        match action {
            "expiry" | "manual" => {
                if action == "expiry" {
                    render.expire_idle_window();
                }
                // Publication holds the project lock. Exercise the service's
                // retirement guard directly while the export is reserved.
                let retired = if boundary == "publication" {
                    render.hibernate(epoch, action == "manual").unwrap()
                } else {
                    render_hibernate_inner(&render, &app, epoch, action == "manual").unwrap()
                };
                assert!(
                    !retired,
                    "in-flight {kind} must reserve the renderer during {boundary}"
                );
            }
            "tier" => {
                low_ram = !low_ram;
                render.configure(low_ram, true).unwrap();
                assert_eq!(render.active_child_pid(), Some(pid));
            }
            "mode" | "replacement" if boundary == "publication" => {
                assert!(app.session.try_lock().is_err());
                let a = app.clone();
                let (tx, rx) = mpsc::sync_channel(0);
                edit = Some(std::thread::spawn(move || {
                    tx.send(()).unwrap();
                    change_project(&a, action);
                }));
                rx.recv().unwrap();
            }
            "mode" | "replacement" => change_project(&app, action),
            "cancel" => {
                let r = render.clone();
                let dst = export.clone();
                cancel = Some(std::thread::spawn(move || {
                    r.stop();
                    inventory(&dst)
                }));
                wait_for("cancel generation", || render.current_generation() != start);
            }
            "crash" => {
                fs::write(root.join("crash"), b"").unwrap();
                wait_for("child exit", || render.child_exited(start));
            }
            _ => unreachable!(),
        }
        if boundary == "accepted" {
            if action == "cancel" {
                wait_for("cancelled worker exit", || render.child_exited(start));
            }
            fs::remove_file(root.join("hold")).unwrap();
            fs::remove_file(root.join("accepted")).unwrap();
        }
        let acknowledged = if boundary != "publication" {
            cancel.take().map(|t| t.join().unwrap())
        } else {
            None
        };
        release.send(()).unwrap();
        let result = running.join().unwrap();
        *render.boundary.lock().unwrap() = None;
        *render.resume.lock().unwrap() = None;
        if let Some(t) = edit {
            t.join().unwrap();
        }
        let files = inventory(&export);
        assert!(fs::read_dir(&export)
            .unwrap()
            .all(|e| e.unwrap().path().is_file()));
        let expected_error = match action {
            "cancel" => Some("cancelled"),
            "crash" if boundary == "accepted" => Some("renderer_crashed"),
            "mode" | "replacement" if boundary != "publication" => Some("stale_session_or_engine"),
            _ => None,
        };
        let (receipt, failure) = match result {
            Ok(receipt) => {
                assert_eq!(expected_error, None, "{label}");
                assert_eq!(receipt.kind, kind);
                assert_eq!(
                    files.len(),
                    match kind {
                        "preview" => 0,
                        "still" => 3,
                        _ => 2,
                    }
                );
                if kind == "still" {
                    let bytes = fs::read(export.join("still.json")).unwrap();
                    let sidecar: Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(sidecar["jobId"], "still");
                    assert_eq!(sidecar["sessionId"], snap.session_id);
                    if boundary == "publication" {
                        assert_eq!(fs::read(dir.join("staged.json")).unwrap(), bytes);
                    }
                }
                (json!(receipt), Value::Null)
            }
            Err(failure) => {
                let code = expected_error.unwrap_or_else(|| panic!("{label}: {failure}"));
                if kind == "preview" {
                    assert!(
                        failure.as_str().unwrap().starts_with(code),
                        "{label}: {failure}"
                    );
                } else {
                    assert_eq!(failure["code"], code, "{label}: {failure}");
                    if action == "crash" {
                        assert_eq!(failure["receipt"]["error"]["retryable"], true);
                    }
                }
                if action == "crash" {
                    assert!(!render.is_reserved());
                }
                assert_eq!(
                    files.len(),
                    usize::from(
                        kind != "preview" && action == "cancel" && boundary == "publication"
                    )
                );
                (failure["receipt"].clone(), failure)
            }
        };
        if let Some(at_ack) = acknowledged.or_else(|| cancel.map(|t| t.join().unwrap())) {
            assert_eq!(at_ack, files, "write after cancel acknowledgement");
        }
        if !receipt.is_null() {
            let decision = studio_core::renderer_contract::validate_document(&receipt);
            assert!(decision.valid, "{label}: {:?}", decision.rule_codes);
            let mut listed: Vec<String> =
                serde_json::from_value(receipt["publishedFiles"].clone()).unwrap();
            listed.sort();
            assert_eq!(files, listed);
            assert_eq!(receipt["sessionId"], snap.session_id);
        }
        let mut pending = Vec::new();
        for job in queue {
            let current = lock(&app).unwrap().state().unwrap();
            if current.session_id != job.session || current.project_sequence != job.sequence {
                assert!(matches!(action, "replacement" | "mode"));
                assert!(inventory(&job.dir).is_empty());
                pending.push(json!({"kind":job.kind,"discarded":"project changed"}));
                continue;
            }
            let done = job.dispatch(&render, &forge, &app).unwrap();
            assert_eq!(done.session_id, job.session);
            assert_eq!(done.kind, job.kind);
            let mut outputs = done.published_files.clone();
            outputs.sort();
            assert_eq!(outputs, inventory(&job.dir));
            let queued_receipt = json!(done);
            let decision = studio_core::renderer_contract::validate_document(&queued_receipt);
            assert!(decision.valid, "{label} queued: {:?}", decision.rule_codes);
            pending.push(queued_receipt);
        }
        assert_eq!(crate::forge3d::sha256_file(&save).unwrap(), hash);
        let reopened = lock(&app).unwrap().open_project(&save).unwrap();
        assert_eq!(json!(reopened.project), json!(snap.project));
        if matches!(action, "mode" | "replacement") {
            assert_eq!(
                preview(&render, &forge, &app)
                    .unwrap()
                    .receipt
                    .unwrap()
                    .session_id,
                reopened.session_id
            );
        }
        assert_eq!(inventory(&export), files);
        if action == "crash" {
            assert!(!render.is_reserved());
            assert!(render.current_generation() > start);
        }
        if action == "tier" {
            assert_ne!(render.active_child_pid(), Some(pid));
        }
        assert_eq!(
            fs::read_dir(&scratch)
                .unwrap()
                .filter(|e| e.as_ref().unwrap().path().is_dir())
                .count(),
            1
        );
        events.push(
                json!({"case":label, "session":snap.session_id, "generation":start,
                "pid":pid,"worker":worker,"nextPid":render.active_child_pid(),
                "nextGeneration":render.current_generation(), "receipt":receipt,
                "kind":kind,"boundary":boundary,"action":action,"failure":failure,"queued":pending, "savedSha256":hash, "published":files}),
            );
        record(
            &root.join(format!("boundaries-{kind}-{boundary}.json")),
            &events,
        );
    }
    assert_eq!(events.len(), 7);
    render.stop();
    record(
        &root.join(format!("service-events-{kind}-{boundary}.json")),
        &render.lifecycle_events(),
    );
    assert_eq!(fs::read_dir(scratch).unwrap().count(), 0);
}
