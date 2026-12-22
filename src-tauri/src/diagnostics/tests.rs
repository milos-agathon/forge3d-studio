use super::*;
use std::path::PathBuf;

fn location(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "studio-report-{}-{}-{name}",
        std::process::id(),
        epoch()
    ))
}

#[test]
fn transport_accepts_only_closed_non_content_fields() {
    for unsafe_input in [
        r#"{"type":"frame","backend":"webgpu","number":1,"path":"C:/Users/Example/private"}"#,
        r#"{"type":"deviceLost","detail":"credential"}"#,
        r#"{"type":"save","text":"project secret"}"#,
        r#"{"type":"frame","backend":"API_KEY","number":2}"#,
    ] {
        assert!(serde_json::from_str::<ViewEvent>(unsafe_input).is_err());
    }
    let mut store = Journal::open(&location("privacy"));
    store.incident(Fault::WorkerExit);
    let mut data = serde_json::to_value(store.bundle()).unwrap();
    data["reports"][0]["snapshot"]["nativeBuild"] = "private project".into();
    assert!(serde_json::from_value::<Bundle>(data).is_err());
}

#[test]
fn unexpected_exit_preserves_pending_work_and_verified_relaunch() {
    let path = location("exit");
    {
        let mut store = Journal::open(&path);
        store.view(ViewEvent::Ready {});
        store.view(ViewEvent::Frame {
            backend: Backend::Webgpu,
            number: 44,
        });
        store.view(ViewEvent::Active {});
        store.worker(Some(Operation::Still));
        assert!(store.bundle().persistent);
        // No clean shutdown.
    }
    let mut store = Journal::open(&path);
    assert_eq!(store.bundle().reports.len(), 1);
    let report = &store.bundle().reports[0];
    assert_eq!(report.fault, Fault::ShellExit);
    assert!(report.relaunched_at_ms.is_none());
    assert_eq!(report.snapshot.last_frame.unwrap().number, 44);
    assert!(report.snapshot.navigation_pending);
    assert_eq!(report.snapshot.worker, Some(Operation::Still));
    store.view(ViewEvent::Ready {});
    assert!(store.bundle().reports[0].relaunched_at_ms.is_some());
    store.close();
    drop(store);
    assert_eq!(Journal::open(&path).bundle().reports.len(), 1);
}

#[test]
fn recovery_before_exit_is_distinct_from_verified_progress_after_relaunch() {
    let dir = location("relaunch");
    let mut store = Journal::open(&dir);
    store.view(ViewEvent::Ready {});
    store.incident(Fault::GpuLoss);
    store.view(ViewEvent::Frame {
        backend: Backend::Compatibility,
        number: 2,
    });
    let event = &store.bundle().reports[0];
    assert_eq!(event.recovery, Outcome::CompatibilityFrame);
    assert!(event.after_relaunch.is_none());
    store.close();
    drop(store);

    let mut next = Journal::open(&dir);
    // Session boundaries are established by the lease, even if the clock
    // returns the same millisecond on both sides of the restart.
    next.current.started_at_ms = next.disk.reports[0].snapshot.started_at_ms;
    next.view(ViewEvent::Ready {});
    assert!(next.disk.reports[0].relaunched_at_ms.is_some());
    assert!(next.disk.reports[0].after_relaunch.is_none());
    next.view(ViewEvent::Frame {
        backend: Backend::Webgpu,
        number: 1,
    });
    let event = &next.bundle().reports[0];
    assert_eq!(event.recovery, Outcome::CompatibilityFrame);
    let after = event.after_relaunch.as_ref().unwrap();
    assert_eq!(after.outcome, Outcome::WebgpuFrame);
    assert!(after.at_ms >= event.relaunched_at_ms.unwrap());
}

#[test]
fn idle_never_hangs_and_active_hang_is_reported_once_until_progress() {
    let mut store = Journal::open(&location("hang"));
    store.view(ViewEvent::Ready {});
    store.check_stall(Duration::from_secs(3600));
    store.view(ViewEvent::Active {});
    store.check_stall(HANG_LIMIT - Duration::from_millis(1));
    assert!(store.bundle().reports.is_empty());
    store.check_stall(HANG_LIMIT);
    store.check_stall(HANG_LIMIT * 2);
    assert_eq!(store.bundle().reports.len(), 1);
    store.view(ViewEvent::Frame {
        backend: Backend::Compatibility,
        number: 2,
    });
    assert_eq!(
        store.bundle().reports[0].recovery,
        Outcome::CompatibilityFrame
    );
    store.view(ViewEvent::Sleeping {});
    store.check_stall(Duration::from_secs(3600));
    assert_eq!(store.bundle().reports.len(), 1);
}

#[test]
fn worker_progress_cannot_claim_a_failed_export_was_recovered() {
    let mut store = Journal::open(&location("scope"));
    store.worker(Some(Operation::Still));
    store.incident(Fault::FailedExport);
    store.incident(Fault::WorkerTimeout);
    store.worker(Some(Operation::Preview));
    store.recover(Outcome::WorkerResponded);
    let reports = store.bundle().reports;
    assert_eq!(reports[0].recovery, Outcome::Pending);
    assert_eq!(reports[1].recovery, Outcome::WorkerResponded);
    // A render service response alone cannot establish file publication.
    store.worker(Some(Operation::Still));
    store.recover(Outcome::WorkerResponded);
    assert_eq!(store.bundle().reports[0].recovery, Outcome::Pending);
}

#[test]
fn failure_classes_and_field_categories_cannot_be_confused() {
    let cases = [
        (Fault::WorkerExit, Category::Crash),
        (Fault::RendererExit, Category::Crash),
        (Fault::GpuLoss, Category::GpuLoss),
        (Fault::ShellExit, Category::Crash),
        (Fault::ActiveHang, Category::ActiveHang),
        (Fault::FailedInstall, Category::FailedInstall),
        (Fault::FailedExport, Category::FailedExport),
        (
            Fault::ConfirmedProjectCorruption,
            Category::ConfirmedProjectCorruption,
        ),
    ];
    let mut store = Journal::open(&location("categories"));
    for (fault, category) in cases {
        store.incident(fault);
        assert_eq!(store.bundle().reports.last().unwrap().category, category);
    }
    let bundle = store.bundle();
    let encoded = serde_json::to_string(&bundle).unwrap();
    println!("{encoded}");
    assert_eq!(
        serde_json::from_str::<Bundle>(&encoded)
            .unwrap()
            .reports
            .len(),
        cases.len()
    );
}

#[test]
fn rotation_bounds_disk_and_an_unwritable_directory_falls_back_to_memory() {
    let dir = location("rotation");
    let mut store = Journal::open(&dir);
    for _ in 0..180 {
        store.incident(Fault::FailedExport);
    }
    store.incident(Fault::WorkerExit);
    let count = store.bundle().reports.len();
    let bytes = fs::metadata(dir.join(FILE_NAME)).unwrap().len();
    println!("attempted=181 retained={count} bytes={bytes} cap={CAP_BYTES}");
    assert!(count > 1 && count < 181 && bytes <= CAP_BYTES as u64);
    store.close();
    drop(store);
    let mut again = Journal::open(&dir);
    assert_eq!(
        again.bundle().reports.last().unwrap().fault,
        Fault::WorkerExit
    );
    // A write failure after a successful opening should also degrade to
    // memory without raising or corrupting the last readable journal.
    let good = fs::read(dir.join(FILE_NAME)).unwrap();
    fs::create_dir(dir.join("reports-v1.tmp")).unwrap();
    again.incident(Fault::GpuLoss);
    assert!(!again.bundle().persistent);
    assert_eq!(again.bundle().reports.last().unwrap().fault, Fault::GpuLoss);
    assert_eq!(fs::read(dir.join(FILE_NAME)).unwrap(), good);
    again.close();
    let mut unwritable = Journal::open(&dir.join(FILE_NAME));
    unwritable.incident(Fault::WorkerExit);
    assert!(!unwritable.bundle().persistent);
    assert_eq!(unwritable.bundle().reports.len(), 1);
    unwritable.close();
}

#[test]
fn a_temporary_write_error_keeps_exclusive_ownership_and_retries_the_report() {
    let dir = location("transient");
    let obstruction = dir.join("reports-v1.tmp");
    let mut store = Journal::open(&dir);
    store.view(ViewEvent::Ready {});
    fs::create_dir(&obstruction).unwrap();
    store.incident(Fault::GpuLoss);
    assert!(!store.bundle().persistent);
    fs::remove_dir(&obstruction).unwrap();
    let competing = Journal::open(&dir);
    assert!(!competing.bundle().persistent);
    assert!(competing.bundle().reports.is_empty());
    drop(competing);
    store.close();
    assert!(store.bundle().persistent);
    drop(store);
    let next = Journal::open(&dir);
    assert_eq!(next.bundle().reports.len(), 1);
    assert_eq!(next.bundle().reports[0].fault, Fault::GpuLoss);
}

#[test]
fn a_failed_final_write_cannot_turn_a_clean_session_into_a_crash() {
    let dir = location("shutdown");
    let mut store = Journal::open(&dir);
    store.incident(Fault::WorkerExit);
    let previous = fs::read(dir.join(FILE_NAME)).unwrap();
    let obstruction = dir.join("reports-v1.tmp");
    fs::create_dir(&obstruction).unwrap();
    store.close();
    assert!(!store.bundle().persistent);
    assert_eq!(fs::read(dir.join(FILE_NAME)).unwrap(), previous);
    drop(store);
    fs::remove_dir(&obstruction).unwrap();
    let mut next = Journal::open(&dir);
    assert!(next.bundle().persistent);
    assert_eq!(next.bundle().reports.len(), 1);
    assert_eq!(next.bundle().reports[0].fault, Fault::WorkerExit);
    next.view(ViewEvent::Active {});
    drop(next);
    let third = Journal::open(&dir);
    assert_eq!(third.bundle().reports.len(), 2);
    assert_eq!(third.bundle().reports[1].fault, Fault::ShellExit);
    assert!(third.bundle().reports[1].snapshot.navigation_pending);
}

#[test]
fn competing_session_and_malformed_disk_input_cannot_fabricate_crashes() {
    let dir = location("lock");
    let mut primary = Journal::open(&dir);
    let secondary = Journal::open(&dir);
    assert!(!secondary.bundle().persistent);
    assert!(secondary.bundle().reports.is_empty());
    primary.close();
    drop(primary);
    fs::write(
        dir.join(FILE_NAME),
        b"{ broken data with project name and credentials",
    )
    .unwrap();
    let mut store = Journal::open(&dir);
    store.incident(Fault::RendererExit);
    assert_eq!(store.bundle().reports.len(), 1);
    assert!(!serde_json::to_string(&store.bundle())
        .unwrap()
        .contains("credentials"));
}
