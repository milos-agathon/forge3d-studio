import type { RenderView, SessionState, Transform } from "../bridge/types";

/**
 * The viewport's live camera state, published every frame.
 *
 * `resolve` captures the live camera for a native render and measures the
 * terrain if the viewport has yet to receive its footprint.
 *
 * `cameraTransform` holds the displayed camera's scene transform. The timeline's
 * path recorder samples it while a take is running, so a recorded key is the
 * pose on screen rather than a reconstruction.
 */
export const viewStore: {
  /** A visible project is waiting for its first usable frame or data. */
  loadingCamera: (() => boolean) | null;
  navigate: ((move: import("../state/agentCommands").CameraMove) => boolean) | null;
  capture: ((sessionId: number, projectSequence: number) => Promise<SessionState> | null) | null;
  resolve: (() => Promise<RenderView | undefined>) | null;
  cameraTransform: Transform | null;
  /** End a local gesture before an editor action can change its starting pose. */
  cancelTransformPreview: (() => void) | null;
} = { loadingCamera: null, navigate: null, capture: null, resolve: null, cameraTransform: null, cancelTransformPreview: null };
