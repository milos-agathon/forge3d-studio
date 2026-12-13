use super::*;
use std::fs;

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("studio-release-{}", studio_core::ids::new_id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn outputs(folder: &Path) -> OutputManifest {
    let names = [
        "scene.png",
        "scene.json",
        "scene_depth.png",
        "scene_albedo.png",
        "scene_normal.png",
        "scene_plate.png",
    ];
    OutputManifest {
        required: names.iter().map(|name| folder.join(name)).collect(),
        plate: Some(folder.join("scene_plate.png")),
    }
}

fn populate(stage: &StillOutput) {
    for path in &stage.owned {
        fs::write(path, path.file_name().unwrap().to_string_lossy().as_bytes()).unwrap();
    }
}

#[test]
fn publication_matrix_preserves_all_existing_members_and_exact_durable_prefix() {
    for mode in [
        "existing",
        "writer",
        "no-permission",
        "disk-full",
        "missing",
    ] {
        for index in 0..6 {
            let scratch = Scratch::new();
            let manifest = outputs(&scratch.0);
            manifest.preflight().unwrap();
            let stage = StillOutput::for_manifest(&manifest).unwrap();
            let root = stage.root.clone();
            populate(&stage);
            let prepared = stage.prepare_staged(&manifest, None).unwrap();
            let paths: Vec<_> = prepared
                .files
                .iter()
                .map(|(_, path)| path.clone())
                .collect();
            assert_eq!(paths.last(), Some(&manifest.required[0]));
            let collision = &paths[index];
            let mut committed = 0;
            match mode {
                "existing" => {
                    drop(prepared);
                    fs::write(collision, b"existing").unwrap();
                    assert!(manifest.preflight().is_err());
                    assert!(stage.publish(&manifest).is_err());
                }
                "missing" => {
                    let source = prepared.files[index].0.clone();
                    drop(prepared);
                    fs::remove_file(&source).unwrap();
                    assert!(stage.publish(&manifest).is_err());
                }
                _ => {
                    let err = stage
                        .commit_prepared_with(prepared, |source, dest| {
                            if dest == collision {
                                match mode {
                                    "writer" => fs::write(dest, b"other writer")?,
                                    "no-permission" => {
                                        return Err(std::io::ErrorKind::PermissionDenied.into())
                                    }
                                    "disk-full" => {
                                        return Err(std::io::Error::from_raw_os_error(112))
                                    }
                                    _ => unreachable!(),
                                }
                            }
                            fs::hard_link(source, dest)
                        })
                        .unwrap_err();
                    let reported = match err {
                        OutputFailure::Partial { output_files, .. } => output_files,
                        OutputFailure::Message(_) if index == 0 => vec![],
                        _ => panic!("missing partial receipt for {mode} at {index}"),
                    };
                    assert_eq!(
                        reported,
                        paths[..index]
                            .iter()
                            .map(|p| p.display().to_string())
                            .collect::<Vec<_>>()
                    );
                    committed = index;
                }
            }
            drop(stage);
            assert!(!root.exists(), "staging leak for {mode} at {index}");
            for (position, path) in paths.iter().enumerate() {
                if position < committed {
                    assert_eq!(
                        fs::read(path).unwrap(),
                        path.file_name().unwrap().to_string_lossy().as_bytes()
                    );
                } else if position == index && matches!(mode, "existing" | "writer") {
                    let other = if mode == "writer" {
                        "other writer"
                    } else {
                        "existing"
                    };
                    assert_eq!(fs::read(path).unwrap(), other.as_bytes());
                } else {
                    assert!(!path.exists());
                }
            }
            println!(
                "publication {mode} at {index} committed {committed} verified {}",
                collision.file_name().unwrap().to_string_lossy()
            );
        }
    }
}

#[test]
fn validated_staging_member_cannot_be_substituted_at_the_same_name() {
    let scratch = Scratch::new();
    let manifest = outputs(&scratch.0);
    let stage = StillOutput::for_manifest(&manifest).unwrap();
    populate(&stage);
    let files = stage.prepare_staged(&manifest, None).unwrap();
    let original = &files.files[0].0;
    let parked = scratch.0.join("original");
    if fs::rename(original, &parked).is_ok() {
        fs::write(original, b"substitution").unwrap();
        assert!(stage
            .commit_prepared_with(files, |a, b| fs::hard_link(a, b))
            .is_err());
        assert!(manifest.required.iter().all(|p| !p.exists()));
        assert!(!manifest.plate.as_ref().unwrap().exists());
    } else {
        assert!(fs::write(original, b"tampered").is_err());
        let committed = stage
            .commit_prepared_with(files, |a, b| fs::hard_link(a, b))
            .unwrap();
        assert_eq!(committed.len(), 6);
    }
}

#[test]
fn relink_rejects_replaced_bytes_wrong_types_and_redirected_inputs() {
    let scratch = Scratch::new();
    let source = scratch.0.join("terrain.tif");
    fs::write(&source, b"before").unwrap();
    let path = source.to_str().unwrap();
    let expected = asset_fingerprint(path.to_owned()).unwrap();
    assert!(checked_relink(path, AssetKind::Dem, 6, Some(&expected)).is_ok());
    assert!(checked_relink(path, AssetKind::Gltf, 6, Some(&expected)).is_err());
    assert!(checked_relink(path, AssetKind::Dem, 5, Some(&expected)).is_err());
    fs::write(&source, b"after!").unwrap();
    assert!(checked_relink(path, AssetKind::Dem, 6, Some(&expected)).is_err());
    fs::remove_file(&source).unwrap();
    assert!(checked_relink(path, AssetKind::Dem, 6, Some(&expected)).is_err());
    for bad in [
        "//server/share/data.tif",
        "D:/folder/../data.tif",
        "relative.tif",
        "C:/NUL.tif",
    ] {
        assert!(checked_relink(bad, AssetKind::Dem, 6, Some(&expected)).is_err());
    }
}

#[test]
fn save_cannot_replace_a_different_file_at_the_original_open_path() {
    let scratch = Scratch::new();
    let path = scratch.0.join("ordinary.studio3d");
    let saved = scratch.0.join("original.studio3d");
    let mut session = Session::new();
    session.new_project(Some("Ordinary".to_owned()));
    session.save_with_policy(Some(path.clone()), true).unwrap();
    let original = fs::read(&path).unwrap();
    fs::rename(&path, &saved).unwrap();
    fs::write(&path, b"other project").unwrap();
    assert!(session.save_with_policy(None, false).is_err());
    assert_eq!(fs::read(saved).unwrap(), original);
    assert_eq!(fs::read(path).unwrap(), b"other project");
}
