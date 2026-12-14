import type { ScenePreset } from "../bridge/types";

export function starterTitle(preset?: ScenePreset) {
  if (!preset) return undefined;
  return !preset.available && preset.reason
    ? preset.description + " · " + preset.reason
    : preset.description;
}

export function starterDigit(event: KeyboardEvent, blocked: boolean): number | undefined {
  if (blocked || event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !/^[1-6]$/.test(event.key)) return;
  return Number(event.key) - 1;
}

export function downloadLabel(preset: ScenePreset | undefined, transfer: {id: string; pending: boolean} | null) {
  if (!preset?.downloadBytes || preset.available) return "";
  if (transfer?.pending && transfer.id === preset.id) return "Downloading…";
  const action = "Download " + (preset.downloadBytes / 1024 ** 2).toFixed(1) + " MiB";
  return preset.reason ? action + " · " + preset.reason : action;
}
