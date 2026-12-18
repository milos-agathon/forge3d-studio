import { initialTier, resolveBudget } from "./state/performanceProfile";
import { keepLauncherDeviceReady } from "./bridge/initialSession";
import "./fonts.css";
import "./styles.css";

// Overlap the launcher request with fetching and evaluating React and App.
// Keep this entry free of the bridge implementation and viewport graph.
if ("__TAURI_INTERNALS__" in window) {
  let renderer: string | null = null;
  try { renderer = localStorage.getItem("studio.viewport.renderer"); } catch { /* Storage is optional. */ }
  if (renderer !== "compatibility" && renderer !== "three") keepLauncherDeviceReady(resolveBudget(initialTier()).power);
}

void import("./main");
