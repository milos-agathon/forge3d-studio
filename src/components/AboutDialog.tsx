import { useState } from "react";
import { bridge } from "../bridge/env";
import { ModalBackdrop } from "./ModalBackdrop";
import { engineReadiness, engineVersionLabel } from "../state/engineLabel";
import { useSession } from "../state/session-context";
import { CloseIcon, ForgeMark } from "./icons";

/**
 * About Forge3D Studio.
 *
 * The shell knows its own version and the engine probe's outcome; everything
 * here is read from those, so the dialog cannot drift from the status bar.
 */
const LICENSE = "Apache-2.0 OR MIT";

// Credits for the sample data the starters ship. OpenStreetMap (ODbL), EU-DEM
// (Copernicus data policy) and the Esri land cover (CC BY 4.0) require them;
// USGS and USDA ask for theirs. scripts/phase-f/f02_licenses.json records how
// each source was identified, and the release check looks for these lines.
const DATA_CREDITS: Array<{ data: string; credit: string; sources?: string[] }> = [
  {
    data: "Places and railways (Mount Fuji, Luxembourg)",
    credit: "© OpenStreetMap contributors, available under the Open Database License (ODbL)",
    sources: ["https://www.openstreetmap.org/copyright", "https://opendatacommons.org/licenses/odbl/1-0/"],
  },
  {
    data: "Terrain (Luxembourg, Switzerland)",
    credit:
      "Produced using Copernicus data and information funded by the European Union - EU-DEM layers",
    sources: ["https://github.com/tilezen/joerd/blob/master/docs/attribution.md"],
  },
  {
    data: "Land cover (Switzerland)",
    credit: "Esri 10 m Annual Land Use/Land Cover by Impact Observatory, Microsoft and Esri (CC BY 4.0). Cropped and rendered in color.",
    sources: ["https://livingatlas.arcgis.com/landcover/", "https://creativecommons.org/licenses/by/4.0/"],
  },
  {
    data: "Terrain (Mount Fuji)",
    credit: "SRTM data courtesy of the U.S. Geological Survey.",
  },
  {
    data: "Terrain and imagery (Bryce Canyon)",
    credit:
      "3DEP data courtesy of the U.S. Geological Survey. NAIP imagery courtesy of the USDA Farm Service Agency.",
  },
];

const SHORTCUTS: Array<{ keys: string; action: string }> = [
  { keys: "F1", action: "Show help for the focused control, even when hints are off" },
  { keys: "Ctrl+K or /", action: "Open Command Forge" },
  { keys: "Alt+1–7", action: "Open a properties tab" },
  { keys: "V / G / R / S", action: "Select, move, rotate, scale" },
  { keys: "X or Del", action: "Delete selection" },
  { keys: "Shift+D", action: "Duplicate selection" },
  { keys: "0", action: "Toggle camera view" },
  { keys: "End / Numpad 1", action: "Set the camera from this view" },
  { keys: "N", action: "Toggle the properties sidebar" },
  { keys: "W A S D · Q E", action: "Fly the camera (fly mode)" },
  { keys: "Drag", action: "Look around in fly mode, orbit otherwise" },
  { keys: "Ctrl+Z / Ctrl+Shift+Z", action: "Undo / redo" },
  { keys: "Ctrl+S", action: "Save" },
  { keys: "Ctrl+O · Ctrl+N", action: "Open / new project" },
];

function LocalReports() {
  const [bundle, setBundle] = useState<Awaited<ReturnType<NonNullable<typeof bridge.supportReports>>>>();
  const [message, setMessage] = useState("");
  if (!bridge.supportReports) return null;
  const text = bundle ? JSON.stringify(bundle, null, 2) : "";
  const load = () => {
    setMessage("Reading local reports…");
    setBundle(undefined);
    bridge.supportReports?.().then(value => {
      setBundle(value);
      setMessage(value.reports.length ? "" : "No recorded failures.");
    }).catch(() => setMessage("Local reports are unavailable. You can continue working."));
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setMessage("Copied to the clipboard. Nothing was sent.");
    } catch {
      setMessage("Clipboard unavailable. Select the report text to copy it.");
    }
  };
  return (
    <details className="about__reports" onToggle={e => { if (e.currentTarget.open) load(); }}>
      <summary data-agent-id="about.reports">Local failure reports</summary>
      <p>Reports stay on this device. Review the build, graphics adapter, activity, memory and recovery details before sharing a copy.</p>
      {bundle && !bundle.persistent && <p role="alert">Storage unavailable. New reports last only until Studio closes.</p>}
      {bundle?.persistent && <p>The oldest reports expire when the file reaches {bundle.capBytes / 1024} KiB.</p>}
      {!!bundle?.reports.length && <>
        <pre data-agent-id="about.report-text" tabIndex={0} aria-label="Failure report contents">{text}</pre>
        <button data-agent-id="about.copy-reports" type="button" className="button" onClick={copy}>Copy reports</button>
      </>}
      <span role="status">{message}</span>
    </details>
  );
}

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const { info, engine } = useSession();

  return (
    <ModalBackdrop agentId="dialog.about" label="About Forge3D Studio"
      close={onClose} returnTo="menu.file">
      <div className="modal modal--about">
        <header className="modal__header">
          <h2><ForgeMark size={28} /> About Forge3D Studio</h2>
          <button
            data-agent-id="about.close"
            type="button"
            className="icon-button"
            aria-label="Close"
            onClick={onClose}
          >
            <CloseIcon size={14} />
          </button>
        </header>

        <dl className="about__facts">
          <div>
            <dt>Shell</dt>
            <dd>{info?.name ?? "Forge3D Studio"}</dd>
          </div>
          <div>
            <dt>Studio</dt>
            <dd className="mono">{info?.version ?? "—"}</dd>
          </div>
          <div>
            <dt>Engine</dt>
            <dd>{engineVersionLabel(engine)}</dd>
          </div>
          <div>
            <dt>Readiness</dt>
            <dd data-about-engine-readiness>{engineReadiness(engine)}</dd>
          </div>
          <div>
            <dt>Python</dt>
            <dd className="mono">{engine?.python ?? "—"}</dd>
          </div>
          <div>
            <dt>Native build</dt>
            <dd className="mono">
              {engine?.identity?.nativeExtensionSha256
                ? `${engine.identity.nativeExtensionSha256.slice(0, 16)}… (contract ${engine.contractVersion ?? "1.0.0"})`
                : "—"}
            </dd>
          </div>
          <div>
            <dt>Diagnostics</dt>
            <dd>{engine?.detail ?? "—"}</dd>
          </div>
          {engine?.remediation && (
            <div>
              <dt>Engine setup</dt>
              <dd data-engine-remediation>{engine.remediation}</dd>
            </div>
          )}
          <div>
            <dt>Backend</dt>
            <dd>{engine?.backend ?? "—"}</dd>
          </div>
          <div>
            <dt>Adapter</dt>
            <dd>{engine?.adapter ?? "—"}</dd>
          </div>
          <div>
            <dt>Device features</dt>
            <dd>{engine?.features?.length ? engine.features.length : "—"}</dd>
          </div>
          <div>
            <dt>License</dt>
            <dd>{LICENSE}</dd>
          </div>
        </dl>

        <LocalReports />
        <h3 className="about__heading">Keyboard shortcuts</h3>
        <table className="about__shortcuts">
          <tbody>
            {SHORTCUTS.map(({ keys, action }) => (
              <tr key={keys}>
                <td>
                  <kbd>{keys}</kbd>
                </td>
                <td>{action}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h3 className="about__heading" id="starter-credits">Sample data</h3>
        <table className="about__credits" data-about-data-credits aria-labelledby="starter-credits">
          <tbody>
            {DATA_CREDITS.map(({ data, credit, sources }) => (
              <tr key={data}>
                <td>{data}</td>
                <td>{credit}{sources?.map(source => <span className="about__source" key={source}>{source}</span>)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <footer className="modal__footer">
          <span className="hint">
            Rendering by the Forge3D engine (Rust + WebGPU) through the Tauri shell.
          </span>
          <button data-agent-id="about.done" type="button" className="button" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </ModalBackdrop>
  );
}
