import { record, checkFullCapture } from "./p02/pipeline-recording.mjs";
import { refreshCapture } from "./p02/refresh-sources.mjs";
// Rebuilds src/viewport/webgpuPipelines.json after a forge3d-web update.
// Usage: node scripts/capture-webgpu-pipelines.mjs <studio shell.exe> <empty output folder> [--refresh-sources|--scratch]
// --scratch writes a full capture only to the output folder.
// Use --refresh-sources when only the embedded WGSL line endings changed.
// Keep the existing lane assignments, including deferred scatter and pick jobs.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { launchStudio } from "./vp03/desktop.mjs";

const [shellArg, outArg, mode] = process.argv.slice(2);
const refreshSources = mode === "--refresh-sources";
if (!shellArg || !outArg || (mode && !refreshSources && mode !== "--scratch")) {
  throw Error("Usage: capture-webgpu-pipelines.mjs <shell.exe> <output folder> [--refresh-sources|--scratch]");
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
  for (const label of ["pick-objects","pick-terrain","pick-resolve"]) {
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
