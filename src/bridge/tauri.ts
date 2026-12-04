import { invoke } from "@tauri-apps/api/core";
import { initialSession } from "./initialSession";
import { commandTiming, timingEnabled } from "../state/commandTiming";

import type { StudioBridge } from "./index";
import type {
  AssetIntegrity,
  AutosaveStatus,
  CapabilityTable,
  EditResult,
  EngineStatus,
  MeshFilePayload,
  PlayheadResult,
  RecoveryEntry,
  RenderAdmissionResult,
  RenderFrame,
  RenderStatus,
  ScenePreset,
  SessionState,
  SolarResult,
  ShellInfo,
  TerrainPreview,
  WrittenFrame,
  DatasetInfo,
  GraticuleGeometry,
  PolygonGeometry,
  RemoteCogInfo,
  RemoteCogPreview,
  VectorGeometry,
} from "./types";

// Keep progress events ordered. An inaccessible journal must never stop the editor.
let healthQueue = Promise.resolve();

/** The real bridge: Tauri IPC. Argument names match the Rust command params. */
export const tauriBridge: StudioBridge = {
  kind: "tauri",
  health(event) {
    healthQueue = healthQueue.then(() => invoke<void>("diagnostic_event", { event })).catch(() => undefined);
  },
  supportReports: () => invoke("support_reports"),

  info: () => invoke<ShellInfo>("shell_info"),

  capabilityTable: () => invoke<CapabilityTable | null>("capability_table"),

  state: () => invoke<SessionState | null>("project_state"),
  initialSession,
  sessionSnapshot: () => invoke("project_state", { withSessionId: true }),

  newProject: (name, preset, guard, terrainResolution) =>
    invoke<SessionState>("new_project", { name: name ?? null, preset: preset ?? null, ...guard, terrainResolution }),

  downloadStarter: (id, requestId) => invoke<void>("download_starter", {id, requestId}),
  cancelStarterDownload: requestId => invoke<boolean>("cancel_starter_download", {requestId}),
  scenePresets: (availabilityOnly = false) => invoke<ScenePreset[]>("scene_presets", {availabilityOnly}),

  openProject: (path, guard) =>
    invoke<SessionState>("open_project", { path, ...guard }),

  saveProject: (path, sessionId, exclusive, expectedSequence) => invoke<SessionState>("save_project", { path, sessionId, exclusive, expectedSequence }),

  closeProject: (guard) => invoke<number>("close_project", { withSessionId: true, ...guard }),

  async applyCommand(command, sessionId, terrainGeneration, expectedSequence, detailed, expectedAssetSha256) {
    const measure = timingEnabled();
    const start = measure ? performance.now() : 0;
    const reply = await invoke<EditResult | null>("apply_command", {
      command, sessionId, terrainGeneration, expectedSequence, detailed, expectedAssetSha256, measure,
    });
    if (measure && reply?.timing) commandTiming("reply", {
      sessionId, sequence: reply.state.projectSequence, roundTripMs: performance.now() - start, ...reply.timing,
    });
    return reply;
  },

  undo: (sessionId) => invoke<EditResult>("undo", { sessionId }),

  redo: (sessionId) => invoke<EditResult>("redo", { sessionId }),

  setSelection: (ids, sessionId, selectionOrder, expectedRevision) => invoke<SessionState>("set_selection", { ids, sessionId, selectionOrder, expectedRevision }),

  setPlayhead: (frame, sessionId) => invoke<PlayheadResult>("set_playhead", { frame, sessionId }),

  setSunFromSolar: (id, latitude, longitude, datetimeUtc, sessionId, expectedSequence) =>
    invoke<SolarResult>("set_sun_from_solar", {
      id,
      latitude,
      longitude,
      datetimeUtc,
      sessionId,
      expectedSequence,
    }),

  renderAnimationFrame: (request) =>
    invoke<WrittenFrame>("render_animation_frame", {
      sessionId: request.sessionId,
      frame: request.frame,
      width: request.width,
      height: request.height,
      quality: request.quality ?? null,
      output: request.output,
      expectedSequence: request.expectedSequence,
      expectedEngineFingerprint: request.expectedEngineFingerprint ?? null,
      jobId: request.jobId ?? null,
      requestId: request.requestId ?? null,
      sequenceId: request.sequenceId ?? null,
      totalFrames: request.totalFrames ?? null,
    }),

  autosaveNow: () => invoke("autosave_now"),

  autosaveStatus: () => invoke<AutosaveStatus>("autosave_status"),

  listRecovery: () => invoke<RecoveryEntry[]>("list_recovery"),

  restoreRecovery: (id, guard) =>
    invoke<SessionState>("restore_recovery", { id, ...guard }),

  discardRecovery: (id) => invoke<void>("discard_recovery", { id }),

  readMeshFile: (path) => invoke<MeshFilePayload>("read_mesh_file", { path }),

  readImageAsset: (path) => invoke<MeshFilePayload>("read_image_asset", { path }),

  readHdr: (path) => invoke<MeshFilePayload>("read_hdr", { path }),

  rasterPreview: (path, width) =>
    invoke<MeshFilePayload>("raster_preview", { path, width: width ?? null }),

  fileSize: (path) => invoke<number>("file_size", { path }),
  assetFingerprint: (path) => invoke<string>("asset_fingerprint", { path }),

  checkAssets: () => invoke<AssetIntegrity[]>("check_assets"),

  remoteCogPreview: (url: string, resolution?: number) =>
    invoke<RemoteCogPreview>("remote_cog_preview", { url, resolution }),
  datasetList: () => invoke<DatasetInfo[]>("dataset_list"),
  datasetPath: (name: string) => invoke<string>("dataset_path", { name }),
  remoteCogInfo: (url) => invoke<RemoteCogInfo>("remote_cog_info", { url }),

  terrainPreview: (path, resolution) =>
    invoke<TerrainPreview>("terrain_preview", { path, resolution: resolution ?? null }),

  colormapStops: (name) => invoke<number[][]>("colormap_stops", { name }),
  vectorGeometry: (demPath, vectorPath, labelField, legendField) =>
    invoke<VectorGeometry & { ok: boolean }>("vector_geometry", {
      demPath,
      vectorPath,
      labelField,
      legendField,
    }),
  polygonGeometry: (demPath, vectorPath) =>
    invoke<PolygonGeometry & { ok: boolean }>("polygon_geometry", {
      demPath,
      vectorPath,
    }),
  graticuleGeometry: (demPath, intervalDeg, labels) =>
    invoke<GraticuleGeometry & { ok: boolean }>("graticule_geometry", {
      demPath,
      intervalDeg,
      labels,
    }),

  importTerrainDem: (path, sessionId, terrainGeneration, expectedSequence) =>
    invoke<SessionState | null>("import_terrain_dem", { path, sessionId, terrainGeneration, expectedSequence }),

  reserveTerrainSourceChange: (sessionId, assetId) =>
    invoke<number | null>("reserve_terrain_source_change", { sessionId, assetId }),

  addImageryLayer: (path, sessionId, opacity, expectedSequence) =>
    invoke<SessionState>("add_imagery_layer", { path, sessionId, opacity: opacity ?? null, expectedSequence }),

  addVectorLayer: (path, sessionId, colour, widthPx, expectedSequence) =>
    invoke<SessionState>("add_vector_layer", {
      path,
      sessionId,
      colour: colour ?? null,
      widthPx: widthPx ?? null,
      expectedSequence,
    }),

  addPolygonLayer: (path, sessionId, colour, expectedSequence) =>
    invoke<SessionState>("add_polygon_layer", { path, sessionId, colour: colour ?? null, expectedSequence }),

  addBuildingsLayer: (path, sessionId, expectedSequence) =>
    invoke<SessionState>("add_buildings_layer", { path, sessionId, expectedSequence }),

  buildingFootprints: (demPath, buildingsPath) =>
    invoke<{ ok: boolean; count: number }>("building_footprints", { demPath, buildingsPath }),

  forge3dProbe: (force) => invoke<EngineStatus>("forge3d_probe", { force: force ?? false }),

  checkRenderAdmission: (
    sessionId,
    kind,
    quality,
    expectedSequence,
    expectedEngineFingerprint,
    jobId,
    requestId,
    reserve,
  ) =>
    invoke<RenderAdmissionResult>("check_render_admission", {
      sessionId,
      kind,
      quality: quality ?? null,
      expectedSequence: expectedSequence ?? null,
      expectedEngineFingerprint: expectedEngineFingerprint ?? null,
      jobId: jobId ?? null,
      requestId: requestId ?? null,
      reserve: reserve ?? false,
    }),
  renderJobControl: (sessionId,jobId,action) => invoke<boolean>("render_job_control",{sessionId,jobId,action}),

  renderFrame: (width, height, quality, view) =>
    invoke<RenderFrame>("render_frame", {
      width,
      height,
      quality: quality ?? "final",
      view: view ?? null,
    }),

  renderStill: (
    path,
    view,
    sessionId,
    exclusive,
    expectedSequence,
    expectedEngineFingerprint,
    jobId,
    requestId,
  ) =>
    invoke<RenderFrame>("render_still", {
      path,
      view: view ?? null,
      sessionId,
      exclusive,
      expectedSequence,
      expectedEngineFingerprint: expectedEngineFingerprint ?? null,
      jobId: jobId ?? null,
      requestId: requestId ?? null,
    }),

  cancelStill: (sessionId, jobId) => invoke<boolean>("cancel_still", { sessionId, jobId }),
  renderPolicy: (lowRam, reserved) => invoke<number>("render_policy", { lowRam, reserved }),
  renderHibernate: (epoch, manual) => invoke<boolean>("render_hibernate", { epoch, manual }),
  renderStatus: () => invoke<RenderStatus>("render_status"),

  renderStop: () => invoke<RenderStatus>("render_stop"),
};
