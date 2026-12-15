//! Starter files for the Windows Standard package. No URLs or destinations come from IPC.
use crate::forge3d::{RecipeLayer, SceneRecipe, SCENE_PRESETS};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

const REVISION: &str = "8f7531b5ac9d1e05d35ff103f716606e36c69471";
static ROOT: OnceLock<PathBuf> = OnceLock::new();
static TRANSFER: Mutex<Option<Arc<Transfer>>> = Mutex::new(None);

#[derive(Default)]
struct Active {
    cancelled: bool,
    finished: bool,
    child: Option<Child>,
}

struct Transfer {
    id: String,
    active: Mutex<Active>,
}

struct Download(Arc<Transfer>);

impl Download {
    fn start(id: String) -> Result<Self, String> {
        if id.is_empty() || id.len() > 128 {
            return Err("Invalid starter request ID".into());
        }
        let mut slot = TRANSFER.lock().map_err(|_| "Starter storage unavailable")?;
        if slot.is_some() {
            return Err("A starter download is already running".into());
        }
        let transfer = Arc::new(Transfer {
            id,
            active: Mutex::default(),
        });
        *slot = Some(transfer.clone());
        Ok(Self(transfer))
    }

    fn permit(&self) -> Result<MutexGuard<'_, Active>, String> {
        let guard = self
            .0
            .active
            .lock()
            .map_err(|_| "Starter worker unavailable")?;
        if guard.cancelled {
            return Err("Starter download cancelled.".into());
        }
        Ok(guard)
    }

    fn finish(&self) -> Result<(), String> {
        self.permit()?.finished = true;
        Ok(())
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.active.lock() {
            if let Some(mut child) = active.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut slot) = TRANSFER.lock() {
            if slot.as_ref().is_some_and(|t| Arc::ptr_eq(t, &self.0)) {
                *slot = None;
            }
        }
    }
}

#[tauri::command(async)]
pub fn cancel_starter_download(request_id: String) -> Result<bool, String> {
    let active = TRANSFER
        .lock()
        .map_err(|_| "Starter storage unavailable")?
        .clone();
    let Some(transfer) = active.filter(|job| job.id == request_id) else {
        return Ok(false);
    };
    let mut guard = transfer
        .active
        .lock()
        .map_err(|_| "Starter worker unavailable")?;
    if guard.finished || guard.cancelled {
        return Ok(false);
    }
    guard.cancelled = true;
    // Interrupt a blocked pipe read even when the network has stopped sending.
    // The owning worker still waits for exit and removes only its private part.
    if let Some(child) = guard.child.as_mut() {
        let _ = child.kill();
    }
    Ok(true)
}

pub fn initialize(root: PathBuf) {
    let _ = ROOT.set(root.join("starter-data").join("v1"));
}

#[derive(Clone, Copy)]
struct Asset {
    relative: &'static str,
    bytes: u64,
    sha: &'static str,
}

const FILES: &[Asset] = &[
    Asset {
        relative: "assets/gpkg/Mount_Fuji_places.gpkg",
        bytes: 106496,
        sha: "9e46ad2e55ba9b945b3dc5c29ad29e80d881a32d4a90ecf8a2637f864567a530",
    },
    Asset {
        relative: "assets/gpkg/luxembourg_rail.gpkg",
        bytes: 1454080,
        sha: "980dc1659c712c67a80c9b57acf31eb3b26b14213f69a5c6c7f7ffb84385e1ec",
    },
    Asset {
        relative: "assets/tif/Bryce_Canyon_1024.tif",
        bytes: 3321356,
        sha: "5d6f34b93f2c8a2d18ee077629b2b940e3a0ac610625854abb25f51fe37767db",
    },
    Asset {
        relative: "assets/tif/Bryce_Canyon_naip.tif",
        bytes: 11775186,
        sha: "8a5ee2f2374ff17bb77daf5beedf647227f5e26f57a6e44bd3612a12f063bdf0",
    },
    Asset {
        relative: "assets/tif/Mount_Fuji_30m.tif",
        bytes: 28077356,
        sha: "cff39b4e02d7ba13c48f3d8b1a4080d40ada753ade62fa951459fe4e01e98b48",
    },
    Asset {
        relative: "assets/tif/luxembourg_dem.tif",
        bytes: 7835392,
        sha: "c332f7abb41a911449596f86277e05ef340cef37620115c1c78a56af35cc83e8",
    },
    Asset {
        relative: "assets/tif/switzerland_dem.tif",
        bytes: 29156558,
        sha: "d09d229fa265749720a6b4bd40c440799f43286bf2d401d732ea77f89d0bd478",
    },
    Asset {
        relative: "assets/tif/switzerland_land_cover.tif",
        bytes: 234276875,
        sha: "6b254585be4982ed9e8da63b8536ecc2f5fa4c64c6545db06c73eb1fe39a8f7f",
    },
];

fn lookup(relative: &str) -> Option<Asset> {
    FILES.iter().copied().find(|file| file.relative == relative)
}

fn required(recipe: &SceneRecipe) -> Result<Vec<Asset>, String> {
    let mut files = Vec::new();
    let layers = recipe.layers.iter().filter_map(|layer| match layer {
        RecipeLayer::Imagery { relative, .. }
        | RecipeLayer::Vector { relative, .. }
        | RecipeLayer::Labels { relative, .. } => Some(*relative),
        RecipeLayer::Plate { .. } => None,
    });
    for relative in std::iter::once(recipe.dem).chain(layers) {
        if !files.iter().any(|f: &Asset| f.relative == relative) {
            files.push(lookup(relative).ok_or("Unknown starter resource")?);
        }
    }
    Ok(files)
}

fn destination(root: &Path, asset: Asset) -> PathBuf {
    root.join(asset.sha).join(asset.relative)
}

fn valid(path: &Path, asset: Asset) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    if !meta.is_file() || meta.len() != asset.bytes {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).is_ok() && format!("{:x}", hash.finalize()) == asset.sha
}

pub fn cached(relative: &str) -> Option<PathBuf> {
    let asset = lookup(relative)?;
    verified(destination(ROOT.get()?, asset), asset)
}

/// The pinned digest of a starter file, wherever it is installed. `None` for
/// any other file and for a starter whose bytes do not match.
pub(crate) fn pinned_sha(path: &Path) -> Option<&'static str> {
    let asset = FILES.iter().find(|file| path.ends_with(file.relative))?;
    verified(path.to_owned(), *asset).map(|_| asset.sha)
}

pub(crate) fn samples_dir() -> Option<PathBuf> {
    Some(ROOT.get()?.with_file_name("samples-v1"))
}

// Avoid repeatedly hashing a 223 MiB drape during catalog refresh. Verify on
// first access in each process and whenever size or modification time changes.
fn verified(path: PathBuf, asset: Asset) -> Option<PathBuf> {
    type Stamp = Arc<Mutex<Option<std::time::SystemTime>>>;
    static CHECKED: Mutex<Vec<(PathBuf, Stamp)>> = Mutex::new(Vec::new());
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() != asset.bytes {
        return None;
    }
    let stamp = meta.modified().ok()?;
    // Lock one file at a time. Hashing the drape must not hold back a DEM.
    let entry = {
        let mut files = CHECKED.lock().ok()?;
        match files.iter().find(|(known, _)| known == &path) {
            Some((_, entry)) => entry.clone(),
            None => {
                let entry = Stamp::default();
                files.push((path.clone(), entry.clone()));
                entry
            }
        }
    };
    let mut checked = entry.lock().ok()?;
    if *checked != Some(stamp) {
        *checked = None;
        if !valid(&path, asset) {
            return None;
        }
        *checked = Some(stamp);
    }
    Some(path)
}

fn missing(recipe: &SceneRecipe) -> Result<Vec<Asset>, String> {
    let mut files = required(recipe)?;
    files.retain(|file| {
        if file.relative == recipe.dem {
            crate::forge3d::resolve_dem(file.relative).is_none()
        } else {
            crate::forge3d::resolve_bundled(file.relative).is_none()
        }
    });
    Ok(files)
}

pub fn download_bytes(recipe: &SceneRecipe) -> Option<u64> {
    ROOT.get()?;
    let total = missing(recipe).ok()?.iter().map(|asset| asset.bytes).sum();
    (total > 0).then_some(total)
}

fn url(asset: Asset) -> String {
    let host = if asset.relative.ends_with(".tif") {
        "media.githubusercontent.com/media"
    } else {
        "raw.githubusercontent.com"
    };
    format!(
        "https://{host}/milos-agathon/forge3d-studio/{REVISION}/{}",
        asset.relative
    )
}

struct Partial(PathBuf);
impl Drop for Partial {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

// The writer is bounded even if the server ignores the expected size. Only a
// complete transfer with the pinned digest can replace a corrupt cache entry.
fn install(
    root: &Path,
    asset: Asset,
    fetch: impl FnOnce(&mut fs::File) -> Result<(), String>,
) -> Result<(), String> {
    install_controlled(root, asset, None, fetch)
}

fn install_controlled(
    root: &Path,
    asset: Asset,
    download: Option<&Download>,
    fetch: impl FnOnce(&mut fs::File) -> Result<(), String>,
) -> Result<(), String> {
    drop(download.map(Download::permit).transpose()?);
    let target = destination(root, asset);
    if valid(&target, asset) {
        return Ok(());
    }
    let parent = target.parent().ok_or("Missing destination")?;
    fs::create_dir_all(parent).map_err(|e| format!("Cannot create starter cache: {e}"))?;
    let path = parent.join(format!(".{}.part", studio_core::ids::new_id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let part = Partial(path);
    let transfer = fetch(&mut file);
    drop(file);
    transfer?;
    if !valid(&part.0, asset) {
        return Err("Starter file failed size or SHA-256 verification".into());
    }
    if valid(&target, asset) {
        return Ok(());
    }
    // Cancellation and publication share the commit point. Files already
    // verified and installed for other starters are never removed on cancel.
    let _publication = download.map(Download::permit).transpose()?;
    if let Err(err) = fs::rename(&part.0, &target) {
        if valid(&target, asset) {
            return Ok(());
        }
        return Err(format!("Cannot install starter data: {err}"));
    }
    Ok(())
}

fn pin_local_file(root: &Path, file: &Path, asset: Asset) -> Result<PathBuf, String> {
    install(root, asset, |output| {
        let mut input = fs::File::open(file)
            .map_err(|error| error.to_string())?
            .take(asset.bytes + 1);
        std::io::copy(&mut input, output)
            .map(|_| ())
            .map_err(|error| error.to_string())
    })?;
    Ok(destination(root, asset))
}

/// Keep projects independent of the Offline installation directory. Only a
/// selected bundled asset is copied. Catalog queries, user files and remote
/// data sources never populate this cache.
pub(crate) fn project_reference(source: &str) -> Result<String, String> {
    let Some(root) = ROOT.get() else {
        return Ok(source.to_owned());
    };
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let directory = exe.parent().ok_or("Cannot locate Studio resources")?;
    let file = Path::new(source);
    let Some(asset) = FILES.iter().find(|f| directory.join(f.relative) == file) else {
        return Ok(source.to_owned());
    };
    pin_local_file(root, file, *asset)
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| format!("Cannot retain Offline starter {}: {error}", asset.relative))
}

fn curl_args(asset: Asset) -> Vec<String> {
    vec![
        "--disable".into(),
        "--fail".into(),
        "--silent".into(),
        "--proto".into(),
        "=https".into(),
        "--connect-timeout".into(),
        "20".into(),
        "--max-time".into(),
        "900".into(),
        "--url".into(),
        url(asset),
    ]
}

fn transfer_with_tool(
    tool: &Path,
    asset: Asset,
    file: &mut fs::File,
    download: Option<&Download>,
) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let mut command = Command::new(tool);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut permit = download.map(Download::permit).transpose()?;
    let mut child = command
        .args(curl_args(asset))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("System curl is unavailable: {e}"))?;
    let mut stream = child
        .stdout
        .take()
        .expect("piped download")
        .take(asset.bytes + 1);
    let mut local = Some(child);
    if let Some(guard) = permit.as_mut() {
        guard.child = local.take();
    }
    drop(permit);
    let result = std::io::copy(&mut stream, file);
    drop(stream);
    let (mut child, cancelled) = if let Some(job) = download {
        let mut guard = job
            .0
            .active
            .lock()
            .map_err(|_| "Starter worker unavailable")?;
        (
            guard.child.take().ok_or("Missing starter process")?,
            guard.cancelled,
        )
    } else {
        (local.ok_or("Missing starter process")?, false)
    };
    if !matches!(result, Ok(n) if n == asset.bytes) {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if cancelled {
        return Err("Starter download cancelled.".into());
    }
    let bytes = result.map_err(|e| format!("Cannot save starter data: {e}"))?;
    if !status.success() || bytes != asset.bytes {
        return Err(format!(
            "Download failed for {}. Check your connection and retry.",
            asset.relative
        ));
    }
    file.sync_all().map_err(|e| e.to_string())
}

fn transfer(asset: Asset, file: &mut fs::File, job: &Download) -> Result<(), String> {
    #[cfg(windows)]
    let tool = PathBuf::from(std::env::var_os("SystemRoot").ok_or("Cannot locate Windows")?)
        .join("System32/curl.exe");
    #[cfg(not(windows))]
    let tool = PathBuf::from("/usr/bin/curl");
    transfer_with_tool(&tool, asset, file, Some(job))
}

fn download(id: &str, job: &Download) -> Result<(), String> {
    let root = ROOT.get().ok_or("Starter storage unavailable")?;
    let recipe = SCENE_PRESETS
        .iter()
        .find(|r| r.id == id)
        .ok_or("Unknown starter")?;
    for asset in missing(recipe)? {
        install_controlled(root, asset, Some(job), |file| transfer(asset, file, job))?;
    }
    job.finish()
}

#[tauri::command]
pub async fn download_starter(id: String, request_id: Option<String>) -> Result<(), String> {
    let job =
        Download::start(request_id.unwrap_or_else(|| studio_core::ids::new_id().to_string()))?;
    tauri::async_runtime::spawn_blocking(move || download(&id, &job))
        .await
        .map_err(|e| e.to_string())?
}

// Test code stays below this line: the release checks read the pinned files
// above the first `cfg(test)`.
#[cfg(test)]
pub(crate) fn dem_files() -> Vec<(&'static str, &'static str)> {
    let used = |file: &&Asset| {
        SCENE_PRESETS
            .iter()
            .any(|recipe| recipe.dem == file.relative)
    };
    FILES
        .iter()
        .filter(used)
        .map(|file| (file.relative, file.sha))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn cancellation_cannot_publish_or_affect_a_retried_starter() {
        let fixture = std::env::temp_dir().join(studio_core::ids::new_id().to_string());
        let asset = Asset {
            relative: "assets/tif/example.tif",
            bytes: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        let first = Download::start("first".to_owned()).unwrap();
        assert!(Download::start("second".to_owned()).is_err());
        let file = destination(&fixture, asset);
        let result = install_controlled(&fixture, asset, Some(&first), |f| {
            f.write_all(b"abc").unwrap();
            assert!(!cancel_starter_download("another".to_owned()).unwrap());
            assert!(cancel_starter_download("first".to_owned()).unwrap());
            Ok(())
        });
        assert!(result.unwrap_err().contains("cancelled"));
        assert!(first.finish().is_err());
        assert!(!cancel_starter_download("first".to_owned()).unwrap());
        assert!(!file.exists());
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 0);
        drop(first);
        let second = Download::start("second".to_owned()).unwrap();
        assert!(!cancel_starter_download("first".to_owned()).unwrap());
        install_controlled(&fixture, asset, Some(&second), |f| {
            f.write_all(b"abc").map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(valid(&file, asset));
        second.finish().unwrap();
        assert!(!cancel_starter_download("second".to_owned()).unwrap());
        drop(second);
        assert!(!cancel_starter_download("second".to_owned()).unwrap());
        fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn offline_project_references_survive_removing_the_installation() {
        let fixture = std::env::temp_dir().join(studio_core::ids::new_id().to_string());
        let root = fixture.join("cache");
        let bundled = fixture.join("app");
        let asset = Asset {
            relative: "assets/tif/example.tif",
            bytes: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        let file = bundled.join(asset.relative);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"bad").unwrap();
        assert!(pin_local_file(&root, &file, asset).is_err());
        assert!(!destination(&root, asset).exists());
        fs::write(&file, b"abc").unwrap();
        let retained = pin_local_file(&root, &file, asset).unwrap();
        assert_eq!(retained, destination(&root, asset));
        fs::remove_dir_all(&bundled).unwrap();
        assert!(valid(&retained, asset));
        assert_eq!(pin_local_file(&root, &file, asset).unwrap(), retained);
        fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn only_intact_starter_files_have_a_pinned_digest() {
        let root = std::env::temp_dir().join(studio_core::ids::new_id().to_string());
        let asset = Asset {
            relative: "assets/tif/example.tif",
            bytes: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        let file = root.join(asset.relative);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"abc").unwrap();
        assert_eq!(verified(file.clone(), asset), Some(file.clone()));
        // A rewrite of the same length is hashed again and refused.
        fs::write(&file, b"abd").unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        let handle = fs::File::options().write(true).open(&file).unwrap();
        handle.set_modified(later).unwrap();
        drop(handle);
        assert_eq!(verified(file.clone(), asset), None);
        // The example is not a starter, and a starter's name is not enough.
        assert_eq!(pinned_sha(&file), None);
        let impostor = root.join(FILES[0].relative);
        fs::create_dir_all(impostor.parent().unwrap()).unwrap();
        fs::write(&impostor, b"abc").unwrap();
        assert_eq!(pinned_sha(&impostor), None);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalog_matches_all_recipes_and_deduplicates_layers() {
        let mut seen = std::collections::HashSet::new();
        for recipe in &SCENE_PRESETS {
            let files = required(recipe).unwrap();
            for asset in &files {
                seen.insert(asset.relative);
            }
            if recipe.id == "fuji-labels" {
                assert_eq!(files.len(), 2);
            }
        }
        assert_eq!(seen.len(), FILES.len());
        assert!(lookup("../../project").is_none());
        assert!(url(FILES[0]).contains(REVISION));
    }

    #[test]
    fn failed_downloads_leave_no_partial_and_valid_content_is_reused() {
        let root = std::env::temp_dir().join(studio_core::ids::new_id().to_string());
        let asset = Asset {
            relative: "assets/tif/sample.tif",
            bytes: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        let target = destination(&root, asset);
        for bytes in [b"ab".as_slice(), b"abcd", b"abd"] {
            assert!(install(&root, asset, |f| f
                .write_all(bytes)
                .map_err(|e| e.to_string()))
            .is_err());
            assert!(!target.exists());
        }
        assert!(install(&root, asset, |_| Err("interrupted".into())).is_err());
        assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 0);
        fs::write(&target, b"bad").unwrap();
        install(&root, asset, |f| {
            f.write_all(b"abc").map_err(|e| e.to_string())
        })
        .unwrap();
        install(&root, asset, |_| panic!("downloaded twice")).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"abc");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn e02_pinned_manifest_totals_exact_dataset_revision_bytes() {
        assert_eq!(FILES.len(), 8);
        let total_bytes: u64 = FILES.iter().map(|a| a.bytes).sum();
        assert_eq!(total_bytes, 316_003_299);
        let swiss_dem = lookup("assets/tif/switzerland_dem.tif").unwrap();
        let swiss_lc = lookup("assets/tif/switzerland_land_cover.tif").unwrap();
        assert_eq!(swiss_dem.bytes, 29_156_558);
        assert_eq!(swiss_lc.bytes, 234_276_875);
    }

    #[test]
    fn e04_missing_curl_and_credential_hygiene_and_disk_full_and_concurrency() {
        let root = std::env::temp_dir().join(studio_core::ids::new_id().to_string());
        let asset = Asset {
            relative: "assets/tif/sample.tif",
            bytes: 3,
            sha: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        // Credential hygiene: --disable ignores .curlrc, --proto =https blocks plain HTTP/file, no auth flags
        let args = curl_args(asset);
        assert!(args.contains(&"--disable".to_string()));
        assert!(args.contains(&"=https".to_string()));
        assert!(!args.iter().any(|a| {
            let lower = a.to_ascii_lowercase();
            lower.contains("authorization")
                || lower.contains("token")
                || lower.contains("--user")
                || lower.contains("--netrc")
        }));

        // Missing system curl fails cleanly with explicit message and leaves zero temp files
        let missing_curl = root.join("nonexistent-curl-binary.exe");
        let target = destination(&root, asset);
        let err = install(&root, asset, |f| {
            transfer_with_tool(&missing_curl, asset, f, None)
        })
        .unwrap_err();
        assert!(
            err.contains("System curl is unavailable"),
            "unexpected error: {err}"
        );
        assert!(!target.exists());
        assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 0);

        // Simulated disk-full write error leaves zero published target and zero .part leftovers
        let disk_full = install(&root, asset, |_f| {
            Err("Cannot save starter data: There is not enough space on the disk.".into())
        })
        .unwrap_err();
        assert!(disk_full.contains("not enough space"));
        assert!(!target.exists());
        assert_eq!(fs::read_dir(target.parent().unwrap()).unwrap().count(), 0);

        // Concurrent writers racing to publish the same verified asset leave valid content and zero leftovers
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let r = root.clone();
                std::thread::spawn(move || {
                    install(&r, asset, |f| {
                        f.write_all(b"abc").map_err(|e| e.to_string())
                    })
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap().unwrap();
        }
        assert!(valid(&target, asset));
        assert_eq!(fs::read(&target).unwrap(), b"abc");
        let entries: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path(), target);

        fs::remove_dir_all(root).unwrap();
    }
}
