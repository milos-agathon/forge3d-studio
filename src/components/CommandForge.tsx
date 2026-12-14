import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { commandTiming } from "../state/commandTiming";
import { cycleDialog } from "./ModalBackdrop";
import {
  CommandFailure, commandMatches, completionStart, expandEditGroup, parsePipeline, registry,
  resolveNamedTarget, resolveSelectedTarget, type Edit, type Step,
} from "../state/agentCommands";
import { reconcileCommandReceiptWithJobs } from "../state/renderQueue";
import {
  completedMessage, confirmationReceipt, identify, inProgress, isEditRejection, newReceipt, recordFailure, verifyBarrierReply, type Receipt,
} from "../state/commandReceipt";
import { useSession } from "../state/session-context";
import { viewStore } from "../viewport/viewStore";
import type { PropsTab } from "./Sidebar";

const delay = () => new Promise<void>(resolve => setTimeout(resolve, 24));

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
  const [submitted,setSubmitted] = useState<string>();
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
  const activeIndex = receipt?.steps.findIndex(step => step.status === "running") ?? -1;
  const confirming = pending && !!receipt && session.awaitingReplacementDecision;
  const active = pending && receipt ? (confirming
    ? confirmationReceipt(receipt, activeIndex, session.state)
    : inProgress(receipt, activeIndex, false)) : receipt;
  const displayedReceipt = reconcileCommandReceiptWithJobs(active, session.renderJobs);
  const hasResult = !pending && submitted === text && !!displayedReceipt;
  const commandFailed = hasResult && displayedReceipt.status === "failed";
  const start = completionStart(text);
  const matches = commandMatches(text);
  function suggest(id: string) {
    setReceipt(undefined);
    setText(text.slice(0,start) + (start ? " " : "") + id+" ");
    setIndex(-1);
    input.current?.focus();
  }
  async function execute() {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setSubmitted(text);
    const result = newReceipt(text);
    const requestId = result.requestId;
    commandTiming("begin", { requestId });
    let expected = current.current.state;
    let verified = true;
    setReceipt(inProgress(identify(result, expected), 0, false));
    let i = 0;
    let groupEnd = 0;
    let synchronizing = false;
    // Installing a project or changing the renderer budget retires the
    // displayed surface. Give its replacement the same bounded wait as Fit.
    let awaitingSurface = false;
    const cameraDeadline = (fit = false) => {
      // Loading can span multiple separate command submissions. Never reset
      // the deadline each time the viewport reports it is still preparing.
      const loading = fit || awaitingSurface || viewStore.loadingCamera?.();
      return performance.now() + (loading ? 35_000 : 4_000);
    };
    try {
      const start = performance.now();
      const steps = parsePipeline(text,atomic);
      commandTiming("parsed", { requestId, parseMs: performance.now() - start, steps: steps.length });
      result.steps = steps.map(s=>({id:s.id,status:"skipped"}));
      let presets = current.current.presets;
      for (const [position, step] of steps.entries()) {
        if (step.id !== "new" || step.value === "empty") continue;
        // A fast launch can submit a pipeline before the local file check
        // finishes. Share that check before committing any earlier steps.
        if (!presets.length) {
          try {
            presets = await current.current.starterAvailability();
          } catch {
            i = position;
            throw new CommandFailure("unavailable", "Could not inspect starter data. Open New project to retry.");
          }
        }
        if (!presets.some(p=>p.id === step.value && p.available)) {
          i = position;
          throw new CommandFailure("unavailable", "Starter unavailable. Open New project to download or check data for "+step.value);
        }
      }
      while (i < steps.length) {
        const step: Step = steps[i];
        const {actions,state,setTier,hibernate} = current.current;
        if (expected?.sessionId !== state?.sessionId || expected?.projectSequence !== state?.projectSequence)
          throw new CommandFailure("stale", "Project changed. Retry with the current state.");
        if (!state && registry.find(r => r.id === step.id)?.requiresProject) throw new CommandFailure("unavailable", "Open a project first");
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
          setReceipt(inProgress(identify(result, state), i, false));
          expected = await actions.commandProject(step.id,step.value);
          if (step.id === "new" || step.id === "open") awaitingSurface = true;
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
            flushSync(() => {
              actions.selectCartographyLayer(layer.id);
              selectTab("map");
            });
            if (current.current.selectedLayerId !== layer.id)
              throw new CommandFailure("stale", "Layer selection changed. Review the current layer.");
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
          // These barriers have no native sequence change. Commit the new
          // owner before the next command reads React or navigates the view.
          flushSync(() => current.current.setCameraView(step.value));
          if (current.current.cameraView !== step.value)
            throw new CommandFailure("busy", "Finish the active camera operation first.");
        } else if (step.id === "camera-capture") {
          const deadline = cameraDeadline();
          for (;;) {
            const capture = viewStore.capture?.(state!.sessionId, state!.projectSequence);
            if (capture) {
              expected = await capture;
              awaitingSurface = false;
              break;
            }
            if (performance.now() > deadline)
              throw new CommandFailure("timeout", "The viewport is still waiting for a visible scene to capture.");
            await delay();
          }
        } else if (step.id === "cancel") {
          const job = current.current.renderJobs.find(item => item.id === step.value && item.sessionId === state!.sessionId);
          if (!job) throw new CommandFailure("unavailable", "No render job with this ID belongs to the project.");
          if (!await actions.cancelRenderJob(job.id)) throw new CommandFailure("busy", "This render job cannot be cancelled at its current stage.");
          result.steps[i].jobId = job.id;
        } else if (step.effect === "history") {
          expected = await actions.commandHistory(step.id);
        } else if (step.id === "render") {
          commandTiming("admission", { requestId, step: i });
          result.jobId = await actions.commandStill(result.requestId + ":" + i, step.value);
          if (!result.jobId) throw new CommandFailure("rejected", "No render job was admitted.");
          result.steps[i].jobId = result.jobId;
          commandTiming("queued", { requestId, jobId: result.jobId });
          result.status = "queued";
        } else if (step.id === "tab") flushSync(() => selectTab(step.value));
        else if (step.id === "perf") {
          if (current.current.tier !== step.value) awaitingSurface = true;
          flushSync(() => setTier(step.value));
        }
        else if (step.id === "hibernate") await hibernate();
        else if (step.id === "cam") {
          if (current.current.flyMode || current.current.cameraView || current.current.recordingCameraId)
            throw new CommandFailure("unavailable", "Camera unavailable. Leave Fly, camera view or recording first.");
          const deadline = cameraDeadline(step.value.kind === "fit");
          while (!viewStore.navigate?.(step.value)) {
            if (performance.now()>deadline) throw new CommandFailure("timeout", "Camera unavailable. Wait for the scene or leave Fly and Camera view.");
            await delay();
            if (current.current.state?.sessionId !== expected?.sessionId ||
                current.current.state?.projectSequence !== expected?.projectSequence) throw new CommandFailure("stale", "Project changed");
          }
          awaitingSurface = false;
        }
        if (step.effect === "project" || step.effect === "file" || step.effect === "object" ||
            step.effect === "edit" || step.effect === "history" || step.id === "camera-capture" ||
            step.id === "map-look" || step.id === "solar") {
          verifyBarrierReply(step.id, state, expected);
        }
        result.groups.push({ first: i, end });
        for (;i<end;i++) result.steps[i].status = result.steps[i].id === "render" ? "queued" : "applied";
        result.completedGroups++;
        groupEnd = 0;
        if (i === steps.length && step.id !== "perf" && step.id !== "camera-view") break;
        synchronizing = true;
        // React commits new session callbacks and viewport ownership asynchronously.
        const deadline = performance.now()+4000;
        do {
          const live = current.current.state;
          const ready = step.id === "perf" ? current.current.tier === step.value :
            step.id === "camera-view" ? current.current.cameraView === step.value : true;
          if (ready && live?.sessionId === expected?.sessionId && (live?.snapshotSequence ?? 0) >= (expected?.snapshotSequence ?? 0)) break;
          if (performance.now()>deadline) throw new CommandFailure("timeout", "Committed. Refresh project state before continuing.");
          await delay();
        } while (true);
        synchronizing = false;
      }
      result.message = completedMessage(steps, result.status === "queued");
    } catch (err) {
      recordFailure(result, err, i, groupEnd, synchronizing);
      try {
        expected = await current.current.actions.readCommandState();
      } catch {
        verified = false;
        result.message += " · Could not refresh the project state.";
      }
    } finally {
      commandTiming("ack", { requestId, sessionId: expected?.sessionId, sequence: expected?.projectSequence, status: result.status });
      setReceipt(identify(result, verified ? expected : undefined));
      running.current = false;
      setPending(false);
      input.current?.focus();
      input.current?.select();
    }
  }
  return <dialog data-agent-id="dialog.command" ref={dialog} className="forge-dialog command-forge" aria-labelledby="forge-title"
    onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && !composing.current) {
        event.preventDefault();
        event.stopPropagation();
        if (!running.current) close();
      } else cycleDialog(event);
    }}
    onCancel={e=>{e.preventDefault(); if (!running.current) close();}}>
    <header><h2 id="forge-title">Command Forge</h2><button data-agent-id="command.close" className="button" disabled={pending} onClick={close}>Esc</button></header>
    <form onSubmit={e=>{
      e.preventDefault();
      if (composing.current || running.current) return;
      if (index >= 0 && matches[index]) suggest(matches[index].id);
      else void execute();
    }}>
      <input autoComplete="off" spellCheck={false} ref={input} readOnly={pending} aria-label="Command" role="combobox"
        aria-controls="command-options" aria-expanded={!!matches.length} aria-autocomplete="list"
        aria-describedby={hasResult ? "command-result" : undefined}
        aria-invalid={commandFailed && displayedReceipt?.code === "invalid" ? true : undefined}
        aria-activedescendant={matches[index] ? "option-"+matches[index].id : undefined}
        data-agent-id="command-forge-input" placeholder="new bryce; sun 315 22; zscale 1.8"
        value={text} onChange={e=>{setText(e.target.value);setIndex(-1);setReceipt(undefined);}}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={e=>{
          if (e.nativeEvent.isComposing || composing.current) {
            // A WebView can still invoke the dialog's native Escape action or
            // the form's implicit submit while the IME owns the keystroke.
            if (e.key === "Escape" || e.key === "Enter") e.preventDefault();
            return;
          }
          if (pending || !matches.length) return;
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
      <button data-agent-id="command.run" className="button button--primary" disabled={pending || !text.trim()} onClick={()=>setIndex(-1)}>Run</button>
    </form>
    <label><input data-agent-id="command.atomic" type="checkbox" checked={atomic} disabled={pending} onChange={e=>setAtomic(e.target.checked)} /> Atomic · edits only</label>
    <div id="command-result" aria-live="polite" aria-atomic="true" role="status"
      data-agent-id="command-result" data-error={displayedReceipt?.code}
      data-failed-index={displayedReceipt?.failedIndex} data-status={pending
        ? (session.awaitingReplacementDecision ? "awaiting_confirmation" : "running")
        : displayedReceipt?.status}
      data-request-id={displayedReceipt?.requestId} data-receipt-version={displayedReceipt?.version}
      data-receipt={displayedReceipt && JSON.stringify(displayedReceipt)}>
      {pending ? (confirming ? displayedReceipt?.message : "Running…")
        : displayedReceipt?.message ?? "Separate commands with a semicolon. Quote paths containing spaces."}
      {(!pending || confirming) && displayedReceipt && displayedReceipt.steps.length>1 &&
        <div>{displayedReceipt.steps.map((s,i)=>(i+1)+" "+s.id+" "+s.status).join(" · ")}</div>}
      {!pending && displayedReceipt?.steps.map((step,i) => {
        if ((step.id !== "render" && step.id !== "cancel") || !step.jobId) return null;
        const job = session.renderJobs.find(item => item.id === step.jobId);
        return <div key={i}>Render {step.jobStatus ?? step.status}{step.partial && " · Partial output"} · {[job?.error, ...step.publishedFiles ?? []].filter(Boolean).join(" · ") || step.output || "Default output folder"}</div>;
      })}
    </div>
    <div data-agent-id="command.options" id="command-options" role="listbox" aria-label="Command syntax">
      {matches.map((m,i)=><button data-agent-id={`command.match.${m.id}`} role="option" id={"option-"+m.id} key={m.id} aria-selected={i===index}
        title={[m.result, ...m.ranges.map(r => [r.name, r.min + "–" + r.max, r.unit].join(" ")),
          ...m.aliases].join(" · ")}
        disabled={pending} tabIndex={-1} onClick={()=>suggest(m.id)}>{m.help}</button>)}
    </div>
  </dialog>;
}
