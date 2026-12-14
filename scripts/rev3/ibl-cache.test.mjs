import assert from "node:assert/strict";
import test from "node:test";
import { verifyIblCache, verifyLifetime } from "./ibl-cache.mjs";

const sha256 = "a".repeat(64);
const iblTags = [0, 1, 14];
const gc = [{ collection: 1, waitMs: 500 }, { collection: 2, waitMs: 500 }];
const sameDevice = { sameDevice: true, submitted: true, validationError: null };

function observations() {
  const bFrame = { rendered: true, state: "ready", bytes: 240 * 160 * 4, values: 19, sha256 };
  const pair = { a: 0, b: 1, differentDevices: true, sourceHash: sha256,
    before: { ...bFrame, phase: "B-before-dispose-A" }, after: { ...bFrame, phase: "B-after-dispose-A" },
    sharedBefore: sameDevice, sharedAfter: sameDevice };
  const records = Array.from({ length: 15 }, (_, tag) => {
    const ibl = iblTags.includes(tag);
    return { tag, created: tag + 1, released: tag + 2, lost: tag + 3, ibl, disposed: true, reason: "destroyed",
      runtimeReachable: false, deviceReachable: false, lutReachable: ibl ? [false] : [],
      lutSizes: ibl ? [[512, 512]] : [], iblBeforeBytes: ibl ? 1024 : undefined, iblAfterBytes: ibl ? 2048 : undefined,
      draws: [{ rendered: true, state: "ready" }] };
  });
  const result = { unsafe: [], failures: [], records, history: [pair] };
  return [structuredClone(result), structuredClone(result)];
}

test("all 15 runtimes, the last real LUT, and the still-live paired renderer are required", () => {
  const [before, settled] = observations();
  verifyLifetime(before, settled, gc);
  for (const change of [
    result => { result.records[14].deviceReachable = true; },
    result => { result.records[14].lutReachable = [true]; },
    result => { result.records[14].lutSizes = []; },
    result => { result.records[14].runtimeReachable = true; },
    result => { result.history[0].after.sha256 = "b".repeat(64); },
    result => { result.history[0].sharedAfter.validationError = "GPUValidationError"; },
  ]) {
    const tampered = structuredClone(settled);
    change(tampered);
    assert.throws(() => verifyLifetime(before, tampered, gc));
  }
  assert.throws(() => verifyLifetime(before, settled, [{ collection: 1, waitMs: 500 }, { collection: 2, waitMs: 499 }]));
});

function harness({ leaked = false } = {}) {
  const [before, settled] = observations();
  if (leaked) settled.records[14].deviceReachable = true;
  const trace = [], evaluations = [], written = [], recorded = [];
  let active = false;
  let snapshots = 0;
  let inheritedCalls = 0;
  const inherited = () => ++inheritedCalls;
  const c = {
    page: { url: "http://tauri.localhost" },
    listeners: new Map([["Runtime.executionContextCreated", inherited]]),
    on(name, handler) { this.listeners.set(name, handler); },
    async send(method, params) {
      trace.push(method);
      if (method === "Page.getFrameTree") {
        return { frameTree: { childFrames: [
          { frame: { id: "original", url: "about:blank" } },
          ...(active ? [{ frame: { id: "ibl-child", url: "about:srcdoc" } }] : []),
        ] } };
      }
      if (method !== "Runtime.evaluate") return {};
      assert.ok(active);
      assert.equal(params.contextId, 17);
      assert.ok(params.awaitPromise && params.returnByValue);
      const { expression } = params;
      evaluations.push(expression);
      let value;
      if (expression.includes("async function packagedAssets")) {
        value = { "index.js": sha256, "forge3d_web.js": sha256, "forge3d_web_bg.wasm": sha256 };
      } else if (expression.includes("async function installIblHarness")) {
        assert.match(expression, /await import\(moduleUrl.href\)/);
        assert.doesNotMatch(expression, /WebAssembly\.(?:compile|instantiate)|Uint8Array\.fromBase64/);
        value = { width: 240, height: 160, sourceHash: sha256, effect: "runtime-precompute" };
      } else if (expression === "__rev3Ibl.snapshot()") value = snapshots++ === 0 ? before : settled;
      else if (expression === "__rev3Ibl.pair()") value = settled.history[0];
      else if (expression === "globalThis.__rev3Ibl?.cleanup()") value = { remaining: 0, errors: [] };
      else {
        const match = /^__rev3Ibl\.cycle\((\d+)\)$/.exec(expression);
        assert.ok(match, expression);
        value = { tag: Number(match[1]) };
      }
      return { result: { value } };
    },
  };
  const ev = async expression => {
    if (expression.includes("document.querySelector")) return false;
    if (expression.includes('document.createElement("iframe")')) {
      assert.equal(active, false);
      active = true;
      c.listeners.get("Runtime.executionContextCreated")({ context: { id: 17, auxData: { isDefault: true, frameId: "ibl-child" } } });
    } else {
      assert.ok(expression.includes(".remove()"));
      active = false;
    }
    return true;
  };
  const data = { dev: false, edition: "installed-Offline", exeSha256: sha256 };
  return { trace, evaluations, written, recorded, active: () => active, inheritedCalls: () => inheritedCalls, inherited,
    api: { c, ev, data, state: async () => null, ui: {
      write: async (name, value) => written.push({ name, value }),
      record: async (name, value) => recorded.push({ name, value }),
    } } };
}

test("the packaged procedure isolates and removes its child and emits independent evidence after two 500 ms waits", async () => {
  const { api, trace, evaluations, written, recorded, active, inheritedCalls, inherited } = harness();
  await verifyIblCache(api, async ms => trace.push(ms));
  const pair = [trace.indexOf(500), trace.lastIndexOf(500)];
  assert.equal(trace.filter(method => method === "HeapProfiler.collectGarbage").length, 2);
  assert.deepEqual(pair.map(i => trace.slice(i - 1, i + 1)), [
    ["HeapProfiler.collectGarbage", 500], ["HeapProfiler.collectGarbage", 500],
  ]);
  assert.equal(active(), false);
  assert.equal(inheritedCalls(), 1);
  assert.equal(api.c.listeners.get("Runtime.executionContextCreated"), inherited);
  assert.equal(evaluations.at(-1), "globalThis.__rev3Ibl?.cleanup()");
  assert.deepEqual(written.map(item => item.name), ["ibl-lifetime"]);
  assert.deepEqual(written[0].value.cycles.map(row => row.tag), Array.from({ length: 13 }, (_, i) => i + 2));
  assert.equal(written[0].value.passed, true);
  assert.equal(written[0].value.frameRemoved, true);
  assert.equal(recorded[0].value.owners, 15);
});

test("a retained last device produces a red artifact and still removes the owned frame", async () => {
  const { api, written, active } = harness({ leaked: true });
  await assert.rejects(verifyIblCache(api, async () => {}));
  assert.equal(active(), false);
  assert.equal(written[0].value.passed, false);
  assert.equal(written[0].value.settled.records[14].deviceReachable, true);
  assert.equal(written[0].value.frameRemoved, true);
});

