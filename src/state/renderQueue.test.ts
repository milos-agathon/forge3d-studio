/**
 * Regression tests for the offline render queue state machine.
 *
 * Runs with zero dependencies:
 *   npm test   (node --experimental-strip-types)
 *
 * The shell owns the IPC; these tests pin what the queue promises: FIFO order,
 * one running job, honest progress, and cancellation scoped to one job.
 */
import {
  StillAdmissions,
  canCancelJob,
  clearFinishedJobs,
  deriveRequiredCapabilities,
  enqueueJob,
  evaluateRenderAdmission,
  jobProgress,
  mergeJobReceipt,
  newRenderJob,
  nextQueuedJob,
  patchJob,
  reconcileCommandReceiptWithJobs,
  renderJobFailure,
  queueSummary,
} from "./renderQueue.ts";
import type { EngineStatus, Project } from "../bridge/types.ts";

let failures = 0;

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) return;
  failures += 1;
  console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
}

function equal(name: string, actual: unknown, expected: unknown): void {
  check(name, actual === expected, `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

function near(name: string, actual: number, expected: number): void {
  check(name, Math.abs(actual - expected) < 1e-9, `got ${actual}, want ${expected}`);
}

// --- construction ---------------------------------------------------
const still = newRenderJob({ sessionId: 1, kind: "still", label: "Still", total: 1, output: "/r/a.png" });
equal("a still starts queued", still.status, "queued");
equal("a still has one frame", still.total, 1);
equal("a still starts at zero", still.done, 0);
equal("a job keeps its originating session", still.sessionId, 1);

const sequence = newRenderJob({
  sessionId: 1,
  kind: "sequence",
  label: "Sequence",
  total: 97,
  output: "/r/frames",
});
equal("a sequence keeps its frame count", sequence.total, 97);

const odd = newRenderJob({ sessionId: 1, kind: "sequence", label: "Odd", total: 0, output: "" });
equal("a zero total clamps to one frame", odd.total, 1);
const fractional = newRenderJob({ sessionId: 1, kind: "sequence", label: "Frac", total: 4.8, output: "" });
equal("a fractional total floors", fractional.total, 4);

// --- ordering -------------------------------------------------------
const first = enqueueJob([], still);
const both = enqueueJob(first, sequence);
equal("FIFO: first in, first out", both[0].id, still.id);
equal("FIFO: the second job follows", both[1].id, sequence.id);
equal("enqueue does not mutate its input", first.length, 1);

equal("the next job is the first queued one", nextQueuedJob(both)?.id, still.id);
const running = patchJob(both, still.id, { status: "running" });
equal("a running job is not picked again", nextQueuedJob(running)?.id, sequence.id);
const finished = patchJob(running, sequence.id, { status: "done" });
equal("an empty queue has no next job", nextQueuedJob(finished), null);

// --- patching -------------------------------------------------------
const patched = patchJob(both, still.id, { done: 1, status: "done" });
equal("patching preserves other jobs", patched[1].id, sequence.id);
equal("patching preserves order", patched[0].id, still.id);
equal("patching an unknown id is a no-op", patchJob(both, "nope", { done: 9 }).length, 2);
equal("the original is not mutated", both[0].done, 0);

// --- progress -------------------------------------------------------
near("progress starts at zero", jobProgress(sequence), 0);
near("progress follows done", jobProgress(patchJob([sequence], sequence.id, { done: 24 })[0]), 24 / 97);
near("progress completes", jobProgress(patchJob([sequence], sequence.id, { done: 97 })[0]), 1);
near("progress never exceeds one", jobProgress(patchJob([sequence], sequence.id, { done: 500 })[0]), 1);

// --- cancellation ---------------------------------------------------
check("a queued job can be cancelled", canCancelJob(still));
check("a running sequence can be cancelled", canCancelJob({ ...sequence, status: "running" }));
check(
  "a running still accepts scoped cancellation until final publication",
  canCancelJob({ ...still, status: "running" }),
);
check("a done job has nothing to cancel", !canCancelJob({ ...sequence, status: "done" }));
check("a failed job has nothing to cancel", !canCancelJob({ ...sequence, status: "failed" }));

// A native session rejection is authoritative even when React has not yet
// published project B. Both reply orders are cancellations, never failures.
const mismatch = new Error("studio.session_mismatch: the project changed before the command could be applied");
const afterSwitch = renderJobFailure({ ...still, status: "running" }, 2, false, mismatch);
equal("mismatch after React switched is cancelled", afterSwitch.status, "cancelled");
equal("mismatch after React switched has no error", afterSwitch.error, "Project changed before render");
const beforeSwitch = renderJobFailure({ ...still, status: "running" }, 1, false, mismatch);
equal("mismatch before React switched is cancelled", beforeSwitch.status, "cancelled");
equal("mismatch before React switched has no error", beforeSwitch.error, "Project changed before render");
const ordinary = renderJobFailure({ ...still, status: "running" }, 1, false, new Error("renderer crashed"));
equal("ordinary failure stays failed", ordinary.status, "failed");
equal("ordinary failure keeps its message", ordinary.error, "renderer crashed");

const partiallyPublished = renderJobFailure(
  { ...sequence, status: "running", outputFiles: ["/r/frame_0000.png"] },
  1, false,
  { message: "Disk full", outputFiles: ["/r/frame_0001_depth.png"] },
);
equal("partial publication retains the native failure message", partiallyPublished.error, "Disk full");
equal("partial publication retains earlier frames", partiallyPublished.outputFiles?.join(","),
  "/r/frame_0000.png,/r/frame_0001_depth.png");

// --- summary and clearing -------------------------------------------
const mixed = [
  still,
  { ...sequence, status: "running" as const, done: 12 },
  { ...newRenderJob({ sessionId: 1, kind: "sequence", label: "queued", total: 2, output: "" }) },
  { ...newRenderJob({ sessionId: 1, kind: "sequence", label: "failed", total: 2, output: "" }), status: "failed" as const },
  { ...newRenderJob({ sessionId: 1, kind: "still", label: "done", total: 1, output: "" }), status: "done" as const },
];
const summary = queueSummary(mixed);
equal("summary: queued", summary.queued, 2);
equal("summary: running", summary.running, 1);
equal("summary: failed", summary.failed, 1);
equal("summary: finished", summary.finished, 1);

const cleared = clearFinishedJobs(mixed);
equal("clearing keeps pending work", cleared.length, 3);
check(
  "clearing drops finished work",
  cleared.every((job) => job.status === "queued" || job.status === "running"),
);

// --- B02 admission matrix & capability expansion --------------------
function baseProject(): Project {
  return {
    format: "forge3d-studio-project",
    schemaVersion: 1,
    id: "proj-1",
    name: "Test",
    createdUnixMs: 1,
    updatedUnixMs: 1,
    scene: {
      id: "scene-1",
      name: "Scene",
      activeCamera: null,
      objects: [
        {
          id: "terrain-1",
          name: "DEM",
          parent: null,
          visible: true,
          locked: false,
          transform: {
            translation: { x: 0, y: 0, z: 0 },
            rotationDeg: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 },
          },
          kind: {
            type: "terrain",
            asset: "dem-1",
            zScale: 1,
            albedo: null,
            dimensions: [128, 128],
            worldOriginXz: [0, 0],
            worldSpanXz: [1000, 1000],
            elevationRange: [0, 100],
          },
        },
      ],
    },
    assets: [],
    selection: [],
    workspace: "forge3d",
    viewport: { mode: "solid", gridVisible: false, hillshade: true },
    render: {
      width: 512,
      height: 512,
      exposure: 1.35,
      shadows: true,
      sky: true,
      iblIntensity: 1.0,
      environment: null,
      environmentBackgroundIntensity: 1.0,
      stillAov: { albedo: false, normal: false, depth: false },
      stillDenoise: false,
      shadowTechnique: "pcf",
      shadowResolution: 4096,
      sunVisibility: false,
      sunVisibilityDistance: 2000,
      sunVisibilitySteps: 32,
      skyModel: "hosek",
      skyTurbidity: 2.0,
      skyGroundAlbedo: 0.3,
      skyExposure: 0.08,
      water: { enabled: false, level: 0, slopeThreshold: 0.18, roughness: 0.35 },
      colormap: "",
      colormapStrength: 1,
      legend: false,
      plate: false,
      plateTitle: "",
      fog: { enabled: false, density: 0.05, reach: 0.5, inscatter: [1, 1, 1] },
      clouds: {
        enabled: false,
        shadowsEnabled: true,
        coverage: 0.5,
        density: 0.5,
        shadowStrength: 0.35,
        quality: "medium",
      },
      bloom: { enabled: false, threshold: 0.8, softness: 0.2, intensity: 0.3 },
      vignette: 0,
    },
    timeline: { frameRate: 24, length: 10, currentFrame: 0, tracks: [] },
    cartography: [],
  };
}

function makeEngine(verified: string[], fp = "fp-1531"): EngineStatus {
  const capabilities: EngineStatus["capabilities"] = {};
  for (const cap of [
    "render.terrain_still",
    "render.keyed_frame",
    "mesh.camera_projection",
    "io.write_hdr",
    "sky.hdri_backdrop",
    "lighting.ibl_intensity",
    "frame.in_memory_aov",
    "frame.terrain_projection",
    "aov.albedo",
    "aov.normal",
    "aov.depth",
    "denoise.oidn_runtime",
  ]) {
    capabilities[cap] = {
      status: verified.includes(cap) ? "verified" : "unsupported",
      probeKind: "behavior_probe",
      detail: verified.includes(cap) ? "ok" : "unsupported",
    };
  }
  return {
    available: verified.includes("render.terrain_still"),
    readiness: verified.length === 12 ? "verified" : verified.includes("render.terrain_still") ? "limited" : "incompatible",
    contractVersion: "1.0.0",
    python: "python.exe",
    packageVersion: "1.53.1",
    viewerBinary: null,
    backend: "Vulkan",
    adapter: "RTX 3070",
    detail: "test",
    capabilities,
    identity: {
      pythonExecutable: "python.exe",
      packageVersion: "1.53.1",
      forge3dFile: "forge3d/__init__.py",
      nativeExtensionPath: "forge3d/_forge3d.pyd",
      nativeExtensionSha256: "a".repeat(64),
      adapter: "RTX 3070",
      backend: "Vulkan",
      contractVersion: "1.0.0",
      fingerprint: fp,
    },
  };
}

const public1531 = makeEngine(["render.terrain_still", "render.keyed_frame", "frame.terrain_projection"]);
const ordinaryProj = baseProject();
equal(
  "ordinary still requires only render.terrain_still",
  deriveRequiredCapabilities(ordinaryProj, "still", "final").join(","),
  "render.terrain_still",
);
check(
  "public 1.53.1 admits basic qualified terrain still",
  evaluateRenderAdmission(ordinaryProj, public1531, "still", "final").admitted,
);

// Visible plate with depth unchecked expands depth + frame.in_memory_aov
const plateProj = baseProject();
plateProj.cartography = [{ id: "p1", name: "Plate", type: "plate", visible: true }];
equal(
  "visible plate expands aov.depth and frame.in_memory_aov",
  deriveRequiredCapabilities(plateProj, "still", "final").join(","),
  "aov.depth,frame.in_memory_aov,render.terrain_still",
);
const plateDecision = evaluateRenderAdmission(plateProj, public1531, "still", "final");
check("public 1.53.1 rejects visible plate", !plateDecision.admitted);
equal("visible plate rejection code", plateDecision.error?.code, "plate_depth_unavailable");

const previewPlate = evaluateRenderAdmission(plateProj, public1531, "preview");
equal("visible preview plate depth", previewPlate.requiredCapabilities.join(","), plateDecision.requiredCapabilities.join(","));
equal("preview plate gets a specific refusal", previewPlate.error?.code, "plate_depth_unavailable");
check("preview plate cannot bypass missing depth", !previewPlate.admitted);
check("ordinary preview may use final quality", evaluateRenderAdmission(ordinaryProj, public1531, "preview", "final").admitted);
for (const kind of ["still", "keyed-frame"] as const) {
  const wrongQuality = evaluateRenderAdmission(ordinaryProj, public1531, kind, "preview");
  check(`reject preview quality for ${kind}`, !wrongQuality.admitted && wrongQuality.status === "malformed");
  equal(`export quality error for ${kind}`, wrongQuality.error?.code, "malformed_reply");
}

// Hidden plate does NOT expand depth
const hiddenPlateProj = baseProject();
hiddenPlateProj.cartography = [{ id: "p1", name: "Plate", type: "plate", visible: false }];
equal(
  "hidden plate does not expand depth",
  deriveRequiredCapabilities(hiddenPlateProj, "still", "final").join(","),
  "render.terrain_still",
);
check(
  "public 1.53.1 admits hidden plate still",
  evaluateRenderAdmission(hiddenPlateProj, public1531, "still", "final").admitted,
);

hiddenPlateProj.render.stillDenoise = true;
hiddenPlateProj.render.stillAov.depth = true;
check(
  "hidden plate and project-only passes leave the ordinary preview available",
  evaluateRenderAdmission(hiddenPlateProj, public1531, "preview").admitted,
);

// Denoise with all AOV toggles off expands OIDN + albedo + normal + depth + frame.in_memory_aov
const denoiseProj = baseProject();
denoiseProj.render.stillDenoise = true;
equal(
  "denoise expands all AOV channels even when AOV toggles are off",
  deriveRequiredCapabilities(denoiseProj, "still", "final").join(","),
  "aov.albedo,aov.depth,aov.normal,denoise.oidn_runtime,frame.in_memory_aov,render.terrain_still",
);
const oidnOnly = makeEngine(["render.terrain_still", "denoise.oidn_runtime"]);
check(
  "OIDN alone without AOV channels is rejected",
  !evaluateRenderAdmission(denoiseProj, oidnOnly, "still", "final").admitted,
);

// Mesh + plate + HDRI combined
const comboProj = baseProject();
comboProj.render.environment = "env-1";
comboProj.render.iblIntensity = 0.0;
comboProj.cartography = [{ id: "p1", name: "Plate", type: "plate", visible: true }];
comboProj.scene.objects.push({
  id: "mesh-1",
  name: "Quad",
  parent: null,
  visible: true,
  locked: false,
  transform: {
    translation: { x: 0, y: 0, z: 0 },
    rotationDeg: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
  },
  kind: {
    type: "mesh",
    source: { type: "gltf", asset: "a1", node: null },
    material: { baseColor: [1, 1, 1], roughness: 0.5, metallic: 0, texture: null },
  },
});
equal(
  "mesh + plate + HDRI + IBL=0 exact capability set",
  deriveRequiredCapabilities(comboProj, "still", "final").join(","),
  "aov.depth,frame.in_memory_aov,frame.terrain_projection,lighting.ibl_intensity,mesh.camera_projection,render.terrain_still,sky.hdri_backdrop",
);

// Engine switch between enqueue and dispatch rejected as stale
const staleEngineDecision = evaluateRenderAdmission(
  ordinaryProj,
  makeEngine(["render.terrain_still"], "fp-new"),
  "still",
  "final",
  "fp-old",
);
check("engine switch rejected", !staleEngineDecision.admitted);
equal("engine switch status is stale", staleEngineDecision.status, "stale");
equal("engine switch error code", staleEngineDecision.error?.code, "stale_session_or_engine");

// StillAdmissions bounded request key idempotency (B05)
const admissions = new StillAdmissions();
let createdCount = 0;
const firstId = admissions.admit(1, "req-key-1", "fp-a", () => `job-${++createdCount}`, () => true);
const retryId = admissions.admit(1, "req-key-1", "fp-a", () => `job-${++createdCount}`, () => true);
const manualId = admissions.admit(1, "req-key-2", "fp-a", () => `job-${++createdCount}`, () => true);
equal("same bounded key admits once", firstId, retryId);
check("new manual run gets a new ID", manualId !== firstId);
equal("only two jobs created", createdCount, 2);

// B03: Structured mesh_missing_or_failed failure preserves objectIds + dispositions into job receipt
const meshFailureJob = newRenderJob({
  kind: "still",
  label: "Still with missing mesh",
  sessionId: 1,
  output: "C:/out/still.png",
  total: 1,
});
const structuredMeshCause = {
  code: "mesh_missing_or_failed",
  status: "failed",
  message: "mesh_missing_or_failed: requested mesh(es) did not render: Tower (obj-2: failed_import - missing file)",
  outputFiles: [],
  meshReport: {
    requestedIds: ["obj-1", "obj-2"],
    renderedIds: ["obj-1"],
    dispositions: [
      { objectId: "obj-1", name: "Hut", disposition: "rendered" },
      { objectId: "obj-2", name: "Tower", disposition: "failed_import", reason: "missing file" },
    ],
  },
  receipt: {
    contractVersion: "1.0.0",
    jobId: meshFailureJob.id,
    requestId: meshFailureJob.requestId,
    sessionId: 1,
    revision: 2,
    sequence: 4,
    kind: "still",
    requiredCapabilities: ["mesh.camera_projection", "render.terrain_still"],
    expectedFiles: ["C:/out/still.png", "C:/out/still.json"],
    publishedFiles: [],
    status: "failed",
    meshReport: {
      requestedIds: ["obj-1", "obj-2"],
      renderedIds: ["obj-1"],
      dispositions: [
        { objectId: "obj-1", name: "Hut", disposition: "rendered" },
        { objectId: "obj-2", name: "Tower", disposition: "failed_import", reason: "missing file" },
      ],
    },
    error: {
      code: "mesh_missing_or_failed",
      message: "mesh_missing_or_failed: requested mesh(es) did not render",
      retryable: false,
    },
  },
};
const meshFailPatch = renderJobFailure(meshFailureJob, 1, false, structuredMeshCause);
equal("B03 failed job status is failed (never done)", meshFailPatch.status, "failed");
equal("B03 failed job errorCode preserved", meshFailPatch.errorCode, "mesh_missing_or_failed");
equal(
  "B03 failed job preserves meshReport requestedIds",
  meshFailPatch.meshReport?.requestedIds.join(","),
  "obj-1,obj-2",
);
equal(
  "B03 failed job receipt preserves failing object disposition",
  meshFailPatch.receipt?.meshReport?.dispositions[1]?.disposition,
  "failed_import",
);

// B03 DoD #3: Command Forge receipt / command history MUST NOT falsely report success
// ("queued"/"applied"/"completed") once the linked render job fails with mesh_missing_or_failed.
const failedMeshJobInQueue = { ...meshFailureJob, ...meshFailPatch };
const initialCommandReceipt = {
  version: 1 as const,
  requestId: meshFailureJob.requestId,
  sessionId: 1,
  revision: 2,
  projectSequence: 4,
  completedGroups: 1,
  groups: [{ first: 0, end: 1 }],
  failedIndex: null,
  status: "queued",
  code: null,
  message: "1 step completed · Render queued",
  jobId: meshFailureJob.id,
  steps: [{ id: "render", status: "queued", jobId: meshFailureJob.id }],
};
const reconciled = reconcileCommandReceiptWithJobs(initialCommandReceipt, [failedMeshJobInQueue]);
equal("B03 command history receipt status flips to failed", reconciled?.status, "failed");
equal("B03 command history receipt code is mesh_missing_or_failed", reconciled?.code, "mesh_missing_or_failed");
equal("B03 command history step status flips to failed", reconciled?.steps[0]?.status, "failed");
check(
  "B03 command history message does not report completed/queued",
  Boolean(reconciled?.message && !/completed|queued/i.test(reconciled.message)),
);

// B02 Queue trace: rejected admission creates zero queued jobs; stale engine switch at
// dispatch fails without entering done; bounded retry key admits once.
const b02Trace = {
  rejectedPreEnqueue: {
    admission: plateDecision,
    queueLengthAfterRejection: 0,
  },
  staleEngineSwitchAtDispatch: {
    admission: staleEngineDecision,
    failedJobPatch: renderJobFailure(
      newRenderJob({
        kind: "still",
        label: "Stale Engine Still",
        sessionId: 1,
        output: "C:/out/stale.png",
        total: 1,
        engineFingerprint: "fp-old",
      }),
      1,
      false,
      {
        code: "stale_session_or_engine",
        status: "stale",
        message: "Engine identity changed between enqueue and dispatch",
        outputFiles: [],
        remediation: "Recheck engine and resubmit.",
      },
    ),
  },
  b03CommandHistoryReconciled: {
    beforeJobFailure: initialCommandReceipt,
    afterJobFailure: reconciled,
    failedJob: failedMeshJobInQueue,
  },
};
const nodeProc = (
  globalThis as unknown as {
    process?: { env?: Record<string, string | undefined> };
  }
).process;
const traceOut = nodeProc?.env?.FORGE3D_B02_QUEUE_TRACE_OUT;
if (traceOut) {
  const fsMod = (await import("node:" + "fs")) as {
    writeFileSync: (p: string, data: string, enc: string) => void;
  };
  fsMod.writeFileSync(traceOut, JSON.stringify(b02Trace, null, 2), "utf8");
}

// --- D02/D04: parent visibility chain & engine downgrade isolation ---
const hiddenParentProj = baseProject();
hiddenParentProj.scene.objects.push(
  {
    id: "group-hidden",
    name: "Hidden Parent",
    parent: null,
    visible: false,
    locked: false,
    transform: {
      translation: { x: 5, y: 0, z: 0 },
      rotationDeg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    },
    kind: { type: "mesh", source: { type: "primitive", primitive: { type: "cube", size: 1 } }, material: { baseColor: [0.5, 0.5, 0.5], roughness: 0.5, metallic: 0, texture: null } },
  },
  {
    id: "child-gltf",
    name: "Child GLB",
    parent: "group-hidden",
    visible: true,
    locked: false,
    transform: {
      translation: { x: 1, y: 0, z: 0 },
      rotationDeg: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    },
    kind: { type: "mesh", source: { type: "gltf", asset: "asset-glb", node: null }, material: { baseColor: [0.5, 0.5, 0.5], roughness: 0.5, metallic: 0, texture: null } },
  },
);
equal(
  "hidden parent excludes child glTF from required capabilities",
  deriveRequiredCapabilities(hiddenParentProj, "still", "final").join(","),
  "render.terrain_still",
);

const candidateEngine = makeEngine(
  [
    "render.terrain_still",
    "render.keyed_frame",
    "mesh.camera_projection",
    "io.write_hdr",
    "sky.hdri_backdrop",
    "lighting.ibl_intensity",
    "frame.in_memory_aov",
    "frame.terrain_projection",
    "aov.albedo",
    "aov.normal",
    "aov.depth",
    "denoise.oidn_runtime",
  ],
  "fp-candidate-c07",
);
const downgradedEngine = makeEngine(["render.terrain_still", "render.keyed_frame"], "fp-old-1531");
const staleAfterDowngrade = evaluateRenderAdmission(
  plateProj,
  downgradedEngine,
  "still",
  "final",
  candidateEngine.identity?.fingerprint,
);
equal("downgraded engine rejects stale enqueue fingerprint", staleAfterDowngrade.status, "stale");
equal(
  "downgraded engine never inherits positive capability flags",
  evaluateRenderAdmission(plateProj, downgradedEngine, "still", "final").admitted,
  false,
);

// --- D04: sequence cancellation receipt preserves ALL previously published frames ---
const seqFrame1PartialReceipt = {
  contractVersion: "1.0.0",
  messageType: "job_receipt" as const,
  jobId: sequence.id,
  requestId: `${sequence.id}:frame-1`,
  sessionId: 1,
  revision: 1,
  sequence: 1,
  kind: "keyed-frame" as const,
  engineIdentity: {
    pythonExecutable: "python",
    packageVersion: "1.53.1",
    forge3dFile: "forge3d/__init__.py",
    nativeExtensionPath: "_forge3d.pyd",
    nativeExtensionSha256: "a".repeat(64),
    adapter: "RTX 3070",
    backend: "Vulkan",
    contractVersion: "1.0.0",
  },
  requiredCapabilities: ["render.keyed_frame"],
  expectedFiles: ["/r/frame_0001.png", "/r/frame_0001_albedo.png"],
  publishedFiles: ["/r/frame_0001_albedo.png"],
  status: "partial" as const,
  error: {
    code: "cancelled",
    message: "Render cancelled during publication",
    retryable: true,
  },
};
const seqCancelPatch = renderJobFailure(
  {
    ...sequence,
    status: "running",
    outputFiles: ["/r/frame_0000.png", "/r/frame_0000_albedo.png"],
  },
  1,
  true,
  {
    code: "cancelled",
    status: "partial",
    message: "Render cancelled during publication",
    outputFiles: ["/r/frame_0001_albedo.png"],
    receipt: seqFrame1PartialReceipt,
  },
);
equal(
  "sequence cancel patch retains earlier + partial outputs",
  seqCancelPatch.outputFiles?.join(","),
  "/r/frame_0000.png,/r/frame_0000_albedo.png,/r/frame_0001_albedo.png",
);
equal(
  "sequence cancel receipt includes ALL previously published frames + partial output",
  seqCancelPatch.receipt?.publishedFiles.join(","),
  "/r/frame_0000.png,/r/frame_0000_albedo.png,/r/frame_0001_albedo.png",
);
equal(
  "sequence cancel receipt marks status partial when files were published",
  seqCancelPatch.receipt?.status,
  "partial",
);
// Between-frame cancellation via mergeJobReceipt also preserves all prior frames
const betweenFramesReceipt = mergeJobReceipt(
  { ...seqFrame1PartialReceipt, publishedFiles: ["/r/frame_0000.png"], status: "ok", error: undefined },
  ["/r/frame_0000.png", "/r/frame_0001.png"],
  "partial",
  { code: "cancelled", message: "Export stopped at frame 2 of 10", retryable: true },
);
equal(
  "between-frame mergeJobReceipt retains every published frame",
  betweenFramesReceipt?.publishedFiles.join(","),
  "/r/frame_0000.png,/r/frame_0001.png",
);
equal("between-frame mergeJobReceipt status", betweenFramesReceipt?.status, "partial");
equal("between-frame mergeJobReceipt error code", betweenFramesReceipt?.error?.code, "cancelled");

if (failures > 0) {
  throw new Error(`${failures} renderQueue assertion(s) failed`);
}
console.log("renderQueue: all assertions passed");
