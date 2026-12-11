//! Starter files for the Windows Standard package. No URLs or destinations come from IPC.
use crate::forge3d::{RecipeLayer, SceneRecipe, SCENE_PRESETS};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const REVISION: &str = "8f7531b5ac9d1e05d35ff103f716606e36c69471";
static ROOT: OnceLock<PathBuf> = OnceLock::new();
static TRANSFER: Mutex<()> = Mutex::new(());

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

// Avoid repeatedly hashing a 223 MiB drape during catalog refresh. Verify on
// first access in each process and whenever size or modification time changes.
pub fn cached(relative: &str) -> Option<PathBuf> {
    static CHECKED: Mutex<Vec<(PathBuf, std::time::SystemTime)>> = Mutex::new(Vec::new());
    let asset = lookup(relative)?;
    let path = destination(ROOT.get()?, asset);
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() != asset.bytes {
        return None;
    }
    let stamp = meta.modified().ok()?;
    let mut checked = CHECKED.lock().ok()?;
    if !checked.iter().any(|(p, time)| p == &path && time == &stamp) {
        checked.retain(|(p, _)| p != &path);
        if !valid(&path, asset) {
            return None;
        }
        checked.push((path.clone(), stamp));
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
    if let Err(err) = fs::rename(&part.0, &target) {
        if valid(&target, asset) {
            return Ok(());
        }
        return Err(format!("Cannot install starter data: {err}"));
    }
    Ok(())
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

fn transfer_with_tool(tool: &Path, asset: Asset, file: &mut fs::File) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let mut command = Command::new(tool);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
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
    let result = std::io::copy(&mut stream, file);
    drop(stream);
    if !matches!(result, Ok(n) if n == asset.bytes) {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let bytes = result.map_err(|e| format!("Cannot save starter data: {e}"))?;
    if !status.success() || bytes != asset.bytes {
        return Err(format!(
            "Download failed for {}. Check your connection and retry.",
            asset.relative
        ));
    }
    file.sync_all().map_err(|e| e.to_string())
}

fn transfer(asset: Asset, file: &mut fs::File) -> Result<(), String> {
    #[cfg(windows)]
    let tool = PathBuf::from(std::env::var_os("SystemRoot").ok_or("Cannot locate Windows")?)
        .join("System32/curl.exe");
    #[cfg(not(windows))]
    let tool = PathBuf::from("/usr/bin/curl");
    transfer_with_tool(&tool, asset, file)
}

fn download(id: &str) -> Result<(), String> {
    let _lock = TRANSFER
        .try_lock()
        .map_err(|_| "A starter download is already running")?;
    let root = ROOT.get().ok_or("Starter storage unavailable")?;
    let recipe = SCENE_PRESETS
        .iter()
        .find(|r| r.id == id)
        .ok_or("Unknown starter")?;
    for asset in missing(recipe)? {
        install(root, asset, |file| transfer(asset, file))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn download_starter(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || download(&id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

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
            transfer_with_tool(&missing_curl, asset, f)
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
