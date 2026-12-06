import { useEffect, useRef, useState } from "react";

import { useSession } from "../state/session-context";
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
  compatibilityFallback,
  onCompatibilityFallback,
  onRetryWebGpu,
}: {
  workspace: "scene" | "cartography";
  renderer: RendererPreference;
  onRenderer(renderer: RendererPreference): void;
  compatibilityFallback: boolean;
  onCompatibilityFallback(enabled: boolean): void;
  onRetryWebGpu(): void;
  onWorkspace(workspace: "scene" | "cartography"): void;
}) {
  const { state, actions, busy } = useSession();
  const [menuOpen, setMenuOpen] = useState<"file" | "view" | false>(false);
  const viewMenuRef = useRef<HTMLDivElement>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !viewMenuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", escape);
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
            <button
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
        <button type="button" className={`menu__button ${menuOpen === "view" ? "is-open" : ""}`}
          aria-haspopup="menu" aria-expanded={menuOpen === "view"}
          onClick={() => setMenuOpen(open => open === "view" ? false : "view")}>View</button>
        {menuOpen === "view" && (
          <div className="menu__dropdown" role="menu" aria-label="Viewport renderer">
            <span className="menu__heading">Viewport renderer</span>
            {([
              ["auto", "Auto"], ["forge3d-web", "forge3d-web"], ["three", "three.js"],
              ["compatibility", "Compatibility editor"],
            ] as const).map(([value, label]) => (
              <button key={value} type="button" role="menuitemradio" aria-checked={renderer === value}
                onClick={() => { onRenderer(value); setMenuOpen(false); }}>
                {label}
                {renderer === value && <kbd aria-hidden="true">✓</kbd>}
              </button>
            ))}
            <div className="menu__separator" />
            <button type="button" role="menuitemcheckbox" aria-checked={compatibilityFallback}
              onClick={() => { onCompatibilityFallback(!compatibilityFallback); setMenuOpen(false); }}>
              Use Compatibility editor for fallback
              {compatibilityFallback && <kbd aria-hidden="true">✓</kbd>}
            </button>
            <button type="button" role="menuitem" disabled={!state}
              onClick={() => { onRetryWebGpu(); setMenuOpen(false); }}>
              Retry WebGPU
            </button>
          </div>
        )}
      </div>

      <div className="segmented" role="tablist" aria-label="Workspace">
        <button
          type="button"
          role="tab"
          aria-selected={workspace === "scene"}
          className={workspace === "scene" ? "is-active" : ""}
          onClick={() => onWorkspace("scene")}
        >
          Scene
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspace === "cartography"}
          className={workspace === "cartography" ? "is-active" : ""}
          onClick={() => onWorkspace("cartography")}
        >
          Cartography
        </button>
      </div>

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
          type="button"
          className="icon-button"
          disabled={!state?.canUndo || busy}
          title={state?.canUndo ? `Undo ${state.undoLabel} (Ctrl+Z)` : "Nothing to undo"}
          onClick={() => void actions.undo()}
        >
          <UndoIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          disabled={!state?.canRedo || busy}
          title={state?.canRedo ? `Redo ${state.redoLabel} (Ctrl+Shift+Z)` : "Nothing to redo"}
          onClick={() => void actions.redo()}
        >
          <RedoIcon />
        </button>
        <button
          type="button"
          className="button button--render"
          disabled={!state || busy}
          title="Render a full-resolution still — choose where to save it"
          onClick={() => void actions.renderStill()}
        >
          Render
        </button>
        <button
          type="button"
          className="button button--primary"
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
