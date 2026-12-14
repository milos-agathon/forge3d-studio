import { ModalBackdrop } from "./ModalBackdrop";
import { downloadLabel } from "../state/starterDownload";
import { useSession } from "../state/session-context";
import { CloseIcon } from "./icons";
import { DatasetGallery } from "./DatasetGallery";
import { RemoteDemDialog } from "./RemoteDemDialog";

function metres(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return `${Math.round(value).toLocaleString()} m`;
}

/**
 * Starter-scene picker. Creating a project is a decision, not a keystroke, and
 * the two bundled DEMs are very different subjects (a 4 km amphitheatre vs a
 * 353 km country), so it earns a dialog.
 */
export function NewProjectDialog() {
  const { newProjectOpen, presets, starterTransfer, downloadStarter, cancelStarterDownload, actions, busy } = useSession();
  if (!newProjectOpen) return null;

  return (
    <ModalBackdrop agentId="dialog.new" label="New project"
      close={actions.dismissNewProject} returnTo="menu.file">
      <div className="modal">
        <header className="modal__header">
          <h2>New project</h2>
          <button
            data-agent-id="new.close"
            type="button"
            className="icon-button"
            aria-label="Cancel"
            onClick={actions.dismissNewProject}
          >
            <CloseIcon size={14} />
          </button>
        </header>

        <p className="hint" role="status">
          {starterTransfer?.message ?? "Select a local scene to open it. Download missing files once for offline use."}
        </p>
        {starterTransfer?.pending && <button type="button" className="button" data-agent-id="starter.cancel.dialog"
          disabled={starterTransfer.cancelling} onClick={() => void cancelStarterDownload()}>Cancel download</button>}

        {starterTransfer?.pending && (
          <button type="button" className="button" data-agent-id="starter.cancel.dialog"
            onClick={() => void cancelStarterDownload()}>Cancel download</button>
        )}
        <div className="preset-grid">
          {presets.map((preset) => (
            <button
              data-agent-id={`new.preset.${preset.id}`}
              key={preset.id}
              type="button"
              className="preset"
              disabled={busy || starterTransfer?.pending || (!preset.available && !preset.downloadBytes)}
              onClick={() => void (preset.available ? actions.createProject(preset.id) : downloadStarter(preset.id))}
              title={preset.description}
            >
              <span className="preset__name">{preset.name}</span>
              <span className="preset__desc">{preset.description}</span>
              <span className="preset__meta mono">
                {preset.grid ? `${preset.grid[0]} × ${preset.grid[1]} px` : "—"}
                {preset.elevationRange
                  ? ` · ${metres(preset.elevationRange[0])}–${metres(preset.elevationRange[1])}`
                  : ""}
              </span>
              {!preset.available && (
                <span className="preset__meta">
                  {[downloadLabel(preset, starterTransfer), preset.reason].filter(Boolean).join(" · ") || "Data unavailable"}
                </span>
              )}
            </button>
          ))}

          <button
            data-agent-id="new.empty"
            type="button"
            className="preset preset--empty"
            disabled={busy}
            onClick={() => void actions.createProject("empty")}
          >
            <span className="preset__name">Empty scene</span>
            <span className="preset__desc">
              Camera, sun, and a cube — for testing mesh import and tools
            </span>
            <span className="preset__meta mono">no DEM</span>
          </button>
        </div>

        <DatasetGallery
          onPick={(presetId) => void actions.createProject(presetId)}
          disabled={busy}
        />

        <RemoteDemDialog />

        <footer className="modal__footer">
          <span className="hint">
            {presets.length === 0
              ? "Checking local files…"
              : `${presets.filter((preset) => preset.available).length} local scenes available`}
          </span>
          <button data-agent-id="new.cancel" type="button" className="button" onClick={actions.dismissNewProject}>
            Cancel
          </button>
        </footer>
      </div>
    </ModalBackdrop>
  );
}
