import { initialTier, resolveBudget } from "./state/performanceProfile";
import { keepDeviceReady } from "./viewport/webgpuWarmup";
import "./fonts.css";
import "./styles.css";

// Request the adapter before fetching and evaluating React and App.
// Keep this entry free of the bridge implementation and viewport graph.
if ("__TAURI_INTERNALS__" in window) {
  let renderer: string | null = null;
  try { renderer = localStorage.getItem("studio.viewport.renderer"); } catch { /* Storage is optional. */ }
  if (renderer !== "compatibility" && renderer !== "three") keepDeviceReady(resolveBudget(initialTier()).power);
}

void import("./main");
