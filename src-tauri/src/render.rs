//! Embedded offscreen renderer for the Studio viewport's Rendered mode.
//!
//! This is the plan's "Rendered" viewport, not the separate viewer window: a
//! persistent Python process drives the certified `render_terrain_pbr_pom`
//! pipeline and returns PNG frames to the shell, which the viewport displays.
//!
//! Same engine, same shaders, same settings as the golden-tested renders; what
//! differs is the transport (frames over stdio) and the fact that there is no
//! window to manage.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

pub(crate) const SERVICE_SCRIPT: &str = include_str!("studio_render.py");
pub(crate) const COG_SCRIPT: &str = include_str!("studio_cog.py");
const READY_TIMEOUT: Duration = Duration::from_secs(240);
pub const FRAME_TIMEOUT: Duration = Duration::from_secs(180);

pub(crate) fn still_timeout(software: Option<bool>) -> Duration {
    if software == Some(true) {
        crate::forge3d::SOFTWARE_RENDER_TIMEOUT
    } else {
        FRAME_TIMEOUT
    }
}

/// A viewport frame is a preview: a wedged one must not block the queue behind
/// it for the still timeout.
pub const PREVIEW_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_LOG: usize = 200;

/// Structured per-mesh disposition carried from Python -> Rust -> TypeScript (B03).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeshDisposition {
    Rendered,
    SkippedNodeScoped,
    SkippedEmptyMask,
    FailedImport,
    FailedRender,
    UnsupportedCamera,
}

impl MeshDisposition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rendered => "rendered",
            Self::SkippedNodeScoped => "skipped_node_scoped",
            Self::SkippedEmptyMask => "skipped_empty_mask",
            Self::FailedImport => "failed_import",
            Self::FailedRender => "failed_render",
            Self::UnsupportedCamera => "unsupported_camera",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshDispositionEntry {
    pub object_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub disposition: MeshDisposition,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshReport {
    pub requested_ids: Vec<String>,
    pub rendered_ids: Vec<String>,
    pub dispositions: Vec<MeshDispositionEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meshes_rendered: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub meshes_skipped: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderErrorInfo {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_capabilities: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
}

/// Contract-conformant job receipt bound to session, job, revision, sequence,
/// optional keyed frame index, and verified engine identity (B02 / B05).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobReceipt {
    pub contract_version: String,
    pub message_type: String,
    pub job_id: String,
    pub request_id: String,
    pub session_id: u64,
    pub revision: u64,
    pub sequence: u64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_index: Option<u64>,
    pub status: String,
    pub engine_identity: serde_json::Value,
    pub required_capabilities: Vec<String>,
    pub expected_files: Vec<String>,
    pub published_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mesh_report: Option<MeshReport>,
    pub error: Option<RenderErrorInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderAdmissionResult {
    pub admitted: bool,
    pub status: String,
    pub required_capabilities: Vec<String>,
    pub missing_capabilities: Vec<String>,
    pub engine_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RenderErrorInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<JobReceipt>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderFrame {
    #[serde(skip)]
    pub(crate) produced_files: Vec<PathBuf>,
    pub width: u32,
    pub height: u32,
    pub ms: f64,
    /// The renderer reports the MapScene recipe for both previews and finals.
    pub render_path: String,
    /// Whether the frame is temporally filtered (the engine's TAA): the
    /// quality surface's frame is the converged one, not byte-stable.
    pub temporal: bool,
    /// PNG bytes, base64: the viewport shows it directly.
    pub png: String,
    /// Where a still was written, when it was written to disk.
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub output_files: Vec<String>,
    /// The scene and terrain selected for a viewport preview.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<RenderFrameSource>,
    /// Structured per-mesh report from Python (B03).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mesh_report: Option<MeshReport>,
    /// Whether the service composited a map plate for this frame.
    #[serde(skip)]
    pub plate_composited: bool,
    /// Non-empty when the service skipped plate composition.
    #[serde(skip)]
    pub plate_skipped_for: Option<String>,
    /// Contract-conformant job receipt for final exports (B05).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<JobReceipt>,
    /// Render service generation that produced this frame (D04 publication cancel guard).
    #[serde(skip)]
    pub render_generation: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderFrameSource {
    pub session_id: u64,
    pub terrain_id: studio_core::ids::ObjectId,
}

/// Structured error returned by the Python render service so failure receipts
/// retain typed `errorCode` and `meshReport` dispositions (B03).
#[derive(Debug, Clone)]
pub struct RenderCallError {
    pub message: String,
    pub error_code: Option<String>,
    pub mesh_report: Option<Box<MeshReport>>,
}

impl RenderCallError {
    pub fn plain(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            error_code: None,
            mesh_report: None,
        }
    }
}

impl std::fmt::Display for RenderCallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for RenderCallError {
    fn from(message: String) -> Self {
        Self::plain(message)
    }
}

impl From<&str> for RenderCallError {
    fn from(message: &str) -> Self {
        Self::plain(message)
    }
}

/// Parse an `ok: false` reply from `studio_render.py`, preserving `errorCode`
/// and any structured `meshReport` for failure receipts (B03).
pub fn parse_error_reply(reply: &serde_json::Value) -> RenderCallError {
    let message = reply
        .get("error")
        .and_then(|error| error.as_str())
        .unwrap_or("the renderer reported a failure")
        .to_owned();
    let error_code = reply
        .get("errorCode")
        .and_then(|code| code.as_str())
        .map(str::to_owned);
    let mesh_report = parse_mesh_report_value(reply.get("meshReport"))
        .ok()
        .flatten()
        .map(Box::new);
    RenderCallError {
        message,
        error_code,
        mesh_report,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderLifecycleEvent {
    pub seq: u64,
    pub generation: u64,
    pub epoch: u64,
    pub pid: Option<u32>,
    pub event: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderStatus {
    pub running: bool,
    pub dem: Option<String>,
    pub diagnostics: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lifecycle_events: Vec<RenderLifecycleEvent>,
}

struct Session {
    child: Child,
    pid: u32,
    stdin: ChildStdin,
    dem: String,
    z_scale: f64,
    low_ram: bool,
    half_relief: Option<f64>,
    python: String,
    python_path: Option<String>,
    engine_fingerprint: Option<String>,
}

type ReadyReply = (u64, Result<Option<[f64; 2]>, String>);

/// State the reader thread and the waiting command share.
///
/// The condition variable is the point: a render waits for its own reply
/// instead of waking every 40 ms, so a stopped render returns at once and a
/// finished one comes back without a poll interval of latency.
struct Shared {
    replies: Mutex<HashMap<u64, serde_json::Value>>,
    /// Readiness for the current session, tagged with its generation so a
    /// reader from a previous session cannot satisfy (or fail) a new one.
    ready: Mutex<Option<ReadyReply>>,
    /// Set by the reader thread on stdout EOF so an in-flight waiter wakes
    /// immediately on child crash instead of stalling until `FRAME_TIMEOUT` (D04).
    exited_generation: Mutex<Option<u64>>,
    log: Mutex<VecDeque<String>>,
    events: Mutex<VecDeque<RenderLifecycleEvent>>,
    event_seq: AtomicU64,
    changed: Condvar,
}

impl Shared {
    fn new() -> Self {
        Self {
            replies: Mutex::new(HashMap::new()),
            ready: Mutex::new(None),
            exited_generation: Mutex::new(None),
            log: Mutex::new(VecDeque::new()),
            events: Mutex::new(VecDeque::new()),
            event_seq: AtomicU64::new(1),
            changed: Condvar::new(),
        }
    }

    fn record_event(
        &self,
        generation: u64,
        epoch: u64,
        pid: Option<u32>,
        event: &str,
        detail: String,
    ) {
        let seq = self.event_seq.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut events) = self.events.lock() {
            events.push_back(RenderLifecycleEvent {
                seq,
                generation,
                epoch,
                pid,
                event: event.to_owned(),
                detail,
            });
            while events.len() > 256 {
                events.pop_front();
            }
        }
    }

    fn is_exited(&self, generation: u64) -> bool {
        self.exited_generation
            .lock()
            .map(|guard| *guard == Some(generation))
            .unwrap_or(false)
    }
}

#[derive(Default)]
struct Activity {
    epoch: u64,
    requests: u32,
    admitting: u32,
    jobs: HashMap<String, Arc<OfflineJob>>,
    reserved: bool,
    low_ram: bool,
    idle_since: Option<Instant>,
}

// Admission starts before the engine probe and ends after the final link.
// The count is separate from requests actually submitted to the child.
pub(crate) struct AdmissionLease<'a>(&'a Mutex<Activity>);
impl Drop for AdmissionLease<'_> {
    fn drop(&mut self) {
        if let Ok(mut a) = self.0.lock() {
            a.admitting -= 1;
            a.idle_since = Some(Instant::now());
        }
    }
}

pub(crate) struct OfflineJob {
    ctx: ReceiptContext,
    fingerprint: String,
    last_frame: u64,
    dispatching: AtomicBool,
    cancelled: AtomicBool,
    finished: AtomicBool,
}

impl OfflineJob {
    pub fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst) && !self.finished.load(Ordering::SeqCst)
    }

    // Called while holding the same publication gate as cancel_job. A late
    // click can never turn an already published still into a cancelled job.
    pub fn finish_frame(&self, frame: Option<u64>) {
        if frame.is_none_or(|frame| frame == self.last_frame) {
            self.finished.store(true, Ordering::SeqCst);
        }
    }
}

pub(crate) struct DispatchLease {
    pub job: Arc<OfflineJob>,
}

impl Drop for DispatchLease {
    fn drop(&mut self) {
        self.job.dispatching.store(false, Ordering::SeqCst);
    }
}

struct RequestLease<'a>(&'a Mutex<Activity>);
impl Drop for RequestLease<'_> {
    fn drop(&mut self) {
        if let Ok(mut status) = self.0.lock() {
            status.requests -= 1;
            status.idle_since = Some(Instant::now());
        }
    }
}

/// A session-scoped still exists from admission through the last publication
/// link. The worker polls only its own flag while holding the request lock.
pub(crate) struct StillLease<'a> {
    owner: &'a RenderState,
    key: (u64, String),
    cancelled: Arc<AtomicBool>,
}

impl Drop for StillLease<'_> {
    fn drop(&mut self) {
        let mut jobs = self.owner.stills.lock().unwrap_or_else(|e| e.into_inner());
        if jobs
            .get(&self.key)
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.cancelled))
        {
            jobs.remove(&self.key);
        }
    }
}

pub struct RenderState {
    diagnostics: Option<crate::diagnostics::Diagnostics>,
    stills: Mutex<HashMap<(u64, String), Arc<AtomicBool>>>,
    activity: Mutex<Activity>,
    /// Only the job owning the serialized child can request its retirement.
    owner: Mutex<Option<Arc<OfflineJob>>>,
    session: Mutex<Option<Session>>,
    shared: Arc<Shared>,
    /// One request at a time. The service is a single-threaded stdio loop, and
    /// a viewport frame must not race a still (or a session restart).
    request: Mutex<()>,
    /// Bumped by [`RenderState::stop`]; a waiter compares it and returns
    /// instead of waiting out its own timeout.
    /// Serializes individual publication file-links against `RenderState::stop()`,
    /// guaranteeing ZERO destination writes can occur after `stop()` returns (D04).
    publish_gate: Mutex<()>,
    generation: AtomicU64,
    cancellation: AtomicU64,
    next_id: AtomicU64,
    #[cfg(test)]
    script_override: Option<PathBuf>,
    #[cfg(test)]
    pub(crate) boundary: Mutex<Option<(&'static str, std::sync::mpsc::SyncSender<&'static str>)>>,
    #[cfg(test)]
    pub(crate) resume: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    #[cfg(test)]
    scratch_root_override: Option<PathBuf>,
}

impl Default for RenderState {
    fn default() -> Self {
        Self::new()
    }
}

impl RenderState {
    pub(crate) fn with_diagnostics(mut self, health: crate::diagnostics::Diagnostics) -> Self {
        self.diagnostics = Some(health);
        self
    }

    pub fn new() -> Self {
        Self {
            diagnostics: None,
            stills: Mutex::default(),
            session: Mutex::new(None),
            shared: Arc::new(Shared::new()),
            request: Mutex::new(()),
            activity: Mutex::default(),
            owner: Mutex::default(),
            publish_gate: Mutex::new(()),
            generation: AtomicU64::new(0),
            cancellation: AtomicU64::new(0),
            next_id: AtomicU64::new(1),
            #[cfg(test)]
            script_override: None,
            #[cfg(test)]
            boundary: Mutex::default(),
            #[cfg(test)]
            resume: Mutex::default(),
            #[cfg(test)]
            scratch_root_override: None,
        }
    }

    #[cfg(test)]
    pub fn new_for_test(script_override: PathBuf, scratch_root_override: PathBuf) -> Self {
        Self {
            diagnostics: None,
            stills: Mutex::default(),
            session: Mutex::new(None),
            shared: Arc::new(Shared::new()),
            request: Mutex::new(()),
            activity: Mutex::default(),
            owner: Mutex::default(),
            publish_gate: Mutex::new(()),
            generation: AtomicU64::new(0),
            cancellation: AtomicU64::new(0),
            next_id: AtomicU64::new(1),
            script_override: Some(script_override),
            boundary: Mutex::default(),
            resume: Mutex::default(),
            scratch_root_override: Some(scratch_root_override),
        }
    }

    pub(crate) fn begin_still(
        &self,
        session_id: u64,
        job_id: &str,
    ) -> Result<StillLease<'_>, String> {
        let key = (session_id, job_id.to_owned());
        let mut jobs = self.stills.lock().map_err(lock_error)?;
        if job_id.is_empty() || jobs.contains_key(&key) {
            return Err("Missing or already active still job ID".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        jobs.insert(key.clone(), Arc::clone(&cancelled));
        Ok(StillLease {
            owner: self,
            key,
            cancelled,
        })
    }

    pub(crate) fn cancel_still(&self, session_id: u64, job_id: &str) -> bool {
        // The last link retires its key under this same barrier. A late
        // cancel cannot change a completed export or stop the next request.
        let _gate = self.lock_publish_gate();
        let jobs = self.stills.lock().unwrap_or_else(|e| e.into_inner());
        let Some(flag) = jobs.get(&(session_id, job_id.to_owned())) else {
            return false;
        };
        flag.store(true, Ordering::SeqCst);
        self.shared.changed.notify_all();
        true
    }

    pub(crate) fn still_cancelled(&self, ctx: &ReceiptContext) -> bool {
        ctx.kind == "still"
            && self
                .stills
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&(ctx.session_id, ctx.job_id.clone()))
                .is_some_and(|f| f.load(Ordering::SeqCst))
    }

    pub(crate) fn finish_still(&self, ctx: &ReceiptContext) {
        if ctx.kind == "still" {
            self.stills
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&(ctx.session_id, ctx.job_id.clone()));
        }
    }

    /// Acquire the publication barrier around each individual destination link so
    /// `RenderState::stop()` cannot return cancel acknowledgment while a link is
    /// still in flight, and no subsequent link can begin after `stop()` bumps
    /// `generation` (D04).
    pub fn lock_publish_gate(&self) -> std::sync::MutexGuard<'_, ()> {
        self.publish_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(test)]
    pub(crate) fn test_boundary(&self, name: &'static str) {
        let hook = self.boundary.lock().unwrap().clone();
        if let Some((target, tx)) = hook.as_ref() {
            if *target != name {
                return;
            }
            tx.send(name).unwrap();
            self.resume
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_secs(90))
                .expect("boundary release");
        }
    }

    #[cfg(test)]
    pub(crate) fn expire_idle_window(&self) {
        self.activity.lock().unwrap().idle_since = Some(Instant::now() - Duration::from_secs(30));
    }

    #[cfg(test)]
    pub(crate) fn child_exited(&self, generation: u64) -> bool {
        self.shared.is_exited(generation)
    }

    pub fn status(&self) -> RenderStatus {
        let (running, dem, pid) = match self.session.lock() {
            Ok(guard) => (
                guard.is_some(),
                guard.as_ref().map(|session| session.dem.clone()),
                guard.as_ref().map(|session| session.pid),
            ),
            Err(_) => (false, None, None),
        };
        RenderStatus {
            running,
            dem,
            diagnostics: self
                .shared
                .log
                .lock()
                .map(|log| log.iter().cloned().collect())
                .unwrap_or_default(),
            pid,
            lifecycle_events: self.lifecycle_events(),
        }
    }

    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn active_child_pid(&self) -> Option<u32> {
        self.session
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|s| s.pid))
    }

    #[cfg(test)]
    pub fn is_reserved(&self) -> bool {
        self.activity.lock().map(|a| a.reserved).unwrap_or(false)
    }

    #[cfg(test)]
    pub fn active_requests(&self) -> u32 {
        self.activity.lock().map(|a| a.requests).unwrap_or(0)
    }

    pub fn lifecycle_events(&self) -> Vec<RenderLifecycleEvent> {
        self.shared
            .events
            .lock()
            .map(|events| events.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Stop any running child process whose frozen engine fingerprint no longer
    /// matches the live engine identity (D01 DoD #2).
    pub fn invalidate_for_engine(&self, current_fingerprint: Option<&str>) -> bool {
        let mismatch = self
            .session
            .lock()
            .ok()
            .and_then(|guard| {
                guard
                    .as_ref()
                    .map(|session| session.engine_fingerprint.as_deref() != current_fingerprint)
            })
            .unwrap_or(false);
        if mismatch {
            let epoch = self.activity.lock().map(|a| a.epoch).unwrap_or(0);
            self.shared.record_event(
                self.current_generation(),
                epoch,
                self.active_child_pid(),
                "engine_invalidated",
                format!(
                    "stopping stale renderer child after engine identity change to {:?}",
                    current_fingerprint
                ),
            );
            self.retire();
            return true;
        }
        false
    }

    pub(crate) fn admission(&self) -> Result<AdmissionLease<'_>, String> {
        self.activity.lock().map_err(lock_error)?.admitting += 1;
        Ok(AdmissionLease(&self.activity))
    }

    pub(crate) fn reserve_job(
        &self,
        ctx: &ReceiptContext,
        fingerprint: &str,
        last_frame: u64,
    ) -> Result<(), String> {
        let mut a = self.activity.lock().map_err(lock_error)?;
        if a.jobs.len() >= 256 || a.jobs.contains_key(&ctx.job_id) {
            return Err("Renderer busy: queue full or duplicate job ID".into());
        }
        if !matches!(ctx.kind.as_str(), "still" | "keyed-frame")
            || fingerprint.is_empty()
            || ctx.job_id.is_empty()
        {
            return Err("Missing offline job or engine identity".into());
        }
        a.jobs.insert(
            ctx.job_id.clone(),
            Arc::new(OfflineJob {
                ctx: ctx.clone(),
                fingerprint: fingerprint.to_owned(),
                last_frame,
                cancelled: false.into(),
                finished: false.into(),
                dispatching: false.into(),
            }),
        );
        Ok(())
    }

    pub(crate) fn find_job(
        &self,
        session: u64,
        id: &str,
    ) -> Result<Option<Arc<OfflineJob>>, String> {
        Ok(self
            .activity
            .lock()
            .map_err(lock_error)?
            .jobs
            .get(id)
            .filter(|job| job.ctx.session_id == session)
            .cloned())
    }

    pub(crate) fn bind_job(
        &self,
        ctx: &ReceiptContext,
        engine: Option<&str>,
    ) -> Result<Option<DispatchLease>, String> {
        let a = self.activity.lock().map_err(lock_error)?;
        // Direct native exports have no queue. They hold an admission lease
        // throughout the call and still pass the native engine checks.
        let Some(job) = a.jobs.get(&ctx.job_id) else {
            return Ok(None);
        };
        if job.ctx.session_id != ctx.session_id
            || job.ctx.sequence != ctx.sequence
            || job.ctx.revision != ctx.revision
            || job.ctx.kind != ctx.kind
            || engine != Some(&job.fingerprint)
            || (ctx.kind == "still" && ctx.request_id != job.ctx.request_id)
            || (ctx.kind == "keyed-frame"
                && (ctx.sequence_id.as_ref() != Some(&ctx.job_id)
                    || ctx.frame_index.is_none_or(|n| {
                        n > job.last_frame
                            || ctx.request_id != format!("{}:frame-{n}", job.ctx.request_id)
                    })))
        {
            return Err("stale_session_or_engine: frozen job identity changed".into());
        }
        if job.cancelled() {
            return Err("cancelled: job cancelled before dispatch".into());
        }
        if job.finished.load(Ordering::SeqCst) || job.dispatching.swap(true, Ordering::SeqCst) {
            return Err("Renderer busy: job already dispatched".into());
        }
        Ok(Some(DispatchLease { job: job.clone() }))
    }

    pub(crate) fn release_job(&self, session: u64, id: &str) -> Result<bool, String> {
        let mut a = self.activity.lock().map_err(lock_error)?;
        if !a.jobs.get(id).is_some_and(|job| {
            job.ctx.session_id == session && !job.dispatching.load(Ordering::SeqCst)
        }) {
            return Ok(false);
        }
        a.jobs.remove(id);
        a.idle_since = Some(Instant::now());
        Ok(true)
    }

    pub(crate) fn cancel_job(&self, session: u64, id: &str) -> Result<bool, String> {
        let Some(job) = self.find_job(session, id)? else {
            return Ok(false);
        };
        // Signal first. The publishing thread could otherwise reacquire an
        // unfair mutex for every later file before this waiter ever runs.
        // Wait for the in-flight write before acknowledging the cancellation.
        job.cancelled.store(true, Ordering::SeqCst);
        {
            let _gate = self.lock_publish_gate();
            if job.finished.load(Ordering::SeqCst) {
                return Ok(false);
            }
        }
        // Do not touch the global cancellation epoch. The next request may
        // already be waiting and must keep its own admission.
        let owner = self.owner.lock().map_err(lock_error)?;
        if owner
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, &job))
        {
            self.retire_with_timeout(Duration::from_millis(250));
        }
        Ok(true)
    }

    /// Whether the Eco tier is active. See [`Self::configure`].
    pub(crate) fn low_ram(&self) -> bool {
        let activity = self
            .activity
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        activity.low_ram
    }

    pub fn configure(&self, low_ram: bool, reserved: bool) -> Result<u64, String> {
        let mut activity = self.activity.lock().map_err(lock_error)?;
        activity.low_ram = low_ram;
        activity.reserved = reserved;
        activity.epoch += 1;
        activity.idle_since = Some(Instant::now());
        let epoch = activity.epoch;
        drop(activity);
        self.shared.record_event(
            self.current_generation(),
            epoch,
            self.active_child_pid(),
            "policy_configured",
            format!("low_ram={low_ram}, reserved={reserved}"),
        );
        Ok(epoch)
    }

    /// Admission and retirement share one lock. A new request cannot slip
    /// between the eligibility check and retiring the previous child.
    pub fn hibernate(&self, epoch: u64, manual: bool) -> Result<bool, String> {
        self.hibernate_with_idle_window(epoch, manual, Duration::from_secs(30))
    }

    pub fn hibernate_with_idle_window(
        &self,
        epoch: u64,
        manual: bool,
        idle_window: Duration,
    ) -> Result<bool, String> {
        let activity = self.activity.lock().map_err(lock_error)?;
        if activity.epoch != epoch
            || activity.reserved
            || activity.admitting != 0
            || !activity.jobs.is_empty()
            || activity.requests != 0
            || (!manual
                && (!activity.low_ram
                    || activity
                        .idle_since
                        .is_none_or(|at| at.elapsed() < idle_window)))
        {
            self.shared.record_event(
                self.current_generation(),
                activity.epoch,
                self.active_child_pid(),
                "hibernate_declined",
                format!(
                    "manual={manual}, req_epoch={epoch}, cur_epoch={}, reserved={}, active_requests={}, low_ram={}",
                    activity.epoch, activity.reserved, activity.requests, activity.low_ram
                ),
            );
            return Ok(false);
        }
        let pid = self.active_child_pid();
        if self.status().running {
            self.retire();
        }
        self.shared.record_event(
            self.current_generation(),
            activity.epoch,
            pid,
            "hibernated",
            format!(
                "manual={manual}, idle_window_ms={}",
                idle_window.as_millis()
            ),
        );
        Ok(true)
    }

    /// Non-blocking preview path: returns a safe `renderer_busy` error instead
    /// of stalling or interrupting an offline still or sequence (D04 DoD #2).
    pub fn render_if_idle(
        &self,
        cancellation: u64,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        payload: &mut serde_json::Value,
        timeout: Duration,
    ) -> Result<RenderFrame, RenderCallError> {
        let Ok(request_guard) = self.request.try_lock() else {
            let epoch = self.activity.lock().map(|a| a.epoch).unwrap_or(0);
            self.shared.record_event(
                self.current_generation(),
                epoch,
                self.active_child_pid(),
                "busy_rejected",
                "renderer busy with active render; returning safe busy reply".to_owned(),
            );
            return Err(RenderCallError {
                message: "the renderer is busy with another job".to_owned(),
                error_code: Some("renderer_busy".to_owned()),
                mesh_report: None,
            });
        };
        let low_ram = {
            let mut activity = self.activity.lock().map_err(lock_error)?;
            activity.requests += 1;
            activity.low_ram
        };
        let _lease = RequestLease(&self.activity);
        let result = self.observe_request(crate::diagnostics::Operation::Preview, || {
            self.render_locked(
                cancellation,
                engine,
                dem,
                payload,
                timeout,
                low_ram,
                None,
                None,
            )
        });
        drop(request_guard);
        result
    }

    /// Clear a dead child process, release stale reservations so auto-hibernate
    /// and retry policies stay healthy, and reclaim abandoned scratch dirs (D04).
    fn handle_child_crash(&self, reason: &str) {
        let pid = self.active_child_pid();
        let old_gen = self.current_generation();
        let epoch = if let Ok(mut activity) = self.activity.lock() {
            activity.reserved = false;
            activity.epoch += 1;
            activity.idle_since = Some(Instant::now());
            activity.epoch
        } else {
            0
        };
        self.shared.record_event(
            old_gen,
            epoch,
            pid,
            "child_crashed",
            format!("{reason}; cleared reservation and rotating generation"),
        );
        self.retire();
        #[cfg(test)]
        let scratch_root = self
            .scratch_root_override
            .clone()
            .unwrap_or_else(default_scratch_root);
        #[cfg(not(test))]
        let scratch_root = default_scratch_root();
        let cleanup = reclaim_abandoned_scratch_dirs(&scratch_root);
        for warning in cleanup.warnings {
            push_log(
                &self.shared,
                format!("scratch cleanup after crash: {warning}"),
            );
        }
    }

    /// Render one frame for `dem`, starting the service on first use.
    ///
    /// Blocks. Every caller runs on a worker thread (the commands are `async`
    /// and hand the body to the runtime), never on the UI thread.
    #[cfg(test)]
    pub fn render(
        &self,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        payload: &mut serde_json::Value,
        timeout: Duration,
    ) -> Result<RenderFrame, String> {
        self.render_structured(engine, dem, payload, timeout)
            .map_err(|err| err.message)
    }

    /// Render one frame while preserving structured failure metadata (`errorCode`
    /// and `meshReport`) for final export failure receipts (B03 / D04).
    #[cfg(test)]
    pub fn render_structured(
        &self,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        payload: &mut serde_json::Value,
        timeout: Duration,
    ) -> Result<RenderFrame, RenderCallError> {
        self.render_admitted(self.cancel_epoch(), engine, dem, payload, timeout, None)
    }

    pub(crate) fn cancel_epoch(&self) -> u64 {
        self.cancellation.load(Ordering::SeqCst)
    }

    fn check_cancel(&self, epoch: u64, still: Option<&AtomicBool>) -> Result<(), RenderCallError> {
        if self.cancel_epoch() == epoch && !still.is_some_and(|f| f.load(Ordering::SeqCst)) {
            return Ok(());
        }
        Err(RenderCallError {
            message: "renderer stopped before dispatch".into(),
            error_code: Some("cancelled".into()),
            mesh_report: None,
        })
    }

    pub(crate) fn render_admitted(
        &self,
        cancellation: u64,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        payload: &mut serde_json::Value,
        timeout: Duration,
        job: Option<&Arc<OfflineJob>>,
    ) -> Result<RenderFrame, RenderCallError> {
        self.render_admitted_job(cancellation, engine, dem, payload, timeout, job, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_admitted_job(
        &self,
        cancellation: u64,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        payload: &mut serde_json::Value,
        timeout: Duration,
        job: Option<&Arc<OfflineJob>>,
        lease: Option<&StillLease<'_>>,
    ) -> Result<RenderFrame, RenderCallError> {
        // Serialise first, then start the clock: a viewport frame queued behind
        // a still must not spend the still's time against its own deadline.
        let low_ram = {
            let mut activity = self.activity.lock().map_err(lock_error)?;
            activity.requests += 1;
            activity.low_ram
        };
        let _lease = RequestLease(&self.activity);
        let _request = self.request.lock().map_err(lock_error)?;
        *self.owner.lock().map_err(lock_error)? = job.cloned();
        use crate::diagnostics::Operation;
        let operation = if lease.is_some() || job.is_some_and(|job| job.ctx.kind == "still") {
            Operation::Still
        } else {
            Operation::Sequence
        };
        let result = self.observe_request(operation, || {
            self.render_locked(
                cancellation,
                engine,
                dem,
                payload,
                timeout,
                low_ram,
                job,
                lease.map(|l| l.cancelled.as_ref()),
            )
        });
        *self.owner.lock().map_err(lock_error)? = None;
        result
    }

    fn observe_request(
        &self,
        operation: crate::diagnostics::Operation,
        run: impl FnOnce() -> Result<RenderFrame, RenderCallError>,
    ) -> Result<RenderFrame, RenderCallError> {
        use crate::diagnostics::{Fault, Operation};
        if let Some(health) = &self.diagnostics {
            health.begin(operation);
        }
        let result = run();
        if let Some(health) = &self.diagnostics {
            let fault = result
                .as_ref()
                .err()
                .and_then(|error| match error.error_code.as_deref() {
                    Some("renderer_crashed") => Some(Fault::WorkerExit),
                    Some("cancelled" | "stale") => None,
                    _ if error.message == "the renderer did not answer in time" => {
                        Some(Fault::WorkerTimeout)
                    }
                    _ if operation != Operation::Preview => Some(Fault::FailedExport),
                    _ => None,
                });
            health.finish(result.is_ok(), fault);
        }
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn render_locked(
        &self,
        cancellation: u64,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        payload: &mut serde_json::Value,
        timeout: Duration,
        low_ram: bool,
        job: Option<&Arc<OfflineJob>>,
        still: Option<&AtomicBool>,
    ) -> Result<RenderFrame, RenderCallError> {
        let check = || {
            if job.is_some_and(|j| j.cancelled()) {
                Err(RenderCallError {
                    message: "Render job cancelled".into(),
                    error_code: Some("cancelled".into()),
                    mesh_report: None,
                })
            } else {
                self.check_cancel(cancellation, still)
            }
        };
        // The service configures itself from its header line; the render key is
        // (dem, zScale) and both can change without a session restart.
        let z_scale = payload
            .get("zScale")
            .and_then(|value| value.as_f64())
            .unwrap_or(1.0)
            .clamp(0.1, 50.0);
        check()?;
        if let Err(err) =
            self.ensure_session(engine, dem, z_scale, low_ram, cancellation, job, still)
        {
            check()?;
            if err.contains("exited unexpectedly") || err.contains("could not configure") {
                self.handle_child_crash(&err);
                return Err(RenderCallError {
                    message: err,
                    error_code: Some("renderer_crashed".to_owned()),
                    mesh_report: None,
                });
            }
            return Err(RenderCallError::plain(err));
        }
        let generation = self.generation.load(Ordering::SeqCst);

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Some(object) = payload.as_object_mut() {
            object.insert("id".into(), json!(id));
        }

        {
            let mut guard = self.session.lock().map_err(lock_error)?;
            check()?;
            let session = guard
                .as_mut()
                .ok_or_else(|| "the renderer is not running".to_owned())?;
            if payload
                .as_object_mut()
                .and_then(|p| p.remove("measureRelief"))
                .and_then(|v| v.as_bool())
                == Some(true)
            {
                let height = payload["camera"]["target"][2]
                    .as_f64()
                    .ok_or("missing camera target")?;
                let offset = session
                    .half_relief
                    .ok_or("renderer did not report the DEM elevation range")?;
                payload["camera"]["target"][2] = json!(height - offset);
            }
            if let Err(error) =
                writeln!(session.stdin, "{payload}").and_then(|_| session.stdin.flush())
            {
                drop(guard);
                let msg = format!("lost the renderer: {error}");
                self.handle_child_crash(&msg);
                return Err(RenderCallError {
                    message: msg,
                    error_code: Some("renderer_crashed".to_owned()),
                    mesh_report: None,
                });
            }
        }

        #[cfg(test)]
        self.test_boundary("accepted");
        let reply = match wait_for_job_reply(
            &self.shared,
            &self.generation,
            generation,
            id,
            timeout,
            still,
        ) {
            WaitOutcome::Reply(reply) => reply,
            WaitOutcome::Stopped => {
                if still.is_some_and(|flag| flag.load(Ordering::SeqCst))
                    && self.current_generation() == generation
                {
                    // We still own the serialized request. Retire only this
                    // worker and preserve the cancellation epoch of waiters.
                    self.retire_with_timeout(Duration::from_millis(250));
                }
                return Err(RenderCallError {
                    message: "the render was stopped".to_owned(),
                    error_code: Some("cancelled".to_owned()),
                    mesh_report: None,
                });
            }
            WaitOutcome::Crashed => {
                self.handle_child_crash("renderer child exited mid-render");
                return Err(RenderCallError {
                    message: "the renderer exited unexpectedly".to_owned(),
                    error_code: Some("renderer_crashed".to_owned()),
                    mesh_report: None,
                });
            }
            WaitOutcome::TimedOut => {
                // A hung render must not wedge the session.
                self.handle_child_crash("renderer timed out");
                return Err(RenderCallError::plain(
                    "the renderer did not answer in time",
                ));
            }
        };

        if reply.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
            return Err(parse_error_reply(&reply));
        }
        let mesh_report = parse_mesh_report_value(reply.get("meshReport"))?;
        let produced_files = match reply.get("producedFiles") {
            None => Vec::new(),
            Some(value) => serde_json::from_value(value.clone()).map_err(|_| RenderCallError {
                message: "malformed_reply: producedFiles must be an array of paths".to_owned(),
                error_code: Some("malformed_reply".to_owned()),
                mesh_report: None,
            })?,
        };
        Ok(RenderFrame {
            produced_files,
            output_files: Vec::new(),
            width: reply
                .get("width")
                .and_then(|v| v.as_u64())
                .and_then(|v| v.try_into().ok())
                .unwrap_or(0),
            height: reply
                .get("height")
                .and_then(|v| v.as_u64())
                .and_then(|v| v.try_into().ok())
                .unwrap_or(0),
            ms: reply.get("ms").and_then(|v| v.as_f64()).unwrap_or(-1.0),
            render_path: reply
                .get("renderPath")
                .and_then(|path| path.as_str())
                .unwrap_or("plain")
                .to_owned(),
            temporal: reply
                .get("temporal")
                .and_then(|value| value.as_bool())
                .unwrap_or(false),
            png: reply
                .get("png")
                .and_then(|png| png.as_str())
                .unwrap_or_default()
                .to_owned(),
            path: None,
            source: None,
            mesh_report,
            plate_composited: reply
                .get("plate")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            plate_skipped_for: reply
                .get("plateSkippedFor")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
            receipt: None,
            render_generation: generation,
        })
    }

    /// Stop the renderer. A command waiting on a reply wakes immediately
    /// (`"the render was stopped"`) instead of waiting out its frame timeout.
    /// Also synchronizes with `publish_gate` so any in-flight single file link
    /// finishes before cancel acknowledgment returns, and ZERO subsequent file
    /// links can execute after `stop()` returns (D04).
    pub fn stop(&self) {
        self.cancellation.fetch_add(1, Ordering::SeqCst);
        if self
            .activity
            .lock()
            .is_ok_and(|activity| activity.requests == 0)
        {
            self.retire();
        } else {
            self.retire_with_timeout(Duration::from_millis(250));
        }
    }

    fn retire(&self) {
        self.retire_with_timeout(Duration::from_secs(8));
    }

    fn retire_with_timeout(&self, grace: Duration) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.shared.changed.notify_all();
        // Wait for any in-flight individual file link to complete before returning
        // cancel ack; once released, the next per-file check sees the new generation
        // and aborts immediately.
        let _pub_barrier = self.lock_publish_gate();
        drop(_pub_barrier);
        let Ok(mut guard) = self.session.lock() else {
            return;
        };
        if let Some(mut session) = guard.take() {
            let _ = writeln!(session.stdin, "{}", json!({"id": 0, "cmd": "close"}));
            let _ = session.stdin.flush();
            // Idle GPU workers need time to release Windows file handles and
            // remove their scratch directory. Keep explicit cancellation bounded.
            let deadline = Instant::now() + grace;
            while Instant::now() < deadline {
                match session.child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                    Err(_) => break,
                }
            }
            let _ = session.child.kill();
            let _ = session.child.wait();
        }
        push_log(&self.shared, "renderer stopped".to_owned());
    }

    #[allow(clippy::too_many_arguments)]
    fn ensure_session(
        &self,
        engine: &crate::forge3d::EngineStatus,
        dem: &str,
        z_scale: f64,
        low_ram: bool,
        cancellation: u64,
        job: Option<&Arc<OfflineJob>>,
        still: Option<&AtomicBool>,
    ) -> Result<(), String> {
        {
            let mut guard = self.session.lock().map_err(lock_error)?;
            if let Some(session) = guard.as_mut() {
                let alive = !self.shared.is_exited(self.current_generation())
                    && matches!(session.child.try_wait(), Ok(None));
                if alive
                    && session.low_ram == low_ram
                    && session.dem == dem
                    && session.z_scale == z_scale
                    && session.python == engine.python
                    && session.python_path == engine.python_path
                    && session.engine_fingerprint.as_deref() == engine.fingerprint()
                {
                    let pid = session.pid;
                    drop(guard);
                    let epoch = self.activity.lock().map(|a| a.epoch).unwrap_or(0);
                    self.shared.record_event(
                        self.current_generation(),
                        epoch,
                        Some(pid),
                        "session_reused",
                        format!("reused live child for {dem}"),
                    );
                    return Ok(());
                }
                if !alive {
                    let dead_pid = session.pid;
                    drop(guard);
                    if let Some(health) = &self.diagnostics {
                        health.worker_exited_idle();
                    }
                    self.handle_child_crash(&format!(
                        "renderer child pid={dead_pid} exited while idle"
                    ));
                }
            }
        }
        self.retire();
        // Reclaim only proven abandoned owned scratch directories on restart (B04 / D04).
        #[cfg(test)]
        let scratch_root = self
            .scratch_root_override
            .clone()
            .unwrap_or_else(default_scratch_root);
        #[cfg(not(test))]
        let scratch_root = default_scratch_root();
        let cleanup = reclaim_abandoned_scratch_dirs(&scratch_root);
        for warning in cleanup.warnings {
            push_log(&self.shared, format!("scratch cleanup: {warning}"));
        }
        if let Ok(mut ready) = self.shared.ready.lock() {
            *ready = None;
        }
        if let Ok(mut exited) = self.shared.exited_generation.lock() {
            *exited = None;
        }

        #[cfg(test)]
        let script = if let Some(ref override_path) = self.script_override {
            override_path.clone()
        } else {
            let directory = std::env::temp_dir()
                .join("forge3d-studio")
                .join(std::process::id().to_string());
            std::fs::create_dir_all(&directory)
                .map_err(|error| format!("could not create {}: {error}", directory.display()))?;
            let script = directory.join("studio_render.py");
            std::fs::write(&script, SERVICE_SCRIPT)
                .map_err(|error| format!("could not write {}: {error}", script.display()))?;
            let cog_script = directory.join("studio_cog.py");
            std::fs::write(&cog_script, COG_SCRIPT)
                .map_err(|error| format!("could not write {}: {error}", cog_script.display()))?;
            script
        };
        #[cfg(not(test))]
        let script = {
            let directory = std::env::temp_dir()
                .join("forge3d-studio")
                .join(std::process::id().to_string());
            std::fs::create_dir_all(&directory)
                .map_err(|error| format!("could not create {}: {error}", directory.display()))?;
            let script = directory.join("studio_render.py");
            std::fs::write(&script, SERVICE_SCRIPT)
                .map_err(|error| format!("could not write {}: {error}", script.display()))?;
            let cog_script = directory.join("studio_cog.py");
            std::fs::write(&cog_script, COG_SCRIPT)
                .map_err(|error| format!("could not write {}: {error}", cog_script.display()))?;
            script
        };

        push_log(&self.shared, format!("starting renderer for {dem}"));
        let mut command = Command::new(&engine.python);
        command
            .arg("-u")
            .arg(&script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::forge3d::configure_python_command(&mut command, engine.python_path.as_deref());
        let spawn_guard = self.lock_publish_gate();
        if self.cancel_epoch() != cancellation
            || job.is_some_and(|job| job.cancelled())
            || still.is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return Err("renderer stopped before startup".into());
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("could not start {}: {error}", engine.python))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "the renderer has no stdin".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "the renderer has no stdout".to_owned())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "the renderer has no stderr".to_owned())?;

        writeln!(
            stdin,
            "{}",
            json!({ "dem": dem, "zScale": z_scale, "lowRam": low_ram })
        )
        .and_then(|_| stdin.flush())
        .map_err(|error| format!("could not configure the renderer: {error}"))?;

        let child_pid = child.id();
        {
            let mut guard = self.session.lock().map_err(lock_error)?;
            *guard = Some(Session {
                child,
                pid: child_pid,
                stdin,
                low_ram,
                half_relief: None,
                dem: dem.to_owned(),
                z_scale,
                python: engine.python.clone(),
                python_path: engine.python_path.clone(),
                engine_fingerprint: engine.fingerprint().map(str::to_owned),
            });
        }

        // `stop()` above bumped the generation; readiness belongs to this one.
        let generation = self.generation.load(Ordering::SeqCst);
        drop(spawn_guard);
        let epoch = self.activity.lock().map(|a| a.epoch).unwrap_or(0);
        self.shared.record_event(
            generation,
            epoch,
            Some(child_pid),
            "session_spawned",
            format!(
                "dem={dem}, low_ram={low_ram}, fp={:?}",
                engine.fingerprint()
            ),
        );
        spawn_reader(stdout, Arc::clone(&self.shared), generation);
        spawn_stderr(stderr, Arc::clone(&self.shared));

        let mut ready = self.shared.ready.lock().map_err(lock_error)?;
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            if still.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                drop(ready);
                self.retire_with_timeout(Duration::from_millis(250));
                return Err("the render was stopped during startup".to_owned());
            }
            if let Some((tag, result)) = ready.take() {
                if tag == generation {
                    let range = match result {
                        Ok(range) => range,
                        Err(error) => {
                            drop(ready);
                            self.retire();
                            return Err(error);
                        }
                    };
                    drop(ready);
                    let mut guard = self.session.lock().map_err(lock_error)?;
                    let session = guard
                        .as_mut()
                        .ok_or_else(|| "the renderer was stopped".to_owned())?;
                    session.half_relief = range.map(|[low, high]| (high - low) * z_scale * 0.5);
                    return Ok(());
                }
                // A stale reader finished after its session was replaced.
            }
            if self.generation.load(Ordering::SeqCst) != generation {
                return Err("the renderer was stopped".to_owned());
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                drop(ready);
                self.retire();
                return Err("the renderer did not become ready in time".to_owned());
            };
            let (guard, _) = self
                .shared
                .changed
                .wait_timeout(ready, cancellation_interval(remaining, still))
                .map_err(lock_error)?;
            ready = guard;
        }
    }
}

/// What a waiting command saw.
#[derive(Debug)]
enum WaitOutcome {
    Reply(serde_json::Value),
    Stopped,
    Crashed,
    TimedOut,
}

/// Block until `id`'s reply arrives, the renderer is stopped/crashed, or `timeout`
/// elapses. Split out so the wake/stop/crash/timeout behaviour is testable without a
/// Python process.
#[cfg(test)]
fn wait_for_reply(
    shared: &Shared,
    generation: &AtomicU64,
    expected: u64,
    id: u64,
    timeout: Duration,
) -> WaitOutcome {
    wait_for_job_reply(shared, generation, expected, id, timeout, None)
}

// Bound a lost notification between the last token check and a condition
// wait. Non-cancellable previews keep their original idle behavior.
fn cancellation_interval(remaining: Duration, still: Option<&AtomicBool>) -> Duration {
    if still.is_some() {
        remaining.min(Duration::from_millis(100))
    } else {
        remaining
    }
}

fn wait_for_job_reply(
    shared: &Shared,
    generation: &AtomicU64,
    expected: u64,
    id: u64,
    timeout: Duration,
    still: Option<&AtomicBool>,
) -> WaitOutcome {
    let deadline = Instant::now() + timeout;
    let mut replies = match shared.replies.lock() {
        Ok(replies) => replies,
        Err(poisoned) => poisoned.into_inner(),
    };
    loop {
        if generation.load(Ordering::SeqCst) != expected
            || still.is_some_and(|f| f.load(Ordering::SeqCst))
        {
            replies.remove(&id);
            return WaitOutcome::Stopped;
        }
        if let Some(reply) = replies.remove(&id) {
            return WaitOutcome::Reply(reply);
        }
        if shared.is_exited(expected) {
            return WaitOutcome::Crashed;
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return WaitOutcome::TimedOut;
        };
        replies = match shared
            .changed
            .wait_timeout(replies, cancellation_interval(remaining, still))
        {
            Ok((guard, _)) => guard,
            Err(poisoned) => poisoned.into_inner().0,
        };
    }
}

fn lock_error<T>(_: T) -> String {
    "the renderer is unavailable after an internal error".to_owned()
}

fn push_log(shared: &Shared, line: String) {
    if let Ok(mut log) = shared.log.lock() {
        log.push_back(line);
        while log.len() > MAX_LOG {
            log.pop_front();
        }
    }
}

fn spawn_reader(stdout: impl std::io::Read + Send + 'static, shared: Arc<Shared>, generation: u64) {
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                push_log(&shared, trimmed.to_owned());
                continue;
            };
            match value.get("event").and_then(|event| event.as_str()) {
                Some("ready") => {
                    push_log(&shared, "renderer ready".to_owned());
                    // Report what the Python instance actually adopted. A policy
                    // change can already be queued for the next child.
                    if let Some(cache) = value.get("overlayCache") {
                        if let (Some(low), Some(entries), Some(bytes)) = (
                            cache.get("lowRam").and_then(|v| v.as_bool()),
                            cache.get("maxEntries").and_then(|v| v.as_u64()),
                            cache.get("maxBytes").and_then(|v| v.as_u64()),
                        ) {
                            push_log(
                                &shared,
                                format!(
                                    "overlay cache generation={generation} low_ram={low} entries={entries} bytes={bytes}"
                                ),
                            );
                        }
                    }
                    if let Ok(mut state) = shared.ready.lock() {
                        let range = value
                            .get("range")
                            .and_then(|v| serde_json::from_value(v.clone()).ok());
                        *state = Some((generation, Ok(range)));
                    }
                    shared.changed.notify_all();
                }
                Some("error") => {
                    let message = value
                        .get("message")
                        .and_then(|message| message.as_str())
                        .unwrap_or("the renderer failed to start")
                        .to_owned();
                    push_log(&shared, message.clone());
                    if let Ok(mut state) = shared.ready.lock() {
                        *state = Some((generation, Err(message)));
                    }
                    shared.changed.notify_all();
                }
                Some("warning") => {
                    // A warning is part of the protocol (a skipped overlay, a
                    // label layer the engine rejected): it belongs in the log
                    // the studio shows, not in the void.
                    let message = value
                        .get("message")
                        .and_then(|message| message.as_str())
                        .unwrap_or("the renderer reported a warning")
                        .to_owned();
                    push_log(&shared, message);
                }
                _ => {
                    if let Some(id) = value.get("id").and_then(|id| id.as_u64()) {
                        if let Ok(mut replies) = shared.replies.lock() {
                            replies.insert(id, value);
                        }
                        shared.changed.notify_all();
                    }
                }
            }
        }
        if let Ok(mut exited) = shared.exited_generation.lock() {
            *exited = Some(generation);
        }
        if let Ok(mut state) = shared.ready.lock() {
            if state.is_none() {
                *state = Some((
                    generation,
                    Err("the renderer exited unexpectedly".to_owned()),
                ));
            }
        }
        shared.changed.notify_all();
        push_log(&shared, "renderer closed".to_owned());
    });
}

fn spawn_stderr(stderr: impl std::io::Read + Send + 'static, shared: Arc<Shared>) {
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            push_log(&shared, format!("stderr: {line}"));
        }
    });
}

/// Camera override from the Studio viewport, so Rendered frames look like what
/// the solid view shows instead of a different framing. The type lives in the
/// core so the animation export and the viewport agree on it by construction.
pub use studio_core::workspace::RenderView;

/// A visible imported mesh in the renderer's metre frame, with the placement
/// the engine's instanced path consumes. The core's `mesh_render_matrix` is
/// the one viewport -> render conversion; no consumer may invent another.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshHandoff {
    pub object_id: String,
    pub name: String,
    pub path: String,
    /// Row-major 4x4 from `workspace::mesh_render_matrix`.
    pub transform: [f32; 16],
    /// A node-scoped selection cannot be expressed by the mesh path; the
    /// service reports it instead of silently rendering the whole asset.
    pub node: Option<String>,
}

/// Everything the shell needs for one frame, derived from the project.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderRequest {
    pub roll_deg: f64,
    pub measure_relief: bool,
    pub width: u32,
    pub height: u32,
    pub dem: String,
    pub phi_deg: f64,
    pub theta_deg: f64,
    /// A legacy remote DEM can defer framing to the renderer's measured footprint.
    pub radius: Option<f64>,
    pub target: [f64; 3],
    pub fov_deg: f64,
    pub sun_azimuth_deg: f64,
    pub sun_elevation_deg: f64,
    pub sun_intensity: f64,
    /// Linear RGB colour of the scene's directional light.
    pub sun_color: [f64; 3],
    pub z_scale: f64,
    /// The map's layer stack, in draw order (the first is drawn first).
    pub cartography: Vec<studio_core::workspace::CartographyLayerHandoff>,
    /// Visible imported meshes, in scene order.
    pub meshes: Vec<MeshHandoff>,
    pub exposure: f64,
    pub shadows: bool,
    /// Render the sky background; the project can turn it off for Rendered.
    pub sky: bool,
    /// Environment/IBL intensity multiplier (0 = environment light off).
    pub ibl_intensity: f64,
    /// Radiance `.hdr` environment for image-based lighting, when the project
    /// sets one. `None` makes the service use its built-in studio sky.
    pub environment: Option<String>,
    /// Backdrop brightness of the environment map in Rendered frames, 0..=1.
    /// Independent of `ibl_intensity`, which scales the lighting.
    pub environment_background_intensity: f64,
    /// Final-quality AOV export (see `studio_core::RenderSettings::still_aov`).
    pub aov_albedo: bool,
    pub aov_normal: bool,
    pub aov_depth: bool,
    /// Final-quality OIDN denoise of the beauty pass.
    pub still_denoise: bool,
    /// Shadow filter (`PCF` | `PCSS`) and shadow-map edge length in texels.
    pub shadow_technique: String,
    pub shadow_resolution: u32,
    /// Terrain self-shadowing from the heightfield (the engine's sun
    /// visibility pass): how far each ray searches, and how many steps.
    pub sun_visibility: bool,
    pub sun_visibility_distance: f64,
    pub sun_visibility_steps: u32,
    /// Analytic sky model token (`hosek` | `preetham` | `aether`) and its
    /// backdrop parameters. Used only when the project has no HDRI.
    pub sky_model: String,
    pub sky_turbidity: f32,
    pub sky_ground_albedo: f32,
    pub sky_exposure: f32,
    /// Water on the terrain: the level and the slope threshold the render
    /// service turns into the engine's water mask.
    pub water_enabled: bool,
    pub water_level: f32,
    pub water_slope_threshold: f32,
    pub water_roughness: f32,
    /// The cloud shadows on the terrain (the engine's own cloud field).
    pub clouds_enabled: bool,
    pub clouds_shadows_enabled: bool,
    pub clouds_coverage: f32,
    pub clouds_density: f32,
    pub clouds_shadow_strength: f32,
    pub clouds_quality: String,
    /// Atmospheric fog on the terrain.
    pub fog_enabled: bool,
    pub fog_density: f32,
    pub fog_reach: f32,
    pub fog_inscatter: [f32; 3],
    /// Bloom and vignette on the finished frame.
    pub bloom_enabled: bool,
    pub bloom_threshold: f32,
    pub bloom_softness: f32,
    pub bloom_intensity: f32,
    pub vignette: f32,
}

impl RenderRequest {
    pub fn with_settings(mut self, settings: &studio_core::RenderSettings) -> Self {
        self.exposure = f64::from(settings.exposure);
        self.shadows = settings.shadows;
        self.sky = settings.sky;
        self.ibl_intensity = f64::from(settings.ibl_intensity);
        self.environment_background_intensity =
            f64::from(settings.environment_background_intensity);
        self.aov_albedo = settings.still_aov.albedo;
        self.aov_normal = settings.still_aov.normal;
        self.aov_depth = settings.still_aov.depth;
        self.still_denoise = settings.still_denoise;
        self.shadow_technique = settings.shadow_technique.engine_name().to_owned();
        self.shadow_resolution = settings.shadow_resolution;
        self.sun_visibility = settings.sun_visibility;
        self.sun_visibility_distance = settings.sun_visibility_distance;
        self.sun_visibility_steps = settings.sun_visibility_steps;
        self.sky_model = settings.sky_model.token().to_owned();
        self.sky_turbidity = settings.sky_turbidity;
        self.sky_ground_albedo = settings.sky_ground_albedo;
        self.sky_exposure = settings.sky_exposure;
        self.water_enabled = settings.water.enabled;
        self.water_level = settings.water.level;
        self.water_slope_threshold = settings.water.slope_threshold;
        self.water_roughness = settings.water.roughness;
        self.clouds_enabled = settings.clouds.enabled;
        self.clouds_shadows_enabled = settings.clouds.shadows_enabled;
        self.clouds_coverage = settings.clouds.coverage;
        self.clouds_density = settings.clouds.density;
        self.clouds_shadow_strength = settings.clouds.shadow_strength;
        self.clouds_quality = settings.clouds.quality.clone();
        self.fog_enabled = settings.fog.enabled;
        self.fog_density = settings.fog.density;
        self.fog_reach = settings.fog.reach;
        self.fog_inscatter = settings.fog.inscatter;
        self.bloom_enabled = settings.bloom.enabled;
        self.bloom_threshold = settings.bloom.threshold;
        self.bloom_softness = settings.bloom.softness;
        self.bloom_intensity = settings.bloom.intensity;
        self.vignette = settings.vignette;
        self
    }

    /// Visible plates borrow a depth mask for previews and file exports.
    pub fn has_plate(&self) -> bool {
        self.cartography.iter().any(|layer| {
            layer.visible
                && matches!(
                    layer.kind,
                    studio_core::workspace::CartographyLayerHandoffKind::Plate { .. }
                )
        })
    }

    pub fn with_meshes(mut self, meshes: Vec<MeshHandoff>) -> Self {
        self.meshes = meshes;
        self
    }

    /// Derive the exact sorted A04 capability set required by this frozen
    /// request (single source of truth shared across preview, menus, palette,
    /// stills and animation).
    pub fn required_capabilities(&self, kind: &str, quality: &str) -> Vec<String> {
        let payload = self.to_payload(quality, None);
        let mut req_obj = payload.as_object().cloned().unwrap_or_default();
        req_obj.insert("kind".into(), json!(kind));
        studio_core::renderer_contract::expand_required_capabilities(&req_obj)
    }

    pub fn to_payload(&self, quality: &str, output: Option<&str>) -> serde_json::Value {
        let final_quality = quality == "final";
        json!({
            "width": self.width,
            "height": self.height,
            "zScale": self.z_scale,
            "measureRelief": self.measure_relief,
            "meshes": self.meshes,
            "camera": {
                "phiDeg": self.phi_deg,
                "rollDeg": self.roll_deg,
                "thetaDeg": self.theta_deg,
                "radius": self.radius,
                "target": self.target,
                "fovDeg": self.fov_deg,
            },
            "sun": {
                "azimuthDeg": self.sun_azimuth_deg,
                "elevationDeg": self.sun_elevation_deg,
                "intensity": self.sun_intensity,
                "color": self.sun_color,
            },
            "quality": {
                "mode": if final_quality { "final" } else { "preview" },
                // Quality presets: interactive previews skip POM and any AO;
                // finals honour the project's settings. Shadows and sky follow
                // the project in both.
                "shadows": self.shadows,
                // Supersampled by the engine: the terrain's per-cell normals
                // alias into sparkles at close camera ranges, and the engine's
                // own 2x render + blit removes them — measured 31 -> 2 sparkle
                // pixels on a preview and 44 -> 0 on a 1920x1080 still, for
                // +0.06 s, with the output (and the AOVs) still at the
                // requested size. Previews and finals both do it, so the still
                // matches the preview.
                // ... but only up to a pixel budget: a "4x viewport" request
                // is already 4x the pixels, and 2x on top of that is 8x
                // internally, which the GPU will refuse or crawl through.
                // The threshold is the *internal* budget: 8 Mpx requested is
                // a 16 Mpx target at 2x, which the GPU takes; above that the
                // frame keeps its pixels and loses the antialiasing.
                "sky": self.sky,
                // Preview quality omits project export settings. A visible
                // plate needs its depth mask even for an in-memory preview.
                "aov": {
                    "albedo": final_quality && self.aov_albedo,
                    "normal": final_quality && self.aov_normal,
                    "depth": (final_quality && self.aov_depth) || self.has_plate(),
                },
                "denoise": final_quality && self.still_denoise,
                "shadowTechnique": self.shadow_technique,
                "shadowResolution": self.shadow_resolution,
                // Terrain self-shadowing. Cheap enough for previews (one ray
                // march per pixel), so it is not final-gated like SSAO.
                "sunVisibility": {
                    "enabled": self.sun_visibility,
                    "distance": self.sun_visibility_distance,
                    "steps": self.sun_visibility_steps,
                },
                "skyModel": self.sky_model,
                "skyTurbidity": self.sky_turbidity,
                "skyGroundAlbedo": self.sky_ground_albedo,
                "skyExposure": self.sky_exposure,
                "water": {
                    "enabled": self.water_enabled,
                    "level": self.water_level,
                    "slopeThreshold": self.water_slope_threshold,
                    "roughness": self.water_roughness,
                },
                "clouds": {
                    "enabled": self.clouds_enabled,
                    "shadowsEnabled": self.clouds_shadows_enabled,
                    "coverage": self.clouds_coverage,
                    "density": self.clouds_density,
                    "shadowStrength": self.clouds_shadow_strength,
                    "quality": self.clouds_quality,
                },
                "fog": {
                    "enabled": self.fog_enabled,
                    "density": self.fog_density,
                    "reach": self.fog_reach,
                    "inscatter": self.fog_inscatter,
                },
                "bloom": {
                    "enabled": self.bloom_enabled,
                    "threshold": self.bloom_threshold,
                    "softness": self.bloom_softness,
                    "intensity": self.bloom_intensity,
                },
                "vignette": self.vignette,
            },
            // The map's layer stack, in draw order. The service draws it
            // back to front: the relief, the ramp or the imagery, the vector
            // layers and their labels, the plate.
            "cartography": self.cartography,
            "exposure": self.exposure,
            "shadows": self.shadows,
            "iblIntensity": self.ibl_intensity,
            "environment": self.environment,
            "environmentBackgroundIntensity": self.environment_background_intensity,
            "output": output,
        })
    }

    /// Use the live or evaluated view when supplied, with the authored scene
    /// camera and terrain framing as the fallback.
    pub fn from_handoff(
        handoff: &studio_core::Handoff,
        width: u32,
        height: u32,
        view: Option<&RenderView>,
    ) -> Result<Self, String> {
        let terrain = handoff
            .terrain
            .as_ref()
            .ok_or_else(|| "the scene has no visible terrain to render".to_owned())?;
        let camera = handoff.terrain_camera;
        let live_pose = view.filter(|view| {
            view.radius.is_finite()
                && view.radius > 0.0
                && view.phi_deg.is_finite()
                && view.theta_deg.is_finite()
        });
        if camera.is_none() && live_pose.is_none() {
            return Err("the scene has no camera".to_owned());
        }
        let fallback_radius = match terrain.world_span_xz {
            Some(span) => Some(
                camera
                    .and_then(|camera| camera.radius)
                    .unwrap_or_else(|| span[0].max(span[1]) * 1.5),
            ),
            // Older Gallery projects stored pixel dimensions only. MapScene
            // measures the remote footprint when it opens the DEM.
            None if live_pose.is_some()
                || studio_core::project::is_remote_dem_path(&terrain.path) =>
            {
                None
            }
            None => return Err("the DEM footprint is unknown (open the project again)".to_owned()),
        };
        let target = view
            .and_then(|view| view.target)
            .filter(|target| target.iter().all(|component| component.is_finite()));
        let fov_deg = view
            .and_then(|view| view.fov_deg)
            .filter(|fov_deg| (1.0..=179.0).contains(fov_deg));

        Ok(Self {
            width,
            height,
            dem: terrain.path.clone(),
            roll_deg: live_pose.map_or(0.0, |view| view.roll_deg),
            measure_relief: live_pose.is_some_and(|view| view.measure_relief),
            phi_deg: live_pose
                .map(|view| view.phi_deg)
                .or_else(|| camera.map(|camera| f64::from(camera.phi_deg)))
                .unwrap_or_default(),
            theta_deg: live_pose
                .map(|view| view.theta_deg)
                .or_else(|| camera.map(|camera| f64::from(camera.theta_deg)))
                .unwrap_or_default(),
            radius: live_pose.map(|view| view.radius).or(fallback_radius),
            // MapScene centres the terrain mesh on zero.
            target: target.unwrap_or([0.0, 0.0, 0.0]),
            fov_deg: fov_deg
                .or_else(|| camera.map(|camera| f64::from(camera.fov_deg)))
                .unwrap_or(45.0),
            sun_azimuth_deg: handoff
                .sun
                .map(|sun| f64::from(sun.azimuth_deg))
                .unwrap_or(135.0),
            sun_elevation_deg: handoff
                .sun
                .map(|sun| f64::from(sun.elevation_deg))
                .unwrap_or(35.0),
            sun_intensity: handoff
                .sun
                .map(|sun| f64::from(sun.intensity))
                .unwrap_or(3.0),
            sun_color: handoff
                .sun
                .map(|sun| {
                    [
                        f64::from(sun.color[0]),
                        f64::from(sun.color[1]),
                        f64::from(sun.color[2]),
                    ]
                })
                .unwrap_or([1.0, 0.97, 0.92]),
            z_scale: f64::from(terrain.z_scale),
            // The map's layer stack, in draw order.
            cartography: handoff.cartography.clone(),
            meshes: Vec::new(),
            exposure: 1.35,
            shadows: true,
            sky: true,
            ibl_intensity: 1.0,
            environment: handoff
                .environment
                .as_ref()
                .map(|environment| environment.path.clone()),
            environment_background_intensity: 1.0,
            // Off until `with_settings` copies the project's choice in.
            aov_albedo: false,
            aov_normal: false,
            aov_depth: false,
            still_denoise: false,
            shadow_technique: "PCF".to_owned(),
            shadow_resolution: 4096,
            sun_visibility: false,
            sun_visibility_distance: 2000.0,
            sun_visibility_steps: 32,
            sky_model: "hosek".to_owned(),
            sky_turbidity: 2.0,
            sky_ground_albedo: 0.3,
            sky_exposure: 0.08,
            water_enabled: false,
            water_level: 0.0,
            water_slope_threshold: 0.18,
            water_roughness: 0.35,
            clouds_enabled: false,
            clouds_shadows_enabled: true,
            clouds_coverage: 0.5,
            clouds_density: 0.5,
            clouds_shadow_strength: 0.35,
            clouds_quality: "medium".to_owned(),
            fog_enabled: false,
            fog_density: 0.05,
            fog_reach: 0.5,
            fog_inscatter: [1.0, 1.0, 1.0],
            bloom_enabled: false,
            bloom_threshold: 0.8,
            bloom_softness: 0.2,
            bloom_intensity: 0.3,
            vignette: 0.0,
        })
    }
}

/// Identity metadata attached to an admission check or job receipt (B02 / B05).
#[derive(Debug, Clone)]
pub struct ReceiptContext {
    pub job_id: String,
    pub request_id: String,
    pub session_id: u64,
    pub revision: u64,
    pub sequence: u64,
    pub kind: String,
    pub sequence_id: Option<String>,
    pub frame_index: Option<u64>,
    pub expected_files: Vec<String>,
}

/// Classify the most specific A04 error code for missing capabilities.
fn error_code_for_missing_capabilities(
    request: &RenderRequest,
    quality: &str,
    missing: &[String],
) -> &'static str {
    let has = |cap: &str| missing.iter().any(|m| m == cap);
    if quality == "final" && request.still_denoise && has("denoise.oidn_runtime") {
        return "denoise_unavailable";
    }
    if request.has_plate() && (has("aov.depth") || has("frame.in_memory_aov")) {
        return "plate_depth_unavailable";
    }
    if quality == "final"
        && (request.aov_albedo || request.aov_normal || request.aov_depth)
        && (has("aov.albedo")
            || has("aov.normal")
            || has("aov.depth")
            || has("frame.in_memory_aov"))
    {
        return "aov_unavailable";
    }
    "capability_unsupported"
}

fn remediation_for_missing_capabilities(
    engine: &crate::forge3d::EngineStatus,
    missing: &[String],
) -> String {
    let missing_list = missing.join(", ");
    let base = engine.remediation.as_deref().unwrap_or(
        "Select a qualified Forge3D engine build via FORGE3D_STUDIO_PYTHON or disable the unsupported render features.",
    );
    format!("Required capabilities not verified on the selected engine: {missing_list}. {base}")
}

/// Build a contract-conformant `JobReceipt` bound to the frozen identity (B02 / B05).
#[allow(clippy::too_many_arguments)]
pub fn build_job_receipt(
    ctx: &ReceiptContext,
    engine: &crate::forge3d::EngineStatus,
    required_capabilities: Vec<String>,
    published_files: Vec<String>,
    status: &str,
    mesh_report: Option<MeshReport>,
    error: Option<RenderErrorInfo>,
) -> JobReceipt {
    JobReceipt {
        contract_version: studio_core::renderer_contract::CONTRACT_VERSION.to_owned(),
        message_type: "job_receipt".to_owned(),
        job_id: ctx.job_id.clone(),
        request_id: ctx.request_id.clone(),
        session_id: ctx.session_id,
        revision: ctx.revision,
        sequence: ctx.sequence,
        kind: ctx.kind.clone(),
        sequence_id: ctx.sequence_id.clone(),
        frame_index: ctx.frame_index,
        status: status.to_owned(),
        engine_identity: engine.contract_engine_identity_json(),
        required_capabilities,
        expected_files: ctx.expected_files.clone(),
        published_files,
        mesh_report,
        error,
    }
}

/// Shared native admission guard for preview, stills, menus, palette and
/// animation frames (B02).
///
/// Rejects unsupported features or stale engine switches BEFORE creating any
/// temp directories, queue successes, PNGs, sidecars, or project changes.
pub fn admit_render_request(
    engine: &crate::forge3d::EngineStatus,
    request: &RenderRequest,
    kind: &str,
    quality: &str,
    expected_engine_fingerprint: Option<&str>,
    ctx: &ReceiptContext,
) -> RenderAdmissionResult {
    let required = request.required_capabilities(kind, quality);
    let current_fp = engine.fingerprint().map(str::to_owned);

    if let Some(expected) = expected_engine_fingerprint {
        if !expected.is_empty() && current_fp.as_deref() != Some(expected) {
            let error = RenderErrorInfo {
                code: "stale_session_or_engine".to_owned(),
                message: "Engine identity changed between enqueue and dispatch; stale render admission rejected.".to_owned(),
                retryable: true,
                missing_capabilities: None,
                remediation: Some(
                    "Recheck the Forge3D engine status and re-submit the render job.".to_owned(),
                ),
            };
            let receipt = build_job_receipt(
                ctx,
                engine,
                required.clone(),
                Vec::new(),
                "stale",
                None,
                Some(error.clone()),
            );
            return RenderAdmissionResult {
                admitted: false,
                status: "stale".to_owned(),
                required_capabilities: required,
                missing_capabilities: Vec::new(),
                engine_fingerprint: current_fp,
                error: Some(error),
                receipt: Some(receipt),
            };
        }
    }

    if !engine.available {
        let missing = required.clone();
        let error = RenderErrorInfo {
            code: "capability_unsupported".to_owned(),
            message: format!("Cannot render: {}", engine.detail),
            retryable: true,
            missing_capabilities: Some(missing.clone()),
            remediation: Some(remediation_for_missing_capabilities(engine, &missing)),
        };
        let receipt = build_job_receipt(
            ctx,
            engine,
            required.clone(),
            Vec::new(),
            "unsupported",
            None,
            Some(error.clone()),
        );
        return RenderAdmissionResult {
            admitted: false,
            status: "unsupported".to_owned(),
            required_capabilities: required,
            missing_capabilities: missing,
            engine_fingerprint: current_fp,
            error: Some(error),
            receipt: Some(receipt),
        };
    }

    let missing: Vec<String> = required
        .iter()
        .filter(|cap| !engine.is_capability_verified(cap))
        .cloned()
        .collect();
    if !missing.is_empty() {
        let code = error_code_for_missing_capabilities(request, quality, &missing).to_owned();
        let remediation = remediation_for_missing_capabilities(engine, &missing);
        let message = format!(
            "Render rejected: selected Forge3D engine ({}) does not verify required capabilities [{}].",
            engine.package_version.as_deref().unwrap_or("unknown"),
            missing.join(", "),
        );
        let error = RenderErrorInfo {
            code,
            message,
            retryable: false,
            missing_capabilities: Some(missing.clone()),
            remediation: Some(remediation),
        };
        let receipt = build_job_receipt(
            ctx,
            engine,
            required.clone(),
            Vec::new(),
            "unsupported",
            None,
            Some(error.clone()),
        );
        return RenderAdmissionResult {
            admitted: false,
            status: "unsupported".to_owned(),
            required_capabilities: required,
            missing_capabilities: missing,
            engine_fingerprint: current_fp,
            error: Some(error),
            receipt: Some(receipt),
        };
    }

    RenderAdmissionResult {
        admitted: true,
        status: "ok".to_owned(),
        required_capabilities: required,
        missing_capabilities: Vec::new(),
        engine_fingerprint: current_fp,
        error: None,
        receipt: None,
    }
}

/// Parse a `meshReport` JSON value returned by `studio_render.py` into a typed
/// [`MeshReport`]. Rejects malformed reports instead of silently dropping them (B03).
pub fn parse_mesh_report_value(
    value: Option<&serde_json::Value>,
) -> Result<Option<MeshReport>, String> {
    let Some(val) = value else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(obj) = val.as_object() else {
        return Err("malformed_reply: meshReport must be an object".to_owned());
    };
    // Support structured A04 reports directly; reject partially malformed shapes.
    if obj.contains_key("requestedIds")
        || obj.contains_key("renderedIds")
        || obj.contains_key("dispositions")
    {
        let report: MeshReport = serde_json::from_value(val.clone())
            .map_err(|err| format!("malformed_reply: invalid meshReport schema: {err}"))?;
        return Ok(Some(report));
    }
    // Legacy zero-mesh empty report `{meshesRendered: 0, meshesSkipped: []}`
    let rendered = obj
        .get("meshesRendered")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let skipped = obj
        .get("meshesSkipped")
        .and_then(|v| v.as_array())
        .map(Vec::len)
        .unwrap_or(0);
    if rendered == 0 && skipped == 0 {
        return Ok(Some(MeshReport {
            requested_ids: Vec::new(),
            rendered_ids: Vec::new(),
            dispositions: Vec::new(),
            meshes_rendered: Some(0),
            meshes_skipped: Vec::new(),
        }));
    }
    Err(
        "malformed_reply: meshReport is missing structured requestedIds/renderedIds/dispositions"
            .to_owned(),
    )
}

/// Validate a [`MeshReport`] against the frozen request's `meshes` list (B03).
///
/// Enforces:
/// - Every requested `objectId` appears exactly once in `requestedIds` and
///   exactly once in `dispositions` (no duplicates, no unknown IDs).
/// - `renderedIds` equals the exact set of entries with disposition `Rendered`.
/// - Missing or malformed `meshReport` when meshes were requested fails before publication.
/// - When `require_all_rendered` is true (final export boundary), any unrendered
///   requested mesh fails with `mesh_missing_or_failed`, naming every affected object.
pub fn validate_mesh_report_for_request(
    requested: &[MeshHandoff],
    report: Option<&MeshReport>,
    require_all_rendered: bool,
) -> Result<(), (&'static str, String)> {
    let mut expected_ids = BTreeSet::new();
    let mut names_by_id: HashMap<&str, &str> = HashMap::new();
    for mesh in requested {
        if mesh.object_id.trim().is_empty() {
            return Err((
                "malformed_reply",
                "Requested mesh entry is missing objectId".to_owned(),
            ));
        }
        if !expected_ids.insert(mesh.object_id.clone()) {
            return Err((
                "malformed_reply",
                format!("Duplicate requested mesh objectId: {}", mesh.object_id),
            ));
        }
        names_by_id.insert(mesh.object_id.as_str(), mesh.name.as_str());
    }

    if expected_ids.is_empty() {
        if let Some(rep) = report {
            if !rep.requested_ids.is_empty()
                || !rep.rendered_ids.is_empty()
                || !rep.dispositions.is_empty()
            {
                return Err((
                    "malformed_reply",
                    "meshReport contained unexpected object IDs for a zero-mesh scene".to_owned(),
                ));
            }
        }
        return Ok(());
    }

    let Some(rep) = report else {
        return Err((
            "malformed_reply",
            format!(
                "Renderer omitted meshReport for {} requested mesh(es)",
                expected_ids.len()
            ),
        ));
    };

    let mut seen_req = BTreeSet::new();
    for id in &rep.requested_ids {
        if id.trim().is_empty() || !seen_req.insert(id.clone()) {
            return Err((
                "malformed_reply",
                format!("meshReport.requestedIds contains empty or duplicate ID: {id}"),
            ));
        }
    }
    if seen_req != expected_ids {
        return Err((
            "malformed_reply",
            format!(
                "meshReport.requestedIds {:?} does not match requested scene meshes {:?}",
                seen_req, expected_ids
            ),
        ));
    }

    let mut seen_disp = BTreeSet::new();
    let mut rendered_from_disp = BTreeSet::new();
    let mut unfulfilled = Vec::new();
    for entry in &rep.dispositions {
        if entry.object_id.trim().is_empty() || !seen_disp.insert(entry.object_id.clone()) {
            return Err((
                "malformed_reply",
                format!(
                    "meshReport.dispositions contains empty or duplicate ID: {}",
                    entry.object_id
                ),
            ));
        }
        if !expected_ids.contains(&entry.object_id) {
            return Err((
                "malformed_reply",
                format!(
                    "meshReport.dispositions contains unknown mesh objectId: {}",
                    entry.object_id
                ),
            ));
        }
        if entry.disposition == MeshDisposition::Rendered {
            rendered_from_disp.insert(entry.object_id.clone());
        } else {
            let label = entry
                .name
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| names_by_id.get(entry.object_id.as_str()).copied())
                .unwrap_or(&entry.object_id);
            let reason = entry
                .reason
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("no detail");
            unfulfilled.push(format!(
                "{label} ({}: {} - {reason})",
                entry.object_id,
                entry.disposition.as_str()
            ));
        }
    }
    if seen_disp != expected_ids {
        return Err((
            "malformed_reply",
            "meshReport.dispositions does not cover every requested mesh objectId exactly once"
                .to_owned(),
        ));
    }

    let mut seen_ren = BTreeSet::new();
    for id in &rep.rendered_ids {
        if id.trim().is_empty() || !seen_ren.insert(id.clone()) {
            return Err((
                "malformed_reply",
                format!("meshReport.renderedIds contains empty or duplicate ID: {id}"),
            ));
        }
    }
    if seen_ren != rendered_from_disp {
        return Err((
            "malformed_reply",
            "meshReport.renderedIds disagrees with meshReport.dispositions".to_owned(),
        ));
    }

    if require_all_rendered && !unfulfilled.is_empty() {
        return Err((
            "mesh_missing_or_failed",
            format!(
                "Export blocked: {} requested mesh(es) did not render: {}",
                unfulfilled.len(),
                unfulfilled.join("; ")
            ),
        ));
    }

    Ok(())
}

/// Scratch root directory owned by Studio render service temp containment (B04).
pub fn default_scratch_root() -> PathBuf {
    if let Some(custom) = std::env::var_os("FORGE3D_STUDIO_SCRATCH_DIR") {
        let path = PathBuf::from(custom);
        if !path.as_os_str().is_empty() {
            return path;
        }
    }
    std::env::temp_dir().join("forge3d-studio-render-scratch")
}

/// Returns true if `path` is a symlink or (on Windows) a reparse point / junction.
pub(crate) fn is_reparse_or_symlink(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[derive(Debug, Default, Clone)]
pub struct ScratchReclaimReport {
    pub reclaimed: Vec<PathBuf>,
    pub skipped_active: Vec<PathBuf>,
    pub skipped_redirected: Vec<PathBuf>,
    pub skipped_unowned: Vec<PathBuf>,
    pub warnings: Vec<String>,
}

/// Remove a directory tree safely without traversing symlinks or Windows junctions.
fn remove_owned_tree_safely(dir: &Path, owner: Option<(&Path, &str)>) -> Result<(), String> {
    if is_reparse_or_symlink(dir) {
        return Err(format!("refusing redirected path {}", dir.display()));
    }
    let entries =
        std::fs::read_dir(dir).map_err(|err| format!("cannot read {}: {err}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("cannot iterate {}: {err}", dir.display()))?;
        let path = entry.path();
        if is_reparse_or_symlink(&path) {
            return Err(format!("refusing redirected child {}", path.display()));
        }
        if owner.is_some_and(|(marker, _)| path == marker) {
            continue;
        }
        let ft = entry
            .file_type()
            .map_err(|err| format!("cannot inspect {}: {err}", path.display()))?;
        if ft.is_dir() {
            remove_owned_tree_safely(&path, None)?;
        } else {
            std::fs::remove_file(&path)
                .map_err(|err| format!("cannot remove {}: {err}", path.display()))?;
        }
    }
    // Keep ownership recoverable if Windows blocks removal of a request file.
    if let Some((marker, _)) = owner {
        std::fs::remove_file(marker)
            .map_err(|err| format!("cannot remove {}: {err}", marker.display()))?;
    }
    if let Err(err) = std::fs::remove_dir(dir) {
        if let Some((marker, contents)) = owner {
            if dir.is_dir() && !is_reparse_or_symlink(dir) {
                match std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(marker)
                {
                    Ok(mut file) => file.write_all(contents.as_bytes()).map_err(|restore| {
                        format!(
                            "cannot remove dir {}: {err}; cannot restore ownership: {restore}",
                            dir.display()
                        )
                    })?,
                    Err(existing) if existing.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(restore) => {
                        return Err(format!(
                            "cannot remove dir {}: {err}; cannot restore ownership: {restore}",
                            dir.display()
                        ))
                    }
                }
            }
        }
        return Err(format!("cannot remove dir {}: {err}", dir.display()));
    }
    Ok(())
}

/// Reclaim only proven abandoned owned scratch directories (B04 DoD #3).
///
/// Checks ownership marker, rejects symlinks/junctions, checks active leases
/// and live PIDs, preserves unrelated files, and logs any cleanup failure.
pub fn reclaim_abandoned_scratch_dirs(scratch_root: &Path) -> ScratchReclaimReport {
    let mut report = ScratchReclaimReport::default();
    if !scratch_root.exists() {
        return report;
    }
    if is_reparse_or_symlink(scratch_root) {
        report.skipped_redirected.push(scratch_root.to_path_buf());
        report.warnings.push(format!(
            "refused redirected scratch root: {}",
            scratch_root.display()
        ));
        return report;
    }
    let Ok(entries) = std::fs::read_dir(scratch_root) else {
        return report;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if is_reparse_or_symlink(&path) {
            report.skipped_redirected.push(path.clone());
            report.warnings.push(format!(
                "refused redirected scratch child: {}",
                path.display()
            ));
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            report.skipped_unowned.push(path);
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("session-") {
            report.skipped_unowned.push(path);
            continue;
        }
        let owner_marker = path.join(".forge3d-studio-scratch-owner.json");
        if !owner_marker.is_file() || is_reparse_or_symlink(&owner_marker) {
            report.skipped_unowned.push(path);
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&owner_marker) else {
            report.warnings.push(format!(
                "could not read scratch owner marker in {}",
                path.display()
            ));
            continue;
        };
        let Ok(meta) = serde_json::from_str::<serde_json::Value>(&raw) else {
            report.skipped_unowned.push(path);
            continue;
        };
        if meta.get("owner").and_then(|v| v.as_str()) != Some("forge3d-studio-render") {
            report.skipped_unowned.push(path);
            continue;
        }
        let Some(pid) = meta.get("pid").and_then(|v| v.as_u64()).map(|v| v as u32) else {
            report.skipped_unowned.push(path);
            continue;
        };
        if pid == std::process::id() || is_pid_alive(pid) {
            report.skipped_active.push(path);
            continue;
        }
        match remove_owned_tree_safely(&path, Some((&owner_marker, &raw))) {
            Ok(()) => report.reclaimed.push(path),
            Err(err) => report.warnings.push(err),
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_python(root: &std::path::Path) -> std::path::PathBuf {
        std::env::var_os("FORGE3D_STUDIO_PYTHON")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| {
                root.join(if cfg!(windows) {
                    ".venv/Scripts/python.exe"
                } else {
                    ".venv/bin/python"
                })
            })
    }

    fn engine(python: &std::path::Path) -> crate::forge3d::EngineStatus {
        crate::forge3d::engine_status_from_probe(
            python.to_str().expect("utf-8 python path"),
            std::env::var("PYTHONPATH").ok(),
            &serde_json::json!({"ok": true, "detail": "test engine"}),
        )
    }

    #[test]
    fn non_default_settings_reach_the_serialized_payload() {
        let settings = studio_core::RenderSettings {
            environment_background_intensity: 0.42,
            clouds: studio_core::project::CloudSettings {
                enabled: true,
                shadow_strength: 0.77,
                ..Default::default()
            },
            ..Default::default()
        };
        let payload = request().with_settings(&settings).to_payload("final", None);
        assert!((payload["environmentBackgroundIntensity"].as_f64().unwrap() - 0.42).abs() < 1e-6);
        assert!(
            (payload["quality"]["clouds"]["shadowStrength"]
                .as_f64()
                .unwrap()
                - 0.77)
                .abs()
                < 1e-6
        );
    }

    fn request() -> RenderRequest {
        RenderRequest {
            width: 960,
            height: 600,
            dem: "/data/dem.tif".to_owned(),
            roll_deg: 0.0,
            measure_relief: false,
            phi_deg: 310.0,
            theta_deg: 68.0,
            radius: Some(6100.0),
            target: [0.0, 0.0, 39.5],
            fov_deg: 45.0,
            sun_azimuth_deg: 60.0,
            sun_elevation_deg: 50.0,
            sun_intensity: 3.0,
            sun_color: [1.0, 0.97, 0.92],
            z_scale: 1.0,
            cartography: Vec::new(),
            meshes: Vec::new(),
            exposure: 1.35,
            shadows: true,
            sky: true,
            ibl_intensity: 1.0,
            environment: None,
            environment_background_intensity: 1.0,
            aov_albedo: false,
            aov_normal: false,
            aov_depth: false,
            still_denoise: false,
            shadow_technique: "PCF".to_owned(),
            shadow_resolution: 4096,
            sun_visibility: false,
            sun_visibility_distance: 2000.0,
            sun_visibility_steps: 32,
            sky_model: "hosek".to_owned(),
            sky_turbidity: 2.0,
            sky_ground_albedo: 0.3,
            sky_exposure: 0.08,
            water_enabled: false,
            water_level: 0.0,
            water_slope_threshold: 0.18,
            water_roughness: 0.35,
            clouds_enabled: false,
            clouds_shadows_enabled: true,
            clouds_coverage: 0.5,
            clouds_density: 0.5,
            clouds_shadow_strength: 0.35,
            clouds_quality: "medium".to_owned(),
            fog_enabled: false,
            fog_density: 0.5,
            fog_reach: 0.5,
            fog_inscatter: [1.0, 1.0, 1.0],
            bloom_enabled: false,
            bloom_threshold: 0.8,
            bloom_softness: 0.2,
            bloom_intensity: 0.3,
            vignette: 0.0,
        }
    }

    #[test]
    fn payload_carries_the_project_hdri() {
        let mut frame = request();
        frame.environment = Some("/hdri/studio_sunrise.hdr".to_owned());
        let payload = frame.to_payload("final", Some("/out/frame.png"));
        assert_eq!(payload["environment"], "/hdri/studio_sunrise.hdr");
        assert_eq!(payload["iblIntensity"], 1.0);
        assert_eq!(payload["environmentBackgroundIntensity"], 1.0);
        assert_eq!(payload["output"], "/out/frame.png");

        // The built-in sky is requested by *not* sending a path.
        let preview = request().to_payload("preview", None);
        assert!(preview["environment"].is_null());
        assert!(preview["quality"].get("ambientOcclusion").is_none());
        assert_eq!(preview["quality"]["aov"]["albedo"], false);
        assert_eq!(preview["quality"]["denoise"], false);
    }

    #[test]
    fn payload_emits_aov_and_denoise_only_for_finals() {
        let settings = studio_core::RenderSettings {
            still_aov: studio_core::StillAov {
                albedo: true,
                normal: false,
                depth: true,
            },
            still_denoise: true,
            ..studio_core::RenderSettings::default()
        };
        let enabled = request().with_settings(&settings);
        let final_payload = enabled.to_payload("final", Some("/out/still.png"));
        assert_eq!(final_payload["quality"]["aov"]["albedo"], true);
        assert_eq!(final_payload["quality"]["aov"]["normal"], false);
        assert_eq!(final_payload["quality"]["aov"]["depth"], true);
        assert_eq!(final_payload["quality"]["denoise"], true);

        // A preview drops both — the interactive frame pays neither.
        let preview = enabled.to_payload("preview", None);
        assert_eq!(preview["quality"]["aov"]["albedo"], false);
        assert_eq!(preview["quality"]["aov"]["depth"], false);
        assert_eq!(preview["quality"]["denoise"], false);
    }

    #[test]
    fn payload_carries_the_shadow_filter_and_map_size() {
        let settings = studio_core::RenderSettings {
            shadow_technique: studio_core::ShadowTechnique::Pcss,
            shadow_resolution: 2048,
            ..studio_core::RenderSettings::default()
        };
        let payload = request()
            .with_settings(&settings)
            .to_payload("preview", None);
        assert_eq!(payload["quality"]["shadowTechnique"], "PCSS");
        assert_eq!(payload["quality"]["shadowResolution"], 2048);
    }

    #[test]
    fn payload_carries_the_water_settings() {
        let settings = studio_core::RenderSettings {
            water: studio_core::WaterSettings {
                enabled: true,
                level: 1650.0,
                slope_threshold: 0.05,
                roughness: 0.2,
            },
            ..studio_core::RenderSettings::default()
        };
        let payload = request()
            .with_settings(&settings)
            .to_payload("preview", None);
        assert_eq!(payload["quality"]["water"]["enabled"], true);
        // The payload carries f32 values widened to f64, so the expected side
        // is the f32 widened the same way.
        assert_eq!(payload["quality"]["water"]["level"], f64::from(1650.0_f32));
        assert_eq!(
            payload["quality"]["water"]["slopeThreshold"],
            f64::from(0.05_f32)
        );
        assert_eq!(payload["quality"]["water"]["roughness"], f64::from(0.2_f32));
    }

    #[test]
    fn previews_and_finals_both_go_through_the_recipe() {
        // The still path is the engine's MapScene recipe in both modes; the
        // recipe converges its temporal history instead of supersampling, so
        // there is no scale key on the payload at all — the engine never
        // refuses to supersample because supersampling is gone.
        assert!(request().to_payload("preview", None)["quality"]
            .get("renderScale")
            .is_none());
        assert!(request().to_payload("final", None)["quality"]
            .get("renderScale")
            .is_none());
    }

    #[test]
    fn payload_carries_the_cartography_stack() {
        use studio_core::workspace::{CartographyLayerHandoff, CartographyLayerHandoffKind};

        let mut payload = request();
        payload.cartography = vec![
            CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Terrain relief".to_owned(),
                visible: true,
                kind: CartographyLayerHandoffKind::Relief,
            },
            CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Rail network".to_owned(),
                visible: true,
                kind: CartographyLayerHandoffKind::Vector {
                    path: "/data/luxembourg_rail.gpkg".to_owned(),
                    colour: [0.9, 0.29, 0.1, 1.0],
                    width_px: 3.0,
                    legend_field: None,
                },
            },
            CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Labels".to_owned(),
                visible: false,
                kind: CartographyLayerHandoffKind::Labels {
                    source: studio_core::ids::new_id(),
                    path: "/data/luxembourg_rail.gpkg".to_owned(),
                    field: "name.en".to_owned(),
                    colour: [0.08, 0.08, 0.1, 1.0],
                    size_px: 14.0,
                },
            },
            CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Imagery".to_owned(),
                visible: true,
                kind: CartographyLayerHandoffKind::Imagery {
                    path: "/data/land_cover.tif".to_owned(),
                    opacity: 0.82,
                    preserve_colors: true,
                    despeckle: true,
                },
            },
        ];
        let value = payload.to_payload("preview", None);
        let layers = value["cartography"].as_array().expect("the stack");
        assert_eq!(layers.len(), 4);
        assert_eq!(layers[0]["type"], "relief");
        assert_eq!(layers[1]["type"], "vector");
        assert_eq!(layers[1]["path"], "/data/luxembourg_rail.gpkg");
        assert_eq!(layers[1]["widthPx"], 3.0);
        assert!((layers[1]["colour"][0].as_f64().unwrap() - 0.9).abs() < 1e-6);
        // The label layer travels with its attribute, its colour and its size:
        // the service needs all three to draw the engine's labels.
        assert_eq!(layers[2]["type"], "labels");
        assert_eq!(layers[2]["field"], "name.en");
        assert_eq!(layers[2]["sizePx"], 14.0);
        assert_eq!(layers[2]["visible"], false);
        // The imagery layer's own settings travel with it.
        assert_eq!(layers[3]["type"], "imagery");
        assert_eq!(layers[3]["despeckle"], true);
        assert_eq!(layers[3]["preserveColors"], true);
        // No stack, no layers: the service must see an empty list.
        assert_eq!(
            request().to_payload("preview", None)["cartography"]
                .as_array()
                .expect("an empty stack")
                .len(),
            0
        );
    }

    /// A project's buildings layer travels project -> handoff -> payload in
    /// one pass, so a break in `cartography_handoff` fails here and not only
    /// in the core suite. (The mesh suite's lesson: a test that supplies its
    /// own payload can stay green while the real hand-off returns nothing.)
    #[test]
    fn a_projects_buildings_layer_reaches_the_payload() {
        use studio_core::cartography::{CartographyLayer, CartographyLayerKind};
        use studio_core::project::{Asset, AssetKind, Project, TerrainSeed};

        let asset = Asset {
            id: studio_core::ids::new_id(),
            name: "campus.geojson".to_owned(),
            path: "/data/campus.geojson".to_owned(),
            kind: AssetKind::Vector,
            byte_size: 2_048,
        };
        let seed = TerrainSeed {
            title: Some("Fuji".to_owned()),
            name: "fuji.tif".to_owned(),
            path: "/data/dem.tif".to_owned(),
            byte_size: 1,
            dimensions: Some([1024, 1024]),
            elevation_range: Some([0.0, 3_000.0]),
            world_origin_xz: Some([0.0, 0.0]),
            world_span_xz: Some([22_000.0, 22_000.0]),
            span_metres_per_unit: None,
            overlay: None,
        };
        let mut project = Project::starter("Fuji", Some(seed));
        project.assets.push(asset.clone());
        project
            .cartography
            .push(CartographyLayer::new(CartographyLayerKind::Buildings {
                asset: asset.id,
            }));

        let mut payload = request();
        payload.cartography = studio_core::workspace::cartography_handoff(&project);
        let value = payload.to_payload("final", None);
        let buildings = value["cartography"]
            .as_array()
            .expect("the cartography is a list")
            .iter()
            .find(|layer| layer["type"] == "buildings")
            .expect("the project's buildings layer reached the payload");
        assert_eq!(buildings["path"], "/data/campus.geojson");
        assert_eq!(buildings["visible"], true);
        // Buildings need no depth AOV of their own; they are the engine's
        // own geometry, not a cut-out.
        assert_eq!(value["quality"]["aov"]["depth"], false);
    }

    #[test]
    fn payload_carries_the_sun_visibility() {
        let settings = studio_core::RenderSettings {
            sun_visibility: true,
            sun_visibility_distance: 5000.0,
            sun_visibility_steps: 48,
            ..studio_core::RenderSettings::default()
        };
        let payload = request()
            .with_settings(&settings)
            .to_payload("preview", None);
        // Cheap enough for previews, unlike SSAO: not final-gated.
        assert_eq!(payload["quality"]["sunVisibility"]["enabled"], true);
        assert_eq!(payload["quality"]["sunVisibility"]["distance"], 5000.0);
        assert_eq!(payload["quality"]["sunVisibility"]["steps"], 48);
    }

    /// A plate is a layer now: the stack carries it, and the cut-out still
    /// borrows the renderer's depth pass.
    #[test]
    fn a_plate_layer_borrows_the_depth_pass() {
        use studio_core::workspace::{CartographyLayerHandoff, CartographyLayerHandoffKind};

        let mut payload = request();
        payload.cartography = vec![CartographyLayerHandoff {
            id: studio_core::ids::new_id(),
            name: "Map plate".to_owned(),
            visible: true,
            kind: CartographyLayerHandoffKind::Plate {
                title: "Land cover".to_owned(),
                caption: "Swiss Alps".to_owned(),
                north_arrow: true,
                scale_bar: true,
                legend: true,
            },
        }];
        let final_ = payload.to_payload("final", None);
        assert_eq!(final_["cartography"][0]["type"], "plate");
        assert_eq!(final_["cartography"][0]["title"], "Land cover");
        // The cut-out is the renderer's depth buffer: asking for a plate asks
        // for that AOV even when the project's own AOV boxes are off.
        assert_eq!(final_["quality"]["aov"]["depth"], true);

        let preview = payload.to_payload("preview", None);
        assert_eq!(preview["quality"]["aov"]["depth"], true);
        let required = payload.required_capabilities("preview", "preview");
        for cap in ["aov.depth", "frame.in_memory_aov"] {
            assert!(required.iter().any(|value| value == cap));
            assert_eq!(
                error_code_for_missing_capabilities(&payload, "preview", &[cap.to_owned()]),
                "plate_depth_unavailable"
            );
        }

        // A hidden plate is not drawn, so it does not borrow the depth pass.
        payload.cartography[0].visible = false;
        let preview = payload.to_payload("preview", None);
        assert_eq!(preview["quality"]["aov"]["depth"], false);
        assert!(!payload
            .required_capabilities("preview", "preview")
            .iter()
            .any(|value| value == "aov.depth"));
    }

    #[test]
    fn the_ramp_layer_carries_its_colormap_and_legend() {
        use studio_core::workspace::{CartographyLayerHandoff, CartographyLayerHandoffKind};

        let mut payload = request();
        payload.cartography = vec![CartographyLayerHandoff {
            id: studio_core::ids::new_id(),
            name: "Elevation ramp".to_owned(),
            visible: true,
            kind: CartographyLayerHandoffKind::ElevationRamp {
                colormap: "viridis".to_owned(),
                strength: 0.8,
                legend: true,
            },
        }];
        let value = payload.to_payload("preview", None);
        assert_eq!(value["cartography"][0]["type"], "elevationRamp");
        assert_eq!(value["cartography"][0]["colormap"], "viridis");
        assert!((value["cartography"][0]["strength"].as_f64().unwrap() - 0.8).abs() < 1e-6);
        assert_eq!(value["cartography"][0]["legend"], true);
    }

    #[test]
    fn payload_carries_the_fog_settings() {
        let settings = studio_core::RenderSettings {
            fog: studio_core::FogSettings {
                enabled: true,
                density: 1.25,
                reach: 0.6,
                inscatter: [1.0, 0.9, 0.8],
            },
            ..studio_core::RenderSettings::default()
        };
        let payload = request().with_settings(&settings).to_payload("final", None);
        assert_eq!(payload["quality"]["fog"]["enabled"], true);
        assert_eq!(payload["quality"]["fog"]["density"], f64::from(1.25_f32));
        assert_eq!(payload["quality"]["fog"]["reach"], f64::from(0.6_f32));
        // The tint reaches the engine: it is what makes the haze read as air
        // rather than as a white veil.
        assert_eq!(payload["quality"]["fog"]["inscatter"][0], 1.0);
        assert_eq!(
            payload["quality"]["fog"]["inscatter"][2],
            f64::from(0.8_f32)
        );
    }

    #[test]
    fn payload_carries_the_bloom_and_vignette_settings() {
        let settings = studio_core::RenderSettings {
            bloom: studio_core::BloomSettings {
                enabled: true,
                threshold: 0.6,
                softness: 0.1,
                intensity: 0.5,
            },
            vignette: 0.4,
            ..studio_core::RenderSettings::default()
        };
        let payload = request().with_settings(&settings).to_payload("final", None);
        assert_eq!(payload["quality"]["bloom"]["enabled"], true);
        assert_eq!(payload["quality"]["bloom"]["threshold"], f64::from(0.6_f32));
        assert_eq!(payload["quality"]["bloom"]["softness"], f64::from(0.1_f32));
        assert_eq!(payload["quality"]["bloom"]["intensity"], f64::from(0.5_f32));
        assert_eq!(payload["quality"]["vignette"], f64::from(0.4_f32));
    }

    /// The fixture `studio/tests/fixtures/lighting-rig.json` is read by
    /// this test and by `src/viewport/lighting.test.ts`. This half asserts the
    /// payload the renderer receives; the node half asserts the numbers the
    /// preview hands to three.js. A drift in either fails, instead of showing
    /// up as "the render looks different from the preview".
    /// End-to-end through the real service: spawn the engine Python, render one
    /// frame over stdio, and stop. Ignored by default because it needs the
    /// configured Studio interpreter or checkout venv and a GPU; run with
    /// `cargo test -p forge3d-studio-shell the_session_renders -- --ignored`.
    #[test]
    #[ignore = "spawns the engine Python session and the GPU"]
    fn the_session_renders_a_frame_and_stops_cleanly() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let python = test_python(&root);
        let dem = root.join("assets/tif/Bryce_Canyon_1024.tif");
        if !python.exists() || !dem.exists() {
            panic!("GPU test requires a Python interpreter and DEM fixture");
        }

        let state = RenderState::new();
        let mut payload = json!({
            "width": 96,
            "height": 64,
            "camera": {"phiDeg": 310.0, "thetaDeg": 40.0, "radius": 6000.0, "target": [0, 0, 0], "fovDeg": 45.0},
            "sun": {"azimuthDeg": 135.0, "elevationDeg": 40.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
            "quality": {"aov": {}, "sky": true, "skyModel": "hosek", "skyTurbidity": 2.0, "skyGroundAlbedo": 0.3, "skyExposure": 0.08},
            "exposure": 1.35,
            "iblIntensity": 1.0,
            "environmentBackgroundIntensity": 1.0
        });
        let frame = state
            .render(
                &engine(&python),
                dem.to_str().expect("utf-8 dem path"),
                &mut payload,
                FRAME_TIMEOUT,
            )
            .expect("one frame from the service");
        // The service clamps each side to at least 64 px.
        assert_eq!((frame.width, frame.height), (96, 64));
        assert!(frame.png.len() > 1000, "a PNG came back");
        assert!(state.status().running);

        state.stop();
        assert!(!state.status().running);
    }

    /// End-to-end proof that the settings added in 5.6 and 5.8 reach pixels
    /// through the real payload — not just that the service's own tests pass.
    /// Ignored by default like the frame test above:
    /// `cargo test -p forge3d-studio-shell the_new_settings -- --ignored`.
    #[test]
    #[ignore = "spawns the engine Python session and the GPU"]
    fn the_new_settings_reach_the_pixels() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let python = test_python(&root);
        let dem = root.join("assets/tif/Bryce_Canyon_1024.tif");
        if !python.exists() || !dem.exists() {
            panic!("GPU test requires a Python interpreter and DEM fixture");
        }

        let state = RenderState::new();
        let frame = |quality: serde_json::Value, cartography: serde_json::Value| {
            let mut payload = json!({
                "width": 160,
                "height": 120,
                "camera": {"phiDeg": 310.0, "thetaDeg": 60.0, "radius": 6000.0, "target": [0, 0, 0], "fovDeg": 45.0},
                "sun": {"azimuthDeg": 135.0, "elevationDeg": 12.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
                "quality": quality,
                "cartography": cartography,
                "exposure": 1.35,
                "iblIntensity": 1.0,
                "environmentBackgroundIntensity": 1.0
            });
            state
                .render(
                    &engine(&python),
                    dem.to_str().expect("utf-8 dem path"),
                    &mut payload,
                    FRAME_TIMEOUT,
                )
                .expect("one frame from the service")
        };

        let plain = frame(json!({"sky": false}), json!([]));
        // The quality surface is temporally filtered (the engine's TAA), so
        // its frames are the converged one, not byte-stable. The plain path —
        // the one the AOV finals use — is byte-stable, and that is where the
        // determinism claim is checked.
        assert!(
            plain.temporal,
            "the quality surface reports itself as temporally filtered"
        );
        let stable = frame(json!({"sky": false, "aov": {"depth": true}}), json!([]));
        let stable_again = frame(json!({"sky": false, "aov": {"depth": true}}), json!([]));
        assert_eq!(
            stable.png, stable_again.png,
            "the plain path is byte-stable: the same request twice is the same bytes"
        );

        // The elevation ramp is a layer now: the stack carries it.
        let ramp = frame(
            json!({"sky": false}),
            json!([{
                "id": "ramp",
                "name": "Elevation ramp",
                "visible": true,
                "type": "elevationRamp",
                "colormap": "viridis",
                "strength": 1.0,
                "legend": false
            }]),
        );
        assert_ne!(
            plain.png, ramp.png,
            "the elevation ramp must reach the pixels"
        );

        let sun = frame(
            json!({
                "sky": false,
                "sunVisibility": {"enabled": true, "distance": 4000.0, "steps": 32}
            }),
            json!([]),
        );
        assert_ne!(plain.png, sun.png, "sun visibility must reach the pixels");

        state.stop();
    }

    /// End-to-end proof that a vector layer reaches pixels through the real
    /// payload: the same Luxembourg frame, with and without the rail file.
    #[test]
    #[ignore = "spawns the engine Python session and the GPU"]
    fn the_vector_layer_reaches_the_pixels() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let python = test_python(&root);
        let dem = root.join("assets/tif/luxembourg_dem.tif");
        let rail = root.join("assets/gpkg/luxembourg_rail.gpkg");
        if !python.exists() || !dem.exists() || !rail.exists() {
            panic!("GPU test requires a Python interpreter, DEM and rail fixture");
        }

        let state = RenderState::new();
        let frame = |vector: serde_json::Value| {
            let mut payload = json!({
                "width": 320,
                "height": 240,
                "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 60000.0, "target": [0, 0, 0], "fovDeg": 40.0},
                "sun": {"azimuthDeg": 315.0, "elevationDeg": 25.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
                "quality": {"sky": false},
                "exposure": 1.35,
                "iblIntensity": 1.0,
                "environmentBackgroundIntensity": 1.0,
                "cartography": vector
            });
            state
                .render(
                    &engine(&python),
                    dem.to_str().expect("utf-8 dem path"),
                    &mut payload,
                    FRAME_TIMEOUT,
                )
                .expect("one frame from the service")
        };

        let plain = frame(json!([]));
        let with_rails = frame(json!([{
            "id": "rails",
            "name": "Rail network",
            "visible": true,
            "type": "vector",
            "path": rail.to_str().expect("utf-8 rail path"),
            "colour": [0.9, 0.29, 0.1, 1.0],
            "widthPx": 3.0
        }]));
        assert_ne!(
            plain.png, with_rails.png,
            "the vector layer must reach the pixels"
        );

        state.stop();
    }

    /// End-to-end proof that the vector labels reach pixels through the real
    /// payload: the same Mount Fuji frame, with and without the places layer.
    #[test]
    #[ignore = "spawns the engine Python session and the GPU"]
    fn the_vector_labels_reach_the_pixels() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let python = test_python(&root);
        let dem = root.join("assets/tif/Mount_Fuji_30m.tif");
        let places = root.join("assets/gpkg/Mount_Fuji_places.gpkg");
        if !python.exists() || !dem.exists() || !places.exists() {
            panic!("GPU test requires a Python interpreter, DEM and places fixture");
        }

        let state = RenderState::new();
        let frame = |vector: serde_json::Value| {
            let mut payload = json!({
                "width": 320,
                "height": 240,
                "camera": {"phiDeg": 90.0, "thetaDeg": 45.0, "radius": 30000.0, "target": [0, 0, 0], "fovDeg": 40.0},
                "sun": {"azimuthDeg": 315.0, "elevationDeg": 35.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
                "quality": {"sky": false},
                "exposure": 1.35,
                "iblIntensity": 1.0,
                "environmentBackgroundIntensity": 1.0,
                "cartography": vector
            });
            state
                .render(
                    &engine(&python),
                    dem.to_str().expect("utf-8 dem path"),
                    &mut payload,
                    FRAME_TIMEOUT,
                )
                .expect("one frame from the service")
        };

        let plain = frame(json!([{
            "id": "places",
            "name": "Places",
            "visible": true,
            "type": "vector",
            "path": places.to_str().expect("utf-8 places path"),
            "colour": [0.9, 0.29, 0.1, 1.0],
            "widthPx": 2.0
        }]));
        let labelled = frame(json!([
            {
                "id": "places",
                "name": "Places",
                "visible": true,
                "type": "vector",
                "path": places.to_str().expect("utf-8 places path"),
                "colour": [0.9, 0.29, 0.1, 1.0],
                "widthPx": 2.0
            },
            {
                "id": "labels",
                "name": "Labels",
                "visible": true,
                "type": "labels",
                "source": "places",
                "path": places.to_str().expect("utf-8 places path"),
                "field": "name.en",
                "colour": [0.08, 0.08, 0.1, 1.0],
                "sizePx": 14.0
            }
        ]));
        assert_ne!(
            plain.png, labelled.png,
            "the vector labels must reach the pixels"
        );

        state.stop();
    }

    /// End-to-end proof that the clouds reach the frame through the real
    /// payload: the same Mount Fuji frame, with and without them.
    #[test]
    #[ignore = "spawns the engine Python session and the GPU"]
    fn the_clouds_reach_the_pixels() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let python = test_python(&root);
        let dem = root.join("assets/tif/Mount_Fuji_30m.tif");
        if !python.exists() || !dem.exists() {
            panic!("GPU test requires a Python interpreter and DEM fixture");
        }

        let state = RenderState::new();
        let frame = |clouds: serde_json::Value| {
            let mut payload = json!({
                "width": 320,
                "height": 240,
                "camera": {"phiDeg": 75.0, "thetaDeg": 45.0, "radius": 14000.0, "target": [0, 0, 0], "fovDeg": 40.0},
                "sun": {"azimuthDeg": 315.0, "elevationDeg": 28.0, "intensity": 3.0, "color": [1.0, 0.97, 0.92]},
                "quality": {"sky": false, "clouds": clouds},
                "exposure": 1.35,
                "iblIntensity": 1.0,
                "environmentBackgroundIntensity": 1.0
            });
            state
                .render(
                    &engine(&python),
                    dem.to_str().expect("utf-8 dem path"),
                    &mut payload,
                    FRAME_TIMEOUT,
                )
                .expect("one frame from the service")
        };

        let plain = frame(json!({"enabled": false}));
        let cloudy = frame(json!({
            "enabled": true,
            "shadowsEnabled": true,
            "coverage": 0.9,
            "density": 0.9,
            "shadowStrength": 1.0,
            "quality": "high"
        }));
        assert_ne!(
            plain.png, cloudy.png,
            "the cloud shadows must reach the pixels"
        );
        assert_eq!(plain.render_path, "mapscene");
        assert_eq!(cloudy.render_path, "mapscene");

        state.stop();
    }

    #[test]
    fn reply_wait_returns_the_reply_without_a_poll_interval() {
        let state = RenderState::new();
        state
            .shared
            .replies
            .lock()
            .expect("replies lock")
            .insert(7, json!({"ok": true, "width": 4}));
        match wait_for_reply(
            &state.shared,
            &state.generation,
            0,
            7,
            Duration::from_secs(1),
        ) {
            WaitOutcome::Reply(reply) => assert_eq!(reply["width"], 4),
            other => panic!("expected a reply, got {other:?}"),
        }
    }

    #[test]
    fn hibernation_respects_queue_epoch_and_request_leases() {
        let render = RenderState::new();
        let first = render.configure(true, false).unwrap();
        assert!(!render.hibernate(first, false).unwrap());
        let busy = render.configure(true, true).unwrap();
        assert!(!render.hibernate(busy, true).unwrap());
        let idle = render.configure(true, false).unwrap();
        assert!(!render.hibernate(first, true).unwrap());
        render.activity.lock().unwrap().requests = 1;
        assert!(!render.hibernate(idle, true).unwrap());
        drop(RequestLease(&render.activity));
        assert!(render.hibernate(idle, true).unwrap());
    }

    #[test]
    fn scoped_still_cancel_wakes_only_its_request_and_retires_its_key() {
        let render = RenderState::new();
        let epoch = render.cancel_epoch();
        let active = render.begin_still(1, "job-a").unwrap();
        let same_id = render.begin_still(2, "job-a").unwrap();
        let other = render.begin_still(1, "job-b").unwrap();
        assert!(render.begin_still(1, "job-a").is_err());
        assert!(!render.cancel_still(2, "job-b"));
        let started = Instant::now();
        std::thread::scope(|s| {
            let waiter = s.spawn(|| {
                wait_for_job_reply(
                    &render.shared,
                    &render.generation,
                    render.current_generation(),
                    7,
                    Duration::from_secs(10),
                    Some(&active.cancelled),
                )
            });
            std::thread::sleep(Duration::from_millis(25));
            assert!(render.cancel_still(1, "job-a"));
            assert!(matches!(waiter.join().unwrap(), WaitOutcome::Stopped));
        });
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(render.cancel_epoch(), epoch);
        assert!(!other.cancelled.load(Ordering::SeqCst));
        assert!(!same_id.cancelled.load(Ordering::SeqCst));
        drop(active);
        assert!(!render.cancel_still(1, "job-a"));
        assert!(!render
            .begin_still(1, "job-a")
            .unwrap()
            .cancelled
            .load(Ordering::SeqCst));
    }

    #[test]
    fn stopping_wakes_a_waiting_render_instead_of_waiting_for_the_timeout() {
        let state = Arc::new(RenderState::new());
        let started = Instant::now();
        let waiter = {
            let state = Arc::clone(&state);
            std::thread::spawn(move || {
                wait_for_reply(
                    &state.shared,
                    &state.generation,
                    0,
                    1,
                    Duration::from_secs(60),
                )
            })
        };
        std::thread::sleep(Duration::from_millis(80));
        state.stop();
        let outcome = waiter.join().expect("waiter finished");
        assert!(matches!(outcome, WaitOutcome::Stopped), "got {outcome:?}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "stop must wake the waiter, not wait out the frame timeout"
        );
    }

    #[test]
    fn the_reply_wait_honours_its_timeout() {
        let state = RenderState::new();
        let started = Instant::now();
        let outcome = wait_for_reply(
            &state.shared,
            &state.generation,
            0,
            2,
            Duration::from_millis(60),
        );
        assert!(matches!(outcome, WaitOutcome::TimedOut), "got {outcome:?}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn payload_matches_the_shared_lighting_rig_fixture() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/lighting-rig.json"))
                .expect("the lighting-rig fixture parses");
        let project = rig_project(&fixture);
        let handoff = studio_core::workspace::handoff(&project, 1, studio_core::Workspace::Forge3d);
        let payload = RenderRequest::from_handoff(&handoff, 640, 400, None)
            .expect("the fixture scene has terrain")
            .with_settings(&project.render)
            .to_payload("final", None);

        let expected = &fixture["expected"];
        near_json(
            "sun.azimuthDeg",
            &payload["sun"]["azimuthDeg"],
            &expected["sun"]["azimuthDeg"],
        );
        near_json(
            "sun.elevationDeg",
            &payload["sun"]["elevationDeg"],
            &expected["sun"]["elevationDeg"],
        );
        near_json(
            "sun.intensity",
            &payload["sun"]["intensity"],
            &expected["sun"]["intensity"],
        );
        for (index, channel) in ["r", "g", "b"].iter().enumerate() {
            near_json(
                &format!("sun.color.{channel}"),
                &payload["sun"]["color"][index],
                &expected["sun"]["color"][index],
            );
        }
        near_json("exposure", &payload["exposure"], &expected["exposure"]);
        assert_eq!(
            payload["environment"], expected["environment"],
            "environment must be the project's HDRI path or null"
        );
        assert_eq!(
            payload["quality"]["shadows"],
            expected["shadows"]["enabled"]
        );
        assert_eq!(
            payload["quality"]["shadowTechnique"]
                .as_str()
                .unwrap_or_default()
                .to_lowercase(),
            expected["shadows"]["technique"]
                .as_str()
                .unwrap_or_default(),
            "payload carries the engine name; the fixture stores the model token"
        );
        assert_eq!(
            payload["quality"]["shadowResolution"],
            expected["shadows"]["resolution"]
        );

        // Render-only: the analytic sky draws the backdrop and is not part of
        // the preview rig (the environment map lights the scene).
        let sky = &expected["renderOnly"]["sky"];
        assert_eq!(payload["quality"]["sky"], sky["enabled"]);
        assert_eq!(payload["quality"]["skyModel"], sky["model"]);
        near_json(
            "quality.skyTurbidity",
            &payload["quality"]["skyTurbidity"],
            &sky["turbidity"],
        );
        near_json(
            "quality.skyGroundAlbedo",
            &payload["quality"]["skyGroundAlbedo"],
            &sky["groundAlbedo"],
        );
        near_json(
            "quality.skyExposure",
            &payload["quality"]["skyExposure"],
            &sky["exposure"],
        );
    }

    fn near_json(label: &str, actual: &serde_json::Value, expected: &serde_json::Value) {
        let actual = actual
            .as_f64()
            .unwrap_or_else(|| panic!("{label} is not a number"));
        let expected = expected
            .as_f64()
            .unwrap_or_else(|| panic!("{label} fixture is not a number"));
        assert!(
            (actual - expected).abs() <= 1e-4,
            "{label}: payload {actual} != fixture {expected}"
        );
    }

    /// A starter scene with the fixture's sun and render settings.
    fn rig_project(fixture: &serde_json::Value) -> studio_core::Project {
        let seed = studio_core::TerrainSeed {
            title: None,
            name: "dem.tif".to_owned(),
            path: "/data/dem.tif".to_owned(),
            byte_size: 1,
            dimensions: Some([64, 64]),
            elevation_range: Some([0.0, 100.0]),
            world_origin_xz: Some([0.0, 0.0]),
            world_span_xz: Some([640.0, 640.0]),
            span_metres_per_unit: None,
            overlay: None,
        };
        let mut project = studio_core::Project::starter("Rig", Some(seed));

        let rotation = &fixture["project"]["sunRotationDeg"];
        let color = &fixture["project"]["sunColor"];
        let sun = project
            .scene
            .objects
            .iter_mut()
            .find(|object| {
                matches!(
                    &object.kind,
                    studio_core::ObjectKind::Light(light)
                        if light.kind == studio_core::LightKind::Directional
                )
            })
            .expect("the starter scene has a sun");
        sun.transform.rotation_deg = studio_core::Vec3::new(
            rotation["x"].as_f64().unwrap_or(0.0) as f32,
            rotation["y"].as_f64().unwrap_or(0.0) as f32,
            rotation["z"].as_f64().unwrap_or(0.0) as f32,
        );
        if let studio_core::ObjectKind::Light(light) = &mut sun.kind {
            light.color = [
                color[0].as_f64().unwrap_or(0.0) as f32,
                color[1].as_f64().unwrap_or(0.0) as f32,
                color[2].as_f64().unwrap_or(0.0) as f32,
            ];
            light.intensity = fixture["project"]["sunIntensity"].as_f64().unwrap_or(0.0) as f32;
        }

        let render = &fixture["project"]["render"];
        project.render.exposure = render["exposure"].as_f64().unwrap_or(1.35) as f32;
        project.render.shadows = render["shadows"].as_bool().unwrap_or(true);
        project.render.shadow_technique = match render["shadowTechnique"].as_str().unwrap_or("pcf")
        {
            "pcss" => studio_core::ShadowTechnique::Pcss,
            _ => studio_core::ShadowTechnique::Pcf,
        };
        project.render.shadow_resolution =
            render["shadowResolution"].as_u64().unwrap_or(4096) as u32;
        project.render.environment = None;
        project
    }

    #[test]
    fn view_override_still_wins_over_the_handoff_camera() {
        let project = rig_project(&serde_json::Value::Null);
        let handoff = studio_core::workspace::handoff(&project, 1, studio_core::Workspace::Forge3d);
        let view = RenderView {
            roll_deg: 0.0,
            measure_relief: false,
            phi_deg: 200.0,
            theta_deg: 55.0,
            radius: 900.0,
            target: Some([4.0, 5.0, 6.0]),
            fov_deg: Some(30.0),
        };
        let frame = RenderRequest::from_handoff(&handoff, 640, 400, Some(&view)).unwrap();
        assert_eq!(frame.phi_deg, 200.0);
        assert_eq!(frame.theta_deg, 55.0);
        assert_eq!(frame.radius, Some(900.0));
        assert_eq!(frame.target, [4.0, 5.0, 6.0]);
        assert_eq!(frame.fov_deg, 30.0);
    }

    #[test]
    fn legacy_remote_dem_uses_the_live_pose_or_the_renderers_measured_radius() {
        let project = rig_project(&serde_json::Value::Null);
        let mut handoff =
            studio_core::workspace::handoff(&project, 1, studio_core::Workspace::Forge3d);
        let terrain = handoff.terrain.as_mut().unwrap();
        terrain.path = "https://example.com/elevations.tif".to_owned();
        terrain.world_span_xz = None;
        assert!(handoff.terrain_camera.unwrap().radius.is_some());
        let fallback = RenderRequest::from_handoff(&handoff, 640, 400, None).unwrap();
        assert_eq!(
            fallback.to_payload("final", None)["camera"]["radius"],
            serde_json::Value::Null
        );

        handoff.terrain_camera = None;
        let view = RenderView {
            roll_deg: 0.0,
            measure_relief: false,
            phi_deg: 200.0,
            theta_deg: 55.0,
            radius: 5000.0,
            target: Some([0.0, 200.0, 0.0]),
            fov_deg: Some(30.0),
        };
        let live = RenderRequest::from_handoff(&handoff, 640, 400, Some(&view)).unwrap();
        assert_eq!(live.radius, Some(5000.0));
        assert_eq!(live.target, [0.0, 200.0, 0.0]);
        assert_eq!(
            RenderRequest::from_handoff(&handoff, 640, 400, None).unwrap_err(),
            "the scene has no camera"
        );
    }

    fn test_engine_with_caps(verified: &[&str], fingerprint: &str) -> crate::forge3d::EngineStatus {
        let mut caps = serde_json::Map::new();
        for cap in crate::forge3d::CONTRACT_CAPABILITIES {
            let status = if verified.contains(&cap) {
                "verified"
            } else {
                "unsupported"
            };
            caps.insert(
                cap.to_owned(),
                serde_json::json!({"status": status, "probeKind": "behavior_probe", "detail": status}),
            );
        }
        let mut status = crate::forge3d::engine_status_from_probe(
            "python.exe",
            None,
            &serde_json::json!({
                "ok": verified.contains(&"render.terrain_still"),
                "version": "1.53.1",
                "adapter": "RTX 3070",
                "backend": "Vulkan",
                "forge3dFile": "forge3d/__init__.py",
                "nativeExtensionPath": "forge3d/_forge3d.pyd",
                "nativeExtensionSha256": "a".repeat(64),
                "capabilities": caps,
                "detail": "synthetic test engine"
            }),
        );
        if let Some(id) = status.identity.as_mut() {
            id.fingerprint = fingerprint.to_owned();
        }
        status
    }

    fn receipt_ctx(kind: &str) -> ReceiptContext {
        ReceiptContext {
            job_id: "job-1".to_owned(),
            request_id: "req-1".to_owned(),
            session_id: 1,
            revision: 3,
            sequence: 7,
            kind: kind.to_owned(),
            sequence_id: (kind == "keyed-frame").then(|| "seq-1".to_owned()),
            frame_index: (kind == "keyed-frame").then_some(0),
            expected_files: vec!["out.png".to_owned(), "out.json".to_owned()],
        }
    }

    #[test]
    fn b02_admission_matrix_covers_every_capability_and_combination() {
        let limited_1531 = test_engine_with_caps(
            &[
                "render.terrain_still",
                "render.keyed_frame",
                "frame.terrain_projection",
            ],
            "fp-1531",
        );
        let full = test_engine_with_caps(&crate::forge3d::CONTRACT_CAPABILITIES, "fp-full");
        let oidn_only =
            test_engine_with_caps(&["render.terrain_still", "denoise.oidn_runtime"], "fp-oidn");

        // 1. Ordinary still passes on limited 1.53.1
        let base = request();
        let d_base = admit_render_request(
            &limited_1531,
            &base,
            "still",
            "final",
            Some("fp-1531"),
            &receipt_ctx("still"),
        );
        assert!(d_base.admitted);
        assert_eq!(d_base.required_capabilities, vec!["render.terrain_still"]);

        // 2. Mesh alone
        let mut with_mesh = request();
        with_mesh.meshes.push(MeshHandoff {
            object_id: "m1".to_owned(),
            name: "Quad".to_owned(),
            path: "quad.glb".to_owned(),
            transform: [0.0; 16],
            node: None,
        });
        let d_mesh = admit_render_request(
            &limited_1531,
            &with_mesh,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(!d_mesh.admitted);
        assert_eq!(d_mesh.missing_capabilities, vec!["mesh.camera_projection"]);
        assert_eq!(d_mesh.receipt.as_ref().unwrap().published_files.len(), 0);
        assert!(
            studio_core::renderer_contract::validate_document(
                &serde_json::to_value(d_mesh.receipt.unwrap()).unwrap()
            )
            .valid
        );

        // 3. HDRI alone
        let mut with_hdri = request();
        with_hdri.sky = true;
        with_hdri.environment = Some("env.hdr".to_owned());
        let d_hdri = admit_render_request(
            &limited_1531,
            &with_hdri,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(!d_hdri.admitted);
        assert_eq!(d_hdri.missing_capabilities, vec!["sky.hdri_backdrop"]);

        // 4. Non-default IBL alone (explicit 0.0)
        let mut with_ibl = request();
        with_ibl.ibl_intensity = 0.0;
        let d_ibl = admit_render_request(
            &limited_1531,
            &with_ibl,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(!d_ibl.admitted);
        assert_eq!(d_ibl.missing_capabilities, vec!["lighting.ibl_intensity"]);

        // 5. Each AOV alone
        for (mut req, cap) in [
            (
                {
                    let mut r = request();
                    r.aov_albedo = true;
                    r
                },
                "aov.albedo",
            ),
            (
                {
                    let mut r = request();
                    r.aov_normal = true;
                    r
                },
                "aov.normal",
            ),
            (
                {
                    let mut r = request();
                    r.aov_depth = true;
                    r
                },
                "aov.depth",
            ),
        ] {
            let d = admit_render_request(
                &limited_1531,
                &req,
                "still",
                "final",
                None,
                &receipt_ctx("still"),
            );
            assert!(!d.admitted);
            assert!(d.missing_capabilities.contains(&cap.to_owned()));
            assert!(d
                .missing_capabilities
                .contains(&"frame.in_memory_aov".to_owned()));
            req.still_denoise = false;
        }

        // 6. Visible plate with depth unchecked expands depth + frame.in_memory_aov
        let mut with_plate = request();
        with_plate
            .cartography
            .push(studio_core::workspace::CartographyLayerHandoff {
                id: studio_core::ids::new_id(),
                name: "Plate".to_owned(),
                visible: true,
                kind: studio_core::workspace::CartographyLayerHandoffKind::Plate {
                    title: "T".to_owned(),
                    caption: "C".to_owned(),
                    north_arrow: true,
                    scale_bar: true,
                    legend: true,
                },
            });
        let d_plate = admit_render_request(
            &limited_1531,
            &with_plate,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(!d_plate.admitted);
        assert_eq!(
            d_plate.error.as_ref().unwrap().code,
            "plate_depth_unavailable"
        );
        assert_eq!(
            d_plate.missing_capabilities,
            vec!["aov.depth", "frame.in_memory_aov"]
        );

        // 7. Hidden plate does NOT require depth
        let mut hidden_plate = with_plate.clone();
        hidden_plate.cartography[0].visible = false;
        let d_hidden = admit_render_request(
            &limited_1531,
            &hidden_plate,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(d_hidden.admitted);

        // 8. Denoise with all AOV toggles off expands OIDN + albedo + normal + depth + frame.in_memory_aov
        let mut with_denoise = request();
        with_denoise.still_denoise = true;
        let d_denoise = admit_render_request(
            &oidn_only,
            &with_denoise,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(!d_denoise.admitted);
        assert_eq!(
            d_denoise.missing_capabilities,
            vec![
                "aov.albedo",
                "aov.depth",
                "aov.normal",
                "frame.in_memory_aov"
            ]
        );

        // 9. Combined mesh + plate + HDRI
        let mut combo = with_mesh.clone();
        combo.environment = Some("env.hdr".to_owned());
        combo.cartography = with_plate.cartography.clone();
        let d_combo = admit_render_request(
            &limited_1531,
            &combo,
            "still",
            "final",
            None,
            &receipt_ctx("still"),
        );
        assert!(!d_combo.admitted);
        assert_eq!(
            d_combo.missing_capabilities,
            vec![
                "aov.depth",
                "frame.in_memory_aov",
                "mesh.camera_projection",
                "sky.hdri_backdrop"
            ]
        );
        assert!(
            admit_render_request(&full, &combo, "still", "final", None, &receipt_ctx("still"))
                .admitted
        );

        // 10. Engine switch between enqueue and dispatch rejects as stale
        let d_stale = admit_render_request(
            &full,
            &base,
            "still",
            "final",
            Some("fp-1531"),
            &receipt_ctx("still"),
        );
        assert!(!d_stale.admitted);
        assert_eq!(d_stale.status, "stale");
        assert_eq!(
            d_stale.error.as_ref().unwrap().code,
            "stale_session_or_engine"
        );
        assert!(
            studio_core::renderer_contract::validate_document(
                &serde_json::to_value(d_stale.receipt.unwrap()).unwrap()
            )
            .valid
        );
    }

    #[test]
    fn b03_mesh_report_validation_enforces_exact_dispositions_and_final_gate() {
        let m1 = MeshHandoff {
            object_id: "obj-1".to_owned(),
            name: "BuildingA".to_owned(),
            path: "a.glb".to_owned(),
            transform: [0.0; 16],
            node: None,
        };
        let m2 = MeshHandoff {
            object_id: "obj-2".to_owned(),
            name: "BrokenB".to_owned(),
            path: "b.glb".to_owned(),
            transform: [0.0; 16],
            node: None,
        };

        // Zero-mesh scene passes with None or empty report, rejects unknown IDs
        assert!(validate_mesh_report_for_request(&[], None, true).is_ok());
        let stray = MeshReport {
            requested_ids: vec!["stray".to_owned()],
            rendered_ids: vec![],
            dispositions: vec![MeshDispositionEntry {
                object_id: "stray".to_owned(),
                name: None,
                disposition: MeshDisposition::FailedImport,
                reason: Some("stray".to_owned()),
            }],
            meshes_rendered: Some(0),
            meshes_skipped: vec![],
        };
        assert_eq!(
            validate_mesh_report_for_request(&[], Some(&stray), true)
                .unwrap_err()
                .0,
            "malformed_reply"
        );

        // Missing report when mesh requested fails
        assert_eq!(
            validate_mesh_report_for_request(std::slice::from_ref(&m1), None, true)
                .unwrap_err()
                .0,
            "malformed_reply"
        );

        // One valid GLB passes final
        let ok_one = MeshReport {
            requested_ids: vec!["obj-1".to_owned()],
            rendered_ids: vec!["obj-1".to_owned()],
            dispositions: vec![MeshDispositionEntry {
                object_id: "obj-1".to_owned(),
                name: Some("BuildingA".to_owned()),
                disposition: MeshDisposition::Rendered,
                reason: None,
            }],
            meshes_rendered: Some(1),
            meshes_skipped: vec![],
        };
        assert!(
            validate_mesh_report_for_request(std::slice::from_ref(&m1), Some(&ok_one), true)
                .is_ok()
        );

        // One valid + one broken: allowed in preview (warning), rejected at final
        let partial = MeshReport {
            requested_ids: vec!["obj-1".to_owned(), "obj-2".to_owned()],
            rendered_ids: vec!["obj-1".to_owned()],
            dispositions: vec![
                MeshDispositionEntry {
                    object_id: "obj-1".to_owned(),
                    name: Some("BuildingA".to_owned()),
                    disposition: MeshDisposition::Rendered,
                    reason: None,
                },
                MeshDispositionEntry {
                    object_id: "obj-2".to_owned(),
                    name: Some("BrokenB".to_owned()),
                    disposition: MeshDisposition::FailedImport,
                    reason: Some("corrupt glb".to_owned()),
                },
            ],
            meshes_rendered: Some(1),
            meshes_skipped: vec!["b.glb: corrupt glb".to_owned()],
        };
        assert!(
            validate_mesh_report_for_request(&[m1.clone(), m2.clone()], Some(&partial), false)
                .is_ok()
        );
        let (code, msg) =
            validate_mesh_report_for_request(&[m1.clone(), m2.clone()], Some(&partial), true)
                .unwrap_err();
        assert_eq!(code, "mesh_missing_or_failed");
        assert!(msg.contains("BrokenB") && msg.contains("obj-2"), "{msg}");

        // Duplicate ID in dispositions rejected as malformed
        let dup = MeshReport {
            requested_ids: vec!["obj-1".to_owned()],
            rendered_ids: vec!["obj-1".to_owned()],
            dispositions: vec![
                MeshDispositionEntry {
                    object_id: "obj-1".to_owned(),
                    name: None,
                    disposition: MeshDisposition::Rendered,
                    reason: None,
                },
                MeshDispositionEntry {
                    object_id: "obj-1".to_owned(),
                    name: None,
                    disposition: MeshDisposition::SkippedEmptyMask,
                    reason: None,
                },
            ],
            meshes_rendered: Some(1),
            meshes_skipped: vec![],
        };
        assert_eq!(
            validate_mesh_report_for_request(&[m1], Some(&dup), true)
                .unwrap_err()
                .0,
            "malformed_reply"
        );
    }

    #[test]
    fn b04_scratch_reclamation_reclaims_only_proven_abandoned_owned_dirs() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-b04-reclaim-test-{}",
            studio_core::ids::new_id()
        ));
        std::fs::create_dir_all(&root).unwrap();

        // 1. Proven abandoned owned dir (dead PID 99999999)
        let dead_dir = root.join("session-99999999-dead");
        std::fs::create_dir_all(dead_dir.join("req-1")).unwrap();
        std::fs::write(
            dead_dir.join(".forge3d-studio-scratch-owner.json"),
            r#"{"owner":"forge3d-studio-render","pid":99999999}"#,
        )
        .unwrap();
        std::fs::write(dead_dir.join("req-1").join("orphan.exr"), b"exr").unwrap();

        // 2. Active lease owned by current PID
        let active_dir = root.join(format!("session-{}-live", std::process::id()));
        std::fs::create_dir_all(&active_dir).unwrap();
        std::fs::write(
            active_dir.join(".forge3d-studio-scratch-owner.json"),
            format!(
                r#"{{"owner":"forge3d-studio-render","pid":{}}}"#,
                std::process::id()
            ),
        )
        .unwrap();

        // 3. Unrelated sentinel file and similarly named unowned dir
        let sentinel = root.join("session-99999999-sentinel.txt");
        std::fs::write(&sentinel, b"keep me").unwrap();
        let unowned_dir = root.join("session-99999999-user");
        std::fs::create_dir_all(&unowned_dir).unwrap();
        std::fs::write(unowned_dir.join("important.txt"), b"user data").unwrap();

        let report = reclaim_abandoned_scratch_dirs(&root);
        assert_eq!(report.reclaimed, vec![dead_dir.clone()]);
        assert!(!dead_dir.exists(), "dead owned dir must be reclaimed");
        assert!(active_dir.exists(), "active lease dir must survive");
        assert!(sentinel.exists(), "similarly named sentinel must survive");
        assert!(
            unowned_dir.join("important.txt").exists(),
            "unowned dir without owner marker must survive"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn b03_error_reply_preserves_structured_mesh_report_into_receipt() {
        let reply = serde_json::json!({
            "id": 42,
            "ok": false,
            "errorCode": "mesh_missing_or_failed",
            "error": "mesh_missing_or_failed: requested mesh(es) did not render: Tower (obj-2: failed_import - missing file)",
            "meshReport": {
                "requestedIds": ["obj-1", "obj-2"],
                "renderedIds": ["obj-1"],
                "dispositions": [
                    { "objectId": "obj-1", "name": "Hut", "disposition": "rendered" },
                    { "objectId": "obj-2", "name": "Tower", "disposition": "failed_import", "reason": "missing file" }
                ],
                "meshesRendered": 1,
                "meshesSkipped": ["Tower (missing file)"]
            }
        });
        let err = parse_error_reply(&reply);
        assert_eq!(err.error_code.as_deref(), Some("mesh_missing_or_failed"));
        let report = err
            .mesh_report
            .clone()
            .map(|b| *b)
            .expect("structured meshReport must survive ok:false service reply");
        assert_eq!(report.requested_ids, vec!["obj-1", "obj-2"]);
        assert_eq!(report.rendered_ids, vec!["obj-1"]);
        assert_eq!(report.dispositions.len(), 2);
        assert_eq!(
            report.dispositions[1].disposition,
            MeshDisposition::FailedImport
        );

        let eng = crate::forge3d::engine_status_from_probe(
            "python",
            None,
            &serde_json::json!({"ok": true, "readiness": "verified", "version": "1.49.0"}),
        );
        let ctx = ReceiptContext {
            job_id: "job-b03".to_owned(),
            request_id: "req-b03".to_owned(),
            session_id: 1,
            revision: 3,
            sequence: 5,
            kind: "still".to_owned(),
            sequence_id: None,
            frame_index: None,
            expected_files: vec!["still.png".to_owned()],
        };
        let receipt = build_job_receipt(
            &ctx,
            &eng,
            vec![
                "render.terrain_still".to_owned(),
                "mesh.camera_projection".to_owned(),
            ],
            Vec::new(),
            "failed",
            err.mesh_report.map(|b| *b),
            Some(RenderErrorInfo {
                code: "mesh_missing_or_failed".to_owned(),
                message: err.message,
                retryable: false,
                missing_capabilities: None,
                remediation: None,
            }),
        );
        let rec_mesh = receipt
            .mesh_report
            .expect("JobReceipt must carry structured meshReport on failure");
        assert_eq!(rec_mesh.requested_ids, vec!["obj-1", "obj-2"]);
        assert_eq!(rec_mesh.rendered_ids, vec!["obj-1"]);
        assert_eq!(rec_mesh.dispositions[1].object_id, "obj-2");
    }

    fn resolve_test_python() -> String {
        if let Ok(py) = std::env::var("FORGE3D_STUDIO_PYTHON") {
            if !py.trim().is_empty() && Path::new(&py).is_file() {
                return py;
            }
        }
        for candidate in [
            r"D:\forge3d\cache\phase-c-envs\candidate-c07r2\Scripts\python.exe",
            r"D:\forge3d\.venv\Scripts\python.exe",
            "python",
            "python3",
        ] {
            if Command::new(candidate)
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                return candidate.to_owned();
            }
        }
        panic!("no Python interpreter available for D04 lifecycle tests");
    }

    fn fake_engine_status(python: &str, fp_tag: &str) -> crate::forge3d::EngineStatus {
        let mut status = crate::forge3d::engine_status_from_probe(
            python,
            None,
            &serde_json::json!({
                "ok": true,
                "version": "1.53.1",
                "pythonExecutable": python,
                "forge3dFile": format!("fake-{fp_tag}.py"),
                "nativeExtensionPath": format!("fake-{fp_tag}.pyd"),
                "nativeExtensionSha256": "a".repeat(64),
                "adapter": format!("TestGPU-{fp_tag}"),
                "backend": "Vulkan",
                "detail": "ok"
            }),
        );
        status.available = true;
        status
    }

    const FAKE_SERVICE_PY: &str = r#"
import json, os, sys, time
from pathlib import Path

cfg = json.loads(sys.stdin.readline())
mode_file = Path(os.environ.get("FAKE_MODE_FILE", "")) if os.environ.get("FAKE_MODE_FILE") else None
pid_log = Path(os.environ.get("FAKE_PID_LOG", "")) if os.environ.get("FAKE_PID_LOG") else None
if pid_log is not None:
    with pid_log.open("a", encoding="utf-8") as fh:
        fh.write(f"start:{os.getpid()}:low_ram={cfg.get('lowRam')}\n")

if cfg.get("dem") == "CRASH_STARTUP":
    os._exit(7)

if mode_file is not None and mode_file.exists() and mode_file.read_text(encoding="utf-8").strip() == "crash_startup":
    mode_file.unlink(missing_ok=True)
    os._exit(7)

print(json.dumps({"event": "ready", "range": [0.0, 100.0],
                  "overlayCache": {"lowRam": cfg.get("lowRam"), "maxEntries": 3, "maxBytes": 987}}), flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    if req.get("cmd") == "close":
        break
    rid = req.get("id", 0)
    action = req.get("testAction", "ok")
    if "startupHeader" in req:
        Path(req["startupHeader"]).write_text(json.dumps(cfg), encoding="utf-8")
    if action == "wait_barrier":
        started = req.get("startedFile")
        if started:
            Path(started).write_text(str(os.getpid()), encoding="utf-8")
        barrier = Path(req["barrierFile"])
        deadline = time.time() + 15.0
        while not barrier.exists() and time.time() < deadline:
            time.sleep(0.01)
        out_after = req.get("writeAfterBarrier")
        if out_after:
            Path(out_after).write_bytes(b"late-write")
    elif action == "crash_mid_render":
        scratch_dir = req.get("createScratchDir")
        if scratch_dir:
            sd = Path(scratch_dir)
            sd.mkdir(parents=True, exist_ok=True)
            (sd / ".forge3d-studio-scratch-owner.json").write_text(
                json.dumps({"owner": "forge3d-studio-render", "pid": os.getpid()}),
                encoding="utf-8",
            )
            (sd / "orphan.tmp").write_bytes(b"stale")
        os._exit(42)
    print(json.dumps({
        "id": rid,
        "ok": True,
        "width": 64,
        "height": 64,
        "ms": 1.0,
        "renderPath": f"pid:{os.getpid()}",
        "temporal": False,
        "png": ""
    }), flush=True)
"#;

    #[test]
    fn d04_service_reuse_single_child_busy_reply_and_tier_switch_without_interruption() {
        let root =
            std::env::temp_dir().join(format!("forge3d-d04-reuse-{}", studio_core::ids::new_id()));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let script = root.join("fake_service.py");
        std::fs::write(&script, FAKE_SERVICE_PY).unwrap();

        let py = resolve_test_python();
        let eng_a = fake_engine_status(&py, "eng-a");
        let eng_b = fake_engine_status(&py, "eng-b");
        let render = Arc::new(RenderState::new_for_test(script, scratch));

        // 1. Preview, still, and sequence reuse the exact same child process (both OS handle and Python worker PID).
        let header1 = root.join("high.json");
        let mut p1 = json!({"zScale": 1.0, "startupHeader": header1});
        let f1 = render
            .render_structured(&eng_a, "dem_a.tif", &mut p1, Duration::from_secs(10))
            .expect("preview render");
        let read_header = |path: &Path| {
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(path).unwrap()).unwrap()
        };
        let wire_high = read_header(&header1);
        assert_eq!(
            wire_high,
            json!({"dem":"dem_a.tif","zScale":1.0,"lowRam":false})
        );
        let pid1 = render.active_child_pid().expect("child pid");
        let worker_pid1 = f1.render_path.clone();
        assert!(worker_pid1.starts_with("pid:"));

        let mut p2 = json!({"zScale": 1.0});
        let f2 = render
            .render_structured(&eng_a, "dem_a.tif", &mut p2, Duration::from_secs(10))
            .expect("still render");
        assert_eq!(render.active_child_pid(), Some(pid1));
        assert_eq!(f2.render_path, worker_pid1);

        let mut p3 = json!({"zScale": 1.0});
        let f3 = render
            .render_structured(&eng_a, "dem_a.tif", &mut p3, Duration::from_secs(10))
            .expect("sequence render");
        assert_eq!(render.active_child_pid(), Some(pid1));
        assert_eq!(f3.render_path, worker_pid1);

        // 2. Concurrent preview during active still returns safe renderer_busy WITHOUT interrupting still.
        let started = root.join("still.started");
        let barrier = root.join("still.release");
        let render_bg = Arc::clone(&render);
        let eng_bg = eng_a.clone();
        let started_bg = started.clone();
        let barrier_bg = barrier.clone();
        let still_handle = std::thread::spawn(move || {
            let mut payload = json!({
                "zScale": 1.0,
                "testAction": "wait_barrier",
                "startedFile": started_bg.to_string_lossy(),
                "barrierFile": barrier_bg.to_string_lossy(),
            });
            render_bg.render_structured(&eng_bg, "dem_a.tif", &mut payload, Duration::from_secs(15))
        });

        let wait_deadline = Instant::now() + Duration::from_secs(10);
        while !started.exists() && Instant::now() < wait_deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(started.exists(), "still did not enter child process");
        assert_eq!(render.active_requests(), 1);

        let mut preview_payload = json!({"zScale": 1.0});
        let busy_err = render
            .render_if_idle(
                render.cancel_epoch(),
                &eng_a,
                "dem_a.tif",
                &mut preview_payload,
                Duration::from_secs(5),
            )
            .expect_err("concurrent preview must get renderer_busy");
        assert_eq!(busy_err.error_code.as_deref(), Some("renderer_busy"));
        // Active still child PID must NOT have changed or died.
        assert_eq!(render.active_child_pid(), Some(pid1));

        let gen_before_tier = render.current_generation();
        let epoch = render.configure(true, false).unwrap();
        assert!(!render.hibernate(epoch, true).unwrap());
        assert_eq!(render.current_generation(), gen_before_tier);
        assert_eq!(render.active_child_pid(), Some(pid1));
        assert_eq!(render.active_requests(), 1);
        std::fs::write(&barrier, b"go").unwrap();
        let still_ok = still_handle
            .join()
            .unwrap()
            .expect("active still must complete uninterrupted");
        assert_eq!(still_ok.render_path, worker_pid1);

        // 3. Tier switch (low_ram false -> true) spawns a new child PID cleanly.
        let header2 = root.join("eco.json");
        let mut p_tier = json!({"zScale": 1.0, "startupHeader":header2});
        let f_tier = render
            .render_structured(&eng_a, "dem_a.tif", &mut p_tier, Duration::from_secs(10))
            .expect("tier switch render");
        let pid_tier = render
            .active_child_pid()
            .expect("new child pid after tier switch");
        assert_ne!(pid_tier, pid1);
        assert!(render.status().diagnostics.iter().any(|message| {
            message.starts_with("overlay cache generation=")
                && message.ends_with("low_ram=true entries=3 bytes=987")
        }));
        assert!(render.current_generation() > gen_before_tier);
        assert_ne!(f_tier.render_path, worker_pid1);
        let wire_eco = read_header(&header2);
        assert_eq!(
            wire_eco,
            json!({"dem":"dem_a.tif","zScale":1.0,"lowRam":true})
        );
        println!(
            "worker {worker_pid1} header {wire_high}; after idle {} header {wire_eco}",
            f_tier.render_path
        );
        let next = render
            .render_structured(
                &eng_a,
                "dem_a.tif",
                &mut json!({"zScale":1.0}),
                Duration::from_secs(10),
            )
            .unwrap();
        assert_eq!(next.render_path, f_tier.render_path);
        assert_eq!(render.active_child_pid(), Some(pid_tier));

        // 4. Engine identity change stops stale child immediately via invalidate_for_engine.
        assert!(render.invalidate_for_engine(eng_b.fingerprint()));
        assert_eq!(render.active_child_pid(), None);
        assert!(!render.invalidate_for_engine(eng_b.fingerprint()));

        let events = render.lifecycle_events();
        assert!(events.iter().any(|e| e.event == "session_reused"));
        assert!(events.iter().any(|e| e.event == "busy_rejected"));
        assert!(events.iter().any(|e| e.event == "engine_invalidated"));

        render.stop();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d04_idle_expiry_30s_and_manual_hibernate_barriers() {
        let root = std::env::temp_dir().join(format!(
            "forge3d-d04-hibernate-{}",
            studio_core::ids::new_id()
        ));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let script = root.join("fake_service.py");
        std::fs::write(&script, FAKE_SERVICE_PY).unwrap();

        let py = resolve_test_python();
        let eng = fake_engine_status(&py, "eng-hib");
        let render = RenderState::new_for_test(script, scratch);

        let epoch_low_ram = render.configure(true, false).unwrap();
        let mut p = json!({"zScale": 1.0});
        render
            .render_structured(&eng, "dem_h.tif", &mut p, Duration::from_secs(10))
            .unwrap();
        assert!(render.active_child_pid().is_some());

        // Before idle window elapses: automatic hibernate (30s) MUST decline.
        assert!(!render.hibernate(epoch_low_ram, false).unwrap());
        assert!(render.active_child_pid().is_some());

        // Reserved (active export) MUST block BOTH auto and manual hibernate.
        let epoch_reserved = render.configure(true, true).unwrap();
        assert!(render.is_reserved());
        assert!(!render.hibernate(epoch_reserved, true).unwrap());
        assert!(render.active_child_pid().is_some());

        // Stale epoch MUST decline manual hibernate.
        let epoch_idle = render.configure(true, false).unwrap();
        assert!(!render.hibernate(epoch_reserved, true).unwrap());
        assert!(render.active_child_pid().is_some());

        render.expire_idle_window();
        assert!(render.hibernate(epoch_idle, false).unwrap());
        assert_eq!(render.active_child_pid(), None);

        // Respawn and verify manual hibernate retires child immediately even before 30s.
        let mut p2 = json!({"zScale": 1.0});
        render
            .render_structured(&eng, "dem_h.tif", &mut p2, Duration::from_secs(10))
            .unwrap();
        assert!(render.active_child_pid().is_some());
        let epoch_manual = render.configure(false, false).unwrap();
        assert!(render.hibernate(epoch_manual, true).unwrap());
        assert_eq!(render.active_child_pid(), None);

        let events = render.lifecycle_events();
        assert!(events.iter().any(|e| e.event == "hibernate_declined"));
        assert!(events.iter().any(|e| e.event == "hibernated"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn scoped_job_cancellation_wakes_only_its_owner_and_preserves_a_queued_export() {
        let root =
            std::env::temp_dir().join(format!("studio-owner-{}", studio_core::ids::new_id()));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let script = root.join("service.py");
        std::fs::write(&script, FAKE_SERVICE_PY).unwrap();
        let eng = fake_engine_status(&resolve_test_python(), "owner");
        let render = Arc::new(RenderState::new_for_test(script, scratch));
        let epoch = render.configure(true, false).unwrap();
        let ctx = ReceiptContext {
            session_id: 1,
            revision: 3,
            sequence: 7,
            job_id: "A".into(),
            request_id: "R".into(),
            kind: "still".into(),
            frame_index: None,
            sequence_id: None,
            expected_files: vec![],
        };
        let next = ReceiptContext {
            job_id: "B".into(),
            request_id: "S".into(),
            ..ctx.clone()
        };
        for job in [&ctx, &next] {
            render.reserve_job(job, "engine", 0).unwrap();
            assert!(render.reserve_job(job, "engine", 0).is_err());
        }
        assert!(render.bind_job(&ctx, Some("other")).is_err());
        assert!(render
            .bind_job(
                &ReceiptContext {
                    sequence: 8,
                    ..ctx.clone()
                },
                Some("engine")
            )
            .is_err());
        let (r, engine, d) = (render.clone(), eng.clone(), root.clone());
        let started = root.join("accepted");
        let worker = std::thread::spawn(move || {
            let bound = r.bind_job(&ctx, Some("engine")).unwrap().unwrap();
            let mut payload = json!({"zScale":1,"testAction":"wait_barrier",
                "startedFile":d.join("accepted"),"barrierFile":d.join("hold"),"writeAfterBarrier":d.join("late")});
            r.render_admitted(
                r.cancel_epoch(),
                &engine,
                "a.tif",
                &mut payload,
                Duration::from_secs(30),
                Some(&bound.job),
            )
        });
        let deadline = Instant::now() + Duration::from_secs(12);
        while !started.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(started.exists());
        let pid = render.active_child_pid().unwrap();
        let global_epoch = render.cancel_epoch();
        assert!(!render.cancel_job(2, "A").unwrap());
        assert!(!render.release_job(1, "A").unwrap());
        assert_eq!(render.active_child_pid(), Some(pid));
        assert!(render.cancel_job(1, "A").unwrap());
        assert_eq!(
            worker.join().unwrap().unwrap_err().error_code.as_deref(),
            Some("cancelled")
        );
        assert!(render.release_job(1, "A").unwrap());
        assert!(!render.cancel_job(1, "A").unwrap());
        assert_eq!(render.cancel_epoch(), global_epoch);
        render.expire_idle_window();
        assert!(
            !render.hibernate(epoch, false).unwrap() && !render.hibernate(epoch, true).unwrap()
        );
        std::fs::write(root.join("hold"), b"released").unwrap();
        let b = render.bind_job(&next, Some("engine")).unwrap().unwrap();
        let mut payload = json!({"zScale":1});
        render
            .render_admitted(
                global_epoch,
                &eng,
                "b.tif",
                &mut payload,
                Duration::from_secs(10),
                Some(&b.job),
            )
            .unwrap();
        assert_ne!(render.active_child_pid(), Some(pid));
        assert!(!root.join("late").exists());
        drop(b);
        assert!(render.release_job(1, "B").unwrap());
        assert!(render.hibernate(epoch, true).unwrap());
        assert!(render.active_child_pid().is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn d04_cancel_after_acceptance_kills_child_with_zero_writes_after_ack() {
        let root =
            std::env::temp_dir().join(format!("forge3d-d04-cancel-{}", studio_core::ids::new_id()));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let script = root.join("fake_service.py");
        std::fs::write(&script, FAKE_SERVICE_PY).unwrap();

        let py = resolve_test_python();
        let eng = fake_engine_status(&py, "eng-cancel");
        let render = Arc::new(RenderState::new_for_test(script, scratch));

        let started = root.join("cancel.started");
        let barrier = root.join("cancel.never_release");
        let late_write = root.join("after_cancel.png");

        let render_bg = Arc::clone(&render);
        let eng_bg = eng.clone();
        let started_bg = started.clone();
        let barrier_bg = barrier.clone();
        let late_bg = late_write.clone();

        let handle = std::thread::spawn(move || {
            let mut payload = json!({
                "zScale": 1.0,
                "testAction": "wait_barrier",
                "startedFile": started_bg.to_string_lossy(),
                "barrierFile": barrier_bg.to_string_lossy(),
                "writeAfterBarrier": late_bg.to_string_lossy(),
            });
            render_bg.render_structured(&eng_bg, "dem_c.tif", &mut payload, Duration::from_secs(30))
        });

        let wait_deadline = Instant::now() + Duration::from_secs(10);
        while !started.exists() && Instant::now() < wait_deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(started.exists(), "render did not start in child");

        let gen_before = render.current_generation();
        let t0 = Instant::now();
        render.stop();
        let err = handle
            .join()
            .unwrap()
            .expect_err("cancelled render must fail");
        let elapsed = t0.elapsed();

        assert_eq!(err.error_code.as_deref(), Some("cancelled"));
        assert!(
            elapsed < Duration::from_secs(5),
            "cancel must wake immediately, took {elapsed:?}"
        );
        assert!(render.current_generation() > gen_before);
        assert_eq!(render.active_child_pid(), None);
        assert_eq!(render.active_requests(), 0);

        // Even if barrier appears after cancel ack, child is dead -> zero late writes.
        std::fs::write(&barrier, b"late-release").unwrap();
        std::thread::sleep(Duration::from_millis(150));
        assert!(
            !late_write.exists(),
            "zero writes must happen after cancel ack"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn d04_child_crash_at_startup_mid_render_and_idle_recovers_and_reclaims_scratch() {
        let root =
            std::env::temp_dir().join(format!("forge3d-d04-crash-{}", studio_core::ids::new_id()));
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let script = root.join("fake_service.py");
        std::fs::write(&script, FAKE_SERVICE_PY).unwrap();

        let py = resolve_test_python();
        let eng = fake_engine_status(&py, "eng-crash");
        let reports = root.join("diagnostics");
        let health = crate::diagnostics::Diagnostics::start(&reports);
        let render =
            RenderState::new_for_test(script, scratch.clone()).with_diagnostics(health.clone());

        // 0. Crash at startup (child exits before emitting `ready`): must wake immediately
        //    (not 240s), return renderer_crashed, clear reservation, and leave no wedged child.
        render.configure(false, true).unwrap();
        assert!(render.is_reserved());
        let gen_before_startup = render.current_generation();
        let t_startup = Instant::now();
        let mut startup_payload = json!({"zScale": 1.0});
        let startup_err = render
            .render_structured(
                &eng,
                "CRASH_STARTUP",
                &mut startup_payload,
                Duration::from_secs(30),
            )
            .expect_err("startup crash must fail");
        assert_eq!(startup_err.error_code.as_deref(), Some("renderer_crashed"));
        assert!(
            t_startup.elapsed() < Duration::from_secs(10),
            "startup crash must wake immediately, took {:?}",
            t_startup.elapsed()
        );
        assert!(
            !render.is_reserved(),
            "startup crash must clear stale activity.reserved lock"
        );
        assert!(render.current_generation() > gen_before_startup);
        assert_eq!(render.active_child_pid(), None);

        // 1. Mid-render crash with active reservation: must wake immediately (not 180s),
        //    clear reservation, rotate generation, and leave no wedged child.
        render.configure(false, true).unwrap();
        assert!(render.is_reserved());
        let orphan_dir = scratch.join("session-99999998-crashed");
        let gen_before = render.current_generation();
        let t0 = Instant::now();
        let mut crash_payload = json!({
            "zScale": 1.0,
            "testAction": "crash_mid_render",
            "createScratchDir": orphan_dir.to_string_lossy(),
        });
        let crash_err = render
            .render_structured(
                &eng,
                "dem_x.tif",
                &mut crash_payload,
                Duration::from_secs(60),
            )
            .expect_err("mid-render crash must fail");
        let elapsed = t0.elapsed();

        assert_eq!(crash_err.error_code.as_deref(), Some("renderer_crashed"));
        assert!(
            elapsed < Duration::from_secs(10),
            "crash detection must wake immediately, took {elapsed:?}"
        );
        assert!(
            !render.is_reserved(),
            "child crash must clear stale activity.reserved lock"
        );
        assert!(render.current_generation() > gen_before);
        assert_eq!(render.active_child_pid(), None);
        assert!(
            !orphan_dir.exists(),
            "handle_child_crash must reclaim abandoned owned scratch dir"
        );

        // 2. Subsequent render after crash spawns a fresh child and succeeds.
        let mut ok_payload = json!({"zScale": 1.0});
        let recovered = render
            .render_structured(&eng, "dem_x.tif", &mut ok_payload, Duration::from_secs(10))
            .expect("recovery render must succeed");
        let live_pid = render.active_child_pid().expect("live child pid");
        let live_worker = recovered.render_path.clone();
        assert!(live_worker.starts_with("pid:"));

        // 3. Kill live child externally while idle -> next render detects dead child via try_wait(),
        //    rotates generation, spawns fresh healthy child, and succeeds.
        {
            let mut guard = render.session.lock().unwrap();
            let sess = guard.as_mut().unwrap();
            let _ = sess.child.kill();
            let _ = sess.child.wait();
        }
        let gen_before_idle_recovery = render.current_generation();
        let mut post_idle_payload = json!({"zScale": 1.0});
        let post_idle = render
            .render_structured(
                &eng,
                "dem_x.tif",
                &mut post_idle_payload,
                Duration::from_secs(10),
            )
            .expect("idle-crash recovery must succeed");
        let new_pid = render.active_child_pid().expect("respawned pid");
        assert_ne!(new_pid, live_pid);
        assert!(render.current_generation() > gen_before_idle_recovery);
        assert_ne!(post_idle.render_path, live_worker);

        // Verify crash event was recorded in lifecycle telemetry.
        let events = render.lifecycle_events();
        assert!(events.iter().any(|e| e.event == "child_crashed"));

        health.close();
        let raw = std::fs::read_to_string(reports.join("reports-v1.json")).unwrap();
        for secret in ["CRASH_STARTUP", "dem_x.tif", "fake_service.py", "eng-crash"] {
            assert!(!raw.contains(secret));
        }
        let journal: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let incidents = journal["reports"].as_array().unwrap();
        assert_eq!(incidents.len(), 3);
        for incident in incidents {
            assert_eq!(incident["fault"], "workerExit");
            assert_eq!(incident["category"], "crash");
            assert_eq!(incident["recovery"], "workerResponded");
        }
        assert!(journal["current"].is_null());

        render.stop();
        drop(render);
        drop(health);
        let _ = std::fs::remove_dir_all(&root);
    }
}
