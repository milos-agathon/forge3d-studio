/**
 * Phase E (E05) deterministic statistics, WCAG contrast, and ceiling evaluation helpers.
 */

export function interruptionReason(events, active) {
  if (events.some(event => event.kind === "visibilitychange" && event.visible === false)) return "hidden";
  if (active && events.some(event => event.kind === "blur" && event.focused === false)) return "lost-focus";
  return null;
}

export function nearestRankPercentile(samples, percentile) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("samples must be a non-empty array");
  }
  if (!Number.isFinite(percentile) || percentile <= 0 || percentile > 100) {
    throw new Error("percentile must be in (0, 100]");
  }
  for (const v of samples) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`non-finite sample: ${v}`);
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank - 1))];
}

export function summarizeIntervals(samples, { dropThresholdMs = 33.3, excludeIdleAboveMs = null } = {}) {
  const active = excludeIdleAboveMs == null
    ? samples.filter(v => typeof v === "number" && Number.isFinite(v) && v >= 0)
    : samples.filter(v => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= excludeIdleAboveMs);
  if (active.length === 0) {
    throw new Error("no active samples available");
  }
  const sorted = [...active].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const p95 = nearestRankPercentile(sorted, 95);
  const p99 = nearestRankPercentile(sorted, 99);
  const worst = sorted[sorted.length - 1];
  const best = sorted[0];
  const drops = sorted.filter(v => v > dropThresholdMs).length;
  return {
    count: sorted.length,
    excludedCount: samples.length - sorted.length,
    bestMs: Number(best.toFixed(3)),
    medianMs: Number(median.toFixed(3)),
    meanMs: Number(mean.toFixed(3)),
    p95Ms: Number(p95.toFixed(3)),
    p99Ms: Number(p99.toFixed(3)),
    worstMs: Number(worst.toFixed(3)),
    drops,
    dropThresholdMs,
  };
}

export function relativeLuminance([r, g, b]) {
  const linearize = channel => {
    const s = Math.max(0, Math.min(255, channel)) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

export function contrastRatio(fgRgb, bgRgb) {
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function evaluateClaim({ measured, ceiling, label, hardwareMeasured = true, missingReason }) {
  if (!hardwareMeasured || measured == null || !Number.isFinite(measured)) {
    return { label, status: "withheld", reason: missingReason ?? "unmeasured on target hardware", measured: null, ceiling };
  }
  const passed = measured <= ceiling;
  return {
    label,
    status: passed ? "qualified" : "withheld",
    reason: passed ? "within predeclared ceiling" : `exceeded ceiling (${measured} > ${ceiling})`,
    measured,
    ceiling,
  };
}

export function rendererIntervals(marks, renderer) {
  const frameTimes = marks.filter(mark => mark.kind === `frame:${renderer}`).map(mark => mark.atMs);
  const intervals = frameTimes.slice(1).map((time, index) => time - frameTimes[index]);
  if (intervals.some(interval => !Number.isFinite(interval) || interval < 0)) throw new Error("Invalid renderer timestamps");
  return { frameTimes, intervals };
}

export function applicationMemory(samples, startMs, endMs, maximumGapMs = 3_000) {
  const inWindow = samples.filter(sample => sample.timeMs >= startMs && sample.timeMs <= endMs);
  const validBytes = value => Number.isSafeInteger(value) && value >= 0;
  const privateSamples = inWindow.filter(sample =>
    sample.processes?.length > 0 && sample.processes.every(row => validBytes(row.privateBytes)),
  );
  const gpuSamples = privateSamples.filter(sample => {
    const processIds = new Set(sample.processes.map(row => row.pid));
    return sample.gpu?.length > 0 && sample.gpu.every(row => processIds.has(row.pid) &&
      [row.committed, row.dedicated, row.shared].every(validBytes));
  });
  const coversRun = rows => {
    if (!rows.length) return false;
    const edges = [startMs, ...rows.map(row => row.timeMs), endMs];
    return edges.slice(1).every((time, i) => time - edges[i] <= maximumGapMs);
  };
  const peak = (rows, getBytes) => rows.length ? Math.max(...rows.map(getBytes)) : null;
  const gpuPeak = field => peak(gpuSamples, row => row.gpu.reduce((sum, item) => sum + item[field], 0));
  return {
    privatePeakBytes: peak(privateSamples, row => row.processes.reduce((sum, item) => sum + item.privateBytes, 0)),
    gpuCommittedPeakBytes: gpuPeak("committed"),
    gpuDedicatedPeakBytes: gpuPeak("dedicated"),
    gpuSharedPeakBytes: gpuPeak("shared"),
    privateSampleCount: privateSamples.length,
    gpuSampleCount: gpuSamples.length,
    privateCoverage: coversRun(privateSamples),
    gpuCoverage: coversRun(gpuSamples),
    samples: inWindow,
  };
}
