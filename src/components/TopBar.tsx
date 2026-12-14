import { useEffect, useRef, useState } from "react";

import { useSession } from "../state/session-context";
import { previewProfile } from "../state/performanceProfile";
import {
  FileIcon,
  FolderIcon,
  ForgeMark,
  RedoIcon,
  SaveIcon,
  UndoIcon,
} from "./icons";
import type { RendererPreference } from "../viewport/forge3dWebMapping";
import { AboutDialog } from "./AboutDialog";

export function TopBar({
  workspace,
  onWorkspace,
  renderer,
  onRenderer,
  onRetryWebGpu, onCommand, showHints, onHints,
  sidebarOpen, onSidebar, compactTreeOpen, onCompactTree,
}: {
  onCommand(): void; showHints: boolean; onHints(): void;
  sidebarOpen: boolean; onSidebar(): void;
  compactTreeOpen: boolean; onCompactTree(): void;
  workspace: "scene" | "cartography";
  renderer: RendererPreference;
  onRenderer(renderer: RendererPreference): void;
  onRetryWebGpu(): void;
  onWorkspace(workspace: "scene" | "cartography"): void;
}) {
  const { tier, setTier, requestedResolution, state, actions, busy } = useSession();
  const profile = previewProfile(tier, requestedResolution);
  const [menuOpen, setMenuOpen] = useState<"file" | "view" | false>(false);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const menu = (menuOpen === "file" ? menuRef : viewMenuRef).current;
    const items = () => [...menu?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:enabled') ?? []]
      .filter(item => item.getClientRects().length);
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !viewMenuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const navigate = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false);
        menu?.querySelector("button")?.focus();
        return;
      }
      const buttons = items();
      const index = buttons.findIndex(button => button === document.activeElement);
      if (!buttons.length || (event.key !== "ArrowDown" && event.key !== "ArrowUp" &&
        event.key !== "Home" && event.key !== "End")) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : index < 0 ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", navigate);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", navigate);
    };
  }, [menuOpen]);

  const project = state?.project;
  const fileName = state?.path?.split(/[\\/]/).pop();
  const saveRequiresCopy = state?.terrainCompatibility?.saveRequiresCopy ?? false;

  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand__mark" aria-hidden="true">
          <ForgeMark />
        </span>
        <span className="brand__name">Forge3D</span>
        <span className="brand__product">Studio</span>
      </div>

      <div className="menu" ref={menuRef}>
        <button
          data-agent-id="menu.file"
          type="button"
          className={`menu__button ${menuOpen === "file" ? "is-open" : ""}`}
          onClick={() => setMenuOpen((open) => open === "file" ? false : "file")}
          aria-haspopup="menu"
          aria-expanded={menuOpen === "file"}
        >
          File
        </button>
        {menuOpen === "file" && (
          <div className="menu__dropdown" role="menu">
            <button data-agent-id="file.undo" type="button" className="menu__compact" role="menuitem" disabled={!state?.canUndo || busy}
              onClick={() => { setMenuOpen(false); void actions.undo(); }}>Undo</button>
            <button data-agent-id="file.redo" type="button" className="menu__compact" role="menuitem" disabled={!state?.canRedo || busy}
              onClick={() => { setMenuOpen(false); void actions.redo(); }}>Redo</button>
            <button
              data-agent-id="file.new"
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                actions.requestNewProject();
              }}
            >
              <FileIcon size={14} /> New project
              <kbd>Ctrl N</kbd>
            </button>
            <button
              data-agent-id="file.open"
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void actions.openProject();
              }}
            >
              <FolderIcon size={14} /> Open…
              <kbd>Ctrl O</kbd>
            </button>
            <div className="menu__separator" />
            <button
              data-agent-id="file.save"
              type="button"
              role="menuitem"
              disabled={!state || saveRequiresCopy}
              title={saveRequiresCopy ? "Use Save As to preserve the original file" : undefined}
              onClick={() => {
                setMenuOpen(false);
                void actions.saveProject(false);
              }}
            >
              <SaveIcon size={14} /> Save
              <kbd>Ctrl S</kbd>
            </button>
            <button
              data-agent-id="file.save-as"
              type="button"
              role="menuitem"
              disabled={!state}
              onClick={() => {
                setMenuOpen(false);
                void actions.saveProject(true);
              }}
            >
              <SaveIcon size={14} /> Save as…
              <kbd>Ctrl ⇧ S</kbd>
            </button>
            <div className="menu__separator" />
            <button
              data-agent-id="file.about"
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                setAboutOpen(true);
              }}
            >
              About Forge3D Studio
            </button>
            <div className="menu__separator" />
            <button
              data-agent-id="file.close"
              type="button"
              role="menuitem"
              disabled={!state}
              onClick={() => {
                setMenuOpen(false);
                void actions.closeProject();
              }}
            >
              Close project
            </button>
          </div>
        )}
      </div>

      <div className="menu" ref={viewMenuRef}>
        <button data-agent-id="menu.view" type="button" className={`menu__button ${menuOpen === "view" ? "is-open" : ""}`}
          aria-haspopup="menu" aria-expanded={menuOpen === "view"}
          onClick={() => setMenuOpen(open => open === "view" ? false : "view")}>View</button>
        {menuOpen === "view" && (
          <div className="menu__dropdown" role="menu" aria-label="Viewport renderer">
            <button data-agent-id="view.objects" type="button" className="menu__compact" role="menuitemcheckbox" aria-checked={compactTreeOpen}
              disabled={!state} onClick={() => { onCompactTree(); setMenuOpen(false); }}>
              {workspace === "scene" ? "Objects" : "Layers"}
            </button>
            <button data-agent-id="view.properties" type="button" role="menuitemcheckbox" aria-checked={sidebarOpen} disabled={!state}
              onClick={() => { onSidebar(); setMenuOpen(false); }}>Properties</button>
            <span className="menu__heading">Viewport renderer</span>
            {([
              ["auto", "Auto"], ["forge3d-web", "forge3d-web"],
              ["compatibility", "Compatibility editor"],
            ] as const).map(([value, label]) => (
              <button data-agent-id={`view.renderer.${value}`} key={value} type="button" role="menuitemradio" aria-checked={renderer === value}
                onClick={() => { onRenderer(value); setMenuOpen(false); }}>
                {label}
                {renderer === value && <kbd aria-hidden="true">✓</kbd>}
              </button>
            ))}
            <div className="menu__separator" />
            <button data-agent-id="view.retry-webgpu" type="button" role="menuitem" disabled={!state}
              onClick={() => { onRetryWebGpu(); setMenuOpen(false); }}>
              Retry WebGPU
            </button>
            <div className="menu__separator" />
            <span className="menu__heading">Performance</span>
            <p className="menu__profile-detail" id="preview-limits" data-agent-id="profile.limits">
              <strong>Requested {{auto: "Auto", high: "High", eco: "Eco"}[tier]} · Effective {profile.effective === "eco" ? "Eco" : "High"}</strong>
              <br />{profile.reason === "pending" ? "Auto uses High while device qualification is pending." : "Manual preview setting."}
              {" "}Export settings stay unchanged.
              <br />DPR ≤ {profile.maxDpr}× · drapes ≤ {profile.drape} px
              <br />Local grid {profile.localGrid} (requested {profile.requestedGrid}, max {profile.gridLimit})
              <br />Remote grids {profile.remote.join(" / ")}
              <br />Compatibility pixels, moving / idle
              <br />{profile.moving.toLocaleString("en-US")} / {profile.idle.toLocaleString("en-US")}
              <br />WebGPU stays at a steady size · {profile.adapter} preference · {profile.runtimeMiB} MiB budget
              <br />Overlay cache ≤ {profile.cacheEntries} · {profile.cacheMiB} MiB
              <br />Idle timer {profile.timeoutSeconds ? profile.timeoutSeconds + " s outside Rendered mode" : "off"}
            </p>
            {(["auto", "eco", "high"] as const).map(item =>
              <button key={item} role="menuitemradio" aria-checked={tier === item} aria-describedby={tier === item ? "preview-limits" : undefined}
                data-agent-id={"profile-"+item} onClick={() => { setTier(item); setMenuOpen(false); }}>
                {{ auto: "Auto (High)", eco: "Eco · lower memory", high: "High" }[item]}
                {tier === item && <kbd aria-hidden="true">✓</kbd>}
              </button>)}
            <button data-agent-id="view.hints" role="menuitemcheckbox" aria-checked={showHints} onClick={onHints}>
              Show parameter hints {showHints && <kbd aria-hidden="true">✓</kbd>}
            </button>
          </div>
        )}
      </div>

      <div className="segmented" role="tablist" aria-label="Workspace" ref={workspaceRef}
        onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? "scene" : event.key === "End" ? "cartography"
            : workspace === "scene" ? "cartography" : "scene";
          onWorkspace(next);
          workspaceRef.current?.querySelector<HTMLButtonElement>("#workspace-tab-" + next)?.focus();
        }}>
        <button
          data-agent-id="workspace.scene"
          type="button"
          role="tab"
          id="workspace-tab-scene"
          aria-controls={state ? "workspace-panel" : undefined}
          tabIndex={workspace === "scene" ? 0 : -1}
          aria-selected={workspace === "scene"}
          className={workspace === "scene" ? "is-active" : ""}
          onClick={() => onWorkspace("scene")}
        >
          Scene
        </button>
        <button
          data-agent-id="workspace.cartography"
          type="button"
          role="tab"
          id="workspace-tab-cartography"
          aria-controls={state ? "workspace-panel" : undefined}
          tabIndex={workspace === "cartography" ? 0 : -1}
          aria-selected={workspace === "cartography"}
          className={workspace === "cartography" ? "is-active" : ""}
          onClick={() => onWorkspace("cartography")}
        >
          Cartography
        </button>
      </div>

      <button type="button" className="command-trigger" aria-label="Command Forge" aria-keyshortcuts="Control+k /" data-agent-id="open-command-forge" onClick={onCommand}>
        <span aria-hidden="true" className="mono">&gt;_</span><span>Command Forge</span><kbd>Ctrl K</kbd>
      </button>
      <div className="project-identity">
        {project ? (
          <>
            <span className="project-name">{project.name}</span>
            <span className={`dot ${state?.dirty ? "dot--dirty" : "dot--saved"}`} aria-hidden="true" />
            <span className="project-meta">
              {state?.dirty ? "unsaved changes" : state?.path ? "saved" : "not saved yet"}
            </span>
            {fileName && <span className="project-path mono">{fileName}</span>}
          </>
        ) : (
          <span className="project-meta">No project open</span>
        )}
      </div>

      <div className="topbar__actions">
        <button
          data-agent-id="toolbar.undo"
          type="button"
          className="icon-button"
          aria-label="Undo"
          disabled={!state?.canUndo || busy}
          title={state?.canUndo ? `Undo ${state.undoLabel} (Ctrl+Z)` : "Nothing to undo"}
          onClick={() => void actions.undo()}
        >
          <UndoIcon />
        </button>
        <button
          data-agent-id="toolbar.redo"
          type="button"
          className="icon-button"
          aria-label="Redo"
          disabled={!state?.canRedo || busy}
          title={state?.canRedo ? `Redo ${state.redoLabel} (Ctrl+Shift+Z)` : "Nothing to redo"}
          onClick={() => void actions.redo()}
        >
          <RedoIcon />
        </button>
        <button
          type="button"
          className="button button--render" data-agent-id="render-still"
          disabled={!state || busy}
          title="Render a full-resolution still — choose where to save it"
          onClick={() => void actions.renderStill()}
        >
          Render
        </button>
        <button
          type="button"
          className="button" data-agent-id="save-project"
          disabled={!state || busy}
          title={saveRequiresCopy ? "Save as… (Ctrl+Shift+S)" : "Save (Ctrl+S)"}
          onClick={() => void actions.saveProject(saveRequiresCopy)}
        >
          <SaveIcon size={14} /> {saveRequiresCopy ? "Save as…" : "Save"}
        </button>
      </div>

      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)} />}
    </header>
  );
}
