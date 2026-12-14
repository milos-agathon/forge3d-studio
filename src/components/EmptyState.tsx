import { useEffect } from "react";
import { engineSummaryLabel } from "../state/engineLabel";
import { downloadLabel, starterDigit, starterTitle } from "../state/starterDownload";
import { useSession } from "../state/session-context";
import { isEditable } from "../state/shortcuts";
import { FileIcon, FolderIcon, ForgeMark } from "./icons";

const starters = [
  ["bryce", "Bryce Canyon"], ["swiss", "Swiss Alps"], ["swiss-landcover", "Swiss land cover"],
  ["luxembourg-rail", "Luxembourg rail"], ["fuji-labels", "Mount Fuji"], ["empty", "Empty scene"],
];

function Relief({ index }: { index: number }) {
  return <svg className="starter-art" viewBox="0 0 80 44" aria-hidden="true">
    {index === 5 ? <path d="M29 22h22 M40 11v22" stroke="currentColor" /> :
      Array.from({ length: 11 }, (_, j) => <polyline key={j} fill="none" stroke="currentColor" strokeWidth=".95"
        points={Array.from({ length: 81 }, (_, x) => {
          const peak = index === 4 ? 19 * Math.exp(-Math.abs(x-40-j*.3)/12)
            : index === 2 ? 7*Math.sin(x*.19-j*.12)+3*Math.cos(x*.5)+Math.floor(x/25) : index === 3 ? 3 * Math.cos(x*.17) : index === 0 ? 3 * Math.round(Math.sin(x*.48+j*.04))+3*Math.sin(x*.18)
            : 8*Math.sin(x*.09+j*.17)+4*Math.cos(.33*x-j*.18)+Math.sin(x*1.19);
          return x + "," + (18+j*1.65-peak).toFixed(1);
        }).join(" ")} />)}
  </svg>;
}

export function EmptyState({ onCommand }: { onCommand(): void }) {
  const { actions, info, engine, presets, starterTransfer, downloadStarter, cancelStarterDownload, busy, newProjectOpen, tier } = useSession();
  const available = (id: string) => id === "empty" || presets.some(p => p.id === id && p.available);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const index = starterDigit(e, busy || newProjectOpen || !!starterTransfer?.pending);
      if (index === undefined || isEditable(e.target) || document.querySelector('dialog[open], [aria-modal="true"], [role="menu"]')) return;
      const id = starters[index]?.[0];
      if (id && available(id)) {
        e.preventDefault();
        void actions.createProject(id);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return <div className="launch-anvil">
    <section className="launch-brand">
      <ForgeMark size={78}/>
      <h1>Forge3D <span>Studio</span></h1>
      <p>Shape elevation data into 3D maps.</p>
      <button data-agent-id="start.new" className="button button--primary" disabled={busy} onClick={actions.requestNewProject}><FileIcon />New project<kbd>Ctrl N</kbd></button>
      <button data-agent-id="start.open" className="button" disabled={busy} onClick={() => void actions.openProject()}><FolderIcon />Open project<kbd>Ctrl O</kbd></button>
      <button data-agent-id="start.command" className="button" onClick={onCommand}><span className="mono">&gt;_</span>Command Forge<kbd>Ctrl K</kbd></button>
      <div className="launch-engine" title={engine?.adapter ?? undefined}>Studio {info?.version} · {engineSummaryLabel(engine)} · {tier === "auto" ? "Auto (High)" : tier}</div>
      {engine && !engine.available && (
        <p className="hint" role="status">Empty works without the engine. Open File → About for the tested wheel and setup steps.</p>
      )}
    </section>
    <section className="launch-presets">
      <h2>Start with a scene</h2><p role="status">{starterTransfer?.message ?? (presets.some(p=>p.downloadBytes)
        ? "Download a scene once, then select it to open. Empty scene works offline."
        : "Choose a starter or press its number to open it.")}</p>
      {starterTransfer?.pending && <button type="button" className="button" data-agent-id="starter.cancel.launch"
        disabled={starterTransfer.cancelling} onClick={() => void cancelStarterDownload()}>Cancel download</button>}
      {starters.map(([id, label], i) => {
        const p = presets.find(item => item.id === id);
        const download = downloadLabel(p, starterTransfer);
        const details = id === "empty" ? "Start without terrain" : !p ? "Checking local data…" :
          !p.available ? (p.reason || "Required data unavailable") : [p.grid?.join(" × "), p.elevationRange ? p.elevationRange.map(x => Math.round(x).toLocaleString()).join("–") + " m" : null].filter(Boolean).join(" · ");
        return <button type="button" key={id} data-agent-id={"preset-"+id} disabled={busy || starterTransfer?.pending || (!available(id) && !download)}
          title={starterTitle(p)} aria-description={p?.reason ?? undefined} onClick={() => void (download ? downloadStarter(id) : actions.createProject(id))}>
          <kbd aria-hidden={download ? true : undefined}>{download ? "·" : i+1}</kbd><Relief index={i} /><span><strong>{label}</strong><small>{download || details || p?.description}</small></span><span aria-hidden="true">{download ? "↓" : "→"}</span>
        </button>;
      })}
    </section>
  </div>;
}
