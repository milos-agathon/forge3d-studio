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
    gaps: gapCounts(sorted),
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

export function hasContinuousFrames({ frameTimes, intervals }, elapsedMs, maximumGapMs = 500) {
  return frameTimes.length > 1 && frameTimes[0] <= maximumGapMs &&
    elapsedMs - frameTimes.at(-1) <= maximumGapMs && intervals.every(gap => gap <= maximumGapMs);
}

export const gapThresholdsMs = [50, 100, 250, 500];

/** Intervals from the start of a sample to its first timestamp, between timestamps, and to its end. */
export function boundedIntervals(times, elapsedMs) {
  const edges = [0, ...times, elapsedMs];
  return edges.slice(1).map((time, index) => time - edges[index]);
}

export function gapCounts(intervals, thresholds = gapThresholdsMs) {
  return Object.fromEntries(thresholds.map(limit => [`over${limit}Ms`, intervals.filter(gap => gap > limit).length]));
}

/**
 * The one interval rule shared by every motion runner, for warm-up and timed
 * takes alike. An active sample needs at least two input moves and two
 * renderer frames, and no interval over the limit, counting from the start of
 * the sample to its first timestamp and from its last timestamp to the end.
 */
export function motionEvidence({ moveTimes, marks, elapsedMs }, renderer, maximumGapMs = 500) {
  const reasons = [];
  const series = { moves: moveTimes, frames: marks?.filter(mark => mark.kind === `frame:${renderer}`).map(mark => mark.atMs) };
  const result = { reasons, maximumGapMs, elapsedMs };
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) reasons.push("no elapsed time");
  for (const [name, times] of Object.entries(series)) {
    const valid = Number.isFinite(elapsedMs) && Array.isArray(times) && times.every((time, index) =>
      Number.isFinite(time) && time >= 0 && time <= elapsedMs && (index === 0 || time >= times[index - 1]));
    result[name] = Array.isArray(times) ? times.length : 0;
    if (!valid) { reasons.push(`invalid ${name} timestamps`); continue; }
    const intervals = boundedIntervals(times, elapsedMs);
    result[`${name}Intervals`] = intervals;
    result[`worst${name === "moves" ? "Move" : "Frame"}GapMs`] = Math.max(...intervals);
    result[`${name}Gaps`] = gapCounts(intervals);
    result[`${name}Stats`] = summarizeIntervals(intervals);
    if (times.length < 2) { reasons.push(`fewer than 2 ${name}`); continue; }
    if (intervals[0] > maximumGapMs) reasons.push(`missing first ${name} sample (${intervals[0].toFixed(1)} ms)`);
    if (intervals.at(-1) > maximumGapMs) reasons.push(`missing last ${name} sample (${intervals.at(-1).toFixed(1)} ms)`);
    const interior = intervals.slice(1, -1).filter(gap => gap > maximumGapMs);
    if (interior.length) reasons.push(`${interior.length} ${name} gap(s) over ${maximumGapMs} ms, worst ${Math.max(...interior).toFixed(1)} ms`);
  }
  result.sufficient = reasons.length === 0;
  return result;
}

// A long queue wait alone can exceed the entire scene budget. A shorter one
// cannot establish a P01 pass, which also needs visible, interactive terrain.
export function queueBudgets(waitMs) {
  if (!Number.isFinite(waitMs) || waitMs < 0) throw Error("Invalid GPU wait");
  const budget = limitMs => ({ limitMs, withinLimit: waitMs <= limitMs });
  return { cold: budget(5000), warm: budget(2000) };
}

// Match each input to its next renderer mark. Keep coalescing and missing
// responses explicit. This is a submission proxy, never a desktop paint.
export function inputResponse(samples, frameTimes) {
  let frame = 0;
  const matched = new Set();
  const entries = samples.map(([time, x, y]) => {
    while (frame < frameTimes.length && frameTimes[frame] < time) frame++;
    const index = frame < frameTimes.length ? frame : null;
    if (index !== null) matched.add(index);
    return { time, x, y, frame: index, delay: index === null ? null : frameTimes[index] - time };
  });
  const delays = entries.map(e => e.delay).filter(Number.isFinite);
  return {
    entries, inputToSubmitted: delays.length ? summarizeIntervals(delays) : null,
    unpaired: entries.length - delays.length, coalesced: delays.length - matched.size,
    distinctSubmissions: matched.size, firstSubmittedMs: entries[0]?.delay ?? null,
  };
}

/** The evidence without its interval arrays, for summaries. */
export function evidenceSummary({ movesIntervals: _moves, framesIntervals: _frames, ...rest }) {
  return rest;
}

// Long Tasks API. Only the portion beyond 50 ms blocks the main thread.
export function threadBlocking(tasks, start, end) {
  if (!Array.isArray(tasks)) return null;
  const overlap = tasks.filter(task => task.start < end && task.start + task.duration > start);
  const duration = (task, free) => Math.max(0,
    Math.min(task.start + task.duration, end) - Math.max(start, task.start + free));
  return {
    tasks: overlap.length,
    totalMs: overlap.reduce((sum, task) => sum + duration(task, 50), 0),
    longestMs: Math.max(0, ...overlap.map(task => duration(task, 0))),
  };
}

// CPU is the fraction of total logical-processor time. GPU is the busiest
// physical engine after summing each process's share of that same engine.
export function utilization(samples, start, end, periodMs = 1000) {
  const rows = samples.filter(row => row.timeMs >= start && row.timeMs <= end);
  const cpu = [], gpu = [], pids = new Set();
  for (const [i, row] of rows.entries()) {
    const processes = row.processes ?? [];
    for (const proc of processes) pids.add(proc.pid);
    const prior = rows[i - 1];
    if (prior && processes.length && row.logicalProcessors > 0) {
      const previous = new Map(prior.processes?.map(p => [p.pid, p]));
      const elapsed = row.timeMs - prior.timeMs;
      const deltas = processes.map(p => {
        const old = previous.get(p.pid);
        return old?.started === p.started && Number.isFinite(old?.cpuMs) && Number.isFinite(p.cpuMs)
          ? p.cpuMs - old.cpuMs : NaN;
      });
      if (elapsed > 0 && elapsed <= 3 * periodMs && deltas.every(d => d >= 0) && previous.size === processes.length) {
        cpu.push(deltas.reduce((a, b) => a + b, 0) * 100 / elapsed / row.logicalProcessors);
      }
    }
    const byEngine = new Map();
    if (row.engines?.length && row.engines.every(e => processes.some(p => p.pid === e.pid) &&
      e.engine && Number.isFinite(e.percent) && e.percent >= 0)) {
      for (const e of row.engines) byEngine.set(e.engine, (byEngine.get(e.engine) ?? 0) + e.percent);
      gpu.push(Math.max(...byEngine.values()));
    }
  }
  const expected = Math.max(rows.length, Math.floor((end - start) / periodMs));
  const summary = values => ({
    measured: values.length, missing: expected - values.length,
    median: values.length ? median(values) : null,
    p95: values.length ? nearestRankPercentile(values, 95) : null,
    worst: values.length ? Math.max(...values) : null,
  });
  return { periodMs, durationMs: end - start, samples: rows.length, expected, pids: [...pids].sort((a, b) => a - b),
    cpuPercent: summary(cpu), gpuPercent: summary(gpu) };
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
    return edges.slice(1).every((time, i) => time >= edges[i] && time - edges[i] <= maximumGapMs);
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

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * Memory trend across repeated open/close cycles. Each cycle contributes its
 * settled idle sample (the last process-tree sample before the next open,
 * after the close had settled). Compares the median of the last `window`
 * settled cycles with the median of the first `window` after `priming`.
 */
export function cycleGrowth(settled, { priming = 5, window = 10, maximumGrowth = 0.05 } = {}) {
  const usable = settled.slice(priming);
  if (usable.length < 2 * window) return { sufficient: false, reason: `need ${priming + 2 * window} settled cycles, have ${settled.length}` };
  const result = { sufficient: true, priming, window, maximumGrowth, cycles: settled.length };
  for (const field of ["privateBytes", "gpuCommittedBytes"]) {
    const values = usable.map(cycle => cycle[field]);
    if (values.some(value => !Number.isSafeInteger(value) || value < 0)) {
      result[field] = null;
      result.sufficient = false;
      result.reason = `missing ${field}`;
      continue;
    }
    const first = median(values.slice(0, window)), last = median(values.slice(-window));
    const growth = first > 0 ? last / first - 1 : null;
    result[field] = { firstMedian: first, lastMedian: last, growth, withinLimit: growth !== null && growth <= maximumGrowth };
  }
  return result;
}
