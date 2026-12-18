import { invoke } from "@tauri-apps/api/core";
import type { SessionState } from "./types";
import { launcherWarmup } from "../viewport/webgpuWarmup";

// Start the same native read the session provider needs while React loads.
// Hand off its snapshot once so this module doesn't retain an old project.
const read = () => invoke<[number, SessionState | null]>("initial_session");
let initial = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? read() : undefined;
export const keepLauncherDeviceReady = initial ? launcherWarmup(initial) : () => {};

export function initialSession() {
  const result = initial ?? read();
  initial = undefined;
  return result;
}
