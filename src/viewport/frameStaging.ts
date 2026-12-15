// Frame sequencing for the WebGPU viewport. forge3d-web compiles its object
// and terrain shaders for the shadow and lighting state it holds when batches
// are set, then again at the next render if that state changed. Each variant
// is a separate shader compile that blocks the GPU queue.

export type WaitingDraw = {
  /** Terrain or sky lighting the frame still lacks. */
  waiting?: string;
  previewError?: string;
  /** A terrain upload is resident. */
  uploaded: boolean;
  recovery: boolean;
  /** The current WebGPU runtime has submitted a frame. */
  presented: boolean;
};

/**
 * Whether a draw should leave the canvas as it is rather than submit.
 *
 * Before a runtime's first frame, a partial frame without terrain or sky lighting
 * compiles shader variants that the complete frame replaces. Its GPU work
 * then delays the complete frame by the time those compiles take. An error
 * still presents what is available.
 */
export function declineWaitingDraw({ waiting, previewError, uploaded, recovery, presented }: WaitingDraw) {
  return ((!!waiting || !!previewError) && uploaded) ||
    (!!waiting && (recovery || (!presented && !previewError)));
}

export type Staged = {
  /** Set the staged state on the runtime. False declines the frame. */
  commit(): boolean | void;
  /** Forget the staged state so the next draw stages it again. */
  abandon(): void;
};

/**
 * Apply the frame's shadow state, then commit the staged terrain and object
 * batches in order. Committing either first compiles its shader for the
 * previous shadow state, which the next render replaces. Returns false, with
 * the remaining items abandoned, when a commit declines the frame. A commit
 * that throws also abandons the remaining items.
 */
export function presentStaged(staged: readonly (Staged | undefined)[], applyShadows: () => void) {
  try {
    applyShadows();
  } catch (error) {
    for (const item of staged) item?.abandon();
    throw error;
  }
  for (const [index, item] of staged.entries()) {
    let committed;
    try {
      committed = item?.commit();
    } catch (error) {
      for (const rest of staged.slice(index + 1)) rest?.abandon();
      throw error;
    }
    if (committed === false) {
      for (const rest of staged.slice(index + 1)) rest?.abandon();
      return false;
    }
  }
  return true;
}
