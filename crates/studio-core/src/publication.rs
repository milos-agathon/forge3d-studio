//! File identity shared by project saves and the shell's multi-file exports.
//! Canonical path strings do not distinguish two directories that have, at
//! different times, occupied the same location.
use same_file::Handle;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

fn redirected(meta: &Metadata) -> bool {
    #[cfg(windows)]
    if meta.file_attributes() & 0x400 != 0 {
        // FILE_ATTRIBUTE_REPARSE_POINT
        return true;
    }
    meta.file_type().is_symlink()
}

fn changed(path: &Path) -> io::Error {
    io::Error::other(format!(
        "Refusing a changed file, symlink or junction at {}",
        path.display()
    ))
}

/// Reject redirects in every existing component. Callers must also hold a
/// directory guard while creating, validating and publishing output files.
pub fn check_components(path: &Path) -> io::Result<()> {
    for component in path.ancestors().filter(|p| !p.as_os_str().is_empty()) {
        match fs::symlink_metadata(component) {
            Ok(meta) if redirected(&meta) => return Err(changed(component)),
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

#[derive(Debug)]
pub struct DirectoryGuard {
    chain: Vec<(PathBuf, Handle)>,
}

impl DirectoryGuard {
    pub fn acquire(dir: &Path, create: bool) -> io::Result<Self> {
        let absolute = std::path::absolute(dir)?;
        crate::local_output::require_local(&absolute)?;
        let mut chain = Vec::new();
        // Pin ancestors top down. Windows denies rename and deletion of each
        // directory until this guard is dropped, including between file links.
        for path in absolute.ancestors().collect::<Vec<_>>().into_iter().rev() {
            let mut options = OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            options
                .share_mode(1 | 2) // FILE_SHARE_READ | FILE_SHARE_WRITE, no DELETE
                .custom_flags(0x0200_0000 | 0x0020_0000); // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
            let file = match options.open(path) {
                Err(error) if create && error.kind() == ErrorKind::NotFound => {
                    match fs::create_dir(path) {
                        Ok(()) => {}
                        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                        Err(error) => return Err(error),
                    }
                    options.open(path)?
                }
                result => result?,
            };
            let meta = file.metadata()?;
            if !meta.is_dir() || redirected(&meta) || redirected(&fs::symlink_metadata(path)?) {
                return Err(changed(path));
            }
            chain.push((path.to_owned(), Handle::from_file(file)?));
        }
        let guard = Self { chain };
        guard.verify()?;
        Ok(guard)
    }

    pub fn open(dir: &Path) -> io::Result<Self> {
        Self::acquire(dir, false)
    }

    pub fn verify(&self) -> io::Result<()> {
        for (path, original) in &self.chain {
            if redirected(&fs::symlink_metadata(path)?) || Handle::from_path(path)? != *original {
                return Err(changed(path));
            }
        }
        Ok(())
    }

    /// New outputs are linked into place so that a race can never overwrite
    /// another writer. Refuse an unsupported or full volume before staging.
    /// The actual link/write must still handle a concurrent change in capacity.
    pub fn check_publication(&self, needs_link: bool) -> io::Result<()> {
        self.verify()?;
        #[cfg(windows)]
        {
            let (dir, handle) = self.chain.last().expect("an absolute path has a root");
            windows::check(dir, handle.as_file(), needs_link)?;
        }
        #[cfg(not(windows))]
        let _ = needs_link;
        Ok(())
    }

    /// Keep a relative lookup rooted at the opened directory on Linux, even
    /// during cleanup of a staged file after its directory has moved.
    pub fn child(&self, name: &std::ffi::OsStr) -> PathBuf {
        let (path, handle) = self.chain.last().expect("an absolute path has a root");
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let fd = PathBuf::from(format!("/proc/self/fd/{}", handle.as_file().as_raw_fd()));
            if fd.is_dir() {
                return fd.join(name);
            }
        }
        let _ = handle;
        path.join(name)
    }
}

/// A file being validated must stay the very same file through publication.
#[derive(Debug)]
pub struct StagedFile(Handle);

impl StagedFile {
    pub fn open(path: &Path, create: bool) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(create);
        #[cfg(windows)]
        options.share_mode(1).custom_flags(0x0020_0000); // READ only, OPEN_REPARSE_POINT
        let file = options.open(path)?;
        if !file.metadata()?.is_file() || redirected(&file.metadata()?) {
            return Err(changed(path));
        }
        Ok(Self(Handle::from_file(file)?))
    }

    pub fn file(&self) -> &File {
        self.0.as_file()
    }

    pub fn verify(&self, path: &Path) -> io::Result<()> {
        if redirected(&fs::symlink_metadata(path)?) || Handle::from_path(path)? != self.0 {
            return Err(changed(path));
        }
        Ok(())
    }
}

pub(crate) fn destination(path: &Path) -> io::Result<Option<Handle>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if redirected(&meta) || !meta.is_file() => Err(changed(path)),
        Ok(_) => Handle::from_path(path).map(Some),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Permission to save in place belongs to this file in this directory.
/// Keeping both handles also prevents a recycled file index matching later.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ProjectLocation {
    pub(crate) file: Handle,
    directory: Handle,
}

impl ProjectLocation {
    fn parent(path: &Path) -> io::Result<Handle> {
        Handle::from_path(
            path.parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new(".")),
        )
    }

    pub(crate) fn read(path: &Path) -> io::Result<Self> {
        let directory = Self::parent(path)?;
        let file = Handle::from_file(File::open(path)?)?;
        Ok(Self { file, directory })
    }

    pub(crate) fn matches(&self, path: &Path) -> bool {
        Self::parent(path).is_ok_and(|dir| dir == self.directory)
            && Handle::from_path(path).is_ok_and(|file| file == self.file)
    }

    pub(crate) fn staged(path: &Path, file: Handle) -> io::Result<Self> {
        Ok(Self {
            file,
            directory: Self::parent(path)?,
        })
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, RawHandle};
    use std::ptr::null_mut;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetVolumeInformationByHandleW(
            file: RawHandle,
            name: *mut u16,
            name_len: u32,
            serial: *mut u32,
            component_len: *mut u32,
            flags: *mut u32,
            fs: *mut u16,
            fs_len: u32,
        ) -> i32;
        fn GetDiskFreeSpaceExW(
            dir: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }

    pub(super) fn require_capacity(flags: u32, available: u64, needs_link: bool) -> io::Result<()> {
        const FILE_SUPPORTS_HARD_LINKS: u32 = 0x0040_0000;
        const ERROR_DISK_FULL: i32 = 112;
        if needs_link && flags & FILE_SUPPORTS_HARD_LINKS == 0 {
            return Err(io::Error::new(
                ErrorKind::Unsupported,
                "Choose a drive that supports hard links, such as NTFS, to publish new files safely.",
            ));
        }
        if available == 0 {
            return Err(io::Error::from_raw_os_error(ERROR_DISK_FULL));
        }
        Ok(())
    }

    pub(super) fn check(dir: &Path, file: &File, needs_link: bool) -> io::Result<()> {
        let path: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let mut flags = 0;
        let mut available = 0;
        // SAFETY: the ancestor chain holds the directory open and prevents
        // replacement. Its path is NUL terminated. Use caller quota, not total
        // disk space. All outputs have their Win32 width or are optional nulls.
        unsafe {
            if needs_link
                && GetVolumeInformationByHandleW(
                    file.as_raw_handle(),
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
            if GetDiskFreeSpaceExW(path.as_ptr(), &mut available, null_mut(), null_mut()) == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        require_capacity(flags, available, needs_link)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn pinned_directory_checks_links_and_caller_capacity() {
        let scratch = tempfile::tempdir().unwrap();
        let guard = DirectoryGuard::open(scratch.path()).unwrap();
        guard.check_publication(true).unwrap();
        let missing = windows::require_capacity(0, 1 << 33, true).unwrap_err();
        assert_eq!(missing.kind(), ErrorKind::Unsupported);
        assert!(missing.to_string().contains("hard links"));
        // Overwriting an already validated name uses rename, not a hard link.
        windows::require_capacity(0, 1 << 33, false).unwrap();
        windows::require_capacity(0x0040_0000, 1 << 33, true).unwrap();
        for link in [false, true] {
            let full = windows::require_capacity(0x0040_0000, 0, link).unwrap_err();
            assert_eq!(full.raw_os_error(), Some(112));
        }
    }
}
