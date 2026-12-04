import { UnsavedDialog, type Decision } from "../components/UnsavedDialog";
import { commandTiming } from "./commandTiming";
import {
  engineProbeDelay, initialPreviewGrid, initialTier, previewProfile, resolveBudget, savePreviewGrid, saveTier, type PerformanceTier,
} from "./performanceProfile";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";

import { viewStore } from "../viewport/viewStore";
import { bridge } from "../bridge/env";
import { SessionContext, type SessionApi } from "./session-context";
import { autosaveStatusReader, SessionSnapshots, type SelectionInput } from "./sessionSnapshots";
import { base64ToArrayBuffer, inspectGltf, putAssetBytes } from "../viewport/assets";
import { assetRevision, assetSource } from "../viewport/assetIdentity";
import { findRecipe, type RecipeId } from "./recipes";
import { CommandFailure, materialTarget, resolveNamedTarget, validateAssetPath, validateImportPath, type ImportKind, type LayerCommand } from "./agentCommands";
import { datasetEntries, type DatasetKind } from "./datasets";
import {
  StillAdmissions,
  canCancelJob,
  clearFinishedJobs as dropFinishedJobs,
  enqueueJob,
  evaluateRenderAdmission,
  mergeJobReceipt,
  newRenderJob,
  nextQueuedJob,
  patchJob,
  renderJobFailure,
  stillFingerprint,
  type RenderJob,
} from "./renderQueue";
import type {
  AssetIntegrity,
  AutosaveStatus,
  CartographyLayer,
  Command,
  EngineStatus,
  RenderFrame,
  ScenePreset,
  ViewportMode,
  PrimitiveShape,
  RecoveryEntry,
  SessionState,
  ShellInfo,
  SolarResult,
  RenderView,
  Tool,
  ToolSpace,
} from "../bridge/types";

type CommandFile = { path: string; sequence: number };

function requireFileCommit(applied: unknown, command: CommandFile | undefined) {
  if (command && !applied) throw new CommandFailure("stale", "Project changed before the file could be applied.");
}

async function validateRasterFile(path: string) {
  const payload = await bridge.readImageAsset(path);
  const image = await createImageBitmap(new Blob([base64ToArrayBuffer(payload.base64)]));
  image.close();
  return payload;
}

async function validateEnvironmentFile(path: string) {
  const payload = await bridge.readHdr(path);
  const decoded = new HDRLoader().parse(base64ToArrayBuffer(payload.base64));
  if (!decoded?.width || !decoded.height) throw new CommandFailure("invalid", "The file has no Radiance HDR image.");
  return payload;
}
import { DEFAULT_PRIMITIVES } from "../bridge/types";

const PROJECT_FILTER = {
  name: "Forge3D Studio project",
  extensions: ["studio3d"],
};

const MESH_FILTER = {
  name: "glTF / GLB",
  extensions: ["gltf", "glb"],
};

function relinkedAssets(command: Command, ids = new Set<string>()): Set<string> {
  if (command.type === "setAssetPath") ids.add(command.id);
  if (command.type === "batch") {
    for (const child of command.commands) relinkedAssets(child, ids);
  }
  return ids;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [info, setInfo] = useState<ShellInfo | null>(null);
  const [state, setState] = useState<SessionState | null>(null);
  const [snapshots] = useState(() => new SessionSnapshots(setState));
  const [projectGeneration, setProjectGeneration] = useState(0);
  const [assetGenerations, setAssetGenerations] = useState<ReadonlyMap<string, number>>(new Map());
  const replaceProject = useCallback((reply: SessionState | { sessionId: number }) => {
    if (!snapshots.replace(reply)) return false;
    setProjectGeneration(current => current + 1);
    setAssetGenerations(new Map());
    return true;
  }, [snapshots]);
  const sessionId = state?.sessionId;
  const requestProjectSnapshot = useMemo(() => snapshots.forSession(sessionId), [snapshots, sessionId]);
  const [autosave, setAutosave] = useState<AutosaveStatus | null>(null);
  const [cleanSave, setCleanSave] = useState(0);
  const [recovery, setRecovery] = useState<RecoveryEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tool, setTool] = useState<Tool>("select");
  const [space, setSpace] = useState<ToolSpace>("world");
  const [cameraMode, setCameraMode] = useState<"orbit" | "camera" | { recordingCameraId: string | null }>("orbit");
  const cameraView = cameraMode === "camera";
  const flyMode = typeof cameraMode === "object";
  const recordingCameraId = flyMode ? cameraMode.recordingCameraId : null;
  const setCameraView = useCallback((enabled: boolean) => {
    setCameraMode(mode => enabled ? "camera" : mode === "camera" ? "orbit" : mode);
  }, []);
  const setFlyMode = useCallback((enabled: boolean, recordingCameraId: string | null = null) => {
    setCameraMode(mode => enabled ? { recordingCameraId } : typeof mode === "object" ? "orbit" : mode);
  }, []);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  // The layer the cartography panel is editing. UI state, like the tool: the
  // map's stack is the model, this is which row the author is looking at.
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null);
  const [tier, updateTier] = useState(initialTier);
  const budget = resolveBudget(tier);
  const setTier = useCallback((next: PerformanceTier) => {
    updateTier(next);
    saveTier(next);
  }, []);
  const [requestedResolution, updateResolution] = useState(initialPreviewGrid);
  const setTerrainResolution = useCallback((grid: number) => {
    updateResolution(grid);
    savePreviewGrid(grid);
  }, []);
  const terrainResolution = previewProfile(tier, requestedResolution).localGrid;
  const [prompt, setPrompt] = useState<{name: string; action: string; respond(decision: Decision): void} | null>(null);
  const [presets, setPresets] = useState<ScenePreset[]>([]);
  const [starterTransfer, setStarterTransfer] = useState<SessionApi["starterTransfer"]>(null);
  const downloading = useRef<string | null>(null);
  const catalogVersion = useRef(0);
  const starterLookup = useRef<Promise<ScenePreset[]> | null>(null);

  const refreshStarters = useCallback(async () => {
    const version = ++catalogVersion.current;
    const lookup = bridge.scenePresets(true);
    starterLookup.current = lookup;
    const rows = await lookup.catch(error => {
      if (starterLookup.current === lookup) starterLookup.current = null;
      throw error;
    });
    if (version !== catalogVersion.current) return;
    setPresets(rows);
    void bridge.scenePresets().then(details => {
      if (version === catalogVersion.current) setPresets(details);
    }).catch(() => { /* File availability is sufficient to open a scene. */ });
    return rows;
  }, []);

  async function downloadStarter(id: string) {
    const preset = presets.find(item => item.id === id);
    if (!preset?.downloadBytes || downloading.current) return;
    const requestId = crypto.randomUUID();
    downloading.current = requestId;
    setStarterTransfer({id, pending: true, message: "Downloading " + preset.name + "…"});
    try {
      await bridge.downloadStarter(id, requestId);
      const rows = await refreshStarters();
      if (!rows?.some(item => item.id === id && item.available)) throw new Error("Starter data unavailable");
      setStarterTransfer({id, pending: false, message: preset.name + " is ready. Select it to open."});
    } catch (error) {
      await refreshStarters().catch(() => undefined);
      setStarterTransfer({id, pending: false, message: String(error) + " Select the download again to retry."});
    } finally {
      downloading.current = null;
    }
  }
  async function cancelStarterDownload() {
    const requestId = downloading.current;
    if (!requestId || !starterTransfer?.pending || starterTransfer.cancelling) return;
    setStarterTransfer({ ...starterTransfer, cancelling: true, message: "Cancelling download…" });
    try {
      // The command can reach the worker before the download has started.
      // Only retry while this exact request is still in flight.
      for (let attempt = 0; attempt < 4 && requestId === downloading.current; attempt++) {
        if (await bridge.cancelStarterDownload(requestId)) return;
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      if (requestId === downloading.current) {
        setStarterTransfer({ ...starterTransfer, message: "Checking the download. Try Cancel again if needed." });
      }
    } catch (error) {
      if (requestId === downloading.current) {
        setStarterTransfer({ ...starterTransfer, message: "Could not cancel this download. "+String(error) });
      }
    }
  }
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [render, setRender] = useState<{ frame: RenderFrame | null; busy: boolean; error: string | null }>({
    frame: null,
    busy: false,
    error: null,
  });
  const [assetIntegrity, setAssetIntegrity] = useState<AssetIntegrity[]>([]);
  /** Offline render jobs (stills + frame sequences), FIFO. */
  const admissions = useRef(new StillAdmissions());
  const [renderJobs, setRenderJobs] = useState<RenderJob[]>([]);
  /** Authoritative mirror of `renderJobs`: the worker reads it without a render. */
  const jobsRef = useRef<RenderJob[]>([]);
  const sessionIdRef = useRef<number | undefined>(sessionId);
  sessionIdRef.current = sessionId;
  /** Render settings captured when the job was queued. */
  const jobSpecs = useRef(
    new Map<
      string,
      {
        width: number;
        height: number;
        exclusive?: boolean;
        dispatched?: boolean;
        sequence?: number;
        engineFingerprint?: string | null;
        view?: Promise<RenderView | undefined>;
      }
    >(),
  );
  const cancelledJobs = useRef(new Set<string>());
  const queueBusy = useRef(false);
  const noticeTimer = useRef<number | null>(null);
  const integrityRequest = useRef(0);

  const flash = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2600);
  }, []);

  const fail = useCallback((cause: unknown) => {
    const message = typeof cause === "object" && cause && "message" in cause && typeof cause.message === "string"
      ? cause.message : String(cause);
    setError(message);
  }, []);

  const recoveryRead = useRef(0);
  const refreshRecovery = useCallback(async () => {
    const read = ++recoveryRead.current;
    try {
      const snapshots = await bridge.listRecovery();
      if (read === recoveryRead.current) setRecovery(snapshots);
    } catch (cause) {
      fail(cause);
    }
  }, [fail]);

  /**
   * Re-check referenced assets against the filesystem. Advisory: a missing
   * file does not block editing, and the viewport/renderer still report the
   * real read failure — this is what puts the "missing" badge on it.
   */
  const refreshAssetIntegrity = useCallback(async () => {
    if (!snapshots.owns(sessionId)) return;
    const request = ++integrityRequest.current;
    const current = () => snapshots.owns(sessionId) && request === integrityRequest.current;
    try {
      const integrity = await bridge.checkAssets();
      if (current()) setAssetIntegrity(integrity);
    } catch {
      // Integrity is a convenience; never turn it into an error toast.
      if (current()) setAssetIntegrity([]);
    }
  }, [sessionId, snapshots]);

  // Re-check when the asset list changes (import, relink, undo, open), not on
  // every snapshot — the playhead produces one per frame.
  const assetSignature = state
    ? state.project.assets
        .map((asset) => `${asset.id}:${asset.path}:${asset.byteSize}`)
        .join("|")
    : "";
  const restoredSession = useRef<number | undefined>(undefined);
  const hasProject = Boolean(state);
  useEffect(() => {
    if (!hasProject) {
      setAssetIntegrity([]);
      return;
    }
    void refreshAssetIntegrity();
  }, [assetSignature, assetGenerations, hasProject, refreshAssetIntegrity]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [shellInfo, [generation, snapshot], entries] = await Promise.all([
          bridge.info(),
          bridge.initialSession(),
          bridge.listRecovery(),
        ]);
        if (cancelled) return;
        setInfo(shellInfo);
        restoredSession.current = snapshot?.sessionId;
        snapshots.initialize(snapshot, generation);
        setRecovery(entries);
      } catch (cause) {
        if (!cancelled) fail(cause);
      }
    })();
    return () => {
      cancelled = true;
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    };
  }, [fail, snapshots]);

  const refreshEngine = useCallback(
    async (force = false) => {
      try {
        setEngine(await bridge.forge3dProbe(force));
      } catch {
        // A missing engine is reported through the status bar, not a failure.
      }
    },
    [],
  );

  // One engine probe per session: the status bar reports whether the renderer
  // can run, without a whole workspace for it.
  // It needs about 750 MB for a few seconds, so Eco keeps it away from a scene
  // that is still loading. Rendering runs its own check when it comes first.
  const engineChecked = useRef(false);
  useEffect(() => {
    if (engineChecked.current) return;
    const check = () => { engineChecked.current = true; void refreshEngine(); };
    const delay = engineProbeDelay(budget.eco, hasProject, sessionId === restoredSession.current);
    if (!delay) { check(); return; }
    const timer = window.setTimeout(check, delay);
    return () => window.clearTimeout(timer);
  }, [budget.eco, hasProject, sessionId, refreshEngine]);

  useEffect(() => {
    void refreshStarters().catch(() => flash("Could not inspect starter data. Open New project to retry."));
    return () => { catalogVersion.current++; };
  }, [refreshStarters, flash]);

  useEffect(() => {
    const reader = autosaveStatusReader(() => bridge.autosaveStatus(), setAutosave);
    const refresh = () => void reader.read().catch(() => {});
    refresh();
    const timer = state?.dirty ? window.setInterval(refresh, 10_000) : undefined;
    window.addEventListener("focus", refresh);
    return () => {
      reader.dispose();
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [sessionId, state?.dirty, state?.path, cleanSave]);

  // Saving an already-clean document leaves the session, path, dirty bit
  // and project sequence unchanged. Refresh once, without polling on view
  // changes such as a selection or playhead update.
  const afterSave = useCallback(async (saved: SessionState) => {
    if (state && !state.dirty && saved.sessionId === state.sessionId && saved.path === state.path)
      setCleanSave(version => version + 1);
    await refreshRecovery();
  }, [state, refreshRecovery]);

  // Serialize replacement prompts, then recheck identity under the Rust session lock.
  const transition = useCallback(async (action: "new" | "open" | "close" | "restore", value?: string | null) => {
    snapshots.beginReplacement();
    try {
      const expectedSession = snapshots.generation;
      const current = await snapshots.projectAfterHistory(expectedSession);
      if (!snapshots.owns(expectedSession)) throw new Error("Project changed. Retry the command.");
      const target: import("../bridge").ReplacementTarget = action === "new" ? { action, name: null, preset: value ?? null }
        : action === "open" ? { action, path: value! } : action === "restore" ? { action, id: value! } : { action };
      let decision: import("../bridge").ReplacementGuard["decision"];
      if (current?.dirty) {
        snapshots.holdReplacementFrames();
        const answer = await new Promise<Decision>(resolve => setPrompt({
          name: current.project.name, action: ({new:"create a project", open:"open a project", close:"close the project", restore:"restore a snapshot"})[action],
          respond(answer) { setPrompt(null); resolve(answer); },
        }));
        if (answer === "cancel") throw new DOMException("Cancelled", "AbortError");
        if (answer === "save") {
          const needsPath = !current.path || current.terrainCompatibility?.saveRequiresCopy;
          const path = needsPath
            ? await saveDialog({ defaultPath: current.project.name + " copy.studio3d", filters: [PROJECT_FILTER] }) : null;
          if (needsPath && !path) throw new DOMException("Cancelled", "AbortError");
          decision = { kind: "save", path, target };
        } else {
          decision = { kind: "discard", target };
        }
        const latest = await snapshots.projectAfterHistory(expectedSession);
        if (!latest || latest.projectSequence !== current.projectSequence)
          throw new CommandFailure("stale", "Project changed during confirmation. Review the current edits first.");
      }
      const guard = { expectedSession, expectedSequence: current?.projectSequence, decision };
      snapshots.holdReplacementFrames();
      setBusy(true);
      const reply = action === "new" ? await bridge.newProject(null, value ?? null, guard, terrainResolution)
        : action === "open" ? await bridge.openProject(value!, guard)
        : action === "restore" ? await bridge.restoreRecovery(value!, guard)
        : { sessionId: await bridge.closeProject(guard) };
      if (!replaceProject(reply)) throw new Error("A newer project is already open");
      // The project has changed. A slow disk must not make New or Open ignore
      // clicks. A restore still waits, so that its snapshot isn't offered twice.
      const listed = refreshRecovery();
      if (action === "restore") await listed;
      return "project" in reply ? reply : null;
    } finally {
      snapshots.endReplacement();
      setBusy(false);
    }
  }, [snapshots, replaceProject, refreshRecovery, terrainResolution]);
  const transitionError = useCallback((error: unknown) => {
    if (!(error instanceof DOMException && error.name === "AbortError")) fail(error);
  }, [fail]);

  const applyCommand = useCallback(
    async (command: Command, terrainGeneration?: number, expectedSequence?: number | Promise<number | null>, detailed = false, expectedAssetSha256?: string) => {
      if (expectedSequence === undefined) viewStore.cancelTransformPreview?.();
      try {
        const result = await snapshots.orderHistory(sessionId, () => requestProjectSnapshot(
          async id => {
            const sequence = expectedSequence instanceof Promise ? await expectedSequence : expectedSequence;
            if (sequence === null) return null;
            return bridge.applyCommand(command, id, terrainGeneration, sequence, detailed, expectedAssetSha256);
          },
          () => {
            const relinked = relinkedAssets(command);
            if (relinked.size) {
              setAssetGenerations(current => {
                const next = new Map(current);
                for (const id of relinked) next.set(id, (current.get(id) ?? 0) + 1);
                return next;
              });
            }
          },
        ));
        return result ? { ...result.applied, projectSequence: result.state.projectSequence, snapshot: result.state } : null;
      } catch (cause) {
        if (detailed) throw cause;
        fail(cause);
        return null;
      }
    },
    [fail, requestProjectSnapshot, sessionId, snapshots],
  );

  const select = useCallback(async (ids: SelectionInput, toggle = false) => {
    viewStore.cancelTransformPreview?.();
    try {
      await snapshots.select(sessionId, ids, toggle, bridge.setSelection);
    } catch (cause) {
      fail(cause);
    }
  }, [fail, snapshots, sessionId]);

  const setPlayhead = useCallback(
    async (frame: number) => {
      try {
        await requestProjectSnapshot(id => bridge.setPlayhead(frame, id));
      } catch (cause) {
        fail(cause);
      }
    },
    [fail, requestProjectSnapshot],
  );

  /**
   * Point a directional light from the engine's ephemeris. One undoable
   * `SetTransform`; the date and place are inputs, not project state.
   */
  const setSunFromSolar = useCallback(
    async (
      id: string,
      latitude: number,
      longitude: number,
      datetimeUtc: string,
      expectedSequence?: number,
    ): Promise<SolarResult | null> => {
      try {
        const result = await snapshots.orderHistory(sessionId, current => requestProjectSnapshot(idSession => bridge.setSunFromSolar(
          id,
          latitude,
          longitude,
          datetimeUtc,
          idSession,
          expectedSequence ?? current.projectSequence,
        )));
        if (!result) return null;
        flash(
          result.daytime
            ? `Sun ${result.azimuthDeg.toFixed(0)}° · ${result.elevationDeg.toFixed(1)}° elevation`
            : "Sun is below the horizon",
        );
        return result;
      } catch (cause) {
        if (expectedSequence !== undefined) throw cause;
        fail(cause);
        return null;
      }
    },
    [fail, flash, requestProjectSnapshot, sessionId, snapshots],
  );

  const addPrimitive = useCallback(
    async (shape: PrimitiveShape) => {
      const applied = await applyCommand({
        type: "createPrimitive",
        primitive: DEFAULT_PRIMITIVES[shape],
      });
      const id = applied?.affected[0];
      if (id) await select([id]);
    },
    [applyCommand, select],
  );

  const editObjects = useCallback(async (
    action: "delete" | "duplicate", ids: string[], name?: string, sequence?: number,
  ) => {
    if (!state || !ids.length) return null;
    const byId = new Map(state.project.scene.objects.map(object => [object.id, object]));
    for (const id of ids) {
      const object = byId.get(id);
      if (!object) throw new CommandFailure("unavailable", "The object no longer exists.");
      if (object.locked || object.kind.type === "terrain" &&
        (action === "duplicate" || state.terrainCompatibility?.saveRequiresCopy)) {
        throw new CommandFailure("unavailable", "Choose an unlocked, editable object.");
      }
    }
    const depth = (id: string) => {
      let level = 0;
      for (let parent = byId.get(id)?.parent; parent; parent = byId.get(parent)?.parent) level++;
      return level;
    };
    const ordered = action === "delete" ? [...ids].sort((a, b) => depth(b) - depth(a)) : ids;
    const applied = await applyCommand({
      type: "batch",
      commands: ordered.map(id => action === "delete"
        ? { type: "deleteObject", id }
        : { type: "duplicateObject", id, name }),
    }, undefined, sequence, sequence !== undefined);
    if (applied?.affected.length) {
      if (action === "duplicate") await select(applied.affected);
      const verb = action === "duplicate" ? "Duplicated" : "Deleted";
      flash(applied.affected.length === 1 ? `${verb} object` : `${verb} ${applied.affected.length} objects`);
    }
    return applied;
  }, [applyCommand, flash, select, state]);

  const duplicateSelection = useCallback(async () => {
    await editObjects("duplicate", state?.project.selection ?? []).catch(fail);
  }, [editObjects, fail, state]);

  const deleteSelection = useCallback(async () => {
    await editObjects("delete", state?.project.selection ?? []).catch(fail);
  }, [editObjects, fail, state]);

  const importMesh = useCallback(async (command?: CommandFile) => {
    try {
      const picked = command?.path ?? await openDialog({ multiple: false, filters: [MESH_FILTER] });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      validateImportPath(path, "gltf");

      setBusy(true);
      const payload = await bridge.readMeshFile(path);
      const buffer = base64ToArrayBuffer(payload.base64);
      // Parse before registering: a corrupt file must not reach the project.
      const { meshes } = await inspectGltf(buffer, payload.name);

      const applied = await applyCommand({
        type: "importGltf",
        name: payload.name,
        path: payload.path,
        kind: payload.kind,
        byteSize: payload.byteSize,
        node: null,
      }, undefined, command?.sequence, !!command);
      requireFileCommit(applied, command);
      const id = applied?.affected[0];
      if (!id || !snapshots.owns(sessionId)) return;
      const { project } = applied.snapshot;
      const imported = project.scene.objects.find(object => object.id === id)?.kind;
      if (imported?.type === "mesh" && imported.source.type === "gltf") {
        const { asset: assetId } = imported.source;
        const asset = project.assets.find(asset => asset.id === assetId);
        if (asset) putAssetBytes(assetSource({ projectId: project.id, projectGeneration }, asset, assetRevision(asset)), buffer);
      }
      await select([id]);
      flash(`Imported ${payload.name} (${meshes} mesh${meshes === 1 ? "" : "es"})`);
    } catch (cause) {
      if (command) throw cause;
      if (snapshots.owns(sessionId)) fail(cause);
    } finally {
      setBusy(false);
    }
  }, [applyCommand, fail, flash, projectGeneration, select, sessionId, snapshots]);

  // The renderer costs seconds per frame, so requests are serialised and only
  // the newest queued view matters: dragging the camera must not build a queue.
  const pendingRender = useRef<{
    sessionId: number;
    width: number;
    height: number;
    quality: "preview" | "final";
    /** The viewport camera at the moment the frame was requested. */
    view: Promise<RenderView | undefined> | undefined;
  } | null>(null);
  const renderInFlight = useRef(false);

  const reserved = state?.project.viewport.mode === "rendered" || render.busy ||
    renderJobs.some(job => job.status === "queued" || job.status === "running");
  const policy = useRef<Promise<number> | null>(null);
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    const previous = policy.current;
    const update = (previous ?? Promise.resolve()).catch(() => {}).then(() => bridge.renderPolicy(budget.eco, reserved));
    policy.current = update;
    const attempt = async () => {
      const epoch = await update;
      if (!active || pendingRender.current || renderInFlight.current || queueBusy.current) return;
      if (!await bridge.renderHibernate(epoch, false) && active) {
        timer = window.setTimeout(() => void attempt().catch(fail), 1000);
      }
    };
    void update.then(() => {
      if (active && budget.timeout && !reserved) timer = window.setTimeout(() => void attempt().catch(fail), budget.timeout);
    }).catch(fail);
    return () => { active = false; window.clearTimeout(timer); };
  }, [budget, reserved, sessionId, fail]);
  const hibernate = async () => {
    const epoch = await policy.current;
    if (!epoch || reserved || renderInFlight.current || pendingRender.current || queueBusy.current ||
        !await bridge.renderHibernate(epoch, true)) {
      throw new CommandFailure("busy", "Renderer in use. Leave Rendered mode and wait for pending work.");
    }
    flash("Renderer idle and stopped");
  };

  const pumpRender = useCallback(async () => {
    if (renderInFlight.current) return;
    renderInFlight.current = true;
    try {
      while (pendingRender.current) {
        const request = pendingRender.current;
        pendingRender.current = null;
        if (!snapshots.owns(request.sessionId)) continue;
        setRender((current) => ({ ...current, busy: true, error: null }));
        try {
          const view = await request.view;
          if (pendingRender.current || !snapshots.owns(request.sessionId)) continue;
          const frame = await bridge.renderFrame(request.width, request.height, request.quality, view);
          if (snapshots.owns(request.sessionId)) setRender({ frame, busy: false, error: null });
        } catch (cause) {
          if (!snapshots.owns(request.sessionId)) continue;
          if (cause instanceof DOMException && cause.name === "AbortError") {
            setRender(current => ({ ...current, busy: false }));
            continue;
          }
          setRender({
            frame: null,
            busy: false,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
    } finally {
      renderInFlight.current = false;
    }
  }, [snapshots]);

  const renderViewport = useCallback(
    async (width: number, height: number, quality: "preview" | "final" = "preview") => {
      if (!snapshots.owns(sessionId)) return;
      const view = viewStore.resolve?.();
      // A newer request may supersede this promise before the queue reads it.
      void view?.catch(() => undefined);
      pendingRender.current = { sessionId, width, height, quality, view };
      await pumpRender();
    },
    [pumpRender, sessionId, snapshots],
  );

  /**
   * Drop the last Rendered frame. A frame belongs to the camera and scene that
   * produced it, so a mode switch or project change must not leave it covering
   * the live view until the next render lands.
   */
  const clearRenderFrame = useCallback(() => {
    setRender({ frame: null, busy: false, error: null });
  }, []);

  // A new project (or a close) has no rendered frame yet.
  useEffect(() => {
    setRender({ frame: null, busy: false, error: null });
  }, [sessionId]);

  const selectedMesh = useCallback(() => materialTarget(state?.project),[state]);

  const importMaterialTexture = useCallback(async (command?: CommandFile) => {
    const mesh = selectedMesh();
    if (command && (!mesh || mesh.kind.type !== "mesh")) {
      throw new CommandFailure("unavailable", "Select one mesh for the material texture.");
    }
    if (!mesh || mesh.kind.type !== "mesh") return;
    try {
      const picked = command?.path ?? await openDialog({
        multiple: false,
        filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      const payload = await validateRasterFile(validateImportPath(path, "material"));
      const asset = {
        id: crypto.randomUUID(),
        name: path.split(/[\\/]/).pop() ?? "texture.png",
        path,
        kind: "orthophoto" as const,
        byteSize: payload.byteSize,
      };
      const applied = await applyCommand({
        type: "batch",
        commands: [
          { type: "addAsset", asset },
          {
            type: "setMeshMaterial",
            id: mesh.id,
            material: { ...mesh.kind.material, texture: asset.id },
          },
        ],
      }, undefined, command?.sequence ?? state?.projectSequence, !!command);
      requireFileCommit(applied, command);
      if (applied) flash("Texture attached");
    } catch (cause) {
      if (command) throw cause;
      fail(cause);
    }
  }, [applyCommand, fail, flash, selectedMesh, state?.projectSequence]);

  const clearMaterialTexture = useCallback(async () => {
    const mesh = selectedMesh();
    if (!mesh || mesh.kind.type !== "mesh") return;
    await applyCommand({
      type: "setMeshMaterial",
      id: mesh.id,
      material: { ...mesh.kind.material, texture: null },
    });
    flash("Texture removed");
  }, [applyCommand, flash, selectedMesh]);

  /**
   * Pick a Radiance `.hdr` and make it the project's environment. Registered
   * as an asset first (same batch), so the render settings never reference an
   * id the project does not carry.
   */
  const importEnvironment = useCallback(async (command?: CommandFile) => {
    const project = state?.project;
    if (!project) return;
    try {
      const picked = command?.path ?? await openDialog({
        multiple: false,
        filters: [{ name: "Radiance HDR environment", extensions: ["hdr"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      const payload = await validateEnvironmentFile(validateImportPath(path, "hdri"));
      const asset = {
        id: crypto.randomUUID(),
        name: path.split(/[\\/]/).pop() ?? "environment.hdr",
        path,
        kind: "hdr" as const,
        byteSize: payload.byteSize,
      };
      const applied = await applyCommand({
        type: "batch",
        commands: [
          { type: "addAsset", asset },
          {
            type: "setRenderSettings",
            render: { ...project.render, environment: asset.id },
          },
        ],
      }, undefined, command?.sequence ?? state.projectSequence, !!command);
      requireFileCommit(applied, command);
      if (applied) flash(`Environment set to ${asset.name}`);
    } catch (cause) {
      if (command) throw cause;
      fail(cause);
    }
  }, [applyCommand, fail, flash, state]);

  const clearEnvironment = useCallback(async () => {
    const project = state?.project;
    if (!project) return;
    await applyCommand({
      type: "setRenderSettings",
      render: { ...project.render, environment: null },
    });
    flash("Environment cleared");
  }, [applyCommand, flash, state]);

  const prepareSourceChange = useCallback(<T,>(
    prepare: () => T | Promise<T>,
    assetId?: string,
  ) => snapshots.prepareSourceChange(
    sessionId,
    (id, asset) => bridge.reserveTerrainSourceChange(id, asset),
    prepare,
    assetId,
  ), [sessionId, snapshots]);

  const relinkAsset = useCallback(
    async (assetId: string, command?: CommandFile) => {
      if (!snapshots.owns(sessionId)) {
        requireFileCommit(false, command);
        return;
      }
      try {
        const picked = command?.path ?? await openDialog({ multiple: false });
        const path = typeof picked === "string" ? picked : null;
        if (!path) return;
        const asset = state?.project.assets.find(item => item.id === assetId);
        if (!asset) throw new CommandFailure("unavailable", "The asset is missing from this project.");
        const prepared = await prepareSourceChange(async () => {
            validateAssetPath(path, asset.kind);
            const fingerprint = await bridge.assetFingerprint(path);
            if (asset.kind === "dem") await bridge.terrainPreview(path, 48);
            else if (asset.kind === "hdr") await validateEnvironmentFile(path);
            else if (asset.kind === "gltf" || asset.kind === "glb") {
              const payload = await bridge.readMeshFile(path);
              await inspectGltf(base64ToArrayBuffer(payload.base64), payload.name);
            } else if (asset.kind === "orthophoto") {
              if (/\.tiff?$/i.test(path)) await bridge.rasterPreview(path, 64);
              else await validateRasterFile(path);
            } else {
              const terrain = state?.project.scene.objects.find(object => object.kind.type === "terrain");
              const demId = terrain?.kind.type === "terrain" ? terrain.kind.asset : undefined;
              const dem = state?.project.assets.find(entry => entry.id === demId);
              const uses = (kind: string) => state?.project.cartography.some(layer=>layer.type === kind && layer.asset === assetId);
              const [polygons, buildings] = [uses("polygon"), uses("buildings")];
              if (!dem
                || polygons && !(await bridge.polygonGeometry(dem.path, path)).ok
                || buildings && !(await bridge.buildingFootprints(dem.path, path)).ok
                || !polygons && !buildings && !(await bridge.vectorGeometry(dem.path, path)).ok) {
                throw new CommandFailure("invalid", "Could not read the vector source against the project DEM.");
              }
            }
            return { byteSize: await bridge.fileSize(path), fingerprint };
        }, assetId);
        requireFileCommit(prepared?.isCurrent(), command);
        if (!prepared?.isCurrent()) return;
        const applied = await applyCommand({
          type: "setAssetPath",
          id: assetId,
          path,
          byteSize: prepared.value.byteSize,
        }, prepared.generation, command?.sequence ?? state?.projectSequence, !!command, prepared.value.fingerprint);
        requireFileCommit(applied, command);
        if (applied && snapshots.owns(sessionId)) flash("Asset relinked");
      } catch (cause) {
        if (command) throw cause;
        if (snapshots.owns(sessionId)) fail(cause);
      }
    },
    [applyCommand, fail, flash, prepareSourceChange, sessionId, snapshots, state],
  );

  const importTerrainDem = useCallback(async (command?: CommandFile) => {
    try {
      const picked = command?.path ?? await openDialog({
        multiple: false,
        filters: [{ name: "GeoTIFF DEM", extensions: ["tif", "tiff"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      setBusy(true);
      const prepared = await prepareSourceChange(() => validateImportPath(path, "dem"));
      const generation = prepared?.generation;
      const ready = generation !== undefined && prepared?.isCurrent();
      requireFileCommit(ready, command);
      if (!ready) return;
      const applied = await requestProjectSnapshot(id => bridge.importTerrainDem(path, id, generation, command?.sequence));
      requireFileCommit(applied, command);
      if (applied) {
        flash(`Terrain DEM set to ${path.split(/[\\/]/).pop()}`);
      }
    } catch (cause) {
      if (command) throw cause;
      fail(cause);
    } finally {
      setBusy(false);
    }
  }, [fail, flash, prepareSourceChange, requestProjectSnapshot]);

  // The engine's registry: the same resolution for every import site. The
  // shell resolves the name (the engine fetches it, hash-verified, and
  // caches it), and the file that lands is then imported like any other.
  const importTerrainDemByName = useCallback(
    async (name: string) => {
      try {
        setBusy(true);
        const prepared = await prepareSourceChange(() => bridge.datasetPath(name));
        const generation = prepared?.generation;
        if (generation === undefined || !prepared?.isCurrent()) return;
        if (await requestProjectSnapshot(id => bridge.importTerrainDem(prepared.value, id, generation))) {
          flash(`Terrain DEM set from the engine's dataset "${name}"`);
        }
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [fail, flash, prepareSourceChange, requestProjectSnapshot],
  );

  const addLocalLayer = useCallback(async (
    kind: "imagery" | "vector" | "polygon" | "buildings", path: string, sequence?: number,
    colour?: [number, number, number, number],
  ) => {
    const project = state?.project;
    const terrain = project?.scene.objects.find(object => object.kind.type === "terrain");
    const assetId = terrain?.kind.type === "terrain" ? terrain.kind.asset : undefined;
    const dem = project?.assets.find(asset => asset.id === assetId);
    if (!dem) throw new CommandFailure("unavailable", "Load a terrain DEM before adding a map source.");
    sequence ??= state?.projectSequence;
    if (kind === "imagery") {
      validateAssetPath(path, "orthophoto");
      if (/\.tiff?$/i.test(path)) await bridge.rasterPreview(path, 64);
      else await validateRasterFile(path);
    } else {
      validateAssetPath(path, "vector");
      const geometry = kind === "polygon"
        ? await bridge.polygonGeometry(dem.path, path)
        : kind === "buildings"
          ? await bridge.buildingFootprints(dem.path, path)
          : await bridge.vectorGeometry(dem.path, path);
      if (!geometry.ok) throw new CommandFailure("invalid", "The map source could not be read against the DEM.");
    }
    const result = await requestProjectSnapshot(id => {
      if (kind === "imagery") return bridge.addImageryLayer(path, id, 0.82, sequence);
      if (kind === "vector") return bridge.addVectorLayer(path, id, [0.9, 0.29, 0.1, 1], 2, sequence);
      if (kind === "buildings") return bridge.addBuildingsLayer(path, id, sequence);
      return bridge.addPolygonLayer(path, id, colour ?? [0.2, 0.55, 0.75, 0.7], sequence);
    });
    if (!result) throw new CommandFailure("stale", "Project changed before the layer was added.");
    const added = result.project.cartography.find(layer=>!state?.project.cartography.some(entry=>entry.id === layer.id));
    if (added) setSelectedLayerId(added.id);
    return result;
  }, [requestProjectSnapshot, state]);

  const addImageryLayerByName = useCallback(
    async (name: string) => {
      try {
        setBusy(true);
        const path = await bridge.datasetPath(name);
        if (await addLocalLayer("imagery", path)) {
          flash(`Imagery layer added from the engine's dataset "${name}"`);
        }
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [addLocalLayer, fail, flash],
  );

  const addVectorLayerByName = useCallback(
    async (name: string) => {
      try {
        setBusy(true);
        const path = await bridge.datasetPath(name);
        if (await addLocalLayer("vector", path)) {
          flash(`Vector layer added from the engine's dataset "${name}"`);
        }
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [addLocalLayer, fail, flash],
  );

  const addVectorLayer = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [
          { name: "Vector layer", extensions: ["gpkg", "geojson", "json"] },
        ],
      });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      setBusy(true);
      if (await addLocalLayer("vector", path)) {
        flash("Vector layer added");
      }
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  }, [addLocalLayer, fail, flash]);

  const addPolygonLayer = useCallback(
    async (
      path?: string,
      colour: [number, number, number, number] = [0.2, 0.55, 0.75, 0.7],
    ) => {
      try {
        let target = path;
        if (!target) {
          const picked = await openDialog({
            multiple: false,
            filters: [{ name: "Polygon layer", extensions: ["gpkg", "geojson", "json"] }],
          });
          target = typeof picked === "string" ? picked : undefined;
        }
        if (!target) return;
        setBusy(true);
        if (await addLocalLayer("polygon", target, undefined, colour)) {
          flash("Polygon layer added");
        }
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [addLocalLayer, fail, flash],
  );

  const addBuildingsLayerByName = useCallback(
    async (name: string) => {
      try {
        setBusy(true);
        const path = await bridge.datasetPath(name);
        if (await addLocalLayer("buildings", path)) {
          flash(`Buildings layer added from the engine's dataset "${name}"`);
        }
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [addLocalLayer, fail, flash],
  );

  const addBuildingsLayer = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "Building footprints", extensions: ["geojson", "json"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      setBusy(true);
      if (await addLocalLayer("buildings", path)) {
        flash("Buildings layer added. It draws in Rendered only.");
      }
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  }, [addLocalLayer, fail, flash]);

  const addImageryLayer = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "Raster overlay", extensions: ["tif", "tiff", "png"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (!path) return;
      setBusy(true);
      if (await addLocalLayer("imagery", path)) {
        flash("Imagery layer added");
      }
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  }, [addLocalLayer, fail, flash]);

  // A layer's id is minted here: the command refuses a duplicate id, so a
  // second elevation ramp (or plate, or label layer) needs its own.
  const addCartographyLayer = useCallback(
    async (layer: CartographyLayer, index?: number, sequence?: number) => {
      const added = { ...layer, id: layer.id || crypto.randomUUID() };
      const applied = await applyCommand({ type: "addCartographyLayer", layer: added, index }, undefined, sequence, sequence !== undefined);
      if (applied) setSelectedLayerId(added.id);
      return applied;
    },
    [applyCommand],
  );

  const addRampLayer = useCallback(
    async (colormap: string, sequence?: number) => {
      return addCartographyLayer({
        id: crypto.randomUUID(),
        name: "Elevation ramp",
        visible: true,
        type: "elevationRamp",
        colormap,
        strength: 1,
        legend: false,
      }, undefined, sequence);
    },
    [addCartographyLayer],
  );

  const addPlateLayer = useCallback(
    async (title: string, sequence?: number) => {
      return addCartographyLayer({
        id: crypto.randomUUID(),
        name: "Map plate",
        visible: true,
        type: "plate",
        title,
        caption: "",
        northArrow: true,
        scaleBar: true,
        legend: true,
      }, undefined, sequence);
    },
    [addCartographyLayer],
  );

  const addGraticuleLayer = useCallback(async (sequence?: number) => {
    return addCartographyLayer({
      id: crypto.randomUUID(),
      name: "Graticule",
      visible: true,
      type: "graticule",
      intervalDeg: 1,
      colour: [0.1, 0.1, 0.12, 0.75],
      widthPx: 1,
      labels: true,
    }, undefined, sequence);
  }, [addCartographyLayer]);

  const addLabelLayer = useCallback(
    async (source: string, field: string) => {
      await addCartographyLayer({
        id: crypto.randomUUID(),
        name: "Labels",
        visible: true,
        type: "labels",
        source,
        field,
        colour: [0.08, 0.08, 0.1, 1],
        sizePx: 14,
      });
    },
    [addCartographyLayer],
  );

  const updateCartographyLayer = useCallback(
    async (layer: CartographyLayer, sequence?: number) => {
      return applyCommand({ type: "updateCartographyLayer", id: layer.id, layer }, undefined, sequence, sequence !== undefined);
    },
    [applyCommand],
  );

  const removeCartographyLayer = useCallback(
    async (id: string, sequence?: number) => {
      const applied = await applyCommand({ type: "removeCartographyLayer", id }, undefined, sequence, sequence !== undefined);
      if (applied) setSelectedLayerId((current) => (current === id ? null : current));
      return applied;
    },
    [applyCommand],
  );

  const moveCartographyLayer = useCallback(
    async (id: string, to: number) => {
      await applyCommand({ type: "moveCartographyLayer", id, to });
    },
    [applyCommand],
  );

  const applyRecipe = useCallback(
    async (id: RecipeId) => {
      const project = state?.project;
      if (!project) {
        flash("no project is open");
        return;
      }
      const recipe = findRecipe(id);
      if (!recipe) {
        flash(`unknown look recipe: ${String(id)}`);
        return;
      }
      try {
        setBusy(true);
        await applyCommand({
          type: "batch",
          commands: recipe.build(project, null),
        });
        flash(`Look applied: ${recipe.name}`);
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [applyCommand, fail, flash, state],
  );

  const applyMapLook = useCallback(async (request?: { target: string; sequence: number }) => {
    const project = state?.project;
    const terrain = project?.scene.objects.find((object) => object.kind.type === "terrain" &&
      (!request || object.id === request.target));
    if (!project || !terrain || terrain.kind.type !== "terrain") {
      if (request) throw new CommandFailure("unavailable", "This project has no eligible terrain to frame.");
      flash("This project has no terrain to frame");
      return;
    }
    try {
      setBusy(true);
      const applied = await applyCommand({ type: "applyMapLook", id: terrain.id },
        undefined, request?.sequence, !!request);
      if (!applied) return;
      // The map framing lives on the scene camera, so the viewport has to look
      // through it rather than keep its own orbit.
      setCameraView(true);
      flash("Map look applied: relief fitted, north-west sun, hillshade on");
      return applied;
    } catch (cause) {
      if (request) throw cause;
      fail(cause);
    } finally {
      setBusy(false);
    }
  }, [applyCommand, fail, flash, setCameraView, state]);

  /**
   * Offline render queue.
   *
   * The viewport's preview scheduler is newest-wins (a preview is disposable);
   * a still or a frame sequence is a job, so it runs FIFO to completion with
   * honest progress and job-specific cancellation. Each job captures
   * the render size when it is queued, so a later settings edit cannot
   * retarget work the user already started.
   */
  const commitJobs = useCallback((next: RenderJob[]) => {
    jobsRef.current = next;
    setRenderJobs(next);
  }, []);

  const updateJob = useCallback(
    (id: string, patch: Partial<Omit<RenderJob, "id">>) => {
      commitJobs(patchJob(jobsRef.current, id, patch));
      if (patch.status) commandTiming("job", { jobId: id, status: patch.status, published: patch.outputFiles?.length });
    },
    [commitJobs],
  );

  const releaseReservation = useCallback(async (session: number, id: string) => {
    if (bridge.kind !== "tauri") return;
    try {
      if (!await bridge.renderJobControl(session,id,"release")) {
        throw new Error("Could not release the renderer reservation for " + id);
      }
    } catch (error) { fail(error); }
  }, [fail]);

  const pumpJobs = useCallback(async () => {
    if (queueBusy.current) return;
    queueBusy.current = true;
    try {
      for (;;) {
        const job = nextQueuedJob(jobsRef.current);
        if (!job) break;
        if (job.sessionId !== sessionIdRef.current) {
          updateJob(job.id, { status: "cancelled", error: "Project changed before render" });
          jobSpecs.current.delete(job.id);
          await releaseReservation(job.sessionId,job.id);
          continue;
        }
        updateJob(job.id, { status: "running" });
        const published: string[] = [];
        let lastReceipt = job.receipt ?? null;
        try {
          if (job.kind === "still") {
            const spec = jobSpecs.current.get(job.id);
            const view = await spec?.view;
            if (cancelledJobs.current.has(job.id)) {
              updateJob(job.id, { status: "cancelled" });
              continue;
            }
            if (spec) spec.dispatched = true;
            const frame = await bridge.renderStill(
              job.output || null,
              view,
              job.sessionId,
              spec?.exclusive,
              spec?.sequence,
              spec?.engineFingerprint ?? job.engineFingerprint ?? null,
              job.id,
              job.requestId ?? job.id,
            );
            // A successful reply won the final-link race. A later cancellation
            // must not erase the file list or relabel that export.
            updateJob(job.id, {
              status: "done",
              done: 1,
              output: frame.path ?? job.output,
              outputFiles: frame.outputFiles,
              meshReport: frame.meshReport ?? null,
              receipt: frame.receipt ?? null,
            });
            flash(frame.path ? `Saved ${frame.path}` : "Rendered");
          } else {
            const spec = jobSpecs.current.get(job.id);
            const width = spec?.width ?? 1920;
            const height = spec?.height ?? 1080;
            let index = 0;
            let lastMeshReport = job.meshReport ?? null;
            for (; index < job.total; index += 1) {
              if (cancelledJobs.current.has(job.id)) break;
              if (job.sessionId !== sessionIdRef.current) break;
              const output = `${job.output}/frame_${String(index).padStart(4, "0")}.png`;
              const written = await bridge.renderAnimationFrame({
                sessionId: job.sessionId,
                frame: index,
                expectedSequence: spec?.sequence,
                width,
                height,
                quality: "final",
                output,
                expectedEngineFingerprint: spec?.engineFingerprint ?? job.engineFingerprint ?? null,
                jobId: job.id,
                requestId: `${job.requestId ?? job.id}:frame-${index}`,
                sequenceId: job.id,
                totalFrames: job.total,
              });
              published.push(...(written.outputFiles ?? [written.path]));
              if (written.receipt || lastReceipt) {
                lastReceipt = mergeJobReceipt(
                  written.receipt ?? lastReceipt,
                  [...published],
                  "ok",
                );
              }
              if (written.meshReport) lastMeshReport = written.meshReport;
              updateJob(job.id, {
                done: index + 1,
                outputFiles: [...published],
                receipt: lastReceipt,
                meshReport: lastMeshReport,
              });
            }
            if (index < job.total) {
              const staleProject = job.sessionId !== sessionIdRef.current;
              const cancelledReceipt = mergeJobReceipt(
                lastReceipt,
                [...published],
                published.length > 0 ? "partial" : staleProject ? "stale" : "cancelled",
                {
                  code: staleProject ? "stale_session_or_engine" : "cancelled",
                  message: staleProject
                    ? "Project changed before render"
                    : `Export stopped at frame ${index} of ${job.total}`,
                  retryable: true,
                },
              );
              updateJob(job.id, {
                status: "cancelled",
                errorCode: staleProject ? "stale_session_or_engine" : "cancelled",
                outputFiles: [...published],
                receipt: cancelledReceipt,
                meshReport: lastMeshReport,
              });
              flash(`Export stopped at frame ${index} of ${job.total}`);
            } else {
              updateJob(job.id, {
                status: "done",
                outputFiles: [...published],
                receipt: mergeJobReceipt(lastReceipt, [...published], "ok"),
                meshReport: lastMeshReport,
              });
              flash(`Exported ${job.total} frames to ${job.output}`);
            }
          }
        } catch (cause) {
          // A frame that fails because the job was cancelled (or its project
          // closed under it) is a cancellation, not an error to shout about.
          const failure = renderJobFailure(
            { ...job, outputFiles: [...published], receipt: lastReceipt },
            sessionIdRef.current,
            cancelledJobs.current.has(job.id),
            cause,
          );
          updateJob(job.id, failure);
          if (failure.status !== "cancelled") fail(cause);
        } finally {
          jobSpecs.current.delete(job.id);
          cancelledJobs.current.delete(job.id);
          await releaseReservation(job.sessionId,job.id);
        }
      }
    } finally {
      queueBusy.current = false;
    }
  }, [fail, flash, releaseReservation, updateJob]);

  const enqueueRenderJob = useCallback(
    (
      job: RenderJob,
      spec: {
        width: number;
        height: number;
        exclusive?: boolean;
        sequence?: number;
        engineFingerprint?: string | null;
        view?: Promise<RenderView | undefined>;
      },
    ) => {
      jobSpecs.current.set(job.id, spec);
      commitJobs(enqueueJob(jobsRef.current, job));
      void pumpJobs();
    },
    [commitJobs, pumpJobs],
  );

  /** Shared pre-enqueue native admission check (B02). */
  const verifyAdmissionBeforeEnqueue = useCallback(
    async (
      snapshot: SessionState,
      kind: "still" | "keyed-frame",
      jobId: string,
      requestId: string,
      reserve = true,
    ): Promise<string | null> => {
      const fingerprint = engine?.identity?.fingerprint ?? null;
      if (bridge.kind === "tauri") {
        const admission = await bridge.checkRenderAdmission(
          snapshot.sessionId,
          kind,
          "final",
          snapshot.projectSequence,
          fingerprint,
          jobId,
          requestId,
          reserve,
        );
        if (!admission.admitted) {
          const msg = admission.error?.message ?? "Render rejected by engine capability guard.";
          const rem = admission.error?.remediation ? ` ${admission.error.remediation}` : "";
          throw new CommandFailure(
            admission.status === "stale" ? "stale" : "unavailable",
            `${msg}${rem}`,
          );
        }
        const verified = admission.engineFingerprint;
        try {
          if (!verified || (fingerprint && fingerprint !== verified))
            throw new CommandFailure("stale","The renderer identity changed during admission.");
          const current = await snapshots.projectAfterHistory(snapshot.sessionId);
          if (current?.revision !== snapshot.revision || current.projectSequence !== snapshot.projectSequence)
            throw new CommandFailure("stale","The project changed during admission.");
          return verified;
        } catch (error) {
          if (reserve) await releaseReservation(snapshot.sessionId,jobId);
          throw error;
        }
      }
      const local = evaluateRenderAdmission(snapshot.project, engine, kind, "final", fingerprint);
      if (!local.admitted) {
        const msg = local.error?.message ?? "Render rejected by engine capability guard.";
        const rem = local.error?.remediation ? ` ${local.error.remediation}` : "";
        throw new CommandFailure(
          local.status === "stale" ? "stale" : "unavailable",
          `${msg}${rem}`,
        );
      }
      return local.engineFingerprint ?? fingerprint;
    },
    [engine, releaseReservation, snapshots],
  );

  /** Queue one still; its path is already chosen (null in the preview). */
  const enqueueStill = useCallback(
    (
      path: string | null,
      exclusive = false,
      engineFingerprint?: string | null,
      jobId?: string,
      requestId?: string,
    ) => {
      if (!state) return;
      const { width, height } = state.project.render;
      const fp = engineFingerprint ?? engine?.identity?.fingerprint ?? null;
      const job = newRenderJob({
        id: jobId,
        requestId,
        sessionId: state.sessionId,
        revision: state.revision,
        sequence: state.projectSequence,
        engineFingerprint: fp,
        kind: "still",
        label: path ? "Still → " + path.split(/[\\/]/).pop() : "Still",
        total: 1,
        output: path ?? "",
      });
      const view = viewStore.resolve?.()?.then(pose => pose && structuredClone(pose));
      void view?.catch(() => {});
      enqueueRenderJob(job, {
        width,
        height,
        exclusive,
        sequence: state.projectSequence,
        engineFingerprint: fp,
        view,
      });
      return job.id;
    },
    [engine, enqueueRenderJob, state],
  );

  /**
   * Queue the whole timeline as a PNG sequence. Runs B02 admission before
   * enqueueing and freezes the engine fingerprint for dispatch verification.
   */
  const exportFrames = useCallback(
    async (directory: string) => {
      const snapshot = state;
      if (!snapshot) return;
      const jobId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      try {
        const fp = await verifyAdmissionBeforeEnqueue(snapshot, "keyed-frame", jobId, requestId);
        const { timeline, render: renderSettings } = snapshot.project;
        const total = timeline.length + 1;
        const name = directory.split(/[\\/]/).filter(Boolean).pop() ?? "sequence";
        enqueueRenderJob(
          newRenderJob({
            id: jobId,
            requestId,
            sessionId: snapshot.sessionId,
            revision: snapshot.revision,
            sequence: snapshot.projectSequence,
            engineFingerprint: fp,
            kind: "sequence",
            label: `Sequence · ${total} frames → ${name}`,
            total,
            output: directory,
          }),
          {
            width: renderSettings.width,
            height: renderSettings.height,
            sequence: snapshot.projectSequence,
            engineFingerprint: fp,
          },
        );
      } catch (cause) {
        fail(cause);
      }
    },
    [enqueueRenderJob, fail, state, verifyAdmissionBeforeEnqueue],
  );

  const cancelRenderJob = useCallback(async (id:string) => {
    const job = jobsRef.current.find(j => j.id === id);
    if (!job || !canCancelJob(job)) return false;
    if (job.status === "queued") {
      // Remove from the FIFO synchronously, before any asynchronous release.
      jobSpecs.current.delete(id);
      updateJob(id, { status:"cancelled", errorCode:"cancelled" });
      await releaseReservation(job.sessionId,id);
      return true;
    }
    try {
      if (bridge.kind === "tauri" && !await bridge.renderJobControl(job.sessionId,id,"cancel")) {
        // A running still can enter the native worker as this request crosses IPC.
        // Fall back to the same job's scoped still cancellation, never service-wide.
        if (job.kind !== "still" || !jobSpecs.current.get(id)?.dispatched) return false;
        let accepted = false;
        for (let attempt = 0; attempt < 20; attempt++) {
          if (!jobsRef.current.some(entry => entry.id === id && entry.sessionId === job.sessionId && entry.status === "running")) return false;
          if (await bridge.cancelStill(job.sessionId, id)) {
            accepted = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        if (!accepted) return false;
      }
      if (jobsRef.current.some(j=>j.id === id && j.status === "running")) cancelledJobs.current.add(id);
      flash("Stopping " + job.label + "…");
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  }, [fail, flash, releaseReservation, updateJob]);

  const cancelExport = useCallback(() => {
    for (const job of jobsRef.current) {
      if (job.kind === "sequence" && canCancelJob(job)) void cancelRenderJob(job.id);
    }
  }, [cancelRenderJob]);

  const clearFinishedJobs = useCallback(() => {
    commitJobs(dropFinishedJobs(jobsRef.current));
  }, [commitJobs]);

  useEffect(() => {
    for (const job of jobsRef.current) {
      if (job.sessionId !== sessionId && canCancelJob(job)) void cancelRenderJob(job.id);
    }
  }, [sessionId, cancelRenderJob]);

  const runningSequence = renderJobs.find(
    (job) => job.kind === "sequence" && job.status === "running",
  );
  const exporting = runningSequence
    ? { done: runningSequence.done, total: runningSequence.total }
    : null;

  const setViewportMode = useCallback(
    async (mode: ViewportMode) => {
      const project = state?.project;
      if (!project) return;
      await applyCommand({
        type: "setViewport",
        viewport: { ...project.viewport, mode },
      });
    },
    [applyCommand, state],
  );

  const setHillshade = useCallback(
    async (hillshade: boolean) => {
      const project = state?.project;
      if (!project) return;
      await applyCommand({
        type: "setViewport",
        viewport: { ...project.viewport, hillshade },
      });
    },
    [applyCommand, state],
  );

  const actions = useMemo<SessionApi["actions"]>(
    () => ({
      selectCartographyLayer(id: string | null) {
        setSelectedLayerId(id);
      },

      async newProject() {
        // Kept for programmatic use (keyboard shortcut opens the dialog instead).
        await actions.createProject(null);
      },

      async requestNewProject() {
        if (snapshots.replacing) return;
        if (presets.length === 0) {
          void refreshStarters().catch(() => flash("Could not inspect starter data."));
        }
        setNewProjectOpen(true);
      },

      dismissNewProject() {
        setNewProjectOpen(false);
      },

      async createProject(presetId) {
        setNewProjectOpen(false);
        await transition("new", presetId).catch(transitionError);
      },

      async openProject() {
        try {
          const path = await openDialog({ multiple: false, filters: [PROJECT_FILTER] });
          if (typeof path === "string") await transition("open", path);
        } catch (error) { transitionError(error); }
      },

      async commandProject(action, value) {
        if (action !== "save") return transition(action, value);
        const saved = await snapshots.orderHistory(sessionId, current => {
          if (!value && (!current.path || current.terrainCompatibility?.saveRequiresCopy)) {
            throw new CommandFailure("path_required", "Choose a new .studio3d path.");
          }
          return requestProjectSnapshot(id => bridge.saveProject(value ?? null, id, !!value, current.projectSequence));
        });
        if (!saved) throw new Error("No current project to save");
        await afterSave(saved);
        return saved;
      },

      async commandHistory(action) {
        viewStore.cancelTransformPreview?.();
        const result = await snapshots.orderHistory(sessionId, () => requestProjectSnapshot(bridge[action]));
        if (!result) throw new Error("History is unavailable");
        return result.state;
      },

      readCommandState: async () => snapshots.reconcile(await bridge.sessionSnapshot(), replaceProject),
      commandEdit: (command, expectedSequence) => applyCommand(command, undefined, expectedSequence, true),
      async commandImport(kind: ImportKind, path, sequence) {
        await { dem: importTerrainDem, gltf: importMesh, hdri: importEnvironment, material: importMaterialTexture }[kind]({ path, sequence });
        return bridge.state();
      },
      async commandRelink(target, path, sequence) {
        const asset = resolveNamedTarget(state?.project.assets ?? [], target, "Asset");
        await relinkAsset(asset.id, { path, sequence });
        return bridge.state();
      },
      async commandDataset(kind: DatasetKind, name, sequence) {
        const entries = datasetEntries(await bridge.datasetList(), kind).filter(entry => entry.name === name);
        if (entries.length > 1) throw new CommandFailure("ambiguous", "More than one dataset has this name.");
        const source = entries[0]?.path;
        if (!source) throw new CommandFailure("unavailable", "This dataset is unavailable locally. Open the dataset picker to download it.");
        if (kind === "dem") {
          await importTerrainDem({ path: validateAssetPath(source, "dem"), sequence });
        } else {
          const assetKind = kind === "overlay" ? "orthophoto" : "vector";
          await addLocalLayer(kind === "overlay" ? "imagery" : kind, validateAssetPath(source, assetKind), sequence);
        }
        return bridge.state();
      },
      async commandLayer(command: LayerCommand, sequence) {
        const project = state?.project;
        if (!project) throw new CommandFailure("unavailable", "Open a project first.");
        let applied;
        if (command.operation === "add") {
          switch (command.kind) {
            case "imagery":
            case "vector":
            case "polygon":
            case "buildings": applied = await addLocalLayer(command.kind, command.path, sequence); break;
            case "ramp": applied = await addRampLayer(command.colormap, sequence); break;
            case "graticule": applied = await addGraticuleLayer(sequence); break;
            case "plate": applied = await addPlateLayer(command.title, sequence); break;
          }
        } else {
          const layer = resolveNamedTarget(project.cartography ?? [], command.target, "Layer");
          applied = command.operation === "remove"
            ? await removeCartographyLayer(layer.id, sequence)
            : await updateCartographyLayer({ ...layer, visible: command.visible }, sequence);
        }
        if (!applied) throw new CommandFailure("stale", "Project changed before the layer edit committed.");
        return bridge.state();
      },
      async commandObject(action, target, name, sequence) {
        const object = resolveNamedTarget(state?.project.scene.objects ?? [], target, "Object");
        const applied = await editObjects(action, [object.id], name, sequence);
        if (!applied) throw new CommandFailure("stale", "Project changed before the object edit committed.");
        return bridge.state();
      },
      async commandMapLook(target, sequence) {
        const applied = await applyMapLook({ target, sequence });
        if (!applied) throw new CommandFailure("stale", "Project changed before the map look committed.");
        return applied.snapshot;
      },

      async commandStill(requestKey, path) {
        if (!state) throw new Error("No project is open");
        return admissions.current.request(state.sessionId, requestKey, state, path,
          engine?.identity?.fingerprint ?? null, async () => {
            const jobId = crypto.randomUUID();
            const fp = await verifyAdmissionBeforeEnqueue(state, "still", jobId, requestKey);
            let admitted: string | undefined;
            try {
              admitted = admissions.current.admit(
                state.sessionId, requestKey, stillFingerprint(state,path,fp),
                () => {
                  const id = enqueueStill(path ?? null, true, fp, jobId, requestKey);
                  if (!id) throw new CommandFailure("stale","No project is open");
                  return id;
                },
                id => jobsRef.current.some(job => job.id === id && canCancelJob(job)),
              );
              return admitted;
            } finally {
              if (admitted !== jobId) await releaseReservation(state.sessionId,jobId);
            }
          });
      },

      async renderStill() {
        if (!state) return;
        const jobId = crypto.randomUUID();
        const requestId = crypto.randomUUID();
        let fp: string | null = null;
        try {
          fp = await verifyAdmissionBeforeEnqueue(state, "still", jobId, requestId, false);
        } catch (cause) {
          fail(cause);
          return;
        }
        const name = (state.project.name || "untitled").replace(/[^A-Za-z0-9-_]+/g, "-");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const slash = Math.max(
          state.path?.lastIndexOf("/") ?? -1,
          state.path?.lastIndexOf("\\") ?? -1,
        );
        const dir = state.path && slash > 0 ? state.path.slice(0, slash) : null;
        const picked = await saveDialog({
          defaultPath: dir
            ? `${dir}/renders/${name}-${stamp}.png`
            : `${name}-${stamp}.png`,
          filters: [{ name: "PNG image", extensions: ["png"] }],
        });
        if (!picked) return;
        try {
          const verified = await verifyAdmissionBeforeEnqueue(state,"still",jobId,requestId);
          if (verified !== fp) {
            await releaseReservation(state.sessionId,jobId);
            throw new CommandFailure("stale","Renderer changed while the save dialog was open.");
          }
          try { enqueueStill(picked, true, verified, jobId, requestId); }
          catch (error) { await releaseReservation(state.sessionId,jobId); throw error; }
        } catch (error) { fail(error); }
      },

      exportFrames,
      cancelExport,
      cancelRenderJob,
      clearFinishedJobs,

      async saveProject(saveAs = false) {
        if (!state) return;
        try {
          const saved = await snapshots.orderHistory(sessionId, current => requestProjectSnapshot(async id => {
            let path: string | null = null;
            if (saveAs || !current.path || current.terrainCompatibility?.saveRequiresCopy) {
              const name = current.project.name || "untitled";
              const suffix = current.terrainCompatibility?.saveRequiresCopy ? " copy" : "";
              path = await saveDialog({
                defaultPath: `${name}${suffix}.studio3d`,
                filters: [PROJECT_FILTER],
              });
              if (!path || !snapshots.owns(id)) return null;
            }
            setBusy(true);
            return bridge.saveProject(path, id, !!path, current.projectSequence);
          }));
          if (!saved) return;
          await afterSave(saved);
          flash(`Saved ${saved.path ?? "project"}`);
        } catch (cause) {
          fail(cause);
        } finally {
          setBusy(false);
        }
      },

      async closeProject() {
        await transition("close").catch(transitionError);
      },

      apply: (command, expectedSequence) => applyCommand(command, undefined, expectedSequence),

      async undo() {
        viewStore.cancelTransformPreview?.();
        try {
          await snapshots.orderHistory(sessionId, () => requestProjectSnapshot(bridge.undo));
        } catch (cause) {
          fail(cause);
        }
      },

      async redo() {
        viewStore.cancelTransformPreview?.();
        try {
          await snapshots.orderHistory(sessionId, () => requestProjectSnapshot(bridge.redo));
        } catch (cause) {
          fail(cause);
        }
      },

      select,
      setPlayhead,
      setSunFromSolar,
      addPrimitive,
      duplicateSelection,
      deleteSelection,
      importMesh: () => importMesh(),

      refreshEngine,
      importMaterialTexture: () => importMaterialTexture(),
      clearMaterialTexture,
      importEnvironment: () => importEnvironment(),
      clearEnvironment,
      relinkAsset,
      refreshAssetIntegrity,
      importTerrainDem: () => importTerrainDem(),
      importTerrainDemByName,
      addImageryLayerByName,
      addVectorLayerByName,
      addVectorLayer,
      addPolygonLayer,
      addBuildingsLayer,
      addBuildingsLayerByName,
      addImageryLayer,
      async addCartographyLayer(layer, index) { await addCartographyLayer(layer, index); },
      async addRampLayer(colormap) { await addRampLayer(colormap); },
      async addPlateLayer(title) { await addPlateLayer(title); },
      async addGraticuleLayer() { await addGraticuleLayer(); },
      addLabelLayer,
      async updateCartographyLayer(layer) { await updateCartographyLayer(layer); },
      async removeCartographyLayer(id) { await removeCartographyLayer(id); },
      moveCartographyLayer,
      async applyMapLook() { await applyMapLook(); },
      applyRecipe,
      setViewportMode,
      setHillshade,
      renderViewport,
      clearRenderFrame,

      async restoreRecovery(id) {
        return transition("restore", id).then(
          restored => restored !== null,
          error => { transitionError(error); return false; },
        );
      },

      async discardRecovery(id) {
        try {
          await bridge.discardRecovery(id);
          await refreshRecovery();
          flash("Recovery snapshot discarded");
        } catch (cause) {
          fail(cause);
        }
      },

      dismissError() {
        setError(null);
      },

      notify(message) {
        flash(message);
      },
    }),
    [
      addPrimitive,
      applyCommand,
      applyMapLook,
      applyRecipe,
      editObjects,
      addLocalLayer,
      deleteSelection,
      duplicateSelection,
      fail,
      flash,
      transition, transitionError, snapshots, sessionId, afterSave,
      presets.length, refreshStarters,
      importMesh,
      importMaterialTexture,
      clearMaterialTexture,
      importEnvironment,
      clearEnvironment,
      relinkAsset,
      refreshAssetIntegrity,
      importTerrainDem,
      importTerrainDemByName,
      addImageryLayerByName,
      addVectorLayerByName,
      addVectorLayer,
      addPolygonLayer,
      addBuildingsLayer,
      addBuildingsLayerByName,
      addImageryLayer,
      addCartographyLayer,
      addRampLayer,
      addPlateLayer,
      addGraticuleLayer,
      addLabelLayer,
      updateCartographyLayer,
      removeCartographyLayer,
      moveCartographyLayer,
      refreshEngine,
      refreshRecovery,
      replaceProject,
      requestProjectSnapshot,
      enqueueStill,
      verifyAdmissionBeforeEnqueue,
      releaseReservation,
      renderViewport,
      clearRenderFrame,
      exportFrames,
      cancelExport,
      cancelRenderJob,
      clearFinishedJobs,
      select,
      setPlayhead,
      setSunFromSolar,
      setViewportMode,
      setHillshade,
      state,
    ],
  );

  const value: SessionApi = {
    tier, setTier, budget, hibernate,
    presets, starterTransfer, downloadStarter, cancelStarterDownload,
    starterAvailability: async () => (await (starterLookup.current ?? refreshStarters())) ?? [],
    newProjectOpen,
    awaitingReplacementDecision: !!prompt,
    deferFrame: (session, resume) => snapshots.deferFrame(session, resume),
    info,
    state,
    projectGeneration,
    assetGenerations,
    autosave,
    recovery,
    error,
    notice,
    busy,
    tool,
    setTool,
    selectedLayerId,
    space,
    setSpace,
    cameraView,
    setCameraView,
    flyMode,
    recordingCameraId,
    setFlyMode,
    engine,
    render,
    exporting,
    assetIntegrity,
    renderJobs,
    terrainResolution,
    requestedResolution,
    setTerrainResolution,
    actions,
  };

  return <SessionContext.Provider value={value}>{children}{prompt && <UnsavedDialog {...prompt} />}</SessionContext.Provider>;
}

