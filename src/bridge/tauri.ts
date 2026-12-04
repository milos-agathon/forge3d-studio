import { invoke } from "@tauri-apps/api/core";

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

/** The real bridge: Tauri IPC. Argument names match the Rust command params. */
export const tauriBridge: StudioBridge = {
  kind: "tauri",

  info: () => invoke<ShellInfo>("shell_info"),

  capabilityTable: () => invoke<CapabilityTable | null>("capability_table"),

  state: () => invoke<SessionState | null>("project_state"),

  newProject: (name, preset) =>
    invoke<SessionState>("new_project", { name: name ?? null, preset: preset ?? null }),

  scenePresets: () => invoke<ScenePreset[]>("scene_presets"),

  openProject: (path) =>
    invoke<SessionState>("open_project", { path }),

  saveProject: (path, sessionId) => invoke<SessionState>("save_project", { path, sessionId }),

  closeProject: () => invoke<number>("close_project", { withSessionId: true }),

  applyCommand: (command, sessionId, terrainGeneration, expectedSequence) =>
    invoke<EditResult | null>("apply_command", { command, sessionId, terrainGeneration, expectedSequence }),

  undo: (sessionId) => invoke<EditResult>("undo", { sessionId }),

  redo: (sessionId) => invoke<EditResult>("redo", { sessionId }),

  setSelection: (ids, sessionId, selectionOrder, expectedRevision) => invoke<SessionState>("set_selection", { ids, sessionId, selectionOrder, expectedRevision }),

  setPlayhead: (frame, sessionId) => invoke<PlayheadResult>("set_playhead", { frame, sessionId }),

  setSunFromSolar: (id, latitude, longitude, datetimeUtc, sessionId) =>
    invoke<SolarResult>("set_sun_from_solar", {
      id,
      latitude,
      longitude,
      datetimeUtc,
      sessionId,
    }),

  renderAnimationFrame: (request) =>
    invoke<WrittenFrame>("render_animation_frame", {
      sessionId: request.sessionId,
      frame: request.frame,
      width: request.width,
      height: request.height,
      quality: request.quality ?? null,
      output: request.output,
    }),

  autosaveNow: () => invoke("autosave_now"),

  autosaveStatus: () => invoke<AutosaveStatus>("autosave_status"),

  listRecovery: () => invoke<RecoveryEntry[]>("list_recovery"),

  restoreRecovery: (id) =>
    invoke<SessionState>("restore_recovery", { id }),

  discardRecovery: (id) => invoke<void>("discard_recovery", { id }),

  readMeshFile: (path) => invoke<MeshFilePayload>("read_mesh_file", { path }),

  readImageAsset: (path) => invoke<MeshFilePayload>("read_image_asset", { path }),

  readHdr: (path) => invoke<MeshFilePayload>("read_hdr", { path }),

  rasterPreview: (path, width) =>
    invoke<MeshFilePayload>("raster_preview", { path, width: width ?? null }),

  fileSize: (path) => invoke<number>("file_size", { path }),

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

  importTerrainDem: (path, sessionId, terrainGeneration) =>
    invoke<SessionState | null>("import_terrain_dem", { path, sessionId, terrainGeneration }),

  reserveTerrainSourceChange: (sessionId, assetId) =>
    invoke<number | null>("reserve_terrain_source_change", { sessionId, assetId }),

  addImageryLayer: (path, sessionId, opacity) =>
    invoke<SessionState>("add_imagery_layer", { path, sessionId, opacity: opacity ?? null }),

  addVectorLayer: (path, sessionId, colour, widthPx) =>
    invoke<SessionState>("add_vector_layer", {
      path,
      sessionId,
      colour: colour ?? null,
      widthPx: widthPx ?? null,
    }),

  addPolygonLayer: (path, sessionId, colour) =>
    invoke<SessionState>("add_polygon_layer", { path, sessionId, colour: colour ?? null }),

  addBuildingsLayer: (path, sessionId) =>
    invoke<SessionState>("add_buildings_layer", { path, sessionId }),

  forge3dProbe: (force) => invoke<EngineStatus>("forge3d_probe", { force: force ?? false }),

  renderFrame: (width, height, quality, view) =>
    invoke<RenderFrame>("render_frame", {
      width,
      height,
      quality: quality ?? "final",
      view: view ?? null,
    }),

  renderStill: (path, view, sessionId) =>
    invoke<RenderFrame>("render_still", { path, view: view ?? null, sessionId }),

  renderStatus: () => invoke<RenderStatus>("render_status"),

  renderStop: () => invoke<RenderStatus>("render_stop"),
};
