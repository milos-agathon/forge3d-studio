import { useSession } from "../state/session-context";
import { engineLabel } from "../state/engineLabel";

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function time(unixMs: number | null | undefined): string {
  if (!unixMs) return "—";
  return new Date(unixMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function StatusBar({ viewport }: { viewport: string }) {
  const { tier, setTier, hibernate, state, autosave, recovery, busy, engine, actions } = useSession();

  const objects = state?.project.scene.objects.length ?? 0;
  const selected = state?.project.selection.length ?? 0;

  return (
    <footer className="statusbar">
      <button
        type="button"
        className={`status-chip status-chip--button ${engine?.available ? "status-chip--ready" : "status-chip--waiting"}`}
        title={`Click to recheck. ${engine?.detail ?? "Probing for the Forge3D engine…"}`}
        aria-label="Recheck Forge3D engine"
        onClick={() => void actions.refreshEngine(true)}
      >
        {engine ? (engine.available ? "Engine ready" : "No engine") : "Engine…"}
      </button>
      <span
        className={`status-engine ${engine?.available ? "is-ready" : ""}`}
        title={[
          engine?.detail,
          engine?.backend && engine.adapter
            ? `${engine.backend} · ${engine.adapter}`
            : null,
          engine?.software
            ? "software fallback: the engine did not get a GPU adapter"
            : null,
        ]
          .filter(Boolean)
          .join("\n") ?? "Probing for the Forge3D engine…"}
      >
        {engineLabel(engine)}
      </span>
      {viewport && <span className="status-engine" data-viewport-backend>{viewport}</span>}
      <button type="button" data-agent-id="status-perf-tier" className="status-chip status-chip--button"
        title="Change profile. Auto uses the qualified High settings." onClick={() => setTier(tier === "eco" ? "high" : "eco")}>
        {tier === "auto" ? "Auto · High" : tier === "high" ? "High" : "Eco"}
      </button>
      {state && <button type="button" className="status-chip status-chip--button" data-agent-id="hibernate"
        disabled={state.project.viewport.mode === "rendered"} title="Release the idle renderer"
        onClick={() => void hibernate().catch(error => actions.notify(String(error)))}>Hibernate</button>}
      {state ? (
        <>
          <span>{count(objects, "object")}</span>
          <span>{selected} selected</span>
          <span className="mono">rev {state.revision}</span>
          <span>{count(state.historyLen, "undo step")}</span>
          <span className={state.dirty ? "status-dirty" : "status-clean"}>
            {state.dirty ? "unsaved" : "saved"}
          </span>
        </>
      ) : (
        <span>No project</span>
      )}

      <span className="statusbar__spacer" />

      {busy && <span className="status-busy">working…</span>}
      {recovery.length > 0 && (
        <span className="status-warn">{count(recovery.length, "recovery snapshot")}</span>
      )}
      {autosave?.lastError ? (
        <span className="status-error" title={autosave.lastError}>
          autosave failed
        </span>
      ) : (
        <span className="status-muted">
          autosave {autosave ? `every ${autosave.intervalSeconds}s` : "off"}
          {autosave?.lastWriteUnixMs
            ? ` · last ${time(autosave.lastWriteUnixMs)}`
            : " · not written yet"}
        </span>
      )}
      <details className="statusbar__compact">
        <summary>Status</summary>
        <div className="statusbar__details">
          <div>{engineLabel(engine)}</div>
          {viewport && <div>{viewport}</div>}
          {state && <div>{count(objects, "object")} · {selected} selected · rev {state.revision} · {count(state.historyLen, "undo step")} · {state.dirty ? "unsaved" : "saved"}</div>}
          {busy && <div role="status">Working…</div>}
          {recovery.length > 0 && <div>{count(recovery.length, "recovery snapshot")}</div>}
          <div>{autosave?.lastError ? "Autosave failed · " + autosave.lastError
            : autosave ? "Autosave every " + autosave.intervalSeconds + "s · last " + time(autosave.lastWriteUnixMs)
              : "Checking autosave…"}</div>
        </div>
      </details>
    </footer>
  );
}
