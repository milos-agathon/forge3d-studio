import { record, checkFullCapture } from "./p02/pipeline-recording.mjs";
import { refreshCapture } from "./p02/refresh-sources.mjs";
// Rebuilds src/viewport/webgpuPipelines.json after a forge3d-web update.
// Usage: node scripts/capture-webgpu-pipelines.mjs <studio shell.exe> <empty output folder> <authored-alpha.studio3d> [--refresh-sources|--scratch]
// --scratch writes a full capture only to the output folder.
// Use --refresh-sources when only the embedded WGSL line endings changed.
// Keep the existing lane assignments, including deferred scatter and pick jobs.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { launchStudio } from "./vp03/desktop.mjs";

const [shellArg, outArg, alphaScene, mode] = process.argv.slice(2);
const refreshSources = mode === "--refresh-sources";
if (!shellArg || !outArg || !alphaScene || (mode && !refreshSources && mode !== "--scratch")) {
  throw Error("Usage: capture-webgpu-pipelines.mjs <shell.exe> <output folder> <authored-alpha.studio3d> [--refresh-sources|--scratch]");
}
const shell = resolve(shellArg), out = resolve(outArg), root = new URL("../", import.meta.url);
await mkdir(join(out, "studio-profile"), { recursive: true });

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
  // High also exercises the grid and the multisampled terrain preview.
  await cdp.evaluate(`localStorage.setItem("studio.performance.tier", "high"); localStorage.setItem("studio.viewport.renderer", "forge3d-web")`);
  await cdp.send("Page.reload");
  await until("!!window.__pipelines");
  for (const id of ["menu.file", "file.new", "new.preset.swiss"]) await click(id);
  await until(`!!document.querySelector('.viewport[data-terrain-ready="true"]')`);
  // Capture and highlight pipelines follow the first frame.
  await new Promise(done => setTimeout(done, 20_000));
  // The click grid must not introduce new pipeline descriptors.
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
  const { devices, phase, late, ...found } = await cdp.evaluate("window.__pipelines");
  if (late.length) throw Error("Unexpected first-use pipeline on click " + late);
  // A second document keeps the glTF display variants out of the starter
  // inventory. Import only the authored-alpha pick and its dependencies.
  await mkdir(join(out,"alpha-profile"), { recursive: true });
  const second = await launchStudio({ shell, root: dirname(shell), endpoint: new URL("http://127.0.0.1:0"),
    dir: join(out, "alpha-user"), webviewProfile: join(out, "alpha-webview"), blocked: true, packaged: true,
    deviceScaleFactor: null, env: { FORGE3D_STUDIO_PROFILE_DIR: join(out, "alpha-profile") } });
  let alpha;
  try {
    const { cdp } = second;
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${record})()` });
    await cdp.evaluate(`localStorage.setItem("studio.performance.tier", "high"); localStorage.setItem("studio.viewport.renderer", "forge3d-web")`);
    await cdp.evaluate(`__TAURI_INTERNALS__.invoke("open_project", { path: ${JSON.stringify(resolve(alphaScene))} }).then(() => true)`);
    await cdp.send("Page.reload");
    for (const end = Date.now()+90000; ; ) {
      await new Promise(done => setTimeout(done, 100));
      if (await cdp.evaluate(`window.__pipelines?.render.some(p => p.label === "pick-objects" && p.multisample?.count === 4)`)) break;
      if (Date.now() > end) throw Error("No 4-sample object pick in authored-alpha scene");
    }
    alpha = await cdp.evaluate("window.__pipelines");
  } finally { await second.close(); }
  await writeFile(join(out, "alpha-pipelines.json"), JSON.stringify(alpha, null, 2));
  if (alpha.devices.length !== 1 || JSON.stringify(alpha.devices[0]) !== JSON.stringify(devices[0])) {
    throw Error("Different glTF capture device descriptor");
  }
  const rebind = value => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(rebind);
    if (!value.$ref) return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, rebind(v)]));
    const [kind, index] = value.$ref.split(":");
    const entry = rebind(alpha[kind][index]);
    const existing = found[kind].findIndex(candidate => JSON.stringify(candidate) === JSON.stringify(entry));
    return { $ref: kind + ":" + (existing < 0 ? found[kind].push(entry) - 1 : existing) };
  };
  for (const [i, entry] of alpha.render.entries()) {
    if (entry.label !== "pick-objects" || entry.multisample?.count !== 4) continue;
    if (!alpha.asyncRender.includes("render:" + i) || !alpha.picks.includes("render:" + i)) throw Error("Synchronous glTF pick");
    const id = "render:" + (found.render.push(rebind(entry)) - 1);
    found.picks.push(id);
    found.asyncRender.push(id);
  }
  for (const count of [1,4]) {
    if (!found.render.some((p,i) => p.label === "pick-objects" && (p.multisample?.count ?? 1) === count &&
        found.picks.includes("render:"+i) && found.asyncRender.includes("render:"+i))) throw Error("Missing async pick-objects x" + count);
  }
  for (const label of ["pick-terrain","pick-resolve"]) {
    if (!found.render.some((p,i) => p.label === label && found.picks.includes("render:"+i) && found.asyncRender.includes("render:"+i))) {
      throw Error("Missing async " + label);
    }
  }
  if (!refreshSources) checkFullCapture(found);
  if (devices.length !== 1) throw Error(`Expected one device request, found ${devices.length}`);
  const { dependencies } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  const tarball = await readFile(new URL(dependencies["@forge3d/web"].replace("file:", ""), root));
  const fields = { runtime: createHash("sha256").update(tarball).digest("hex"), device: devices[0], ...found };
  if (refreshSources) {
    const previous = JSON.parse(await readFile(new URL("src/viewport/webgpuPipelines.json", root), "utf8"));
    await writeFile(join(out, "captured-modules.json"), JSON.stringify(found.modules, null, 2));
    await writeFile(join(out, "captured-pipelines.json"), JSON.stringify(found, null, 2));
    const updated = refreshCapture(previous, found);
    console.log("Refreshed shader sources", updated, "and terrain resolve");
    delete fields.asyncRender; // Capture metadata uses live indices, unlike the reviewed record.
    Object.assign(fields, previous, { runtime: fields.runtime });
  }
  const lines = Object.entries(fields).map(([key, value]) => `${JSON.stringify(key)}: ${Array.isArray(value)
    ? `[\n${value.map(entry => JSON.stringify(entry)).join(",\n")}\n]` : JSON.stringify(value)}`);
  const destination = mode === "--scratch" ? join(out, "captured-pipelines.json") : new URL("src/viewport/webgpuPipelines.json", root);
  await writeFile(destination, `{\n${lines.join(",\n")}\n}\n`);
  if (!refreshSources) console.log(`${found.render.length} render and ${found.compute.length} compute pipelines, ${found.picks.length} for picks`);
} finally { await app.close(); }
