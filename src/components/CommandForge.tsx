import { useLayoutEffect, useRef, useState } from "react";
import {
  CommandFailure, completionStart, expandEditGroup, parsePipeline, registry,
  resolveNamedTarget, resolveSelectedTarget, type Edit, type Step,
} from "../state/agentCommands";
import { reconcileCommandReceiptWithJobs } from "../state/renderQueue";
import { useSession } from "../state/session-context";
import { viewStore } from "../viewport/viewStore";
import type { PropsTab } from "./Sidebar";

type Outcome = "applied" | "queued" | "skipped" | "uncommitted" | "cancelled" | "failed" | "awaiting_confirmation";
type Receipt = {
  version: 1; requestId: string; sessionId: number | null; revision: number | null; projectSequence: number | null;
  completedGroups: number; groups: { first: number; end: number }[];
  failedIndex: number | null; status: Outcome; code: string | null; message: string;
  jobId?: string;
  steps: { id: string; status: Outcome; jobId?: string }[];
};
const delay = () => new Promise<void>(resolve => setTimeout(resolve, 24));

function isEditRejection(cause: unknown): cause is { code: "invalid" | "stale" | "rejected"; message: string; childIndex?: number } {
  return typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string" &&
    "code" in cause && (cause.code === "invalid" || cause.code === "stale" || cause.code === "rejected");
}

export function CommandForge({close,selectTab}: { close(): void; selectTab(tab: PropsTab): void }) {
  const session = useSession();
  const current = useRef(session);
  useLayoutEffect(() => { current.current = session; });
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [text,setText] = useState("");
  const [index,setIndex] = useState(-1);
  const [atomic,setAtomic] = useState(false);
  const [pending,setPending] = useState(false);
  const [receipt,setReceipt] = useState<Receipt>();
  const running = useRef(false);
  const composing = useRef(false);
  useLayoutEffect(() => {
    const el = dialog.current!;
    const prior = document.activeElement;
    el.showModal();
    input.current?.focus();
    return () => {
      el.close();
      if (prior instanceof HTMLElement && prior.isConnected && prior.getClientRects().length) prior.focus();
      else document.querySelector<HTMLElement>(".command-trigger")?.focus();
    };
  }, []);
  const displayedReceipt = reconcileCommandReceiptWithJobs(receipt, session.renderJobs);
  const commandFailed = !pending && displayedReceipt?.status === "failed";
  const start = completionStart(text);
  const term = text.slice(start).trim().toLowerCase().split(/\s/)[0];
  const matches = registry.filter(r => r.syntax.includes(term));
  function suggest(id: string) {
    setText(text.slice(0,start) + (start ? " " : "") + id+" ");
    setIndex(-1);
    input.current?.focus();
  }
  async function execute() {
    if (running.current) return;
    running.current = true;
    setPending(true);
    const result: Receipt = {
      version: 1, requestId: crypto.randomUUID(), status: "applied", completedGroups: 0,
      sessionId: null, revision: null, projectSequence: null, failedIndex: null, code: null,
      message: "", steps: [], groups: [],
    };
    let expected = current.current.state;
    let i = 0;
    let groupEnd = 0;
    let synchronizing = false;
    try {
      const steps = parsePipeline(text,atomic);
      result.steps = steps.map(s=>({id:s.id,status:"skipped"}));
      for (const [position, step] of steps.entries()) {
        if (step.id === "new" && step.value !== "empty" && !current.current.presets.some(p=>p.id === step.value && p.available)) {
          i = position;
          throw new CommandFailure("unavailable", "Starter unavailable. Open New project to download or check data for "+step.value);
        }
      }
      while (i < steps.length) {
        const step: Step = steps[i];
        const {actions,state,setTier,hibernate} = current.current;
        if (expected?.sessionId !== state?.sessionId || expected?.projectSequence !== state?.projectSequence)
          throw new CommandFailure("stale", "Project changed. Retry with the current state.");
        if (!state && !["new","open","perf","hibernate"].includes(step.id)) throw new CommandFailure("unavailable", "Open a project first");
        let end = i+1;
        if (step.effect === "edit") {
          while (steps[end]?.effect === "edit") end++;
          groupEnd = end;
          const group = expandEditGroup(state!.project, steps.slice(i, end) as Edit[]);
          try {
            const reply = await actions.commandEdit(group.command, state!.projectSequence);
            if (!reply) throw new CommandFailure("stale", "Project changed before the edit group could commit.");
            expected = reply.snapshot;
          } catch (error) {
            if (isEditRejection(error)) {
              const child = error.childIndex;
              throw new CommandFailure(error.code, error.message,
                Number.isInteger(child) ? group.stepIndices[child as number] : undefined);
            }
            throw error;
          }
        } else if (step.effect === "project") {
          expected = await actions.commandProject(step.id,step.value);
        } else if (step.id === "import") {
          expected = await actions.commandImport(step.value.kind, step.value.path, state!.projectSequence);
        } else if (step.id === "relink") {
          expected = await actions.commandRelink(step.value.target, step.value.path, state!.projectSequence);
        } else if (step.id === "dataset") {
          expected = await actions.commandDataset(step.value.kind, step.value.name, state!.projectSequence);
        } else if (step.id === "layer") {
          expected = await actions.commandLayer(step.value, state!.projectSequence);
        } else if (step.effect === "object") {
          expected = await actions.commandObject(step.id, step.value.target, step.value.name, state!.projectSequence);
        } else if (step.id === "select") {
          if (step.value.kind === "layer") {
            const layer = resolveNamedTarget(state!.project.cartography, step.value.target, "Layer");
            actions.selectCartographyLayer(layer.id);
            selectTab("map");
          } else {
            const object = resolveNamedTarget(state!.project.scene.objects, step.value.target, "Object");
            await actions.select([object.id]);
            expected = await actions.readCommandState();
            if (!expected?.project.selection.includes(object.id))
              throw new CommandFailure("stale", "Selection changed before the object could be selected.");
          }
        } else if (step.id === "solar") {
          const project = state!.project;
          const lights = project.scene.objects.filter(object =>
            !object.locked && object.kind.type === "light" && object.kind.kind === "directional");
          const light = resolveSelectedTarget(lights, project.selection, "light", step.value.target);
          const result = await actions.setSunFromSolar(
            light.id, step.value.latitude, step.value.longitude, step.value.datetimeUtc, state!.projectSequence,
          );
          if (!result) throw new CommandFailure("stale", "Project changed before the sun was placed.");
          expected = result.state;
        } else if (step.id === "map-look") {
          const project = state!.project;
          const terrain = resolveSelectedTarget(project.scene.objects.filter(object =>
            !object.locked && object.kind.type === "terrain"), project.selection, "terrain", step.value);
          expected = await actions.commandMapLook(terrain.id, state!.projectSequence);
        } else if (step.id === "camera-view") {
          if (current.current.flyMode || current.current.recordingCameraId) {
            throw new CommandFailure("busy", "Leave Fly or stop recording first.");
          }
          const scene = state!.project.scene;
          if (step.value && !scene.objects.some(object => object.id === scene.activeCamera && object.kind.type === "camera")) {
            throw new CommandFailure("unavailable", "Set an active scene camera first.");
          }
          current.current.setCameraView(step.value);
        } else if (step.id === "camera-capture") {
          const deadline = performance.now() + 4000;
          for (;;) {
            const capture = viewStore.capture?.(state!.sessionId, state!.projectSequence);
            if (capture) {
              expected = await capture;
              break;
            }
            if (performance.now() > deadline)
              throw new CommandFailure("timeout", "The viewport is still waiting for a visible scene to capture.");
            await delay();
          }
        } else if (step.id === "cancel") {
          const job = current.current.renderJobs.find(item => item.id === step.value && item.sessionId === state!.sessionId);
          if (!job) throw new CommandFailure("unavailable", "No render job with this ID belongs to the project.");
          if (!actions.cancelRenderJob(job.id)) throw new CommandFailure("busy", "This render job cannot be cancelled at its current stage.");
          result.steps[i].jobId = job.id;
        } else if (step.effect === "history") {
          expected = await actions.commandHistory(step.id);
        } else if (step.id === "render") {
          result.jobId = await actions.commandStill(result.requestId + ":" + i, step.value);
          result.steps[i].jobId = result.jobId;
          result.status = "queued";
        } else if (step.id === "tab") selectTab(step.value);
        else if (step.id === "perf") setTier(step.value);
        else if (step.id === "hibernate") await hibernate();
        else if (step.id === "cam") {
          if (current.current.flyMode || current.current.cameraView || current.current.recordingCameraId)
            throw new CommandFailure("unavailable", "Camera unavailable. Leave Fly, camera view or recording first.");
          const deadline = performance.now() + (step.value.kind === "fit" ? 35_000 : 4_000);
          while (!viewStore.navigate?.(step.value)) {
            if (performance.now()>deadline) throw new CommandFailure("timeout", "Camera unavailable. Wait for the scene or leave Fly and Camera view.");
            await delay();
            if (current.current.state?.sessionId !== expected?.sessionId ||
                current.current.state?.projectSequence !== expected?.projectSequence) throw new CommandFailure("stale", "Project changed");
          }
        }
        result.groups.push({ first: i, end });
        for (;i<end;i++) result.steps[i].status = result.steps[i].id === "render" ? "queued" : "applied";
        result.completedGroups++;
        groupEnd = 0;
        if (i === steps.length) break;
        synchronizing = true;
        // React commits new session callbacks and viewport ownership asynchronously.
        const deadline = performance.now()+4000;
        do {
          const live = current.current.state;
          if (live?.sessionId === expected?.sessionId && (live?.snapshotSequence ?? 0) >= (expected?.snapshotSequence ?? 0)) break;
          if (performance.now()>deadline) throw new CommandFailure("timeout", "Committed. Refresh project state before continuing.");
          await delay();
        } while (true);
        synchronizing = false;
      }
      result.message = steps.length+" step"+(steps.length === 1 ? "" : "s")+" completed"+(result.status === "queued" ? " · Render queued" : "");
    } catch (err) {
      const nativeRejection = isEditRejection(err) ? err : null;
      let msg = err instanceof Error ? err.message : nativeRejection?.message ?? String(err);
      result.status = err instanceof DOMException && err.name === "AbortError" ? "cancelled" : "failed";
      result.code = result.status === "cancelled" ? "cancelled" :
        err instanceof CommandFailure ? err.code : nativeRejection?.code ?? "rejected";
      for (const [marker, code] of [
        ["studio.session_mismatch: ", "stale"],
        ["studio.confirmation_required: ", "confirmation_required"],
      ]) {
        if (msg.startsWith(marker)) {
          result.code = code;
          msg = msg.slice(marker.length);
          if (code === "confirmation_required") result.status = "awaiting_confirmation";
          break;
        }
      }
      const offset = err instanceof CommandFailure ? err.index : undefined;
      let prefix = "";
      if (groupEnd > i) {
        for (let j = i; j < groupEnd; j++) result.steps[j].status = "uncommitted";
      }
      if (!synchronizing && groupEnd > i+1 && offset === undefined) {
        prefix = "Steps " + (i+1) + "–" + groupEnd + " · ";
      } else if (!synchronizing && (result.steps[i] || offset !== undefined)) {
        const failed = i + (offset ?? 0);
        result.failedIndex = failed;
        if (result.steps[failed]) result.steps[failed].status = result.status;
        prefix = "Step " + (failed+1) + " · ";
      }
      result.message = prefix + msg;
      try {
        expected = await current.current.actions.readCommandState();
      } catch {
        result.message += " · Could not refresh the project state.";
      }
    } finally {
      result.sessionId = expected?.sessionId ?? null;
      result.revision = expected?.revision ?? null;
      result.projectSequence = expected?.projectSequence ?? null;
      setReceipt(result);
      running.current = false;
      setPending(false);
      input.current?.focus();
      input.current?.select();
    }
  }
  return <dialog ref={dialog} className="forge-dialog command-forge" aria-labelledby="forge-title"
    onCancel={e=>{e.preventDefault(); if (!running.current) close();}}>
    <header><h2 id="forge-title">Command Forge</h2><button className="button" disabled={pending} onClick={close}>Esc</button></header>
    <form onSubmit={e=>{
      e.preventDefault();
      if (composing.current || running.current) return;
      if (index >= 0 && matches[index]) suggest(matches[index].id);
      else void execute();
    }}>
      <input autoComplete="off" spellCheck={false} ref={input} readOnly={pending} aria-label="Command" role="combobox"
        aria-controls="command-options" aria-expanded={!!matches.length} aria-autocomplete="list"
        aria-describedby={commandFailed ? "command-result" : undefined}
        aria-invalid={commandFailed && displayedReceipt?.code === "invalid" ? true : undefined}
        aria-activedescendant={matches[index] ? "option-"+matches[index].id : undefined}
        data-agent-id="command-forge-input" placeholder="new bryce; sun 315 22; zscale 1.8"
        value={text} onChange={e=>{setText(e.target.value);setIndex(-1);setReceipt(undefined);}}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={e=>{
          if (e.nativeEvent.isComposing || composing.current || pending || !matches.length) return;
          if (e.key === "Enter" && index >= 0 && matches[index]) {
            e.preventDefault();
            suggest(matches[index].id);
            return;
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const next = index < 0 ? (e.key === "ArrowDown" ? 0 : matches.length-1) :
              (index + (e.key === "ArrowDown" ? 1 : -1) + matches.length)%matches.length;
            setIndex(next);
            document.getElementById("option-"+matches[next].id)?.scrollIntoView({block:"nearest"});
          }
        }} />
      <button className="button button--primary" disabled={pending || !text.trim()} onClick={()=>setIndex(-1)}>Run</button>
    </form>
    <label><input type="checkbox" checked={atomic} disabled={pending} onChange={e=>setAtomic(e.target.checked)} /> Atomic · edits only</label>
    <div id="command-result" aria-live="polite" aria-atomic="true" role="status"
      data-agent-id="command-result" data-error={displayedReceipt?.code}
      data-failed-index={displayedReceipt?.failedIndex} data-status={pending
        ? (session.awaitingReplacementDecision ? "awaiting_confirmation" : "running")
        : displayedReceipt?.status}
      data-request-id={displayedReceipt?.requestId} data-receipt-version={displayedReceipt?.version}>
      {pending ? (session.awaitingReplacementDecision ? "Choose how to handle unsaved changes." : "Running…")
        : displayedReceipt?.message ?? "Separate commands with a semicolon. Quote paths containing spaces."}
      {!pending && displayedReceipt && displayedReceipt.steps.length>1 && <div>{displayedReceipt.steps.map(s=>s.id+" "+s.status).join(" · ")}</div>}
      {!pending && displayedReceipt?.steps.map(step => {
        if (!step.jobId) return null;
        const job = session.renderJobs.find(item => item.id === step.jobId);
        return job && <div key={job.id}>Render {job.status} · {[job.error, ...job.outputFiles ?? []].filter(Boolean).join(" · ") || job.output || "Default output folder"}</div>;
      })}
    </div>
    <div id="command-options" role="listbox" aria-label="Command syntax">
      {matches.map((m,i)=><button role="option" id={"option-"+m.id} key={m.id} aria-selected={i===index}
        disabled={pending} tabIndex={-1} onClick={()=>suggest(m.id)}>{m.syntax}</button>)}
    </div>
  </dialog>;
}
