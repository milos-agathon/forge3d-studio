//! Native preflight for the same asset operations used by menus and Command Forge.
use super::{
    validate_local_path, AssetKind, Command, DirectoryGuard, EditRejection, Path, Session,
};
use std::fs::{File, OpenOptions};
use std::io::Read;

/// Hold both the file and its actual parent until the native edit returns.
/// Full decoding is done by the format-specific reader before this last check.
pub(super) struct Input {
    _parent: DirectoryGuard,
    _file: File,
    pub size: u64,
}

pub(super) fn open(path: &str, kind: AssetKind, expected: Option<u64>) -> Result<Input, String> {
    let path = Path::new(path);
    validate_local_path(path)?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let valid = if kind == AssetKind::Orthophoto {
        matches!(ext.as_str(), "tif" | "tiff" | "png" | "jpg" | "jpeg")
    } else {
        AssetKind::from_path(path) == Some(kind)
    };
    if !valid {
        return Err(format!("Choose a compatible {:?} file", kind));
    }
    let parent = DirectoryGuard::open(path.parent().ok_or("Missing source folder")?)
        .map_err(|e| e.to_string())?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1).custom_flags(0x0020_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let mut file = options
        .open(path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    let size = metadata.len();
    if !metadata.is_file() || size == 0 || expected.is_some_and(|n| n != size) {
        return Err("File is empty, no longer a file, or changed size since it was read".into());
    }
    validate_local_path(path)?;
    let mut prefix = [0; 512];
    let length = file.read(&mut prefix).map_err(|e| e.to_string())?;
    let header = &prefix[..length];
    let valid_header = match ext.as_str() {
        "tif" | "tiff" => [b"II*\0", b"MM\0*", b"II+\0", b"MM\0+"]
            .iter()
            .any(|magic| header.starts_with(*magic)),
        "hdr" => header.starts_with(b"#?RADIANCE") || header.starts_with(b"#?RGBE"),
        "png" => header.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => header.starts_with(b"\xff\xd8\xff"),
        "gpkg" => header.starts_with(b"SQLite format 3\0"),
        "glb" => header.starts_with(b"glTF\x02\0\0\0"),
        "gltf" | "geojson" | "json" => {
            // A legal document may start with arbitrarily many whitespace bytes.
            let prefix = header.strip_prefix(b"\xef\xbb\xbf").unwrap_or(header);
            prefix
                .iter()
                .find(|c| !c.is_ascii_whitespace())
                .map_or(size > length as u64, |&c| c == b'{')
        }
        _ => false,
    };
    if !valid_header {
        return Err(format!("Invalid {ext} file header in {}", path.display()));
    }
    Ok(Input {
        _parent: parent,
        _file: file,
        size,
    })
}

pub(super) fn check_command(
    session: &Session,
    command: &Command,
) -> Result<Vec<Input>, EditRejection> {
    let mut files = Vec::new();
    check(session, command, &mut files)?;
    Ok(files)
}

fn check(
    session: &Session,
    command: &Command,
    files: &mut Vec<Input>,
) -> Result<(), EditRejection> {
    let invalid = |message: String| EditRejection {
        code: "invalid",
        message,
        child_index: None,
    };
    match command {
        Command::Batch { commands } => {
            for (index, child) in commands.iter().enumerate() {
                check(session, child, files).map_err(|mut err| {
                    err.child_index = Some(index);
                    err
                })?;
            }
        }
        Command::SetAssetPath {
            id,
            path,
            byte_size,
        } => {
            let kind = session
                .project()
                .and_then(|s| s.assets.iter().find(|a| a.id == *id))
                .ok_or_else(|| invalid("Asset is no longer available".into()))?
                .kind;
            files.push(open(path, kind, Some(*byte_size)).map_err(invalid)?);
        }
        Command::ImportGltf {
            kind,
            path,
            byte_size,
            ..
        } => files.push(open(path, *kind, Some(*byte_size)).map_err(invalid)?),
        Command::AddAsset { asset } => {
            files.push(open(&asset.path, asset.kind, Some(asset.byte_size)).map_err(invalid)?)
        }
        Command::DeleteObject { id }
        | Command::DuplicateObject { id, .. }
        | Command::SetMeshMaterial { id, .. } => {
            let project = session
                .project()
                .ok_or_else(|| invalid("No project is open".into()))?;
            if let Some(object) = project.scene.object(*id) {
                // The core rejects terrain duplication on every layout and
                // supplies the specific Change DEM guidance to the caller.
                if object.locked
                    || object.terrain().is_some()
                        && session.save_requires_copy()
                        && matches!(command, Command::DeleteObject { .. })
                {
                    return Err(invalid("Choose an unlocked, editable object".into()));
                }
            }
        }
        _ => {}
    }
    Ok(())
}
