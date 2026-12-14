import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { invoke, until } from "../vp01/cdp.mjs";
import { beginWorldXDrag, instrument } from "../vp07-page.mjs";
import { sha256 } from "../vp03/identity.mjs";
import { structure } from "./fixtures.mjs";

export const diagnostic = "forge3dViewportDiagnostics()";
export const submitted = diagnostic + ".terrainViewport.diagnosticSubmission";
export const backend = 'document.querySelector("[data-viewport-backend]")?.textContent';
export const state = cdp => invoke(cdp, "project_state");
export const frame = cdp => cdp.evaluate(submitted);
export const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
export { invoke };

function observeViewport(blockWebgl, rejectWebGpu, packaged, traceAssets) {
  performance.setResourceTimingBufferSize(4000);
  const glNames = ["webgl", "webgl2", "experimental-webgl"];
  const owners = new Map(), contexts = [], rendererTransitions = [];
  const requests = [], uncaught = [];
  const opened = window.releaseOpenResults = [];
  const native = window.releaseRenderCalls = [];
  const assetLoads = [];
  const assetCommands = new Set(["terrain_preview", "raster_preview", "vector_geometry", "read_mesh_file", "read_hdr"]);
  const startAsset = (command, args = {}) => {
    if (!traceAssets || !assetCommands.has(command)) return;
    const load = { command, path: args.path ?? args.vectorPath, resolution: args.resolution,
      labelField: args.labelField, legendField: args.legendField, started: performance.now() };
    assetLoads.push(load);
    return load;
  };
  const finishAsset = (load, success) => {
    if (load) Object.assign(load, { success, completed: performance.now() });
  };
  const rendering = ["render_frame", "render_still", "render_animation_frame"];
  const renderReply = value => value && ({ path: value.path, width: value.width, height: value.height,
    renderPath: value.renderPath, evaluatedFrame: value.evaluatedFrame });
  const fetch = window.fetch;
  window.fetch = async function(resource, ...args) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    const command = url.pathname.slice(1);
    const call = url.hostname === "ipc.localhost" && rendering.includes(command)
      ? { command, args: JSON.parse(args[0].body) } : null;
    const load = traceAssets && url.hostname === "ipc.localhost" && assetCommands.has(command)
      ? startAsset(command, JSON.parse(args[0].body)) : null;
    if (call) native.push(call);
    const response = await fetch.call(this, resource, ...args);
    finishAsset(load, response.headers.get("Tauri-Response") === "ok");
    if (url.hostname === "ipc.localhost" && url.pathname === "/open_project") {
      const ok = response.headers.get("Tauri-Response") === "ok";
      opened.push({ ok, error: ok ? null : await response.clone().text() });
    }
    if (call) {
      if (response.headers.get("Tauri-Response") === "ok") call.response = renderReply(await response.clone().json());
      else call.error = await response.clone().text();
    }
    return response;
  };
  if (packaged && window.chrome?.webview) {
    // The production CSP can make Tauri use the WebView2 message transport.
    // Supply paths for the OS dialog only. File operations still run in Rust.
    const webview = window.chrome.webview;
    const post = webview.postMessage;
    webview.postMessage = function(message) {
      let ipc;
      if (typeof message === "string") {
        try { ipc = JSON.parse(message); } catch { /* Leave other messages alone. */ }
      }
      const tauri = window.__TAURI_INTERNALS__;
      if (["plugin:dialog|open", "plugin:dialog|save"].includes(ipc?.cmd)) {
        queueMicrotask(() => tauri.runCallback(ipc.callback, window.probe.path));
        return;
      }
      const load = startAsset(ipc?.cmd, ipc?.payload);
      if (ipc?.cmd === "open_project" || rendering.includes(ipc?.cmd) || load) {
        const call = rendering.includes(ipc.cmd) ? { command: ipc.cmd, args: ipc.payload } : null;
        if (call) native.push(call);
        const watch = (id, ok) => {
          const callback = tauri.callbacks.get(id);
          if (callback) tauri.callbacks.set(id, value => {
            if (load) finishAsset(load, ok);
            else if (!call) opened.push({ ok, error: ok ? null : String(value), transport: "WebView2" });
            else if (ok) call.response = renderReply(value);
            else call.error = String(value);
            return callback(value);
          });
        };
        watch(ipc.callback, true);
        watch(ipc.error, false);
      }
      return post.call(webview, message);
    };
  }
  for (const prototype of [HTMLCanvasElement.prototype, globalThis.OffscreenCanvas?.prototype]) {
    if (!prototype) continue;
    const getContext = prototype.getContext;
    prototype.getContext = function(name, ...options) {
      const context = blockWebgl && glNames.includes(name) ? null : getContext.call(this, name, ...options);
      const compatibility = name === "2d" && this.classList?.contains("viewport-canvas--compatibility");
      if (glNames.includes(name) || name === "webgpu" || compatibility) {
        if (context && !owners.has(context)) owners.set(context, { id: owners.size + 1, canvas: this, type: name });
        contexts.push({ name, result: context?.constructor.name ?? null, id: owners.get(context)?.id ?? null,
          canvas: this.className ?? "offscreen", at: performance.now() });
      }
      return context;
    };
  }
  const live = () => [...owners].flatMap(([context, { id, canvas, type }]) => {
    const active = type === "webgpu" ? context.getConfiguration() : type === "2d" || !context.isContextLost();
    return active && (canvas.isConnected || canvas instanceof OffscreenCanvas)
      ? [{ id, type, canvas: canvas.className ?? "offscreen" }] : [];
  });
  const canvases = () => [...document.querySelectorAll(".viewport canvas")].map(canvas => ({ name: canvas.className, hidden: canvas.hidden }));
  let previousState;
  function recordRendererTransition(trigger) {
    const snapshot = { status: document.querySelector("[data-viewport-backend]")?.textContent ?? "",
      active: live(), visible: canvases().filter(canvas => !canvas.hidden).map(canvas => canvas.name) };
    const key = JSON.stringify(snapshot);
    if (key === previousState) return;
    previousState = key;
    rendererTransitions.push({ trigger, timeMs: performance.now(), ...snapshot });
  }
  for (const method of ["configure", "unconfigure"]) {
    if (!window.GPUCanvasContext) break;
    const change = GPUCanvasContext.prototype[method];
    GPUCanvasContext.prototype[method] = function(...args) {
      const result = change.apply(this, args);
      recordRendererTransition(method);
      return result;
    };
  }
  new MutationObserver(records => {
    const relevant = records.some(({ target, addedNodes, removedNodes }) => {
      const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
      return element?.closest("[data-viewport-backend], canvas.viewport-canvas") ||
        [...addedNodes, ...removedNodes].some(node => node.matches?.(".viewport, .viewport-terrain-surface, canvas.viewport-canvas") ||
          node.querySelector?.(".viewport canvas.viewport-canvas"));
    });
    if (relevant) recordRendererTransition("viewport");
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"], characterData: true });

  if (rejectWebGpu && navigator.gpu) {
    navigator.gpu.requestAdapter = async () => { requests.push({ api: "requestAdapter", denied: true }); return null; };
  }
  window.addEventListener("error", event => {
    if (event.error || event.message) uncaught.push(String(event.error?.stack ?? event.message));
  });
  window.addEventListener("unhandledrejection", event => { uncaught.push(String(event.reason?.stack ?? event.reason)); });
  window.releaseViewport = () => ({ contexts, requests, uncaught, native, rendererTransitions, live: live(), canvases: canvases(),
    ...(traceAssets && { assetLoads }),
    imports: performance.getEntriesByType("resource").map(entry => entry.name).filter(url => /\.(?:[cm]?js|tsx?|wasm)(?:\?|$)/.test(url)),
  });
}

export function attachTrace(cdp, { blockWebgl = false, rejectWebGpu = false, packaged = false, traceAssets = false } = {}) {
  const network = [], errors = [];
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  cdp.on("Network.requestWillBeSent", ({ requestId, request, type }) => network.push({ requestId, url: request.url, type }));
  cdp.on("Network.responseReceived", ({ requestId, response }) => network.push({ requestId, url: response.url,
    status: response.status, mime: response.mimeType, csp: Object.entries(response.headers).find(([key]) => key.toLowerCase() === "content-security-policy")?.[1] }));
  cdp.on("Network.loadingFailed", ({ requestId, errorText, blockedReason, canceled }) => network.push({ requestId, errorText, blockedReason, canceled }));
  return (async () => {
    await cdp.send("Page.enable");
    await cdp.send("Network.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { runImmediately: true,
      source: `(${observeViewport})(${blockWebgl}, ${rejectWebGpu}, ${packaged}, ${traceAssets}); (${instrument})();` });
    return async () => ({ ...(await cdp.evaluate("releaseViewport()")), network, errors });
  })();
}

export function assertRetiredEditor(trace) {
  const retired = /threeEditor|three\.module|OrbitControls|TransformControls|editorPicking|editorMapComposite/i;
  const scripts = [...trace.imports, ...trace.network.flatMap(entry => entry.url ?? [])];
  assert.deepEqual([...new Set(scripts.filter(url => retired.test(url)))], [], "The retired editor was loaded");
  assert.deepEqual(trace.contexts.filter(call => call.name.includes("webgl")), [], "The retired renderer requested a context");
  assert.ok(trace.rendererTransitions.length, "Renderer ownership was not observed");
  for (const transition of trace.rendererTransitions) {
    assert.ok(transition.active.length <= 1 && transition.visible.length <= 1, JSON.stringify(transition));
  }
  assert.deepEqual(trace.uncaught, []);
  assert.deepEqual(trace.errors, []);
}

export function assertViewportOwner(trace, type) {
  const name = `viewport-canvas viewport-canvas--${type === "webgpu" ? "terrain" : "compatibility"}`;
  assert.deepEqual(trace.canvases.filter(canvas => !canvas.hidden), [{ name, hidden: false }]);
  assert.deepEqual(trace.live.map(({ type, canvas }) => ({ type, canvas })), [{ type, canvas: name }]);
}

export async function activate(cdp, expression) {
  await until(cdp, `!!(${expression}) && !(${expression}).disabled`);
  await cdp.evaluate(`(${expression}).click()`);
}

export async function menu(cdp, label, action) {
  await activate(cdp, `[...document.querySelectorAll(".menu__button")].find(button => button.textContent.trim() === ${JSON.stringify(label)})`);
  await activate(cdp, `[...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.trim().startsWith(${JSON.stringify(action)}))`);
}

export async function open(cdp, path) {
  const project = await structure(path);
  const previousSession = (await state(cdp))?.sessionId;
  await cdp.evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click(); probe.path = ${JSON.stringify(path)}`);
  const previous = await cdp.evaluate("releaseOpenResults.length");
  await menu(cdp, "File", "Open…");
  await until(cdp, `(() => {
    if (releaseOpenResults[${previous}]) return true;
    const discard = [...document.querySelectorAll('dialog button, [role="alertdialog"] button, [role="dialog"] button')]
      .find(b => b.textContent.trim() === "Discard");
    if (discard) discard.click();
    return false;
  })()`);
  const reply = await cdp.evaluate(`releaseOpenResults[${previous}]`);
  assert.ok(reply.ok, reply.error);
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s?.project?.name === ${JSON.stringify(project.name)} &&
    (s.sessionId == null || s.sessionId !== ${JSON.stringify(previousSession)}))`);
  await cdp.evaluate(raf);
  return project;
}

export async function fitViewport(cdp, width = 794, height = 727) {
  await until(cdp, '!!document.querySelector(".viewport")');
  await cdp.evaluate(`Object.assign(document.querySelector(".viewport").style, { boxSizing: "content-box", flex: "none",
    width: "${width}px", height: "${height}px" }); localStorage.setItem("studio.viewport.mapGrid", "0");`);
}

let decodePngPromise;
async function loadDecodePng() {
  decodePngPromise ??= import("../../node_modules/@forge3d/web/dist/png-decode.js").then(m => m.decodePng);
  return decodePngPromise;
}

export async function screenshot(cdp, dir, name) {
  const rect = await cdp.evaluate('document.querySelector(".viewport").getBoundingClientRect().toJSON()');
  const bytes = await cdp.screenshot({ x: Math.ceil(rect.x + 1), y: Math.ceil(rect.y + 1),
    width: Math.floor(rect.width - 2), height: Math.floor(rect.height - 2) });
  await writeFile(join(dir, name + ".png"), bytes);
  return { ...(await loadDecodePng())(bytes), origin: [Math.ceil(rect.x + 1), Math.ceil(rect.y + 1)], sha256: sha256(bytes) };
}

export async function canvasScreenshot(cdp, dir, name) {
  const { png, rect } = await cdp.evaluate(`(() => {
    const canvas = document.querySelector(".viewport-canvas--terrain");
    return { png: canvas.toDataURL("image/png"), rect: canvas.getBoundingClientRect().toJSON() };
  })()`);
  assert.ok(png.startsWith("data:image/png;base64,"));
  const bytes = Buffer.from(png.split(",")[1], "base64");
  const image = (await loadDecodePng())(bytes);
  await writeFile(join(dir, name + ".png"), bytes);
  return { ...image, origin: [rect.x, rect.y], pixelScale: [rect.width / image.width, rect.height / image.height], sha256: sha256(bytes) };
}

export async function cubePick(cdp, image, cubeId) {
  const { data, width, height, origin } = image;
  const votes = [];
  for (let y = 44; y < height - 60; y++) {
    for (let x = 25; x < width - 25; x++) {
      const i = 4 * (y * width + x);
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      if (r > g + 25 && b > g + 25) votes.push([x, y]);
    }
  }
  assert.ok(votes.length > 10, "Expected the magenta cube to be visible");
  const mean = votes.reduce(([x, y], [a, b]) => [x + a / votes.length, y + b / votes.length], [0, 0]);
  const distance = ([x, y]) => Math.hypot(x - mean[0], y - mean[1]);
  const nearest = votes.reduce((best, pixel) => distance(pixel) < distance(best) ? pixel : best);
  const point = nearest.map((value, i) => (value + .5) * (image.pixelScale?.[i] ?? 1) + origin[i]);
  await cdp.click(point);
  await until(cdp, `document.querySelector('[data-object-id="${cubeId}"]')?.getAttribute("aria-selected") === "true"`);
  return { point, pixels: votes.length };
}

export async function moveCube(cdp, cubeId) {
  const get = async () => (await state(cdp)).project.scene.objects.find(object => object.id === cubeId).transform;
  const before = await get();
  await activate(cdp, 'document.querySelector(\'button[title="Move (G)"]\')');
  // Studio cancels transforms on blur. Keep automated drags focused and
  // sample each held pose on a displayed frame before releasing the grip.
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    await cdp.evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const release = await beginWorldXDrag(cdp, expression => until(cdp, expression), {
      afterMove: async () => {
        const held = await cdp.evaluate(`document.hasFocus() &&
          document.querySelector(".world-x-grip").hasPointerCapture(probe.pointer)`);
        assert.ok(held, "World-X drag lost focus or capture before release");
      },
    });
    await release();
  } finally {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  }
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.project.scene.objects.find(o => o.id === ${JSON.stringify(cubeId)}).transform.translation.x !== ${before.translation.x})`);
  const after = await get();
  assert.equal(after.translation.y, before.translation.y);
  assert.equal(after.translation.z, before.translation.z);
  return { before, after };
}

export async function rotateAndScaleCube(cdp, cubeId, probe = diagnostic) {
  const toolGestures = [
    { button: "Rotate (R)", handle: "E", field: "rotationDeg" },
    { button: "Scale (S)", handle: "X", field: "scale" },
  ];
  const readTransform = async () => (await state(cdp)).project.scene.objects.find(object => object.id === cubeId).transform;
  const edits = {};
  for (const { button, handle, field } of toolGestures) {
    const before = await readTransform();
    await activate(cdp, `document.querySelector('button[title="${button}"]')`);
    const shape = `${probe}.transformRig?.glyphs.find(g => g.handle === "${handle}" && (g.ringRadius || g.points.length === 2))`;
    await until(cdp, `!!${shape}`);
    const [from, to] = await cdp.evaluate(`(() => {
      const { points, ringRadius } = ${shape};
      const { left, top } = document.querySelector(".viewport canvas.viewport-canvas:not([hidden])").getBoundingClientRect();
      const [x, y] = points[0];
      if (ringRadius) return [[left + x + ringRadius, top + y],
        [left + x + ringRadius * Math.cos(.55), top + y + ringRadius * Math.sin(.55)]];
      const [tx, ty] = points[1];
      return [.72, 1.15].map(t => [left + x + (tx - x) * t, top + y + (ty - y) * t]);
    })()`);
    const mouse = (type, [x, y], buttons) => cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
    await mouse("mousePressed", from, 1);
    assert.equal(await cdp.evaluate('document.querySelector(".transform-handles").dataset.axis'), handle);
    await mouse("mouseMoved", to, 1);
    await cdp.evaluate(raf);
    await mouse("mouseReleased", to, 0);
    await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s =>
      JSON.stringify(s.project.scene.objects.find(o => o.id === "${cubeId}").transform.${field}) !== ${JSON.stringify(JSON.stringify(before[field]))})`);
    const after = await readTransform();
    assert.deepEqual(after.translation, before.translation);
    if (field === "scale") {
      assert.ok(after.scale.x > before.scale.x);
      assert.equal(after.scale.y, before.scale.y);
      assert.equal(after.scale.z, before.scale.z);
      assert.deepEqual(after.rotationDeg, before.rotationDeg);
    } else assert.deepEqual(after.scale, before.scale);
    edits[field] = { handle, from, to, before, after };
  }
  return edits;
}

export async function saveReopen(cdp, path, copy = false) {
  await cdp.evaluate(`probe.path = ${JSON.stringify(path)}`);
  await menu(cdp, "File", copy ? "Save as…" : "Save");
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.path === ${JSON.stringify(path)} && !s.dirty)`);
  const saved = await structure(path);
  await open(cdp, path);
  assert.deepEqual((await state(cdp)).project.scene, saved.scene);
  return saved;
}
