import { isEditable } from "./state/shortcuts";
import { bridge } from "./bridge/env";
import { useKeyboardHints } from "./components/keyboardHints";
import { useEffect, useState } from "react";

import { EmptyState } from "./components/EmptyState";
import { LayerStack } from "./components/Cartography";
import { CommandForge } from "./components/CommandForge";
import { TABS, SettingsSidebar, type PropsTab } from "./components/Sidebar";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { RecoveryBanner } from "./components/RecoveryBanner";
import { RenderQueue } from "./components/RenderQueue";
import { SceneTree } from "./components/SceneTree";
import { StatusBar } from "./components/StatusBar";
import { TopBar } from "./components/TopBar";
import { Viewport3D } from "./viewport/Viewport3D";
import type { RendererPreference } from "./viewport/forge3dWebMapping";
import { keepLauncherDeviceReady } from "./bridge/initialSession";
import { CloseIcon } from "./components/icons";
import { useSession } from "./state/session-context";
import { terrainCompatibilityMessages } from "./state/terrainCompatibility";

const rendererPreferenceKey = "studio.viewport.renderer";

export default function App() {
  const { state, error, notice, actions, budget } = useSession();
  useEffect(() => {
    bridge.health?.({ type: "ready" });
  }, []);
  const compatibility = state?.terrainCompatibility;
  // Properties sidebar visibility (N). UI state, like the timeline.
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [compactTreeOpen, setCompactTreeOpen] = useState(false);
  // The two workspaces: the scene (objects, materials, light) and the
  // cartography (the map's layer stack and the layer being edited).
  const [workspace, setWorkspace] = useState<"scene" | "cartography">("scene");
  const [rendererPreference, setRendererPreference] = useState<RendererPreference>(() => {
    try {
      const saved = localStorage.getItem(rendererPreferenceKey);
      if (saved === "three") return "compatibility";
      if (saved === "forge3d-web" || saved === "compatibility") return saved;
    } catch { /* Storage may be disabled. */ }
    return "auto";
  });
  useEffect(() => {
    try {
      if (localStorage.getItem(rendererPreferenceKey) === "three") {
        localStorage.setItem(rendererPreferenceKey, "compatibility");
      }
    } catch { /* Session preference still applies. */ }
  }, []);
  useEffect(() => {
    if (rendererPreference === "compatibility") { keepLauncherDeviceReady(undefined); return; }
    // The controls paint first. Device creation blocks the GPU process briefly.
    const idle = requestIdleCallback(() => keepLauncherDeviceReady(budget.power), { timeout: 1000 });
    return () => cancelIdleCallback(idle);
  }, [rendererPreference, budget.power]);
  const [rendererStatus, setRendererStatus] = useState("");
  const [webGpuRetry, setWebGpuRetry] = useState(0);
  const chooseRenderer = (value: RendererPreference) => {
    setRendererPreference(value);
    try { localStorage.setItem(rendererPreferenceKey, value); } catch { /* Session preference still applies. */ }
  };
  const retryWebGpu = () => {
    if (rendererPreference === "compatibility") chooseRenderer("forge3d-web");
    setWebGpuRetry(retry => retry + 1);
  };
  const cartography = workspace === "cartography";
  // One flag for both banner mounts (start screen, viewport): Restore swaps
  // the one for the other, and the snapshot stays on disk after restoring.
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const dismissRecovery = () => setRecoveryDismissed(true);

  const [palette, setPalette] = useState(false);
  const [shown, setShown] = useState<PropsTab>(() => {
    try { return TABS.find(t => t.id === localStorage.getItem("studio.propsTab"))?.id ?? "render"; }
    catch { return "render"; }
  });
  const [showHints, setShowHints] = useState(() => {
    try { return localStorage.getItem("studio.ui.hints") !== "off"; } catch { return true; }
  });
  useKeyboardHints(showHints);
  const selectTab = (tab: PropsTab) => {
    setShown(tab);
    setSidebarOpen(true);
    try { localStorage.setItem("studio.propsTab", tab); } catch { /* Optional preference. */ }
  };
  const openPalette = () => setPalette(true);
  useKeyboardShortcuts({ sidebarOpen, setSidebarOpen, selectTab, openPalette });

  return (
    <div className={showHints ? "app" : "app app--quiet"} data-profile={budget.eco ? "eco" : "high"}>
      <TopBar workspace={workspace} onWorkspace={next => {
        if (next !== workspace && next === "cartography") selectTab("map");
        setWorkspace(next);
        if (window.matchMedia("(max-width: 760px)").matches) setCompactTreeOpen(true);
      }} onCommand={openPalette} showHints={showHints} onHints={() => {
        setShowHints(!showHints);
        try { localStorage.setItem("studio.ui.hints", showHints ? "off" : "on"); } catch { /* Optional preference. */ }
      }} sidebarOpen={sidebarOpen} onSidebar={() => setSidebarOpen(open => !open)}
        compactTreeOpen={compactTreeOpen} onCompactTree={() => setCompactTreeOpen(open => !open)}
        renderer={rendererPreference} onRenderer={chooseRenderer}
        onRetryWebGpu={retryWebGpu} />

      <main
        className={`workspace${state ? "" : " workspace--empty"}${
          state && !sidebarOpen ? " workspace--no-props" : ""
        }`}
      >
        {state ? (
          <>
            <aside data-agent-id="workspace.tree" className={"workspace__panel workspace__panel--left" + (compactTreeOpen ? " workspace__panel--compact-open" : "")}
              id="workspace-panel" role="tabpanel" aria-labelledby={"workspace-tab-" + workspace}>
              {cartography ? <LayerStack /> : <SceneTree />}
            </aside>
            <section className="workspace__center">
              <RecoveryBanner dismissed={recoveryDismissed} onDismiss={dismissRecovery} />
              {compatibility && (
                <div className="terrain-compatibility" role="status" tabIndex={0} aria-label="Terrain compatibility"
                  data-agent-id="terrain.compatibility" data-terrain-compatibility={compatibility.reason}>
                  <span>{terrainCompatibilityMessages[compatibility.reason].notice}
                    {compatibility.saveRequiresCopy && " Use Save As to preserve the original file."}</span>
                </div>
              )}
              <Viewport3D preference={rendererPreference} webGpuRetry={webGpuRetry} onBackend={setRendererStatus} />
              <RenderQueue />
            </section>
            {sidebarOpen && (
              <aside className="workspace__panel workspace__panel--right">
                <SettingsSidebar shown={shown} select={selectTab} />
              </aside>
            )}
          </>
        ) : (
          // One column the card's width: as two grid items the banner was
          // squeezed into a narrow strip beside the card.
          <div className="empty-stack">
            <RecoveryBanner dismissed={recoveryDismissed} onDismiss={dismissRecovery} />
            <EmptyState onCommand={openPalette} />
          </div>
        )}
      </main>

      <StatusBar viewport={state ? rendererStatus : ""} />
      <NewProjectDialog />
      {palette && <CommandForge close={() => setPalette(false)} selectTab={selectTab} />}

      <div className="toast-stack">
        {error && (
          <div className="toast toast--error" role="alert">
            <span>{error}</span>
            <button
              data-agent-id="error.dismiss"
              type="button"
              className="toast__close"
              aria-label="Dismiss error"
              onClick={actions.dismissError}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        )}
        {notice && <div className="toast" role="status">{notice}</div>}
      </div>
    </div>
  );
}

function useKeyboardShortcuts({
  sidebarOpen,
  setSidebarOpen, selectTab, openPalette,
}: {
  selectTab(tab: PropsTab): void;
  openPalette(): void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
}) {
  const {
    actions,
    setTool,
    cameraView,
    setCameraView,
    flyMode,
    setFlyMode,
  } = useSession();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing ||
          document.querySelector('dialog[open], [aria-modal="true"], [role="menu"], :popover-open')) return;
      const editing = isEditable(event.target);
      if (!event.altKey && !event.shiftKey && ((event.ctrlKey || event.metaKey)
          ? event.key.toLowerCase() === "k" : !editing && event.key === "/")) {
        event.preventDefault();
        openPalette();
        return;
      }
      if (editing) return;
      if (event.altKey) {
        if (!event.ctrlKey && !event.metaKey && !event.shiftKey && /^[1-7]$/.test(event.key)) {
          event.preventDefault();
          const tab = TABS[Number(event.key)-1].id;
          selectTab(tab);
          requestAnimationFrame(() => document.getElementById("props-tab-" + tab)?.focus());
        }
        return;
      }

      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();

      if (!mod) {
        if (event.key === "Escape") {
          if (flyMode) setFlyMode(false);
          else if (cameraView) setCameraView(false);
          else void actions.select([]);
          return;
        }
        if (event.key === "0") {
          // Blender's camera-view toggle; numpad 0 reports the same key.
          setCameraView(!cameraView);
          return;
        }
        // Movement keys belong to the fly camera while it owns the viewport.
        if (flyMode) return;
        if (key === "n") {
          // Blender's properties sidebar toggle.
          setSidebarOpen(!sidebarOpen);
          return;
        }
        // Blender-style manipulation tools and object actions.
        switch (key) {
          case "v":
            setTool("select");
            return;
          case "g":
            setTool("move");
            return;
          case "r":
            setTool("rotate");
            return;
          case "s":
            setTool("scale");
            return;
          case "x":
          case "delete":
          case "backspace":
            event.preventDefault();
            void actions.deleteSelection();
            return;
          case "d":
            if (event.shiftKey) {
              event.preventDefault();
              void actions.duplicateSelection();
            }
            return;
          default:
            return;
        }
      }

      switch (event.key.toLowerCase()) {
        case "z":
          event.preventDefault();
          void (event.shiftKey ? actions.redo() : actions.undo());
          break;
        case "y":
          event.preventDefault();
          void actions.redo();
          break;
        case "s":
          event.preventDefault();
          void actions.saveProject(event.shiftKey);
          break;
        case "o":
          event.preventDefault();
          void actions.openProject();
          break;
        case "n":
          event.preventDefault();
          actions.requestNewProject();
          break;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    actions,
    cameraView,
    setCameraView,
    setTool,
    flyMode,
    setFlyMode,
    sidebarOpen,
    setSidebarOpen, selectTab, openPalette,
  ]);
}
