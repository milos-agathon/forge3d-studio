//! Keep the approved directory chain stable through publication. Canonical
//! path text alone cannot distinguish a directory moved aside and replaced.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub struct DirectoryGuard {
    path: PathBuf,
    identity: same_file::Handle,
    #[cfg(windows)]
    _pins: Vec<fs::File>,
}

impl DirectoryGuard {
    pub fn acquire(path: &Path, create: bool, links: bool) -> io::Result<Self> {
        let path = std::path::absolute(path)?;
        #[cfg(windows)]
        let pins = windows::pin(&path, create, links)?;
        #[cfg(not(windows))]
        {
            let _ = links;
            if create {
                fs::create_dir_all(&path)?;
            }
        }
        if !fs::symlink_metadata(&path)?.is_dir() {
            return Err(io::Error::other(
                "Expected a local directory, not a redirected path",
            ));
        }
        let identity = same_file::Handle::from_path(&path)?;
        Ok(Self {
            path,
            identity,
            #[cfg(windows)]
            _pins: pins,
        })
    }

    pub fn verify(&self) -> io::Result<()> {
        if !fs::symlink_metadata(&self.path)?.is_dir()
            || same_file::Handle::from_path(&self.path)? != self.identity
        {
            return Err(io::Error::other(
                "The output folder changed during publication",
            ));
        }
        Ok(())
    }

    /// Reject a full destination before dispatching a potentially expensive
    /// render. Publication still handles space running out after this check.
    #[cfg(windows)]
    pub fn check_export_space(&self) -> io::Result<()> {
        self.verify()?;
        windows::check_export_space(&self.path)
    }
}

#[cfg(windows)]
pub fn require_local(path: &Path) -> io::Result<()> {
    windows::volume(path, false)
}

#[cfg(not(windows))]
pub fn require_local(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Component, Prefix};
    use std::ptr::null_mut;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
        fn GetVolumeInformationW(
            root: *const u16,
            name: *mut u16,
            size: u32,
            serial: *mut u32,
            component: *mut u32,
            flags: *mut u32,
            filesystem: *mut u16,
            capacity: u32,
        ) -> i32;
    }

    pub(super) fn volume(path: &Path, links: bool) -> io::Result<()> {
        let disk = match path.components().next() {
            Some(Component::Prefix(prefix)) if path.is_absolute() => match prefix.kind() {
                Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(letter),
                _ => None,
            },
            _ => None,
        }
        .ok_or_else(|| io::Error::other("Choose a local drive path"))?;
        let root = [u16::from(disk), b':' as u16, b'\\' as u16, 0];
        // SAFETY: root is a NUL-terminated drive root, flags is writable,
        // and no optional output buffers are requested.
        unsafe {
            if !matches!(GetDriveTypeW(root.as_ptr()), 2 | 3 | 6) {
                return Err(io::Error::other("Choose an available local drive"));
            }
            if links {
                let mut flags = 0u32;
                if GetVolumeInformationW(
                    root.as_ptr(),
                    null_mut(),
                    0,
                    null_mut(),
                    null_mut(),
                    &mut flags,
                    null_mut(),
                    0,
                ) == 0
                {
                    return Err(io::Error::last_os_error());
                }
                const FILE_SUPPORTS_HARD_LINKS: u32 = 0x0040_0000;
                if flags & FILE_SUPPORTS_HARD_LINKS == 0 {
                    return Err(io::Error::other(
                        "Choose a volume supporting hard links for exclusive publication",
                    ));
                }
            }
        }
        Ok(())
    }

    fn require_space(available: u64) -> io::Result<()> {
        if available == 0 {
            const ERROR_DISK_FULL: i32 = 112;
            return Err(io::Error::from_raw_os_error(ERROR_DISK_FULL));
        }
        Ok(())
    }

    pub(super) fn check_export_space(path: &Path) -> io::Result<()> {
        let directory: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        let mut available = 0;
        // SAFETY: the pinned directory is NUL terminated and the output is a
        // writable 64-bit value. Use the caller's quota, not total free space.
        if unsafe {
            GetDiskFreeSpaceExW(directory.as_ptr(), &mut available, null_mut(), null_mut())
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        require_space(available)
    }

    #[test]
    fn export_volume_checks_caller_capacity_before_rendering() {
        let temp = tempfile::tempdir().unwrap();
        let guard = DirectoryGuard::acquire(temp.path(), false, true).unwrap();
        guard.check_export_space().unwrap();
        assert_eq!(require_space(0).unwrap_err().raw_os_error(), Some(112));
        require_space(1_u64 << 32).unwrap();
    }

    pub(super) fn pin(path: &Path, create: bool, links: bool) -> io::Result<Vec<fs::File>> {
        volume(path, links)?;
        let mut pins = Vec::new();
        let mut current = PathBuf::new();
        for component in path.components() {
            current.push(component);
            match component {
                Component::RootDir | Component::Prefix(_) | Component::CurDir => continue,
                Component::ParentDir => {
                    return Err(io::Error::other("Choose a folder without traversal"))
                }
                Component::Normal(_) => {}
            }
            // Open the entry itself, reject every reparse point, and deny
            // deletion and rename while a lower directory is being resolved.
            const FILE_READ_ATTRIBUTES: u32 = 0x80;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            let open = || {
                fs::OpenOptions::new()
                    .access_mode(FILE_READ_ATTRIBUTES)
                    .share_mode(3)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&current)
            };
            let handle = match open() {
                Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                    if let Err(e) = fs::create_dir(&current) {
                        if e.kind() != io::ErrorKind::AlreadyExists {
                            return Err(e);
                        }
                    }
                    open()?
                }
                result => result?,
            };
            let meta = handle.metadata()?;
            if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::other(format!(
                    "Refusing symlink or junction: {}",
                    current.display()
                )));
            }
            pins.push(handle);
        }
        Ok(pins)
    }
}
