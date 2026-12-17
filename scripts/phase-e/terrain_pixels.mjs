import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Decodes the 8-bit RGB or RGBA PNG that Page.captureScreenshot returns. */
export function pixels(base64) {
  const png = Buffer.from(base64, "base64"), parts = [];
  let width = 0, height = 0, channels = 0;
  for (let at = 8; at < png.length;) {
    const size = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8), body = png.subarray(at + 8, at + 8 + size);
    if (type === "IHDR") {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); channels = body[9] === 6 ? 4 : 3;
      assert.ok(body[8] === 8 && [2, 6].includes(body[9]) && body[12] === 0, "Unexpected PNG layout");
    } else if (type === "IDAT") parts.push(body);
    at += size + 12;
  }
  const raw = inflateSync(Buffer.concat(parts)), stride = width * channels, data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[y * stride + x - channels] : 0, b = y ? data[(y - 1) * stride + x] : 0;
      const c = x >= channels && y ? data[(y - 1) * stride + x - channels] : 0, p = a + b - c;
      const near = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      data[y * stride + x] = raw[y * (stride + 1) + 1 + x] + [0, a, b, (a + b) >> 1, near][filter];
    }
  }
  return { width, height, channels, data };
}
// Count complete 16 px tiles with at least twelve levels of contrast in
// one channel. A small label on a flat gradient cannot stand in for terrain.
function texture({ width, height, data, channels }) {
  let tiles = 0, detailed = 0;
  for (let y = 0; y + 16 <= height; y += 16) for (let x = 0; x + 16 <= width; x += 16) {
    tiles++;
    const start = (y * width + x) * channels;
    for (let c = 0; c < 3; c++) {
      let lo = 255, hi = 0;
      for (let dy = 0; dy < 16; dy++) {
        const row = start + dy * width * channels + c;
        for (let dx = 0; dx < 16; dx++) {
          const value = data[row + dx * channels];
          lo = Math.min(lo, value);
          hi = Math.max(hi, value);
        }
      }
      if (hi - lo >= 12) { detailed++; break; }
    }
  }
  return { tiles, detailed };
}

export function colours(view) {
  const { data, channels } = view;
  const seen = new Map();
  let most = 0;
  for (let i = 0; i < data.length; i += channels) {
    const key = data[i] >> 2 << 12 | data[i + 1] >> 2 << 6 | data[i + 2] >> 2;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    most = Math.max(most, count);
  }
  const result = { count: seen.size, common: most * channels / data.length };
  if (result.common >= .6 || result.count < 25 || result.count >= 150) return result;
  // Nearly grey Swiss surfaces in the historical control lose detail when
  // quantized to 6 bits. Keep that count and corroborate finer shades spatially.
  const fine = new Set();
  for (let i = 0; i < data.length; i += channels) {
    fine.add(data[i] >> 1 << 14 | data[i + 1] >> 1 << 7 | data[i + 2] >> 1);
  }
  return { ...result, fineCount: fine.size, ...texture(view) };
}

export function showsTerrain(view, renderer) {
  const { count, common, fineCount, tiles, detailed } = colours(view);
  if (common >= .6 || count < 25) return false;
  return renderer === "compatibility" || count >= 150 ||
    (fineCount >= 150 && tiles > 0 && detailed * 4 >= tiles);
}
export function difference(a, b) {
  assert.equal(a.data.length, b.data.length, "Camera comparison dimensions changed");
  let sum = 0;
  for (let i = 0; i < a.data.length; i++) sum += Math.abs(a.data[i] - b.data[i]);
  return sum / a.data.length;
}


// The center of a low-saturation terrain can be almost entirely sky and
// one slope. Include more of the foreground, without relaxing the colour test.
export function terrainClip(box) {
  const width = Math.min(480, Math.floor(box.width)), height = Math.min(280, Math.floor(box.height));
  assert.ok(width > 0 && height > 0, "Empty canvas");
  const spare = box.height - height;
  return { x: Math.round(box.x + (box.width - width) / 2),
    y: Math.round(box.y + Math.min(spare, spare / 2 + 60)), width, height, scale: 1 };
}

// Observe only a small patch of the application's own compositor surface.
// Keep first visible, pre-input, and response pixels for independent review.
// These are upper bounds for this instrumented run, not installed P01 results.
export async function watchTerrain(cdp, selector, spec, directory, selectedEpochMs, signal) {
  const snapshot = { selectedEpochMs, firstVisibleMs: null, firstInteractiveMs: null, responseMs: null,
    probes: 0, lastBlankMs: null };
  const rect = terrainClip(await cdp.evaluate(`(${selector}).getBoundingClientRect().toJSON()`));
  const capture = async () => {
    signal?.throwIfAborted();
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: rect, optimizeForSpeed: true });
    const epoch = performance.timeOrigin + performance.now();
    return { image: pixels(data), data, epoch };
  };
  const keep = async (label, frame) => {
    const name = `${label}-${spec.id}.png`;
    const bytes = Buffer.from(frame.data, "base64");
    await writeFile(join(directory, name), bytes, { flag: "wx" });
    return { name, sha256: createHash("sha256").update(bytes).digest("hex"),
      observedEpochMs: frame.epoch, ...colours(frame.image) };
  };
  let before;
  for (const end = Date.now() + 60_000; Date.now() < end; await delay(30)) {
    before = await capture();
    snapshot.probes++;
    if (showsTerrain(before.image, spec.renderer)) {
      snapshot.visible = await keep("visible", before);
      snapshot.firstVisibleMs = before.epoch - selectedEpochMs;
      break;
    }
    snapshot.lastBlankMs = before.epoch - selectedEpochMs;
  }
  if (!snapshot.visible) {
    if (before) await keep("missing", before);
    throw Error("No non-blank terrain during scene preparation");
  }
  return {
    snapshot,
    async beforeInput() {
      // Assets or a mode change can repaint after first visibility. Only
      // compare input against a new settled image, never a loading frame.
      before = await capture();
      snapshot.baseline = await keep("pre-input", before);
      assert.ok(showsTerrain(before.image, spec.renderer), "Lost terrain before input");
    },
    async response() {
      // Ignore navigation or frame marks from before this warm-up.
      for (const end = Date.now() + 5000; Date.now() < end; await delay(12)) {
        const input = await cdp.evaluate(`(() => {
          const t = window.e05GpuTrace;
          if (!t.warmInput) return null;
          const nav = performance.getEntriesByName("forge3d:viewport:navigation").find(m => m.startTime >= t.warmInput);
          const frame = nav && performance.getEntriesByName("forge3d:viewport:frame:${spec.renderer}").find(m => m.startTime >= nav.startTime);
          return frame ? performance.timeOrigin + t.warmInput : null;
        })()`);
        if (!input) continue;
        const after = await capture();
        const change = difference(before.image, after.image);
        if (change < 4 || !showsTerrain(after.image, spec.renderer)) continue;
        snapshot.interactive = await keep("interactive", after);
        snapshot.change = change;
        snapshot.inputEpochMs = input;
        snapshot.firstInteractiveMs = after.epoch - selectedEpochMs;
        snapshot.responseMs = after.epoch - input;
        return;
      }
      snapshot.reason = "No changed terrain after a navigation and matching frame";
    },
  };
}
