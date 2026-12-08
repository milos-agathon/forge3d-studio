import type { ScenePreset } from "../bridge/types";

export function downloadLabel(preset: ScenePreset | undefined, transfer: {id: string; pending: boolean} | null) {
  if (!preset?.downloadBytes || preset.available) return "";
  if (transfer?.pending && transfer.id === preset.id) return "Downloading…";
  return "Download " + (preset.downloadBytes / 1024 ** 2).toFixed(1) + " MiB";
}
