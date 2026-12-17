import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { bridge } from "./bridge/env";
import { SessionProvider } from "./state/session";
import { initialTier, resolveBudget } from "./state/performanceProfile";
import { keepDeviceReady } from "./viewport/webgpuWarmup";
import "./fonts.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root is missing from index.html");

// Scene opening waits for the WebGPU pipelines (P01). Start compiling them
// before React mounts. App keeps the same device ready, or releases it when the
// stored renderer is Compatibility; both settings are read synchronously here.
if (bridge.kind === "tauri") {
  let renderer: string | null = null;
  try { renderer = localStorage.getItem("studio.viewport.renderer"); } catch { /* Storage is optional. */ }
  if (renderer !== "compatibility" && renderer !== "three") keepDeviceReady(resolveBudget(initialTier()).power);
}

createRoot(root).render(
  <StrictMode>
    {bridge.kind === "tauri" ? (
      <SessionProvider>
        <App />
      </SessionProvider>
    ) : (
      <div className="app">
        <main className="workspace workspace--empty">
          <div className="empty">
            <div className="empty__card">
              <span className="empty__mark" aria-hidden="true">
                F3
              </span>
              <h1>Forge3D Studio</h1>
              <p className="empty__lede">
                This page only works inside the desktop shell, where projects,
                files and the renderer live.
              </p>
              <p className="hint hint--boxed">
                Start it with <code>npm run tauri:dev</code>.
              </p>
            </div>
          </div>
        </main>
      </div>
    )}
  </StrictMode>,
);
