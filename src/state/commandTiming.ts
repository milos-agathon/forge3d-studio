/** Opt-in local timings for release qualification. Never log text, paths or model contents. */
export function timingEnabled() {
  return (globalThis as { forge3dTraceCommands?: boolean }).forge3dTraceCommands === true;
}

export function commandTiming(stage: string, detail: Record<string, string | number | undefined>) {
  if (timingEnabled()) performance.mark("forge3d:command:" + stage, { detail });
}
