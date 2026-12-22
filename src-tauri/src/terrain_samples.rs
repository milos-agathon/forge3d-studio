//! Reuse of the DEM samples behind the bundled starters.
//!
//! Opening a starter samples its DEM twice: a coarse grid for the project's
//! metadata and the viewport's own grid. Each run starts Python and decodes
//! the whole raster, about 2.5 s for the Swiss DEM and longer while the rest
//! of the app starts. The starter files are pinned by SHA-256, so a sample of
//! one can be kept for good, and the usual grids ship with the app. Every
//! other DEM is sampled on request, because its bytes can change.

use crate::forge3d::{sample_terrain, EngineStatus, PREVIEW_SCRIPT};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

type Slot = Arc<Mutex<Option<String>>>;

/// The last few samples, most recent first. A slot stays locked while its
/// sample is computed, so a second request waits instead of sampling again.
static SLOTS: Mutex<Vec<(String, Slot)>> = Mutex::new(Vec::new());
const MAX_SLOTS: usize = 8;

/// The sampler's own replies for the starter DEMs at the metadata grid and the
/// two default viewport grids. The first line is the digest of the sampler that
/// made them, so a changed sampler ignores them. After such a change, run
/// `shipped_samples_match_the_sampler` with `FORGE3D_STUDIO_UPDATE_SAMPLES=1`.
const SHIPPED: &str = include_str!("starter_samples.txt");
#[cfg(test)]
const SHIPPED_GRIDS: [u32; 3] = [48, 64, 96];

fn sampler_digest() -> String {
    format!("{:x}", Sha256::digest(PREVIEW_SCRIPT.replace("\r\n", "\n")))
}

fn shipped(stored: &str, sha: &str, resolution: u32) -> Option<Value> {
    let mut lines = stored.lines();
    if lines.next()? != sampler_digest() {
        return None;
    }
    let name = format!("{sha} {resolution} ");
    parse(lines.find_map(|line| line.strip_prefix(&name))?, resolution)
}

/// Sample a DEM for the viewport. Same reply as [`sample_terrain`].
pub(crate) fn sample(engine: &EngineStatus, path: &str, resolution: u32) -> Result<Value, String> {
    let resolution = resolution.clamp(8, 256);
    let compute = || sample_terrain(engine, path, resolution);
    let Some(sha) = crate::starters::pinned_sha(Path::new(path)) else {
        return compute();
    };
    if let Some(value) = shipped(SHIPPED, sha, resolution) {
        return Ok(value);
    }
    let key = sample_key(
        sha,
        resolution,
        &engine.python,
        engine.python_path.as_deref(),
    );
    let file = crate::starters::samples_dir().map(|dir| dir.join(format!("{key}.json")));
    shared(&slot(&SLOTS, &key), file.as_deref(), resolution, compute)
}

/// Start sampling a starter's DEM before the viewport asks for it.
pub(crate) fn prefetch(engine: EngineStatus, path: String, resolution: u32) {
    if crate::starters::pinned_sha(Path::new(&path)).is_none() {
        return;
    }
    std::thread::spawn(move || {
        if let Err(error) = sample(&engine, &path, resolution) {
            log::warn!("starter DEM prefetch failed: {error}");
        }
    });
}

/// Names everything the reply depends on: the DEM's bytes, the grid, the
/// sampler's source and the interpreter that runs it.
fn sample_key(sha: &str, resolution: u32, python: &str, python_path: Option<&str>) -> String {
    let mut hash = Sha256::new();
    for part in [sha, PREVIEW_SCRIPT, python, python_path.unwrap_or_default()] {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    hash.update(resolution.to_le_bytes());
    format!("{resolution}-{:x}", hash.finalize())
}

fn slot(slots: &Mutex<Vec<(String, Slot)>>, key: &str) -> Slot {
    let mut slots = slots.lock().unwrap_or_else(|error| error.into_inner());
    let entry = match slots.iter().position(|(name, _)| name == key) {
        Some(index) => slots.remove(index),
        None => (key.to_owned(), Slot::default()),
    };
    let slot = entry.1.clone();
    slots.insert(0, entry);
    slots.truncate(MAX_SLOTS);
    slot
}

fn shared(
    slot: &Mutex<Option<String>>,
    file: Option<&Path>,
    resolution: u32,
    compute: impl FnOnce() -> Result<Value, String>,
) -> Result<Value, String> {
    let mut held = slot.lock().unwrap_or_else(|error| error.into_inner());
    let known = held.as_deref().and_then(|text| parse(text, resolution));
    if let Some(value) = known {
        return Ok(value);
    }
    if let Some((text, value)) = file.and_then(|file| load(file, resolution)) {
        *held = Some(text);
        return Ok(value);
    }
    // A failure is returned and not kept: the next request tries again.
    let value = compute()?;
    let text = value.to_string();
    if parse(&text, resolution).is_some() {
        if let Some(file) = file {
            if let Err(error) = store(file, &text) {
                log::warn!("could not keep a starter DEM sample: {error}");
            }
        }
        *held = Some(text);
    }
    Ok(value)
}

/// Only a complete reply at the requested grid may be reused.
fn parse(text: &str, resolution: u32) -> Option<Value> {
    let value: Value = serde_json::from_str(text).ok()?;
    let cells = value.get("heights")?.as_array()?.len() as u64;
    let complete = value.get("ok")?.as_bool()?
        && value.get("resolution")?.as_u64()? == u64::from(resolution)
        && cells == u64::from(resolution).pow(2);
    complete.then_some(value)
}

/// The first line is the digest of the rest, so a damaged file is ignored.
fn load(file: &Path, resolution: u32) -> Option<(String, Value)> {
    let stored = fs::read_to_string(file).ok()?;
    let (digest, text) = stored.split_once('\n')?;
    if digest != format!("{:x}", Sha256::digest(text)) {
        return None;
    }
    Some((text.to_owned(), parse(text, resolution)?))
}

fn store(file: &Path, text: &str) -> std::io::Result<()> {
    let directory = file.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(directory)?;
    let part: PathBuf = directory.join(format!(".{}.part", studio_core::ids::new_id()));
    let written = fs::write(&part, format!("{:x}\n{text}", Sha256::digest(text)))
        .and_then(|()| fs::rename(&part, file));
    if written.is_err() {
        let _ = fs::remove_file(&part);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn reply(resolution: u32) -> Value {
        let heights = vec![1.25; (resolution * resolution) as usize];
        serde_json::json!({"ok": true, "resolution": resolution, "heights": heights,
            "minElevation": 372.0299987792969, "maxElevation": 4463.16})
    }

    fn fixture() -> PathBuf {
        std::env::temp_dir().join(studio_core::ids::new_id().to_string())
    }

    #[test]
    fn every_starter_ships_its_usual_grids_for_the_current_sampler() {
        assert_eq!(SHIPPED.lines().next(), Some(sampler_digest().as_str()));
        let dems = crate::starters::dem_files();
        assert_eq!(dems.len(), 4);
        assert_eq!(
            SHIPPED.lines().count(),
            1 + dems.len() * SHIPPED_GRIDS.len()
        );
        for (_, sha) in &dems {
            for resolution in SHIPPED_GRIDS {
                let value = shipped(SHIPPED, sha, resolution).unwrap();
                // The disk cache stores this text. It must not drift.
                assert_eq!(parse(&value.to_string(), resolution), Some(value));
            }
            assert_eq!(shipped(SHIPPED, sha, 65), None);
        }
        assert_eq!(shipped(SHIPPED, "other", 48), None);
        let changed = SHIPPED.replacen(|c: char| c.is_ascii_hexdigit(), "x", 1);
        assert_eq!(shipped(&changed, dems[0].1, 48), None);
    }

    /// Needs the engine Python and the starter DEMs.
    #[test]
    #[ignore]
    fn shipped_samples_match_the_sampler() {
        let engine = crate::forge3d::Forge3dState::default().data_engine();
        let mut text = sampler_digest() + "\n";
        for (relative, sha) in crate::starters::dem_files() {
            let path = crate::forge3d::resolve_bundled(relative).unwrap();
            assert_eq!(crate::starters::pinned_sha(&path), Some(sha));
            for resolution in SHIPPED_GRIDS {
                let value = sample_terrain(&engine, &path.to_string_lossy(), resolution).unwrap();
                text += &format!("{sha} {resolution} {value}\n");
            }
        }
        if std::env::var_os("FORGE3D_STUDIO_UPDATE_SAMPLES").is_some() {
            let file = concat!(env!("CARGO_MANIFEST_DIR"), "/src/starter_samples.txt");
            fs::write(file, &text).unwrap();
        } else {
            assert!(
                text == SHIPPED.replace("\r\n", "\n"),
                "starter samples changed"
            );
        }
    }

    #[test]
    fn concurrent_and_later_requests_share_one_exact_sample() {
        let root = fixture();
        let file = root.join("sample.json");
        let slot = Slot::default();
        let runs = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let value = shared(&slot, Some(&file), 8, || {
                        runs.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        Ok(reply(8))
                    });
                    assert_eq!(value.unwrap(), reply(8));
                });
            }
        });
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // A new process starts with an empty slot and reads the stored file.
        let restarted = shared(&Slot::default(), Some(&file), 8, || panic!("sampled twice"));
        assert_eq!(restarted.unwrap(), reply(8));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failures_and_damaged_or_mismatched_files_are_sampled_again() {
        let root = fixture();
        let file = root.join("sample.json");
        let slot = Slot::default();
        let failed = shared(&slot, Some(&file), 8, || Err("no rasterio".into()));
        assert_eq!(failed.unwrap_err(), "no rasterio");
        assert!(!file.exists());
        // An incomplete reply passes through but is never kept.
        let partial = serde_json::json!({"ok": true, "resolution": 8, "heights": [1.0]});
        let passed = shared(&slot, Some(&file), 8, || Ok(partial.clone()));
        assert_eq!(passed.unwrap(), partial);
        assert!(!file.exists());
        shared(&slot, Some(&file), 8, || Ok(reply(8))).unwrap();

        let stored = fs::read_to_string(&file).unwrap();
        for damaged in [
            stored.replacen("1.25", "9.25", 1),
            stored[..40].to_owned(),
            String::new(),
        ] {
            fs::write(&file, damaged).unwrap();
            let runs = AtomicUsize::new(0);
            let value = shared(&Slot::default(), Some(&file), 8, || {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(reply(8))
            });
            assert_eq!(value.unwrap(), reply(8));
            assert_eq!(runs.load(Ordering::SeqCst), 1);
            assert_eq!(fs::read_to_string(&file).unwrap(), stored);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_key_covers_every_input_and_old_slots_are_dropped() {
        let base = sample_key("a", 64, "python", Some("engine"));
        for other in [
            sample_key("b", 64, "python", Some("engine")),
            sample_key("a", 96, "python", Some("engine")),
            sample_key("a", 64, "other", Some("engine")),
            sample_key("a", 64, "python", None),
            sample_key("a", 64, "pythonengine", Some("")),
        ] {
            assert_ne!(base, other);
        }
        let slots = Mutex::new(Vec::new());
        let first = slot(&slots, "first");
        for index in 0..MAX_SLOTS - 1 {
            slot(&slots, &index.to_string());
        }
        assert!(Arc::ptr_eq(&first, &slot(&slots, "first")));
        for index in 0..MAX_SLOTS {
            slot(&slots, &format!("later {index}"));
        }
        assert_eq!(slots.lock().unwrap().len(), MAX_SLOTS);
        assert!(!Arc::ptr_eq(&first, &slot(&slots, "first")));
    }
}
