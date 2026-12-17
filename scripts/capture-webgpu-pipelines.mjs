import { refreshSources as refreshModules, refreshTerrainResolve } from "./p02/refresh-sources.mjs";
// Rebuilds src/viewport/webgpuPipelines.json after a forge3d-web update.
// Usage: node scripts/capture-webgpu-pipelines.mjs <studio shell.exe> <empty output folder> [--refresh-sources]
// Use --refresh-sources when only the embedded WGSL line endings changed.
// Keep the existing lane assignments, including deferred scatter and pick jobs.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { launchStudio } from "./vp03/desktop.mjs";

const [shellArg, outArg, mode] = process.argv.slice(2);
const refreshSources = mode === "--refresh-sources";
if (!shellArg || !outArg) throw Error("Usage: capture-webgpu-pipelines.mjs <shell.exe> <output folder>");
const shell = resolve(shellArg), out = resolve(outArg), root = new URL("../", import.meta.url);
await mkdir(join(out, "studio-profile"), { recursive: true });

function record() {
  // Refuse the current record, so that only the runtime's own requests remain.
  const fetch = window.fetch;
  window.fetch = function (resource, init) {
    return /webgpuPipelines/.test(String(resource?.url ?? resource))
      ? Promise.resolve(new Response("", { status: 404 })) : fetch.call(this, resource, init);
  };
  // Pipelines first seen after the scene has settled belong to picking. They
  // are listed under "picks" and compile after the terrain is shown (P02).
  const found = window.__pipelines = { devices: [], modules: [], groups: [], layouts: [], render: [], compute: [], picks: [], phase: "open" };
  const ids = new WeakMap(), seen = new Map();
  const plain = value => {
    if (value === null || typeof value !== "object") return value;
    if (ids.has(value)) return { $ref: ids.get(value) };
    if (typeof value[Symbol.iterator] === "function") return Array.from(value, plain);
    const copy = {};
    for (const key in value) if (value[key] !== undefined) copy[key] = plain(value[key]);
    return copy;
  };
  for (const [name, kind] of Object.entries({ createShaderModule: "modules", createBindGroupLayout: "groups",
    createPipelineLayout: "layouts", createRenderPipeline: "render", createRenderPipelineAsync: "render",
    createComputePipeline: "compute" })) {
    const original = GPUDevice.prototype[name];
    GPUDevice.prototype[name] = function (descriptor) {
      const result = original.call(this, descriptor), entry = plain(descriptor);
      const key = kind + JSON.stringify({ ...entry, label: undefined });
      if (!seen.has(key)) {
        const id = `${kind}:${found[kind].push(entry) - 1}`;
        seen.set(key, id);
        if (found.phase === "pick" && (kind === "render" || kind === "compute")) found.picks.push(id);
      }
      ids.set(result, seen.get(key));
      return result;
    };
  }
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    found.devices.push(plain(descriptor ?? {}));
    return request.call(this, descriptor);
  };
}

const app = await launchStudio({ shell, root: dirname(shell), endpoint: new URL("http://127.0.0.1:0"), dir: join(out, "user"),
  webviewProfile: join(out, "webview-profile"), blocked: true, packaged: true, deviceScaleFactor: null,
  env: { FORGE3D_STUDIO_PROFILE_DIR: join(out, "studio-profile") } });
try {
  const { cdp } = app;
  const until = async expression => {
    for (const end = Date.now() + 120_000; !await cdp.evaluate(expression); await new Promise(done => setTimeout(done, 100))) {
      if (Date.now() > end) throw Error(`Timed out waiting for ${expression}`);
    }
  };
  const agent = id => `document.querySelector('[data-agent-id="${id}"]')`;
  const click = async id => {
    await until(`!!${agent(id)} && !${agent(id)}.disabled`);
    await cdp.evaluate(`${agent(id)}.click()`);
  };
  // Scripts for new documents need the Page domain.
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${record})()` });
  // High records every Eco pipeline, as well as the grid pipelines and the
  // unlit variants that picks draw. Eco picks found no new ones (P02).
  await cdp.evaluate(`localStorage.setItem("studio.performance.tier", "high"); localStorage.setItem("studio.viewport.renderer", "forge3d-web")`);
  await cdp.send("Page.reload");
  await until("!!window.__pipelines");
  for (const id of ["menu.file", "file.new", "new.preset.swiss"]) await click(id);
  await until(`!!document.querySelector('.viewport[data-terrain-ready="true"]')`);
  // Capture and highlight pipelines follow the first frame.
  await new Promise(done => setTimeout(done, 20_000));
  // Picks near a terrain edge draw an object mask and a depth marker. Click a
  // grid of points so that several picks take that path.
  await cdp.evaluate(`window.__pipelines.phase = "pick"`);
  const box = await cdp.evaluate(`(() => { const r = document.querySelector(".viewport canvas.viewport-canvas:not([hidden])").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
  const mouse = (type, x, y, extra = {}) => cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  for (const fy of [.45, .6, .75]) for (const fx of [.3, .45, .6, .75]) {
    const x = Math.round(box.x + box.w * fx), y = Math.round(box.y + box.h * fy);
    await mouse("mouseMoved", x, y);
    await new Promise(done => setTimeout(done, 150));
    await mouse("mousePressed", x, y, { button: "left", buttons: 1, clickCount: 1 });
    await mouse("mouseReleased", x, y, { button: "left", buttons: 0, clickCount: 1 });
    await new Promise(done => setTimeout(done, 1_500));
  }
  await new Promise(done => setTimeout(done, 10_000));
  const { devices, phase, ...found } = await cdp.evaluate("window.__pipelines");
  if (!refreshSources && !found.picks.length) throw Error("No pick pipelines were recorded");
  if (devices.length !== 1) throw Error(`Expected one device request, found ${devices.length}`);
  const { dependencies } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  const tarball = await readFile(new URL(dependencies["@forge3d/web"].replace("file:", ""), root));
  const fields = { runtime: createHash("sha256").update(tarball).digest("hex"), device: devices[0], ...found };
  if (refreshSources) {
    const previous = JSON.parse(await readFile(new URL("src/viewport/webgpuPipelines.json", root), "utf8"));
    await writeFile(join(out, "captured-modules.json"), JSON.stringify(found.modules, null, 2));
    const updated = refreshModules(previous, found);
    await writeFile(join(out, "captured-pipelines.json"), JSON.stringify(found, null, 2));
    refreshTerrainResolve(previous, found);
    console.log("Refreshed shader sources", updated, "and terrain resolve");
    Object.assign(fields, previous, { runtime: fields.runtime });
  }
  const lines = Object.entries(fields).map(([key, value]) => `${JSON.stringify(key)}: ${Array.isArray(value)
    ? `[\n${value.map(entry => JSON.stringify(entry)).join(",\n")}\n]` : JSON.stringify(value)}`);
  await writeFile(new URL("src/viewport/webgpuPipelines.json", root), `{\n${lines.join(",\n")}\n}\n`);
  if (!refreshSources) console.log(`${found.render.length} render and ${found.compute.length} compute pipelines, ${found.picks.length} for picks`);
} finally { await app.close(); }
