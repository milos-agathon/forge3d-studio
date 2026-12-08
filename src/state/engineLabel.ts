import type { EngineReadiness, EngineStatus } from "../bridge/types";

/** Resolve the four-state B01 readiness level, falling back cleanly for legacy payloads. */
export function engineReadiness(engine: EngineStatus | null | undefined): EngineReadiness {
  if (!engine) return "missing";
  if (engine.readiness) return engine.readiness;
  return engine.available ? "limited" : "missing";
}

/** Human-readable status chip label distinguishing missing, incompatible, limited and verified. */
export function engineChipLabel(engine: EngineStatus | null | undefined): string {
  if (!engine) return "Engine…";
  switch (engineReadiness(engine)) {
    case "verified":
      return "Engine verified";
    case "limited":
      return "Engine limited";
    case "incompatible":
      return "Engine incompatible";
    case "missing":
      return "No engine";
  }
}

/**
 * Shared version text for the status bar, start screen and About dialog.
 */
export function engineVersionLabel(engine: EngineStatus | null | undefined): string {
  if (!engine) return "probing…";
  const readiness = engineReadiness(engine);
  if (readiness === "missing") return "unavailable";

  const version = engine.packageVersion?.trim() ?? "";
  const known = version.length > 0 && version.toLowerCase() !== "unknown";
  const base = known ? `forge3d ${version}` : "forge3d";
  if (readiness === "incompatible") return `${base} (incompatible)`;
  if (readiness === "limited") return `${base} (limited)`;
  return base;
}

/** The engine version and graphics backend shown on the start screen. */
export function engineSummaryLabel(engine: EngineStatus | null | undefined): string {
  const label = engineVersionLabel(engine);
  return engine?.available && engine.backend ? `${label} · ${engine.backend}` : label;
}

/** Full status-bar diagnostics, including readiness, adapter and software mode. */
export function engineLabel(engine: EngineStatus | null | undefined): string {
  if (!engine) return "probing engine…";
  const readiness = engineReadiness(engine);
  if (readiness === "missing") return "engine unavailable";
  if (readiness === "incompatible") return `${engineVersionLabel(engine)}`;

  const parts = [engineSummaryLabel(engine)];
  if (engine.adapter) {
    parts.push(engine.adapter.replace(/^NVIDIA GeForce\s*/, "").slice(0, 44));
  }
  if (engine.software) parts.push("software");
  return parts.join(" · ");
}

/** Multi-line diagnostic summary naming selected path, build, digest and reason (B01). */
export function engineDiagnosticsLines(engine: EngineStatus | null | undefined): string[] {
  if (!engine) return ["Probing for the Forge3D engine…"];
  const lines: string[] = [
    `Readiness: ${engineReadiness(engine)}`,
    `Reason: ${engine.detail}`,
  ];
  if (engine.python) lines.push(`Python: ${engine.python}`);
  if (engine.identity?.forge3dFile) lines.push(`Package: ${engine.identity.forge3dFile}`);
  if (engine.identity?.nativeExtensionSha256) {
    lines.push(`Native SHA-256: ${engine.identity.nativeExtensionSha256.slice(0, 16)}…`);
  }
  if (engine.backend && engine.adapter) {
    const driver = engine.identity?.driverVersion ? ` · driver ${engine.identity.driverVersion}` : "";
    lines.push(`GPU: ${engine.backend} · ${engine.adapter}${driver}`);
  }
  if (engine.software) {
    lines.push("Software fallback: the engine did not get a GPU adapter");
  }
  if (engine.capabilities) {
    const entries = Object.entries(engine.capabilities);
    const verified = entries.filter(([, p]) => p.status === "verified").length;
    const unsupported = entries.filter(([, p]) => p.status === "unsupported").map(([k]) => k);
    lines.push(`Capabilities: ${verified}/${entries.length} verified`);
    if (unsupported.length > 0) {
      lines.push(`Unavailable: ${unsupported.join(", ")}`);
    }
  }
  if (engine.remediation) {
    lines.push(`Remediation: ${engine.remediation}`);
  }
  return lines;
}
