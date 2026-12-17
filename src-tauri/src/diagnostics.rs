//! Content-free local failure reports. The shell can observe a renderer which
//! no longer runs JavaScript. No URLs, filenames, error strings or user input
//! cross this boundary, even when re-reading an existing journal.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows;

const FILE_NAME: &str = "reports-v1.json";
const CAP_BYTES: usize = 64 * 1024;
const HANG_LIMIT: Duration = Duration::from_secs(5);

fn epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(try_from = "String")]
struct DigestHex(String);

impl TryFrom<String> for DigestHex {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        if s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()) {
            Ok(Self(s))
        } else {
            Err("invalid build digest")
        }
    }
}

fn executable_hash() -> Option<DigestHex> {
    let mut file = File::open(std::env::current_exe().ok()?).ok()?;
    let mut sha = Sha256::new();
    io::copy(&mut file, &mut sha).ok()?;
    Some(DigestHex(format!("{:x}", sha.finalize())))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Backend {
    Webgpu,
    Compatibility,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ViewEvent {
    Ready {},
    Active {},
    Sleeping {},
    DeviceLost {},
    Frame { backend: Backend, number: u64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Operation {
    Startup,
    Ready,
    Navigation,
    Frame,
    Preview,
    Still,
    Sequence,
    RecoverDevice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Fault {
    RendererExit,
    WorkerExit,
    WorkerTimeout,
    ActiveHang,
    GpuLoss,
    ShellExit,
    FailedInstall,
    FailedExport,
    ConfirmedProjectCorruption,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Category {
    Crash,
    ActiveHang,
    GpuLoss,
    FailedInstall,
    FailedExport,
    ConfirmedProjectCorruption,
}

impl Fault {
    fn category(self) -> Category {
        match self {
            Self::RendererExit | Self::WorkerExit | Self::ShellExit => Category::Crash,
            Self::ActiveHang | Self::WorkerTimeout => Category::ActiveHang,
            Self::GpuLoss => Category::GpuLoss,
            Self::FailedInstall => Category::FailedInstall,
            Self::FailedExport => Category::FailedExport,
            Self::ConfirmedProjectCorruption => Category::ConfirmedProjectCorruption,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Outcome {
    Pending,
    WebgpuFrame,
    CompatibilityFrame,
    WorkerResponded,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Frame {
    backend: Backend,
    number: u64,
    at_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    native_build: DigestHex,
    shell_sha256: Option<DigestHex>,
    adapter_pci_vendor_device: Option<[u16; 2]>,
    started_at_ms: u64,
    observed_at_ms: u64,
    shell_private_bytes: Option<u64>,
    last_success: Operation,
    last_frame: Option<Frame>,
    navigation_pending: bool,
    worker: Option<Operation>,
}

impl Snapshot {
    fn new() -> Self {
        let now = epoch();
        Self {
            native_build: DigestHex(env!("STUDIO_NATIVE_SOURCE_SHA256").into()),
            shell_sha256: None,
            #[cfg(windows)]
            adapter_pci_vendor_device: windows::display_adapter(),
            #[cfg(not(windows))]
            adapter_pci_vendor_device: None,
            started_at_ms: now,
            observed_at_ms: now,
            shell_private_bytes: None,
            last_success: Operation::Startup,
            last_frame: None,
            navigation_pending: false,
            worker: None,
        }
    }

    fn observe(&mut self) {
        self.observed_at_ms = epoch();
        #[cfg(windows)]
        {
            self.shell_private_bytes = windows::private_bytes();
        }
    }

    fn pending(&self) -> Operation {
        self.worker.unwrap_or(if self.navigation_pending {
            Operation::Navigation
        } else {
            self.last_success
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Recovery {
    outcome: Outcome,
    at_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Report {
    category: Category,
    fault: Fault,
    operation: Operation,
    detected_at_ms: u64,
    snapshot: Snapshot,
    recovery: Outcome,
    recovered_at_ms: Option<u64>,
    relaunched_at_ms: Option<u64>,
    after_relaunch: Option<Recovery>,
    #[serde(skip)]
    prior_session: bool,
}

impl Report {
    fn new(fault: Fault, snapshot: Snapshot) -> Self {
        let operation = match fault {
            Fault::GpuLoss => Operation::RecoverDevice,
            Fault::ActiveHang => Operation::Navigation,
            _ => snapshot.pending(),
        };
        Self {
            category: fault.category(),
            fault,
            operation,
            detected_at_ms: epoch(),
            snapshot,
            recovery: Outcome::Pending,
            recovered_at_ms: None,
            relaunched_at_ms: None,
            after_relaunch: None,
            prior_session: false,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Disk {
    current: Option<Snapshot>,
    reports: Vec<Report>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Bundle {
    version: u8,
    cap_bytes: usize,
    persistent: bool,
    reports: Vec<Report>,
}

struct Storage {
    dir: PathBuf,
    _lease: File,
    clean_exit: File,
    last_written: Option<[u8; 32]>,
}

impl Storage {
    fn open(dir: &Path) -> io::Result<(Self, Disk)> {
        fs::create_dir_all(dir)?;
        if !fs::symlink_metadata(dir)?.is_dir() {
            return Err(io::Error::other("invalid local directory"));
        }
        let lease = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("session.lock"))?;
        lease.try_lock()?;
        let path = dir.join(FILE_NAME);
        let mut previous_hash = None;
        let mut disk: Disk = if path.try_exists()? {
            if !fs::symlink_metadata(&path)?.is_file() {
                return Err(io::Error::other("invalid journal"));
            }
            let mut bytes = Vec::new();
            File::open(path)?
                .take(CAP_BYTES as u64 + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() > CAP_BYTES {
                return Err(io::Error::other("oversize journal"));
            }
            previous_hash = Some(<[u8; 32]>::from(Sha256::digest(&bytes)));
            serde_json::from_slice(&bytes).map_err(io::Error::other)?
        } else {
            Disk::default()
        };
        // Reserve a separate handle while storage is working. If the last
        // atomic replace fails, a clean exit can still identify the exact
        // stale snapshot. A different or interrupted session never matches.
        let marker = dir.join("session.end");
        if marker.try_exists()? {
            let metadata = fs::symlink_metadata(&marker)?;
            if !metadata.is_file() || metadata.len() > 32 {
                return Err(io::Error::other("invalid exit marker"));
            }
            let mut closed = Vec::new();
            File::open(&marker)?.take(33).read_to_end(&mut closed)?;
            if previous_hash.is_some_and(|hash| closed.as_slice() == hash) {
                disk.current = None;
            }
            fs::remove_file(&marker)?;
        }
        let clean_exit = File::create_new(marker)?;
        Ok((
            Self {
                dir: dir.to_owned(),
                _lease: lease,
                clean_exit,
                last_written: None,
            },
            disk,
        ))
    }

    fn replace(&mut self, bytes: &[u8]) -> io::Result<()> {
        // The lock excludes another owner. A leftover temp file is never
        // opened for writing, even if a link was put in its place.
        let tmp = self.dir.join("reports-v1.tmp");
        if tmp.try_exists()? {
            fs::remove_file(&tmp)?;
        }
        let mut file = File::create_new(&tmp)?;
        file.write_all(bytes)?;
        file.sync_data()?;
        drop(file);
        fs::rename(tmp, self.dir.join(FILE_NAME))?;
        self.last_written = Some(Sha256::digest(bytes).into());
        Ok(())
    }

    fn mark_clean(&mut self) -> io::Result<()> {
        if let Some(hash) = self.last_written.take() {
            self.clean_exit.write_all(&hash)?;
            self.clean_exit.sync_data()?;
        }
        Ok(())
    }
}

struct Journal {
    storage: Option<Storage>,
    persisted: bool,
    disk: Disk,
    current: Snapshot,
    progress: Instant,
    hung: bool,
    closed: bool,
}

impl Journal {
    fn open(dir: &Path) -> Self {
        let (storage, mut disk) = match Storage::open(dir) {
            Ok((storage, disk)) => (Some(storage), disk),
            Err(_) => (None, Disk::default()),
        };
        if let Some(previous) = disk.current.take() {
            disk.reports.push(Report::new(Fault::ShellExit, previous));
        }
        for report in &mut disk.reports {
            report.prior_session = true;
        }
        let mut state = Self {
            storage,
            persisted: false,
            disk,
            current: Snapshot::new(),
            progress: Instant::now(),
            hung: false,
            closed: false,
        };
        state.persist();
        state
    }

    fn bundle(&self) -> Bundle {
        Bundle {
            version: 1,
            cap_bytes: CAP_BYTES,
            persistent: self.persisted,
            reports: self.disk.reports.clone(),
        }
    }

    fn persist(&mut self) {
        self.current.observe();
        self.disk.current = (!self.closed).then(|| self.current.clone());
        self.persisted = false;
        while let Ok(bytes) = serde_json::to_vec(&self.disk) {
            if bytes.len() <= CAP_BYTES {
                // A failed write must not surrender the profile to another
                // process. Keep the in-memory reports and retry on progress.
                if let Some(store) = self.storage.as_mut() {
                    self.persisted = store.replace(&bytes).is_ok();
                    if self.closed && !self.persisted {
                        let _ = store.mark_clean();
                    }
                }
                return;
            }
            if self.disk.reports.is_empty() {
                return;
            }
            self.disk.reports.remove(0);
        }
    }

    fn incident(&mut self, fault: Fault) {
        if self.closed {
            return;
        }
        self.current.observe();
        self.disk
            .reports
            .push(Report::new(fault, self.current.clone()));
        self.persist();
    }

    fn check_stall(&mut self, elapsed: Duration) {
        if self.current.navigation_pending && !self.hung && elapsed >= HANG_LIMIT {
            self.hung = true;
            self.incident(Fault::ActiveHang);
        }
    }

    fn recover(&mut self, outcome: Outcome) {
        for report in &mut self.disk.reports {
            if report.recovery != Outcome::Pending
                && (report.relaunched_at_ms.is_none() || report.after_relaunch.is_some())
            {
                continue;
            }
            let relevant = match report.fault {
                Fault::WorkerExit | Fault::WorkerTimeout => outcome == Outcome::WorkerResponded,
                Fault::ActiveHang | Fault::RendererExit | Fault::GpuLoss | Fault::ShellExit => {
                    outcome != Outcome::WorkerResponded
                }
                _ => false,
            };
            if relevant {
                let at_ms = epoch();
                if report.recovery == Outcome::Pending {
                    report.recovery = outcome;
                    report.recovered_at_ms = Some(at_ms);
                }
                if report.relaunched_at_ms.is_some() && report.after_relaunch.is_none() {
                    report.after_relaunch = Some(Recovery { outcome, at_ms });
                }
            }
        }
    }

    fn view(&mut self, event: ViewEvent) {
        if self.closed {
            return;
        }
        match event {
            ViewEvent::Ready {} => {
                self.current.last_success = Operation::Ready;
                self.current.navigation_pending = false;
                for report in &mut self.disk.reports {
                    if report.prior_session && report.relaunched_at_ms.is_none() {
                        report.relaunched_at_ms = Some(epoch());
                    }
                }
            }
            ViewEvent::Active {} => {
                if !self.current.navigation_pending {
                    self.progress = Instant::now();
                    self.current.navigation_pending = true;
                }
            }
            ViewEvent::Sleeping {} => {
                self.current.navigation_pending = false;
                self.hung = false;
            }
            ViewEvent::Frame { backend, number } => {
                self.progress = Instant::now();
                self.hung = false;
                self.current.last_frame = Some(Frame {
                    backend,
                    number,
                    at_ms: epoch(),
                });
                self.current.last_success = Operation::Frame;
                self.recover(match backend {
                    Backend::Webgpu => Outcome::WebgpuFrame,
                    Backend::Compatibility => Outcome::CompatibilityFrame,
                });
            }
            ViewEvent::DeviceLost {} => {
                self.incident(Fault::GpuLoss);
                return;
            }
        }
        self.persist();
    }

    fn worker(&mut self, operation: Option<Operation>) {
        if self.closed {
            return;
        }
        self.current.worker = operation;
        self.persist();
    }

    fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            self.persist();
        }
    }
}

#[derive(Clone)]
pub(crate) struct Diagnostics(Arc<Mutex<Journal>>);

impl Diagnostics {
    pub(crate) fn start(dir: &Path) -> Self {
        let state = Self(Arc::new(Mutex::new(Journal::open(dir))));
        let weak = Arc::downgrade(&state.0);
        let _ = std::thread::Builder::new()
            .name("studio-health".into())
            .spawn(move || {
                let digest = executable_hash();
                if let Some(owner) = weak.upgrade() {
                    if let Ok(mut journal) = owner.lock() {
                        if !journal.closed {
                            journal.current.shell_sha256 = digest;
                            journal.persist();
                        }
                    }
                }
                loop {
                    std::thread::sleep(Duration::from_secs(1));
                    let Some(owner) = weak.upgrade() else {
                        break;
                    };
                    let Ok(mut journal) = owner.lock() else {
                        break;
                    };
                    if journal.closed {
                        break;
                    }
                    let elapsed = journal.progress.elapsed();
                    journal.check_stall(elapsed);
                }
            });
        state
    }

    pub(crate) fn close(&self) {
        if let Ok(mut journal) = self.0.lock() {
            journal.close();
        }
    }

    pub(crate) fn begin(&self, operation: Operation) {
        if let Ok(mut journal) = self.0.lock() {
            journal.worker(Some(operation));
        }
    }

    pub(crate) fn worker_exited_idle(&self) {
        if let Ok(mut journal) = self.0.lock() {
            journal.incident(Fault::WorkerExit);
        }
    }

    pub(crate) fn finish(&self, success: bool, fault: Option<Fault>) {
        if let Ok(mut journal) = self.0.lock() {
            if let Some(fault) = fault {
                journal.incident(fault);
            }
            if success {
                if let Some(op) = journal.current.worker {
                    journal.current.last_success = op;
                }
                journal.recover(Outcome::WorkerResponded);
            }
            journal.worker(None);
        }
    }
}

#[tauri::command(async)]
pub(crate) fn diagnostic_event(health: tauri::State<'_, Diagnostics>, event: ViewEvent) {
    if let Ok(mut journal) = health.0.lock() {
        journal.view(event);
    }
}

#[tauri::command(async)]
pub(crate) fn support_reports(
    health: tauri::State<'_, Diagnostics>,
) -> Result<Bundle, &'static str> {
    health
        .0
        .lock()
        .map(|state| state.bundle())
        .map_err(|_| "Local reports unavailable")
}
