import type {
  EngineStatus,
  JobReceipt,
  MeshReport,
  Project,
  RenderAdmissionResult,
  RenderErrorInfo,
  RenderQuality,
} from "../bridge/types";

/**
 * Offline render queue — the pure half.
 *
 * The viewport scheduler is "newest wins" (a preview is disposable). Offline
 * work is the opposite: a still or a frame sequence is a job that must run to
 * completion, in order, with visible progress and job-specific cancellation.
 * This module owns the job state machine and capability admission
 * mirror; `session.tsx` owns the IPC.
 */

export type RenderJobKind = "still" | "sequence";

export type RenderJobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface RenderJob {
  id: string;
  requestId?: string;
  /** Project session this job was queued against; never retarget it. */
  sessionId: number;
  revision?: number;
  sequence?: number;
  /** Engine fingerprint frozen at enqueue time; mismatch at dispatch rejects as stale (B02). */
  engineFingerprint?: string | null;
  kind: RenderJobKind;
  label: string;
  /** Frames to render; 1 for a still. */
  total: number;
  /** Frames finished so far. */
  done: number;
  status: RenderJobStatus;
  /** File for a still, directory for a sequence. */
  output: string;
  error: string | null;
  errorCode?: string | null;
  remediation?: string | null;
  missingCapabilities?: string[];
  outputFiles?: string[];
  meshReport?: MeshReport | null;
  receipt?: JobReceipt | null;
}

export interface RenderJobInput {
  id?: string;
  requestId?: string;
  sessionId: number;
  revision?: number;
  sequence?: number;
  engineFingerprint?: string | null;
  kind: RenderJobKind;
  label: string;
  total: number;
  output: string;
}

/**
 * Derive the exact sorted A04 capability set required by a frozen project
 * request. Mirrors `studio_core::renderer_contract::expand_required_capabilities`.
 */
export function deriveRequiredCapabilities(
  project: Project,
  kind: "preview" | "still" | "keyed-frame",
  quality: RenderQuality = kind === "preview" ? "preview" : "final",
): string[] {
  const effectiveQuality: RenderQuality = kind === "preview" ? quality : "final";
  const caps = new Set<string>(["render.terrain_still"]);
  if (kind === "keyed-frame") {
    caps.add("render.keyed_frame");
  }

  const byId = new Map(project.scene.objects.map((o) => [o.id, o]));
  const isEffectivelyVisible = (obj: Project["scene"]["objects"][number]): boolean => {
    const visited = new Set<string>();
    let cur: Project["scene"]["objects"][number] | undefined = obj;
    while (cur) {
      if (!cur.visible) return false;
      if (visited.has(cur.id)) break;
      visited.add(cur.id);
      cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
    return true;
  };
  const hasVisibleTerrain = project.scene.objects.some(
    (obj) => isEffectivelyVisible(obj) && obj.kind.type === "terrain",
  );
  const hasVisibleGltfMesh =
    hasVisibleTerrain &&
    project.scene.objects.some(
      (obj) =>
        isEffectivelyVisible(obj) &&
        obj.kind.type === "mesh" &&
        obj.kind.source.type === "gltf",
    );
  if (hasVisibleGltfMesh) {
    caps.add("mesh.camera_projection");
    caps.add("frame.terrain_projection");
  }

  const render = project.render;
  if (render.sky && render.environment) {
    caps.add("sky.hdri_backdrop");
  }
  if (Number.isFinite(render.iblIntensity) && Math.abs(render.iblIntensity - 1.0) > 1e-6) {
    caps.add("lighting.ibl_intensity");
  }

  if (effectiveQuality === "final") {
    if (render.stillAov.albedo) {
      caps.add("frame.in_memory_aov");
      caps.add("aov.albedo");
    }
    if (render.stillAov.normal) {
      caps.add("frame.in_memory_aov");
      caps.add("aov.normal");
    }
    if (render.stillAov.depth) {
      caps.add("frame.in_memory_aov");
      caps.add("aov.depth");
    }
    if (render.stillDenoise) {
      caps.add("denoise.oidn_runtime");
      caps.add("frame.in_memory_aov");
      caps.add("aov.albedo");
      caps.add("aov.normal");
      caps.add("aov.depth");
    }
  }

  for (const layer of project.cartography ?? []) {
    if (!layer.visible) continue;
    if (layer.type === "plate") {
      caps.add("frame.in_memory_aov");
      caps.add("aov.depth");
    } else if (
      layer.type === "vector" ||
      layer.type === "polygon" ||
      layer.type === "graticule" ||
      layer.type === "labels"
    ) {
      caps.add("frame.terrain_projection");
    }
  }

  return [...caps].sort();
}

/**
 * Pure client-side mirror of native B02 render admission. Used by UI menus,
 * command palette, and queue pre-checks; native IPC enforces the exact same
 * check before dispatch and cannot be bypassed.
 */
export function evaluateRenderAdmission(
  project: Project,
  engine: EngineStatus | null | undefined,
  kind: "preview" | "still" | "keyed-frame",
  quality: RenderQuality = kind === "preview" ? "preview" : "final",
  expectedEngineFingerprint?: string | null,
): RenderAdmissionResult {
  const required = deriveRequiredCapabilities(project, kind, quality);
  const currentFp = engine?.identity?.fingerprint ?? null;

  if (kind !== "preview" && quality !== "final") {
    return {
      admitted: false,
      status: "malformed",
      requiredCapabilities: required,
      missingCapabilities: [],
      engineFingerprint: currentFp,
      error: {
        code: "malformed_reply",
        message: "File exports require final quality.",
        retryable: false,
      },
    };
  }

  if (expectedEngineFingerprint && expectedEngineFingerprint !== currentFp) {
    const error: RenderErrorInfo = {
      code: "stale_session_or_engine",
      message: "Engine identity changed between enqueue and dispatch; stale render admission rejected.",
      retryable: true,
      remediation: "Recheck the Forge3D engine status and re-submit the render job.",
    };
    return {
      admitted: false,
      status: "stale",
      requiredCapabilities: required,
      missingCapabilities: [],
      engineFingerprint: currentFp,
      error,
    };
  }

  if (!engine || !engine.available) {
    const error: RenderErrorInfo = {
      code: "capability_unsupported",
      message: engine ? `Cannot render: ${engine.detail}` : "Forge3D engine has not been verified yet.",
      retryable: true,
      missingCapabilities: required,
      remediation:
        engine?.remediation ??
        "Install forge3d, rasterio and Pillow and set FORGE3D_STUDIO_PYTHON.",
    };
    return {
      admitted: false,
      status: "unsupported",
      requiredCapabilities: required,
      missingCapabilities: required,
      engineFingerprint: currentFp,
      error,
    };
  }

  const caps = engine.capabilities ?? {};
  const missing = required.filter((cap) => caps[cap]?.status !== "verified");
  if (missing.length > 0) {
    let code = "capability_unsupported";
    if (quality === "final" && project.render.stillDenoise && missing.includes("denoise.oidn_runtime")) {
      code = "denoise_unavailable";
    } else if (
      (project.cartography ?? []).some((l) => l.visible && l.type === "plate") &&
      (missing.includes("aov.depth") || missing.includes("frame.in_memory_aov"))
    ) {
      code = "plate_depth_unavailable";
    } else if (
      quality === "final" &&
      (project.render.stillAov.albedo || project.render.stillAov.normal || project.render.stillAov.depth) &&
      missing.some((m) => m.startsWith("aov.") || m === "frame.in_memory_aov")
    ) {
      code = "aov_unavailable";
    }
    const remediation = `Required capabilities not verified on the selected engine: ${missing.join(", ")}. ${
      engine.remediation ?? "Select a qualified Forge3D engine build or disable unsupported features."
    }`;
    const error: RenderErrorInfo = {
      code,
      message: `Render rejected: selected Forge3D engine (${engine.packageVersion ?? "unknown"}) does not verify required capabilities [${missing.join(", ")}].`,
      retryable: false,
      missingCapabilities: missing,
      remediation,
    };
    return {
      admitted: false,
      status: "unsupported",
      requiredCapabilities: required,
      missingCapabilities: missing,
      engineFingerprint: currentFp,
      error,
    };
  }

  return {
    admitted: true,
    status: "ok",
    requiredCapabilities: required,
    missingCapabilities: [],
    engineFingerprint: currentFp,
  };
}

/** A queued job, with a stable id and a whole number of frames. */
export function newRenderJob(input: RenderJobInput): RenderJob {
  const total =
    Number.isFinite(input.total) && input.total > 0 ? Math.floor(input.total) : 1;
  return {
    id: input.id ?? crypto.randomUUID(),
    requestId: input.requestId ?? crypto.randomUUID(),
    sessionId: input.sessionId,
    revision: input.revision,
    sequence: input.sequence,
    engineFingerprint: input.engineFingerprint ?? null,
    kind: input.kind,
    label: input.label,
    total,
    done: 0,
    status: "queued",
    output: input.output,
    error: null,
  };
}

/** Append a job. The queue is FIFO: the order the user started things in. */
export function enqueueJob(jobs: RenderJob[], job: RenderJob): RenderJob[] {
  return [...jobs, job];
}

/** Replace one job in place, preserving order. Unknown ids are a no-op. */
export function patchJob(
  jobs: RenderJob[],
  id: string,
  patch: Partial<Omit<RenderJob, "id">>,
): RenderJob[] {
  return jobs.map((job) => job.id === id && (job.status === "running" || job.status === "queued")
    ? { ...job, ...patch } : job);
}

/** The next job the worker should run: the first queued one, or null. */
export function nextQueuedJob(jobs: RenderJob[]): RenderJob | null {
  return jobs.find((job) => job.status === "queued") ?? null;
}

/** Fraction complete, 0..1. */
export function jobProgress(job: RenderJob): number {
  if (job.total <= 0) return 0;
  return Math.min(1, Math.max(0, job.done / job.total));
}

export function canCancelJob(job: RenderJob): boolean {
  return job.status === "queued" || job.status === "running";
}

export interface RenderJobFailure {
  status: "cancelled" | "failed";
  error: string | null;
  errorCode?: string | null;
  remediation?: string | null;
  missingCapabilities?: string[];
  outputFiles?: string[];
  meshReport?: MeshReport | null;
  receipt?: JobReceipt | null;
}

/**
 * Merge cumulative published files and terminal status into a `JobReceipt` so
 * sequence/multi-file cancellations and partial failures never omit earlier
 * published frames (D04).
 */
export function mergeJobReceipt(
  baseReceipt: JobReceipt | null | undefined,
  outputFiles: string[],
  statusOverride?: JobReceipt["status"],
  errorOverride?: JobReceipt["error"],
): JobReceipt | null {
  if (!baseReceipt) return null;
  const mergedFiles = [
    ...new Set([
      ...outputFiles.filter((file): file is string => typeof file === "string" && file.length > 0),
      ...(baseReceipt.publishedFiles ?? []).filter(
        (file): file is string => typeof file === "string" && file.length > 0,
      ),
    ]),
  ];
  return {
    ...baseReceipt,
    ...(statusOverride ? { status: statusOverride } : {}),
    publishedFiles: mergedFiles,
    ...(errorOverride !== undefined ? { error: errorOverride } : {}),
  };
}

/** Classify an IPC failure without depending on React's publication order. */
export function renderJobFailure(
  job: RenderJob,
  currentSessionId: number | undefined,
  explicitlyCancelled: boolean,
  cause: unknown,
): RenderJobFailure {
  const detail = typeof cause === "object" && cause !== null ? (cause as Record<string, unknown>) : undefined;
  const message =
    detail && typeof detail.message === "string" ? detail.message : String(cause);
  const partial =
    detail && Array.isArray(detail.outputFiles)
      ? detail.outputFiles.filter((file): file is string => typeof file === "string" && file.length > 0)
      : [];
  const rawReceipt =
    detail && typeof detail.receipt === "object" && detail.receipt !== null
      ? (detail.receipt as JobReceipt)
      : null;
  const priorReceiptFiles = Array.isArray(job.receipt?.publishedFiles)
    ? job.receipt.publishedFiles.filter((file): file is string => typeof file === "string" && file.length > 0)
    : [];
  const rawReceiptFiles = Array.isArray(rawReceipt?.publishedFiles)
    ? rawReceipt.publishedFiles.filter((file): file is string => typeof file === "string" && file.length > 0)
    : [];
  const outputFiles = [
    ...new Set([...(job.outputFiles ?? []), ...priorReceiptFiles, ...rawReceiptFiles, ...partial]),
  ];
  const published = outputFiles.length ? { outputFiles } : {};
  const errorCode =
    detail && typeof detail.code === "string" ? detail.code : rawReceipt?.error?.code ?? null;
  const remediation =
    detail && typeof detail.remediation === "string" ? detail.remediation : null;
  const missingCapabilities =
    detail && Array.isArray(detail.missingCapabilities)
      ? detail.missingCapabilities.filter((c): c is string => typeof c === "string" && c.length > 0)
      : undefined;
  const baseReceipt = rawReceipt ?? job.receipt ?? null;
  const meshReport =
    rawReceipt?.meshReport ??
    (detail && typeof detail.meshReport === "object" && detail.meshReport !== null
      ? (detail.meshReport as MeshReport)
      : null);
  const staleEngine = errorCode === "stale_session_or_engine";
  const staleProject =
    !staleEngine &&
    (job.sessionId !== currentSessionId || message.includes("studio.session_mismatch"));
  if (explicitlyCancelled || staleProject || errorCode === "cancelled" || message.startsWith("cancelled:")) {
    const code = errorCode ?? (staleProject ? "stale_session_or_engine" : "cancelled");
    const receiptStatus: JobReceipt["status"] =
      outputFiles.length > 0 ? "partial" : staleProject ? "stale" : "cancelled";
    const receipt = mergeJobReceipt(
      baseReceipt,
      outputFiles,
      receiptStatus,
      rawReceipt?.error ?? {
        code,
        message: staleProject ? "Project changed before render" : message || "Render cancelled",
        retryable: true,
      },
    );
    return {
      status: "cancelled",
      error: staleProject ? "Project changed before render" : null,
      errorCode: code,
      remediation,
      receipt,
      meshReport,
      ...published,
    };
  }
  const failReceiptStatus: JobReceipt["status"] =
    outputFiles.length > 0 ? "partial" : (rawReceipt?.status ?? "failed");
  const receipt = mergeJobReceipt(
    baseReceipt,
    outputFiles,
    failReceiptStatus,
    rawReceipt?.error,
  );
  return {
    status: "failed",
    error: message,
    errorCode,
    remediation,
    ...(missingCapabilities?.length ? { missingCapabilities } : {}),
    receipt,
    meshReport,
    ...published,
  };
}

/** Counts for the queue header. */
export function queueSummary(jobs: RenderJob[]): {
  queued: number;
  running: number;
  failed: number;
  finished: number;
} {
  let queued = 0;
  let running = 0;
  let failed = 0;
  let finished = 0;
  for (const job of jobs) {
    if (job.status === "queued") queued += 1;
    else if (job.status === "running") running += 1;
    else if (job.status === "failed") failed += 1;
    else finished += 1;
  }
  return { queued, running, failed, finished };
}

/** Drop finished/failed/cancelled entries, keeping anything still pending. */
export function clearFinishedJobs(jobs: RenderJob[]): RenderJob[] {
  return jobs.filter((job) => job.status === "queued" || job.status === "running");
}

/**
 * Reconcile a Command Forge receipt with live render queue jobs so command
 * history / receipts can NEVER falsely report success ("applied"/"queued") when
 * a render fails at the final mesh boundary (`mesh_missing_or_failed`) or
 * publication boundary (B03 DoD #3).
 */
export function reconcileCommandReceiptWithJobs<
  T extends {
    status: string;
    code: string | null;
    message: string;
    jobId?: string;
    steps: { id: string; status: string; jobId?: string; publishedFiles?: string[] }[];
  },
>(receipt: T | undefined, jobs: RenderJob[]): T | undefined {
  if (!receipt) return undefined;
  const byId = new Map(jobs.map(job => [job.id, job]));
  const steps = receipt.steps.map(step => {
    if ((step.id !== "render" && step.id !== "cancel") || !step.jobId) return step;
    const job = byId.get(step.jobId);
    if (!job) return step;
    const publishedFiles = [...new Set([...(job.outputFiles ?? []), ...(job.receipt?.publishedFiles ?? [])])];
    const jobStatus = job.status === "done" ? "completed" : job.status;
    return { ...step, jobStatus, status: step.id === "cancel" ? step.status : jobStatus,
      output:job.output, publishedFiles, outputFiles:publishedFiles,
      errorCode:job.errorCode ?? null, error:job.error, remediation:job.remediation ?? null,
      partial:job.receipt?.status === "partial" ||
        (publishedFiles.length > 0 && (job.status === "cancelled" || job.status === "failed")) };
  });
  const renders = steps.filter(s => s.id === "render" && s.jobId);
  if (!renders.length && !steps.some(s => s.id === "cancel" && s.jobId)) return receipt;
  const publishedFiles = [...new Set(steps.flatMap(s => s.publishedFiles ?? []))];
  const result = { ...receipt, steps, publishedFiles };
  if (!renders.length) return result;
  // Preserve a synchronous rejection of a later step even if a previously
  // admitted job fails independently.
  if (!["applied", "queued", "running", "completed"].includes(receipt.status)) return result;
  const failedIndex = steps.findIndex(s => s.id === "render" && s.jobId && ["failed", "cancelled"].includes(s.status));
  if (failedIndex >= 0) {
    const { status, jobId } = steps[failedIndex];
    const job = byId.get(jobId!);
    const detail = [job?.error, job?.remediation].filter(Boolean).join(" ");
    return { ...result, status, jobId, failedIndex, code:job?.errorCode ?? job?.receipt?.error?.code ?? status,
      message:"Step " + (failedIndex + 1) + " · " + (detail || "Render job " + status) };
  }
  if (renders.every(step => step.status === "completed")) {
    return { ...result, status:"completed", message:"Render complete" };
  }
  if (renders.some(step => step.status === "running")) return { ...result, status:"running", message:"Rendering…" };
  return result;
}

export function stillFingerprint(snapshot: { revision: number; projectSequence: number }, path: string | undefined, engine: string | null) {
  if (!engine) throw new Error("Cannot queue a still without a verified engine identity");
  return JSON.stringify([snapshot.revision, snapshot.projectSequence, path ?? null, engine]);
}

// A transport retry reuses the same key. A deliberate new Run gets a fresh key.
// Admission is synchronous, including insertion into the authoritative job list.
export class StillAdmissions {
  private entries = new Map<string, { fingerprint: string; id: string }>();
  private checking = new Map<string, { fingerprint: string; result: Promise<string> }>();

  // Share the verification and reservation, not just the subsequent enqueue.
  // An unknown engine can share a pending verification, but it must obtain
  // the native fingerprint before reusing a previously accepted key.
  async request(session: number, key: string, snapshot: { revision: number; projectSequence: number },
    path: string | undefined, engine: string | null, verifyAndEnqueue: () => Promise<string>) {
    const scoped = session + ":" + key;
    const fingerprint = engine ? stillFingerprint(snapshot, path, engine)
      : JSON.stringify([snapshot.revision, snapshot.projectSequence, path ?? null, null]);
    const prior = this.entries.get(scoped);
    if (prior && engine) {
      if (prior.fingerprint !== fingerprint) throw new Error("Render request ID reused with different arguments");
      return prior.id;
    }
    const pending = this.checking.get(scoped);
    if (pending) {
      if (pending.fingerprint !== fingerprint) throw new Error("Render request ID reused with different arguments");
      return pending.result;
    }
    if (this.checking.size >= 256) throw new Error("Render queue is full");
    const result = Promise.resolve().then(verifyAndEnqueue);
    this.checking.set(scoped, { fingerprint, result });
    try { return await result; }
    finally { this.checking.delete(scoped); }
  }

  admit(session: number, key: string, fingerprint: string, enqueue: () => string, active: (id: string) => boolean) {
    const scoped = session + ":" + key;
    const prior = this.entries.get(scoped);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error("Render request ID reused with different arguments");
      return prior.id;
    }
    const expired = this.entries.size >= 256
      ? [...this.entries].find(([, entry]) => !active(entry.id)) : undefined;
    if (this.entries.size >= 256 && !expired) throw new Error("Render queue is full");
    const id = enqueue();
    if (expired) this.entries.delete(expired[0]);
    this.entries.set(scoped, {fingerprint, id});
    return id;
  }
}
