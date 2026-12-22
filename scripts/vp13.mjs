import { runtimeTar } from "./runtime-archive.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Camera, decodePng, encodePng } from "@forge3d/web";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { gltfFixture } from "./vp13/fixture.mjs";
import { caseAssets } from "./vp13/material-cases.mjs";
import { sharedPositionAssets } from "./vp13/transmission-cases.mjs";
import { instanceAssets } from "./vp13/instance-cases.mjs";
import { edgeAssets } from "./vp13/edge-cases.mjs";
import { physicalAssets } from "./vp13/physical-cases.mjs";
import { physicalControls } from "./vp13/physical-replay.mjs";
import { materialMaskProbe } from "./vp13/material-probe.mjs";
import { stressPosition, vp13RegressionFixtures } from "./vp13/regression-fixtures.mjs";

const { values } = parseArgs({ options: {
  field: { type: "string" }, out: { type: "string" }, shell: { type: "string" }, "field-shell": { type: "string" }, role: { type: "string" },
} });
const roles = values.role ? [values.role] : ["candidate", "field"];
assert.ok(roles.every(role => role === "candidate" || role === "field"), "--role must be candidate or field");
const root = fileURLToPath(new URL("../", import.meta.url));
const field = fieldCheckout(root, values.field);
const out = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), "studio-vp13-"));
await mkdir(out, { recursive: true });
console.log("VP-13 evidence", out);
const baseline = join(out, "baseline-runtime");
await mkdir(baseline, { recursive: true });
const baselineTar = join(baseline, "published.tgz");
const pinnedTar = execFileSync("git", ["show", "b36e0a46:vendor/forge3d-web/forge3d-web-d6459a26-studio.tgz"],
  { cwd: root, maxBuffer: 64 * 1024 * 1024 });
await writeFile(baselineTar, pinnedTar);
execFileSync(runtimeTar, ["-xf", baselineTar, "-C", baseline, "package/dist"]);
const baselineDist = join(baseline, "package", "dist");
const baselinePrefix = "/forge3d-web/vp13-baseline/";
const serveBaseline = {
  name: "vp13-vendored-baseline",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = new URL(req.url, "http://localhost");
      if (!url.pathname.startsWith(baselinePrefix)) return next();
      const path = resolve(baselineDist, decodeURIComponent(url.pathname.slice(baselinePrefix.length)));
      if (!path.startsWith(baselineDist + sep)) { res.writeHead(404).end(); return; }
      const stream = createReadStream(path);
      stream.once("error", () => res.writeHead(404).end());
      stream.once("open", () => {
        res.setHeader("Content-Type", { ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" }[extname(path)]
          ?? "application/octet-stream");
        stream.pipe(res);
      });
    });
  },
};
const fixtureDir = join(out, "fixture");
await mkdir(fixtureDir, { recursive: true });
const report = {
  base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  field: execFileSync("git", ["rev-parse", "HEAD"], { cwd: field, encoding: "utf8" }).trim(),
  runtime: JSON.parse(await readFile(join(root, "vendor/forge3d-web/provenance.json"))),
  baselineArchiveSha256: sha256(pinnedTar),
  fixtures: {}, contexts: [], results: {},
};
const studioSources = ["src/viewport/assets.ts", "src/viewport/gltfDocument.ts", "src/viewport/gltfPrimitives.ts",
  "src/viewport/viewportObjects.ts", "src/viewport/viewportState.ts", "src/viewport/forge3dWebViewport.ts", "src/viewport/viewportPicking.ts",
  "src/viewport/Viewport3D.tsx", "src/viewport/viewportRasterPrimitives.ts", "src/viewport/materialHelpers.ts",
  "src/viewport/materialHelpers.wgsl", "scripts/vp13.mjs", "scripts/vp13/fixture.mjs", "scripts/vp13/regression-fixtures.mjs",
  "scripts/vp13/material-cases.mjs", "scripts/vp13/transmission-cases.mjs", "scripts/vp13/instance-cases.mjs",
  "scripts/vp13/edge-cases.mjs", "scripts/vp13/physical-cases.mjs", "scripts/vp13/physical-replay.mjs"];
report.sourceSha256 = Object.fromEntries(await Promise.all(studioSources.map(async file => [file, sha256(await readFile(join(root, file)))])));
const paths = {};
for (const [name, bytes] of Object.entries({
  "assembly.glb": gltfFixture(), "embedded.gltf": gltfFixture({ container: "gltf" }),
  "missing-buffer.gltf": gltfFixture({ container: "gltf", external: "buffer" }),
  "missing-image.gltf": gltfFixture({ container: "gltf", external: "image" }),
  "unsupported.obj": Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"),
  ...Object.fromEntries(["red", "blue", "mask", "rear"].map(surface => [surface + ".glb", gltfFixture({ surface })])),
  ...vp13RegressionFixtures(),
  ...caseAssets(),
  ...sharedPositionAssets,
  ...instanceAssets,
  ...edgeAssets,
  ...physicalAssets,
})) {
  const path = paths[name] = join(fixtureDir, name);
  await writeFile(path, bytes);
  report.fixtures[name] = { bytes: bytes.length, sha256: sha256(bytes) };
}

const seed = JSON.parse(await readFile(join(root, "samples/cube-animation.studio3d")));
const bryce = JSON.parse(await readFile(join(root, "samples/bryce-terrain.studio3d")));
const meshTemplate = seed.scene.objects.find(o => o.kind.type === "mesh");
seed.scene.objects = seed.scene.objects.filter(o => o.kind.type !== "mesh");
for (const object of seed.scene.objects) object.visible = false;
seed.timeline.tracks = [];
seed.selection = [];
seed.render.shadows = false;
seed.render.sunVisibility = false;
seed.render.environment = null;
seed.cartography = [];
seed.viewport.mode = "material";
seed.viewport.gridVisible = false;
seed.assets = [];
const flatDem = join(fixtureDir, "flat.tif");
const python = process.env.FORGE3D_STUDIO_PYTHON ?? execFileSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
process.env.FORGE3D_STUDIO_PYTHON = python;
execFileSync(python, ["-c", [
  "import sys, numpy as np, rasterio",
  "from rasterio.transform import from_origin",
  "with rasterio.open(sys.argv[1], 'w', driver='GTiff', width=32, height=32, count=1, dtype='float32',",
  "                   crs='EPSG:32612', transform=from_origin(395000, 4165000, 4, 4)) as ds:",
  " ds.write(np.full((32, 32), 2000, dtype='float32'), 1)",
].join("\n"), flatDem]);
const demBytes = await readFile(flatDem);
report.fixtures["flat.tif"] = { bytes: demBytes.length, sha256: sha256(demBytes) };

const J = JSON.stringify, D = "forge3dViewportDiagnostics()", S = D + ".terrainViewport.diagnosticSubmission";
const state = '__TAURI_INTERNALS__.invoke("project_state")';
const raf = "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))";
const width = 794, height = 727;
const viewport = "document.querySelector('.viewport')";
const dialog = `(() => {
  const fetch = window.fetch;
  const confirm = window.confirm;
  window.vp13DialogCalls = [];
  window.confirm = function(message) {
    return message === window.vp13OpenConfirmation || confirm.call(this, message);
  };
  window.fetch = function(resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.hostname === 'ipc.localhost') {
      const cmd = decodeURIComponent(url.pathname.slice(1));
      window.vp13DialogCalls.push(cmd);
      if (cmd === 'plugin:dialog|open' && window.vp13Path) {
        const path = window.vp13Path;
        window.vp13Path = null;
        return Promise.resolve(new Response(JSON.stringify(path), {
          headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
        }));
      }
    }
    return fetch.call(this, resource, init);
  };
})();`;

async function readMaskProbe(cdp, label, expression) {
  // Module loading and shader compilation can outlast a single CDP command.
  // Keep the operation in the WebView and poll its result on the same lane.
  await cdp.evaluate(`window.__vp13MaskProbe = null;
    Promise.resolve(${expression}).then(
      value => { window.__vp13MaskProbe = { value }; },
      error => { window.__vp13MaskProbe = { error: String(error) }; });
    true`);
  const deadline = Date.now() + 180_000;
  do {
    const result = await cdp.evaluate("window.__vp13MaskProbe");
    if (result?.error) throw new Error(`${label}: ${result.error}`);
    if (result) return result.value;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`${label} did not finish in the WebView`);
}

async function observe(cdp) {
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Network.enable");
  report.gpuDiagnostics = [];
  report.runtimeNetworkErrors = [];
  const requests = new Map();
  cdp.on("Network.requestWillBeSent", ({ requestId, request }) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/forge3d-web/")) requests.set(requestId, path);
  });
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    if (requests.has(requestId) && response.status >= 400) {
      const upstream = Object.entries(response.headers).find(([name]) => name.toLowerCase() === "x-studio-upstream-error")?.[1];
      report.runtimeNetworkErrors.push({ path: requests.get(requestId), status: response.status, upstream });
    }
  });
  cdp.on("Network.loadingFailed", ({ requestId, errorText, blockedReason }) => {
    if (requests.has(requestId)) report.runtimeNetworkErrors.push({ path: requests.get(requestId), errorText, blockedReason });
  });
  cdp.on("Network.loadingFinished", ({ requestId }) => requests.delete(requestId));
  cdp.on("Log.entryAdded", ({ entry }) => {
    if (["error", "warning"].includes(entry.level) && /GPU|WGSL|WASM/i.test(entry.text)) report.gpuDiagnostics.push(entry.text);
  });
  await cdp.send("Runtime.addBinding", { name: "__vp01RecordContext" });
  cdp.on("Runtime.bindingCalled", ({ name, payload }) => {
    if (name === "__vp01RecordContext") report.contexts.push(JSON.parse(payload));
  });
  const source = `(${observeContexts})(false,"document")`;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source });
  await cdp.evaluate(source);
}

async function session(cdp, role) {
  const candidate = role === "candidate";
  const results = report.results[role] = { captures: {}, picks: [] };
  const ev = source => cdp.evaluate(source), wait = source => until(cdp, source);
  const canvas = candidate ? "document.querySelector('.viewport-canvas--terrain')" : "__vp01FieldDiagnostics().runtime.renderer.domElement";
  const runtime = "__vp01FieldDiagnostics().runtime";
  const button = async prefix => {
    const selector = `document.querySelector('button[title^=' + CSS.escape(${J(prefix)}) + ']')`;
    await wait(`!!(${selector}) && !(${selector}).disabled`);
    await ev(`${selector}.click()`);
  };
  const native = async () => (await ev(state)).project;
  const tree = async id => {
    const row = `document.querySelector('[data-object-id="${id}"]')`;
    await wait(`!!${row}`);
    await ev(`${row}.querySelector('.tree-name').click()`);
    await wait(`${row}?.getAttribute('aria-selected') === 'true'`);
  };
  const owner = id => `${S}?.objects.find(o=>o.id===${J(id)})`;
  const viewportSize = async (w, h) => {
    await ev(`Object.assign(${viewport}.style,{boxSizing:"content-box",flex:"none",width:"${w}px",height:"${h}px"})`);
    await wait(`${canvas}.width === ${w} && ${canvas}.height === ${h} && devicePixelRatio === 1`);
    if (candidate) await wait(`${S}?.width === ${w} && ${S}?.height === ${h}`);
    await ev(raf);
  };

  async function open(path) {
    const origin = await ev("location.href");
    await ev(`__TAURI_INTERNALS__.invoke("open_project",{path:${J(path)}})`);
    await ev("window.vp13Leaving=true");
    await cdp.send("Page.reload", { ignoreCache: true });
    const ready = `!window.vp13Leaving && ${candidate
      ? "!!window.forge3dViewportDiagnostics?.().terrainViewport.diagnosticSubmission"
      : "!!window.__vp01FieldDiagnostics?.().runtime"}`;
    try { await wait(ready); }
    catch (error) {
      if (!error.message.startsWith("Timed out waiting for !window.vp13Leaving")) throw error;
      (results.reloadRetries ??= []).push(path);
      await cdp.send("Page.navigate", { url: origin });
      await wait(ready);
    }
    await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click()`);
    await viewportSize(width, height);
    await button("Select (V)");
    if (candidate) await ev(dialog);
  }
  const pose = async (eye, target) => {
    if (candidate) await ev(`${D}.setOrbitPose(${J(eye)},${J(target)})`);
    else await ev(`{const r=${runtime};r.camera.position.fromArray(${J(eye)});r.orbit.target.fromArray(${J(target)});r.orbit.update();r.needsRender=true}`);
    await ev(raf);
  };
  const editX = async x => {
    const input = `[...document.querySelectorAll('label.field')].find(el=>el.textContent.trim()==='X')?.querySelector('input')`;
    await wait(`!!(${input})`);
    await ev(`{const el=${input};el.focus();el.select()}`);
    await cdp.send("Input.insertText", { text: String(x) });
    await ev("document.activeElement.blur()");
    await ev(raf);
  };
  const setNode = async node => {
    const select = `document.querySelector('select[title^="Draw the whole file"]')`;
    await wait(`!!${select}?.querySelector('option[value="${node}"]')`);
    await ev(`{const select=${select};select.value=${J(node)};select.dispatchEvent(new Event('change',{bubbles:true}));}`);
    await ev(raf);
  };
  const at = async world => {
    if (!candidate) return ev(`(r=>{const p=r.camera.position.clone().fromArray(${J(world)}).project(r.camera);
      return [Math.floor((1+p.x)*${width}/2),Math.floor((1-p.y)*${height}/2)]})(${runtime})`);
    const { camera, placement, width: physicalWidth, height: physicalHeight } = await ev(S);
    const screen = new Camera(camera).worldToScreen(world.map((value,i) => (value - placement.translation[i]) / placement.scale),
      { width: physicalWidth, height: physicalHeight });
    return [Math.floor(screen.x), Math.floor(screen.y)];
  };
  const click = async (label, pixel, id) => {
    const rect = await ev(`${canvas}.getBoundingClientRect().toJSON()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", { type, x: rect.x + pixel[0] + .5, y: rect.y + pixel[1] + .5,
        button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
    }
    const wanted = id ? [id] : [];
    await wait(`(async()=>JSON.stringify((await ${state}).project.selection)===${J(J(wanted))})()`);
    if (candidate) await wait(`${D}.lastPick?.pixel.join()===${J(pixel.join())} && (${D}.lastPick.hit?.id ?? null)===${J(id)}`);
    await ev(raf);
    const hit = candidate ? await ev(`${D}.lastPick?.hit ?? null`) : null;
    if (candidate) {
      assert.equal(hit?.id ?? null, id);
      if (hit) assert.deepEqual(await at(hit.worldPosition), pixel);
    }
    if (id && candidate) assert.ok(await ev(`document.querySelector('[data-object-id="${id}"]').getAttribute('aria-selected')==='true'`));
    results.picks.push({ label, pixel, expected: id, actual: (await native()).selection[0] ?? null, hit });
  };
  const capture = async (label, points) => {
    const pixels = Object.fromEntries(await Promise.all(Object.entries(points)
      .map(async ([name, point]) => [name, point.length === 2 ? point : await at(point)])));
    const rect = await ev(`${canvas}.getBoundingClientRect().toJSON()`);
    const { width, height } = await ev(`({width:${canvas}.width,height:${canvas}.height})`);
    const frame = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false,
      clip: { x: rect.x, y: rect.y, width, height, scale: 1 } });
    const image = decodePng(Buffer.from(frame.data, "base64"));
    const samples = {};
    for (const [name, [x,y]] of Object.entries(pixels)) {
      const i = 4 * (y * image.width + x);
      assert.ok(x >= 0 && x < image.width && y >= 0 && y < image.height, `${label} ${name} outside viewport`);
      samples[name] = Array.from(image.data.slice(i, i + 4));
    }
    const xs = Object.values(pixels).map(p => p[0]), ys = Object.values(pixels).map(p => p[1]);
    const x = Math.max(0, Math.min(...xs) - 34), y = Math.max(0, Math.min(...ys) - 34);
    const w = Math.min(image.width, Math.max(...xs) + 35) - x, h = Math.min(image.height, Math.max(...ys) + 35) - y;
    const crop = new Uint8Array(w * h * 4);
    for (let row = 0; row < h; row++) {
      const index = 4 * ((y + row) * image.width + x);
      crop.set(image.data.subarray(index, index + w * 4), row * w * 4);
    }
    const file = `${role}-${label}.png`;
    await writeFile(join(out, file), new Uint8Array(await (await encodePng(w, h, crop)).arrayBuffer()));
    const view = candidate ? await ev(`({ settings:${D}.frame.settings, dimensions:${D}.frame.dimensions })`)
      : await ev(`(r=>({ position:r.camera.position.toArray(), target:r.orbit.target.toArray(), fov:r.camera.fov,
        near:r.camera.near, far:r.camera.far, exposure:r.renderer.toneMappingExposure,
        width:r.renderer.domElement.width, height:r.renderer.domElement.height } ))(${runtime})`);
    results.captures[label] = { file, crop: { x, y, width: w, height: h }, pixels, samples,
      view, submission: candidate ? await ev(S) : undefined };
    return samples;
  };

  const initial = join(fixtureDir, `${role}.studio3d`);
  const firstProject = structuredClone(seed);
  if (!candidate) {
    const id = "19180200-386a-4a74-a944-000000000001";
    const asset = "19180200-386a-4a74-a944-000000000002";
    firstProject.assets.push({ id: asset, kind: "glb", name: "assembly.glb", path: paths["assembly.glb"],
      byteSize: report.fixtures["assembly.glb"].bytes });
    firstProject.scene.objects.push({ ...structuredClone(meshTemplate), id, name: "Assembly", visible: true,
      kind: { ...meshTemplate.kind, source: { type: "gltf", asset, node: null } },
      transform: { translation: { x:10,y:0,z:0 }, rotationDeg:{x:0,y:0,z:0}, scale:{x:1,y:1,z:1} } });
  }
  await writeFile(initial, J(firstProject));
  await open(initial);
  async function importFile(name) {
    await ev(`window.vp13Path = ${J(paths[name])}`);
    await button("Add");
    await ev(`[...document.querySelectorAll('button')].find(el=>el.textContent.trim()==='Import glTF/GLB…').click()`);
    try { await wait("window.vp13Path === null"); }
    catch (error) { throw new Error(`File chooser for ${name} did not use the replay path. Calls: ${await ev("JSON.stringify(vp13DialogCalls)")}`, { cause: error }); }
  }
  if (candidate) {
    await importFile("assembly.glb");
    await wait(`(async()=> (await ${state}).project.scene.objects.filter(o=>o.kind.type==='mesh').length===1)()`);
  }
  const original = (await native()).scene.objects.find(o => o.kind.type === "mesh");
  if (candidate) {
    await tree(original.id);
    await button("Object:");
    await editX(10);
    await wait(`(async()=> (await ${state}).project.scene.objects.find(o=>o.id===${J(original.id)}).transform.translation.x===10)()`);
  }
  await pose([14.4, 0, 9], [14.4, 0, 0]);
  if (candidate) await wait(`${owner(original.id)}?.draws.length===3 && ${owner(original.id)}?.draws.every(draw=>draw.submitted)`);
  else await wait(`!!${runtime}.objects.get(${J(original.id)})?.getObjectByName('Child')`);
  // Leave selection empty for unobstructed crops.
  await click("empty pixel", [30, 90], null);
  const sample = { topLeft: [11.95,.35,0], topRight: [12.65,.35,0], bottomLeft: [11.95,-.35,0],
    bottomRight: [12.65,-.35,0], second: [14.25,0,0], child: [17,0,0] };
  const front = await capture("material-front", sample);
  for (const [name, channel] of [["topLeft",0], ["topRight",1], ["bottomLeft",2]]) {
    assert.equal(front[name].slice(0, 3).indexOf(Math.max(...front[name].slice(0, 3))), channel, `${role} ${name}`);
  }
  assert.ok(front.bottomRight[0] > front.bottomRight[2] && front.bottomRight[1] > front.bottomRight[2], "OPAQUE preserves the alpha-zero yellow texels");
  if (candidate) {
    const o = await ev(owner(original.id));
    assert.equal(o.draws.find(draw => draw.node === "Child").origin[0], 17);
    const textured = o.draws.find(draw => draw.submittedMaterial?.baseColorTexture);
    assert.deepEqual(textured.firstUvs, [0,1,1,1,1,0,0,0]);
    assert.deepEqual(textured.submittedMaterial.baseColorTexture, { width: 4, height: 4, colorSpace: "srgb" });
    assert.equal(textured.submittedMaterial.alphaMode, "opaque");
    for (const key of ["topLeft", "second", "child"]) await click(key, await at(sample[key]), original.id);
    await click("clear after assembly", [30,90], null);
  }
  await pose([14.4, 0, -9], [14.4, 0, 0]);
  const back = await capture("material-back", sample);
  if (candidate) {
    assert.equal((await ev(owner(original.id))).draws.filter(draw => draw.submitted).length, 1);
    await click("open face from back", await at(sample.topRight), null);
    await click("double-sided face from back", await at(sample.second), original.id);
    await click("clear before solid", [30,90], null);
  }
  assert.notDeepEqual(back.topLeft, back.second);
  await button("Solid mode");
  await ev(raf);
  const clay = await capture("solid-back", sample);
  assert.notDeepEqual(clay.topLeft, back.topLeft);
  if (candidate) assert.equal((await ev(owner(original.id))).draws.filter(draw => draw.submitted && draw.doubleSided).length, 3);
  await pose([14.4, 0, 9], [14.4, 0, 0]);
  await capture("solid-front", sample);
  await button("Material preview");
  await ev(raf);
  assert.deepEqual(await capture("material-restored", sample), front);

  if (!candidate) {
    const nodeWorldX = `(()=>{const group=${runtime}.objects.get(${J(original.id)});group.updateWorldMatrix(true,true);
      return group.getObjectByName('Child')?.matrixWorld.elements[12]})()`;
    assert.equal(await ev(nodeWorldX), 17);
    await click("select assembly before node choice", await at([17, 0, 0]), original.id);
    await button("Object:");
    await setNode("Child");
    await wait(`${nodeWorldX} === 12`);
    results.nodePlacement = { whole: 17, child: await ev(nodeWorldX) };
    await pose([12,0,7], [12,0,0]);
    await capture("named-child", { child: [12,0,0] });
  }

  if (candidate) {
    await tree(original.id);
    await button("Duplicate (");
    await wait(`(async()=> (await ${state}).project.scene.objects.filter(o=>o.kind.type==='mesh').length===2)()`);
    const copy = (await native()).scene.objects.find(o => o.kind.type === "mesh" && o.id !== original.id);
    await tree(copy.id);
    await button("Object:");
    await setNode("Child");
    await wait(`${owner(copy.id)}?.draws.length===1`);
    assert.equal((await ev(owner(copy.id))).draws[0].origin[0], copy.transform.translation.x + 2);
    await editX(10);
    await wait(`${owner(copy.id)}?.draws[0].origin[0]===12`);
    await ev(`document.querySelector('[data-object-id="${original.id}"] button.tree-action').click()`);
    await wait(`!${owner(original.id)}`);
    await pose([12,0,7], [12,0,0]);
    await click("clear before named child crop", [30,90], null);
    await capture("named-child", { child: [12,0,0] });
    await ev(`document.querySelector('[data-object-id="${original.id}"] button.tree-action').click()`);
    await tree(copy.id);
    await editX(18);
    await wait(`${owner(copy.id)}?.draws[0].origin[0]===20`);
    const beforeHide = { original: await ev(owner(original.id)), copy: await ev(owner(copy.id)) };
    await ev(`document.querySelector('[data-object-id="${copy.id}"] button.tree-action').click()`);
    await wait(`!${owner(copy.id)}`);
    for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 });
    await wait(`(async()=>!(await ${state}).dirty)()`);
    await open(initial);
    const reopened = (await native()).scene.objects.filter(o => o.kind.type === "mesh");
    assert.deepEqual(reopened.map(o => [o.id, o.kind.source.node, o.transform.translation.x, o.visible]),
      [[original.id, null, 10, true], [copy.id, "Child", 18, false]]);
    assert.equal(reopened[0].kind.source.asset, reopened[1].kind.source.asset);
    await ev(`document.querySelector('[data-object-id="${copy.id}"] button.tree-action').click()`);
    await pose([16,0,13], [16,0,0]);
    await wait(`${owner(copy.id)}?.draws[0].submitted && ${owner(copy.id)}?.draws[0].origin[0]===20`);
    await click("reopened original", await at([17,0,0]), original.id);
    assert.ok(await ev(`${S}.selectionBoxes.includes(${J(original.id)})`));
    await click("reopened copy", await at([20,0,0]), copy.id);
    assert.ok(await ev(`${S}.selectionBoxes.includes(${J(copy.id)})`));
    const after = { original: await ev(owner(original.id)), copy: await ev(owner(copy.id)) };
    assert.deepEqual(after.original.bounds, beforeHide.original.bounds);
    assert.deepEqual(after.copy.bounds, beforeHide.copy.bounds);
    results.persistence = { reopened, beforeHide, after };

    await importFile("embedded.gltf");
    await wait(`(async()=> (await ${state}).project.assets.some(a=>a.name==='embedded.gltf'))()`);
    const before = await native();
    results.rejections = {};
    for (const [name, error] of [["missing-buffer.gltf", "External glTF buffer"],
      ["missing-image.gltf", "External glTF image"], ["unsupported.obj", "import .gltf or .glb"]]) {
      await importFile(name);
      await wait(`document.body.innerText.includes(${J(error)})`);
      const after = await native();
      assert.deepEqual(after.assets, before.assets);
      assert.deepEqual(after.scene.objects, before.scene.objects);
      results.rejections[name] = { error, addedAssets: 0, addedObjects: 0 };
    }
  }

  function addImport(project, file, serial, [x,y,z], name, assetSerial = serial) {
    const suffix = String(serial).padStart(12, "0");
    const asset = `19180000-386a-4a74-a944-${String(assetSerial).padStart(12, "0")}`;
    const id = `19180100-386a-4a74-a944-${suffix}`;
    if (!project.assets.some(entry => entry.id === asset)) {
      project.assets.push({ id: asset, kind: "glb", name: file, path: paths[file], byteSize: report.fixtures[file].bytes });
    }
    const copy = structuredClone(meshTemplate);
    copy.id = id; copy.name = name; copy.visible = true;
    copy.kind.source = { type: "gltf", asset, node: null };
    copy.transform = { translation: { x,y,z }, rotationDeg:{x:0,y:0,z:0}, scale:{x:1,y:1,z:1} };
    project.scene.objects.push(copy);
    return id;
  }

  async function openFixture(name, project) {
    const file = join(fixtureDir, `${role}-${name}.studio3d`);
    await writeFile(file, J(project));
    if (!candidate) return open(file);

    const generation = await ev(`${S}.projectGeneration`);
    const title = (await native()).name;
    const confirmation = `"${title}" has unsaved changes. Continue and open another project?`;
    await ev(`window.vp13Path = ${J(file)};
      window.vp13OpenConfirmation = ${J(confirmation)};
      [...document.querySelectorAll('.menu__button')].find(button => button.textContent.trim() === 'File').click()`);
    const openItem = `[...document.querySelectorAll('[role="menuitem"]')].find(button => button.textContent.trim().startsWith('Open…'))`;
    try {
      await wait(`!!(${openItem})`);
      await ev(`(${openItem}).click()`);
      await wait(`window.vp13Path === null && ${S}?.projectGeneration > ${generation}`);
    } finally {
      await ev("delete window.vp13OpenConfirmation");
    }
    await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click()`);
    await viewportSize(width, height);
    await button("Select (V)");
  }

  async function layers(name, labels, terrain = false) {
    const project = structuredClone(seed);
    const ids = {};
    if (terrain) {
      const dem = structuredClone(bryce.scene.objects.find(o => o.kind.type === "terrain"));
      ids.terrain = dem.id;
      Object.assign(dem.kind, { dimensions: [32,32], worldSpanXz: [128,128], worldOriginXz: [395002,-4164998],
        elevationRange: [2000,2000], spanMetresPerUnit: 1 });
      delete dem.kind.overlay;
      project.scene.objects.push(dem);
      project.assets.push({ kind:"dem", id:dem.kind.asset, name:"Flat DEM", path:flatDem, byteSize:demBytes.length });
    }
    for (const [label, z] of labels) {
      const serial = { mask: 1, rear: 2, red: 3, blue: 4 }[label];
      ids[label] = addImport(project, `${label}.glb`, serial, [0, terrain ? .65 : 0, z], label);
    }
    await openFixture(name, project);
    await pose(terrain ? [0,2.3,5] : [0,0,5], terrain ? [0,.45,1] : [0,0,0]);
    for (const id of Object.values(ids)) {
      if (id === ids.terrain) continue;
      await wait(candidate ? `${owner(id)}?.draws[0]?.submitted`
      : `!!${runtime}.objects.get(${J(id)})?.getObjectByName('Face')`);
    }
    if (terrain) await wait(candidate ? `${S}?.terrain?.objectId===${J(ids.terrain)}`
      : `!!${runtime}.objects.get(${J(ids.terrain)})?.children[0]?.isMesh`);
    return ids;
  }
  const mask = await layers("mask-with-rear", [["mask", 1], ["rear", 0]]);
  const xy = { hole: [-.31,0,1], covered: [.31,0,1] };
  const cutout = await capture("mask-with-rear", xy);
  assert.ok(cutout.hole[1] > cutout.hole[0] && cutout.covered[0] > cutout.covered[1]);
  if (candidate) {
    const maskDraw = (await ev(owner(mask.mask))).draws[0];
    assert.equal(maskDraw.submittedMaterial.alphaMode, "mask");
    assert.equal(maskDraw.submittedMaterial.alphaCutoff, .7);
    await click("0.6 alpha below 0.7 cutoff", await at(xy.hole), mask.rear);
    await click("0.8 alpha above 0.7 cutoff", await at(xy.covered), mask.mask);
    await tree(mask.rear);
    await wait(`${S}.selectionBoxes.includes(${J(mask.rear)})`);
    const edge = { left: [-.75,0,0], right: [.75,0,0] };
    const outlined = await capture("outline-mask-present", edge);
    const toggleMask = `document.querySelector('[data-object-id="${mask.mask}"] button.tree-action').click()`;
    await ev(toggleMask);
    await wait(`!${owner(mask.mask)}`);
    const uncovered = await capture("outline-mask-hidden", edge);
    assert.ok(uncovered.left[0] > uncovered.left[1] + 40 && uncovered.left[1] > uncovered.left[2] + 20,
      "rear selection outline is orange at the reference edge pixel");
    assert.deepEqual(outlined.left, uncovered.left, "the transparent hole admits the exact same selection outline pixel");
    assert.notDeepEqual(outlined.right, uncovered.right, "the opaque side occludes the selection outline");
    await ev(toggleMask);
    await wait(`${owner(mask.mask)}?.draws[0]?.submitted`);
    await ev(`document.querySelector('[data-object-id="${mask.rear}"] button.tree-action').click()`);
    await wait(`!${owner(mask.rear)}`);
    await click("mask hole with no object behind", await at(xy.hole), null);
  } else {
    await click("Field covered mask", await at(xy.covered), mask.mask);
    await click("Field clear before mask hole", [30, 90], null);
    await click("Field mask hole geometry hit", await at(xy.hole), mask.mask);
  }
  const ground = await layers("mask-with-terrain", [["mask", 1]], true);
  const groundPoints = { hole: [-.31,.65,1], covered: [.31,.65,1] };
  const combinedGround = await capture("mask-with-terrain", groundPoints);
  if (candidate) {
    await click("mask hole over terrain", await at(groundPoints.hole), ground.terrain);
    assert.ok(Math.abs(results.picks.at(-1).hit.elevation - 2000) < 1e-3);
    await click("masked face contributes over terrain", await at(groundPoints.covered), ground.mask);
    await ev(`document.querySelector('[data-object-id="${ground.mask}"] button.tree-action').click()`);
    await wait(`!${owner(ground.mask)}`);
    await click("clear before terrain-only crop", [30,90], null);
    const terrainOnly = await capture("terrain-isolated", groundPoints);
    assert.deepEqual(combinedGround.hole, terrainOnly.hole);
    assert.notDeepEqual(combinedGround.covered, terrainOnly.covered);
  }
  const overlaps = {};
  const blendOwners = {};
  for (const [near, far] of [["red", "blue"], ["blue", "red"]]) {
    const ids = await layers(`${near}-in-front`, [["red", Number(near === "red")], ["blue", Number(near === "blue")]]);
    const points = { middle: [0,0,1] };
    const mixed = await capture(`${near}-in-front`, points);
    overlaps[near] = mixed.middle;
    await click(`${near} contributes nearest`, await at(points.middle), ids[near]);
    blendOwners[near] = results.picks.at(-1).actual;
    const solos = {};
    for (const [label, z] of [[near,1],[far,0]]) {
      await layers(`${near}-in-front-${label}-isolated`, [[label,z]]);
      solos[label] = await capture(`${near}-in-front-${label}-isolated`, points);
      assert.notDeepEqual(mixed, solos[label], `${far} and ${near} each contribute in ${role}`);
    }
  }
  assert.notEqual(blendOwners.red, blendOwners.blue, "Reversing depth must switch the picked UUID");
  assert.ok(overlaps.red[0] > overlaps.blue[0] && overlaps.blue[2] > overlaps.red[2], `${role} respects both translucent draw orders`);

  async function single(file, eye = [0,0,5]) {
    const project = structuredClone(seed);
    const id = addImport(project, `${file}.glb`, 1, [0,0,0], file);
    await openFixture(file, project);
    await pose(eye, [0,0,0]);
    await wait(candidate ? `${owner(id)}?.draws[0]?.submitted`
      : `!!${runtime}.objects.get(${J(id)})?.getObjectByName("Face")`);
    return id;
  }
  const awaitSky = () => candidate && wait(`${D}.terrainViewport.diagnosticAppearance?.skyIntensity === 1`);
  const center = [0,0,0];
  const intraPrimitive = {};
  for (const order of ["near-first", "far-first"]) {
    const id = await single(`blend-${order}`);
    await awaitSky();
    const front = (await capture(`blend-${order}`, { center })).center;
    await click(`blend-${order} front`, await at(center), id);
    if (candidate) assert.ok(Math.abs(results.picks.at(-1).hit.worldPosition[2] - .25) < 1e-5);
    await click(`blend-${order} clear before orbit`, [30,90], null);
    await pose([0,0,-5], center);
    const back = (await capture(`blend-${order}-back`, { center })).center;
    await click(`blend-${order} back`, await at(center), id);
    if (candidate) assert.ok(Math.abs(results.picks.at(-1).hit.worldPosition[2]) < 1e-5);
    intraPrimitive[order] = { front, back };
  }
  assert.deepEqual(intraPrimitive["near-first"], intraPrimitive["far-first"], `${role} ignores authored triangle order for the overlapping faces`);
  const { front: frontBlend, back: backBlend } = intraPrimitive["near-first"];
  assert.ok(frontBlend[0] > frontBlend[2] && backBlend[2] > backBlend[0],
    `${role} composites the nearer face over the farther face from either side`);

  const normal = {};
  for (const handedness of ["positive", "negative"]) {
    const label = `tangent-${handedness}`;
    await single(label);
    await awaitSky();
    normal[handedness] = (await capture(label, { center })).center;
  }
  assert.ok(Math.max(...normal.positive.slice(0,3).map((channel, i) => Math.abs(channel - normal.negative[i]))) >= 3,
    `${role} shades opposite tangent handedness differently`);

  const specular = {};
  for (const [weight, factor] of [["full",1], ["zero",0]]) {
    const label = `specular-${weight}`;
    const id = await single(label);
    await awaitSky();
    specular[weight] = (await capture(label, { center })).center;
    if (candidate) assert.equal((await ev(owner(id))).draws[0].submittedMaterial.specularFactor, factor);
  }
  assert.deepEqual(specular.zero, [0,0,0,255], `${role} removes the reflection of the black dielectric at zero specular weight`);
  assert.ok(Math.max(...specular.full.slice(0,3)) >= 16, `${role} reflects light from the full-specular dielectric`);
  results.materialComparison = { intraPrimitive, normal, specular };

  const sameSideBlend = {};
  const samples = { center, left: [-.14, -.1, 0], right: [.14, -.1, 0] };
  for (const order of ["near-first", "far-first"]) {
    const label = `parallel-${order}`;
    const id = await single(label);
    await awaitSky();
    sameSideBlend[order] = await capture(label, samples);
    await click(label, await at(center), id);
    if (candidate) assert.ok(Math.abs(results.picks.at(-1).hit.worldPosition[2] - .25) < 1e-5);
  }
  for (const point of ["left", "right"]) {
    const nearFirst = sameSideBlend["near-first"][point];
    const farFirst = sameSideBlend["far-first"][point];
    assert.ok(nearFirst[2] > nearFirst[0] && farFirst[0] > farFirst[2],
      `${role} preserves the authored order of overlapping front faces at ${point}`);
  }

  const specularInputs = {};
  for (const label of ["specmap-0", "specmap-255", "spec-color-red", "spec-color-white", "spec-color-texture", "specular-texture-uvs"]) {
    await single(label);
    await awaitSky();
    specularInputs[label] = await capture(label, samples);
  }
  for (const sample of Object.values(specularInputs["specmap-0"])) assert.deepEqual(sample, [0, 0, 0, 255]);
  assert.deepEqual(specularInputs["specmap-255"].center, specular.full, `${role} keeps full reflection at full texture alpha`);
  assert.deepEqual(specularInputs["spec-color-white"].center, specular.full);
  const [red, green, blue] = specularInputs["spec-color-red"].center;
  assert.ok(red >= 16 && green <= 2 && blue <= 2, `${role} tints the dielectric highlight red`);
  const [mapRed, mapGreen, mapBlue] = specularInputs["spec-color-texture"].center;
  assert.ok(mapGreen >= 16 && mapRed <= 2 && mapBlue <= 2, `${role} reads the colour texture RGB`);
  assert.deepEqual(specularInputs["specular-texture-uvs"], specularInputs["spec-color-texture"],
    `${role} samples strength alpha and colour RGB at their independent transformed UVs`);
  Object.assign(results.materialComparison, { sameSideBlend, specularInputs });

  const iorSamples = {};
  for (const ior of [1, 1.5, 2.5]) {
    const label = `ior-${ior}`;
    const id = await single(label);
    await awaitSky();
    iorSamples[ior] = (await capture(label, { center })).center;
    if (candidate) assert.equal((await ev(owner(id))).draws[0].submittedMaterial.ior, ior);
  }
  assert.ok(iorSamples[1].slice(0, 3).every(value => value <= 2), `${role} suppresses the normal-incidence reflection at IOR 1`);
  assert.deepEqual(iorSamples[1.5], specular.full, `${role} keeps the default reflection at IOR 1.5`);
  assert.ok(iorSamples[2.5].slice(0, 3).every((value, channel) => value > iorSamples[1.5][channel] + 40),
    `${role} increases the dielectric reflection at IOR 2.5`);
  results.materialComparison.ior = iorSamples;

  const edgeSamples = {};
  const edgePixels = { left: [413,393], boundary: [417,393], right: [421,393], pane: [547,392] };
  for (const [label, files] of Object.entries({
    "rear-only": ["blue"],
    "edge-overlap": ["blue", "broad"],
    "edge-with-discarded-face": ["holed", "broad"],
    "edge-with-opaque-pane": ["blue", "narrow", "pane0"],
    "edge-with-transmissive-pane": ["blue", "narrow", "pane1"],
  })) {
    const project = structuredClone(seed);
    const ids = files.map((file, index) => addImport(project, `control-${file}.glb`, index + 1, center, file));
    await openFixture(label, project);
    await pose([0,0,5], center);
    for (const id of ids) {
      await wait(candidate ? `${owner(id)}?.draws.every(draw => draw.submitted)`
        : `!!${runtime}.objects.get(${J(id)})?.getObjectByName("Face")`);
    }
    await awaitSky();
    edgeSamples[label] = await capture(label, edgePixels);
    if (candidate && ids[1]) {
      await click(label, edgePixels.boundary, ids[1]);
      assert.ok(Math.abs(results.picks.at(-1).hit.worldPosition[2]) < 1e-4, `${label} hit the red face at Z=0`);
    }
  }
  const crop = label => readFile(join(out, results.captures[label].file));
  assert.deepEqual(await crop("edge-with-discarded-face"), await crop("edge-overlap"),
    `${role} keeps the whole crop unchanged when a masked face contributes zero samples`);
  const opaqueEdge = edgeSamples["edge-with-opaque-pane"];
  const transmittedEdge = edgeSamples["edge-with-transmissive-pane"];
  assert.notDeepEqual(opaqueEdge.boundary, edgeSamples["rear-only"].boundary, `${role} renders the thin strip`);
  assert.deepEqual(transmittedEdge.boundary, opaqueEdge.boundary, `${role} preserves the strip when the remote pane transmits`);
  assert.notDeepEqual(transmittedEdge.pane, opaqueEdge.pane, `${role} renders the remote pane as transmissive`);
  results.materialComparison.edges = edgeSamples;

  async function captureSelectedPair(label, foremost, behind, samples) {
    const project = structuredClone(seed);
    const [frontId, backId] = [foremost, behind].map((file, offset) =>
      addImport(project, file, offset + 1, [0, 0, 0], file));
    for (const id of [frontId, backId]) project.scene.objects.find(o => o.id === id).kind.source.node = "Face";
    await openFixture(label, project);
    await pose([0, 0, 5], center);
    for (const id of [frontId, backId]) {
      await wait(candidate ? `${owner(id)}?.draws[0]?.submitted`
        : `!!${runtime}.objects.get(${J(id)})?.getObjectByName("Face")`);
    }
    await awaitSky();
    const colors = await capture(label, samples);
    await click(label, await at(samples.left), frontId);
    if (candidate) assert.ok(Math.abs(results.picks.at(-1).hit.worldPosition[2] - .25) < 1e-5);
    return { colors, frontId };
  }

  const sharedPosition = {};
  const pairSamples = { left: [-.14, -.1, 0], right: [.14, -.1, 0] };
  for (const variant of ["compact", "shared"]) {
    const { colors } = await captureSelectedPair(`${variant}-red-blue`, `${variant}.glb`, "back.glb", pairSamples);
    sharedPosition[variant] = colors;
  }
  for (const point of Object.keys(pairSamples)) {
    const compact = sharedPosition.compact[point], shared = sharedPosition.shared[point];
    assert.ok(compact[0] > compact[2] && shared[2] > shared[0], `${role} sorts using the named node's source accessor at ${point}`);
  }

  const transmission = {};
  for (const variant of ["0", "1", "map-off", "map-on", "metallic-map"]) {
    const { colors, frontId } = await captureSelectedPair(`transmission-${variant}`, `glass-${variant}.glb`, "blue-card.glb", pairSamples);
    transmission[variant] = colors;
    if (candidate) assert.equal((await ev(owner(frontId))).draws[0].submittedMaterial.transmissionFactor, variant === "0" ? 0 : 1);
  }
  for (const point of Object.keys(pairSamples)) {
    const opaque = transmission["0"][point], glass = transmission["1"][point];
    assert.ok(opaque.slice(0, 3).every(value => value >= 190), `${role} renders the pane opaque at zero transmission`);
    assert.ok(glass[2] > glass[0] + 100 && glass[2] > glass[1] + 100, `${role} transmits the blue card through the pane`);
    assert.deepEqual(transmission["map-off"][point], opaque, `${role} uses the map's zero red channel`);
    assert.deepEqual(transmission["map-on"][point], glass, `${role} uses the map's full red channel with zero alpha`);
    assert.deepEqual(transmission["metallic-map"][point], glass, `${role} treats texels with zero metallic as transmissive`);
  }
  Object.assign(results.materialComparison, { sharedPosition, transmission });

  const stripeSamples = { left: pairSamples.left };
  for (let x = 353; x <= 440; x++) stripeSamples[`x${x}`] = [x, 393];
  const stripeContrast = {};
  const stripeMedians = {};
  for (const [label, pane] of [["smooth", "glass-1.glb"], ["mid", "glass-mid.glb"], ["rough", "glass-rough.glb"]]) {
    const { colors } = await captureSelectedPair(`roughness-${label}`, pane, "stripes.glb", stripeSamples);
    const row = Object.entries(colors).filter(([point]) => point.startsWith("x")).map(([, rgb]) => rgb);
    const chroma = row.map(([red, , blue]) => red - blue);
    stripeContrast[label] = Math.max(...chroma) - Math.min(...chroma);
    stripeMedians[label] = [0,1,2].map(channel => {
      const sorted = row.map(color => color[channel]).sort((a,b) => a-b);
      return (sorted[43] + sorted[44]) / 2;
    });
  }
  results.materialComparison.roughness = { stripeContrast, medianRgb: stripeMedians,
    remainingContrast: stripeContrast.rough / stripeContrast.smooth };
  assert.ok(stripeContrast.smooth >= 250, `${role} shows the clear pane's red and blue stripes`);
  assert.ok(stripeContrast.mid > stripeContrast.rough && stripeContrast.mid < stripeContrast.smooth,
    `${role} progressively blurs the stripes with roughness: ${J(stripeContrast)}`);
  assert.ok(stripeContrast.rough <= 2, `${role} removes the stripe pattern at full roughness: ${J(stripeContrast)}`);

  const instances = {};
  const instanceSamples = { left: [-.68,0,0], right: [.68,0,0] };
  for (const width of [3,4]) {
    const label = `instance-${width}`;
    const id = await single(label);
    await awaitSky();
    const samples = instances[width] = {};
    samples.material = await capture(`${label}-material`, instanceSamples);
    for (const [side, point] of Object.entries(instanceSamples)) await click(`${label}-material-${side}`, await at(point), id);
    await button("Solid mode");
    await ev(raf);
    samples.solid = await capture(`${label}-solid`, instanceSamples);
    for (const [side, point] of Object.entries(instanceSamples)) await click(`${label}-solid-${side}`, await at(point), id);
    await button("Material preview");
    await ev(raf);
    samples.restored = await capture(`${label}-restored`, instanceSamples);
    assert.deepEqual(samples.restored, samples.material, `${role} restores both instance tints`);
    for (const mode of ["material", "solid"]) {
      const { left, right } = samples[mode];
      assert.ok(left[0] > Math.max(left[1], left[2]) + 40 && right[1] > Math.max(right[0], right[2]) + 40,
        `${role} keeps red and green instances in ${mode}`);
    }
  }
  assert.deepEqual(instances[3], instances[4], `${role} treats opaque RGB and RGBA instance attributes alike`);
  results.materialComparison.instances = instances;

  if (candidate) {
    for (const [fixture, count, slots] of [["stress-occurrences",257,2],["stress-materials",255,256]]) {
      const id = await single(fixture, [0,0,42]);
      await wait(`${S}.surfaceCount === ${count}`);
      const points = { first: stressPosition(0), middle: stressPosition(110), last: stressPosition(count - 1), empty: [30,90] };
      const samples = await capture(fixture, points);
      assert.equal((await ev(S)).materialSlots, slots);
      for (const name of ["first", "middle", "last"]) {
        assert.notDeepEqual(samples[name], samples.empty, `${fixture} draws its ${name} occurrence`);
        await click(`${fixture} ${name} occurrence`, await at(points[name]), id);
        await click(`${fixture} clear ${name} selection`, points.empty, null);
      }
    }

    const duplicates = structuredClone(seed);
    duplicates.viewport.mode = "solid";
    const duplicateIds = Array.from({ length: 256 }, (_, index) =>
      addImport(duplicates, "rear.glb", index + 1, stressPosition(index), `Copy ${index}`, 1));
    await openFixture("stress-duplicates-solid", duplicates);
    await pose([0,0,42], [0,0,0]);
    await wait(`${S}.surfaceCount === 256 && ${S}.materialSlots === 2`);
    const copySamples = await capture("stress-duplicates-solid", { first: stressPosition(0), last: stressPosition(255), empty: [30,90] });
    assert.notDeepEqual(copySamples.first, copySamples.empty);
    assert.notDeepEqual(copySamples.last, copySamples.empty);
    await click("first Solid copy", await at(stressPosition(0)), duplicateIds[0]);
    await click("last Solid copy", await at(stressPosition(255)), duplicateIds[255]);

    const cutoffId = await single("high-cutoff");
    const cutoff = await capture("high-cutoff", { middle: [0,0,0], empty: [30,90] });
    assert.equal((await ev(owner(cutoffId))).draws[0].submittedMaterial.alphaCutoff, 1.5);
    assert.deepEqual(cutoff.middle, cutoff.empty);
    await click("cutoff above one is transparent", await at([0,0,0]), null);

    for (const type of ["line", "point"]) {
      const id = await single(`uv-${type}`);
      for (const [w,h] of [[265,245],[795,735]]) {
        await viewportSize(w,h);
        const [x,y] = await at([0,0,0]);
        const samples = await capture(`uv-${type}-${w}`, { center: [x,y], above: [x,y-1], below: [x,y+1], empty: [30,90] });
        assert.notDeepEqual(samples.center, samples.empty);
        assert.deepEqual(samples.above, samples.empty, `${type} is one physical pixel after resizing`);
        assert.deepEqual(samples.below, samples.empty, `${type} is one physical pixel after resizing`);
        await click(`textured ${type} at ${w} pixels`, [x,y], id);
        await click(`empty pixel beside the ${type} at ${w} pixels`, [x,y+1], null);
      }
      await single(`uv-${type}-hole`);
      await viewportSize(795,735);
      const hole = await capture(`uv-${type}-hole`, { center: [0,0,0], empty: [30,90] });
      assert.deepEqual(hole.center, hole.empty);
      await click(`mask hole on ${type}`, await at([0,0,0]), null);
    }

    const ao = {};
    for (const variant of ["authored", "baked", "none"]) {
      const label = `uv-ao-${variant}`;
      const id = await single(label);
      ao[variant] = (await capture(label, { middle: [0,0,0] })).middle;
      if (variant === "authored") {
        const draw = (await ev(owner(id))).draws[0];
        assert.deepEqual(draw.firstUvs.slice(0,2), [.875,.5]);
        assert.deepEqual(draw.firstTextureUvs.uvOcclusion.slice(0,2), [1.5,.5]);
        assert.equal(draw.submittedMaterial.samplers.baseColor.magFilter, "nearest");
        assert.equal(draw.submittedMaterial.samplers.occlusion.magFilter, "linear");
        assert.equal(draw.submittedMaterial.samplers.occlusion.wrapU, "repeat");
      }
    }
    assert.deepEqual(ao.authored, ao.baked, "authored UV1 and wrapping match the equivalent baked texture sample");
    assert.ok(ao.none[0] > ao.authored[0] + 5, "the authored AO texture darkens the rendered face");

    const coated = await single("clearcoat");
    const coat = (await ev(owner(coated))).draws[0].submittedMaterial;
    assert.equal(coat.clearcoat, 1);
    assert.equal(coat.clearcoatRoughness, .3);
    const withCoat = await capture("clearcoat", { middle: [0,0,0] });
    await single("clearcoat-control");
    assert.notDeepEqual(await capture("clearcoat-control", { middle: [0,0,0] }), withCoat);
  }
  async function openFaces(label, faces) {
    const project = structuredClone(seed);
    const ids = faces.map(({file,serial})=>addImport(project,file,serial,[0,0,0],file));
    for (const id of ids) project.scene.objects.find(object=>object.id===id).kind.source.node = "Face";
    await openFixture(label,project);
    for (const id of ids) await wait(candidate ? `${owner(id)}?.draws[0]?.submitted`
      : `!!${runtime}.objects.get(${J(id)})?.getObjectByName("Face")`);
    return ids;
  }
  await viewportSize(794,727);
  results.materialComparison.physical = await physicalControls({candidate,openFaces,single,pose,awaitSky,capture,click,crop});
  results.backend = candidate ? await ev("document.querySelector('[data-viewport-backend]').textContent")
    : await ev(`${runtime}.renderer.getContext().constructor.name`);
}

try {
  const failures = [];
  for (const role of roles) {
    try {
      await desktop({ root, field, out, report, role, values, metrics: { width: 1440, height: 833 },
        observeCandidate: role === "candidate" ? observe : undefined,
        candidatePlugins: role === "candidate" ? [serveBaseline] : undefined,
        beforeStudio: role === "candidate" ? async cdp => {
          const before = await readMaskProbe(cdp, "Published mask control", `(async()=>{
            const iframe = document.createElement('iframe');
            iframe.hidden = true;
            document.body.appendChild(iframe);
            try {
              const probe = iframe.contentWindow.eval(${J(`(${materialMaskProbe})`)});
              return await probe(new URL(${J(baselinePrefix + "index.js")}, location.href).href);
            } finally { iframe.remove(); }
          })()`);
          report.materialProbe = { before };
          const after = await readMaskProbe(cdp, "Patched mask control", `(${materialMaskProbe})('/forge3d-web/index.js')`);
          report.materialProbe.after = after;
          assert.equal(before.retainedCutoff, null);
          assert.ok(before.left[3] > 0 && before.right[3] > before.left[3]);
          assert.equal(after.retainedCutoff, .7);
          assert.equal(after.left[3], 0);
          assert.equal(after.right[3], 255);
        } : undefined,
      }, cdp => session(cdp, role));
    } catch (error) {
      (report.results[role] ??= {}).error = error.stack;
      failures.push(new Error(`${role} desktop replay failed`, { cause: error }));
    }
    await writeFile(join(out, "results.json"), J(report, null, 2) + "\n");
  }
  if (failures.length) throw new AggregateError(failures, "VP-13 desktop replay failed");
  if (roles.includes("candidate")) {
    assert.equal(report.contexts.filter(c => c.requested.includes("webgl") && c.result).length, 0);
    assert.ok(report.contexts.some(c => c.requested === "webgpu" && c.result));
  }
  if (roles.length === 2) {
    const studioPhysical = report.results.candidate.materialComparison.physical;
    const fieldPhysical = report.results.field.materialComparison.physical;
    for (const [kind, reference] of Object.entries(fieldPhysical.effects)) {
      const angle = kind === "anisotropy" ? "oblique" : "front";
      const delta = effect => effect.on[angle].slice(0,3).map((v,i)=>v-effect.off[angle][i]);
      const fieldDelta = delta(reference), studioDelta = delta(studioPhysical.effects[kind]);
      const channel = fieldDelta.map(Math.abs).indexOf(Math.max(...fieldDelta.map(Math.abs)));
      assert.ok(fieldDelta[channel]*studioDelta[channel]>0,`${kind} must change the reference's strongest channel in the same direction: ${studioDelta} vs ${fieldDelta}`);
    }
    for (const [kind,reference] of Object.entries(fieldPhysical.relief)) {
      const studio = studioPhysical.relief[kind];
      assert.equal(studio.length,reference.length);
      const dot = studio.reduce((sum,v,i)=>sum+v*reference[i],0);
      const similarity = dot / (Math.hypot(...studio)*Math.hypot(...reference));
      assert.ok(similarity > .5,kind+" must reproduce the signed pattern of the reference's material response: "+similarity);
    }
    const candidate = report.results.candidate.materialComparison.roughness.medianRgb.rough;
    const field = report.results.field.materialComparison.roughness.medianRgb.rough;
    const difference = candidate.map((channel, i) => Math.abs(channel - field[i]));
    report.frostedColourComparison = { candidate, field, difference };
    assert.ok(difference.every(channel => channel <= 16), `fully frosted glass differs from Field: ${J(report.frostedColourComparison)}`);
    report.solidColorComparison = {};
    for (const view of ["solid-front", "solid-back"]) {
      const studio = report.results.candidate.captures[view].samples;
      const reference = report.results.field.captures[view].samples;
      const deltas = Object.fromEntries(Object.keys(studio).map(key => [key,
        Math.max(...studio[key].slice(0,3).map((value, i) => Math.abs(value - reference[key][i])))]));
      report.solidColorComparison[view] = { studio, reference, deltas };
      assert.ok(Object.values(deltas).every(delta => delta <= 18), `${view} clay differs from Field: ${J(deltas)}`);
    }
  }
  report.roles = roles;
  report.passed = true;
  console.log("VP-13 passed", out);
} catch (error) { report.error = error.stack; throw error; }
finally { await writeFile(join(out, "results.json"), J(report, null, 2) + "\n"); }
