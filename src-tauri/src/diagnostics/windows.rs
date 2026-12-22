use super::{Diagnostics, Fault};
use std::mem::size_of;
use webview2_com::Microsoft::Web::WebView2::Win32::*;
use webview2_com::ProcessFailedEventHandler;
use windows_sys::Win32::{
    Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW, DISPLAY_DEVICE_PRIMARY_DEVICE},
    System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        Threading::GetCurrentProcess,
    },
};

pub(super) fn private_bytes() -> Option<u64> {
    let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    let mut usage = PROCESS_MEMORY_COUNTERS_EX {
        cb: size,
        ..Default::default()
    };
    // SAFETY: the pseudo handle refers only to the current process. The EX
    // structure extends PROCESS_MEMORY_COUNTERS and its full size is supplied.
    let ok = unsafe { GetProcessMemoryInfo(GetCurrentProcess(), (&raw mut usage).cast(), size) };
    (ok != 0).then_some(usage.PrivateUsage as u64)
}

pub(super) fn display_adapter() -> Option<[u16; 2]> {
    for index in 0..32 {
        let mut info = DISPLAY_DEVICEW {
            cb: size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        // SAFETY: null selects display adapters. The initialized buffer is
        // valid for one DISPLAY_DEVICEW and lives for the duration of the call.
        if unsafe { EnumDisplayDevicesW(std::ptr::null(), index, &mut info, 0) } == 0 {
            break;
        }
        if info.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE == 0 {
            continue;
        }
        let pci = String::from_utf16_lossy(&info.DeviceID).to_ascii_uppercase();
        let code = |prefix| u16::from_str_radix(pci.split_once(prefix)?.1.get(..4)?, 16).ok();
        // Keep only PCI vendor and model. Never persist an instance ID.
        return Some([code("VEN_")?, code("DEV_")?]);
    }
    None
}

impl Diagnostics {
    pub(crate) fn observe_webview(&self, window: tauri::WebviewWindow) {
        let weak = std::sync::Arc::downgrade(&self.0);
        let result = window.with_webview(move |webview| {
            // SAFETY: Tauri runs this on WebView2's owning UI thread. WebView2
            // holds the handler for the lifetime of this view, with a weak
            // reference back to the journal. No COM pointer escapes the callback.
            unsafe {
                let Ok(view) = webview.controller().CoreWebView2() else {
                    return;
                };
                let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
                    let Some(owner) = weak.upgrade() else {
                        return Ok(());
                    };
                    let Some(args) = args else {
                        return Ok(());
                    };
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    args.ProcessFailedKind(&mut kind)?;
                    if let Ok(mut journal) = owner.lock() {
                        match kind {
                            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                            | COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
                                journal.incident(Fault::RendererExit)
                            }
                            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => {
                                journal.incident(Fault::GpuLoss)
                            }
                            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => {
                                let elapsed = journal.progress.elapsed();
                                journal.check_stall(elapsed)
                            }
                            _ => {}
                        }
                    }
                    Ok(())
                }));
                if view.add_ProcessFailed(&handler, &mut 0).is_err() {
                    log::warn!("WebView2 failure observer unavailable");
                }
            }
        });
        if result.is_err() {
            log::warn!("WebView2 unavailable for diagnostics");
        }
    }
}
