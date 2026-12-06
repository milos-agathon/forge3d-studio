import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { decodePng, encodePng } from "@forge3d/web";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { CUBE_ID, FIELD_REVISION, TERRAIN_ID } from "./vp01/fixture.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { instrument } from "./vp07-page.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { out: { type: "string" }, field: { type: "string" },
  shell: { type: "string" }, "field-shell": { type: "string" } } });
const field = fieldCheckout(root, values.field);
const scratch = join(root, ".preview");
const evidence = join(root, "output", "playwright");
await Promise.all([mkdir(scratch, { recursive: true }), mkdir(evidence, { recursive: true })]);
const profiles = await mkdtemp(join(scratch, "vp20-webviews-"));
const out = values.out ? resolve(values.out) : await mkdtemp(join(evidence, "vp20-"));
await mkdir(out, { recursive: true });
process.env.PYTHONDONTWRITEBYTECODE = "1";
process.env.FORGE3D_STUDIO_PYTHON ??= execFileSync("python", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
console.log("VP-20 evidence", out);

const j = JSON.stringify;
const [width, height] = [794, 727];
const overviewWidth = 1024;
const eye = [9.5, 7, 11], aim = [0, 0.8, 0];
const zoom = factor => eye.map((v, i) => aim[i] + (v - aim[i]) * factor);
const imag = [["Imagery", "normal"]];
const ramp = [["Elevation ramp", "normal"]];
const shadedRamp = [...ramp, ["Hillshade", "multiply"]];
const report = { base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  field: FIELD_REVISION, viewport: { width, height, dpr: 1, resolution: 96, eye, aim },
  p2MeanAbsoluteChannelError: { imagery: 8.38, full: 13.55, quarter: 8.87 }, frames: {}, errors: {} };
const captures = new Map();
const project = JSON.parse(await readFile(join(root, "samples", "bryce-terrain.studio3d"), "utf8"));
const terrain = project.scene.objects.find(o => o.id === TERRAIN_ID);
const imageryAsset = project.assets.find(a => a.id === terrain.kind.overlay.asset);
const cubeSample = JSON.parse(await readFile(join(root, "samples", "cube-animation.studio3d"), "utf8"));
const cube = cubeSample.scene.objects.find(o => o.id === CUBE_ID);
Object.assign(cube, { name: "VP-20 cube", visible: false });
cube.transform.translation = { x: 0, y: 1.65, z: 0 };
cube.kind.material.baseColor = [1, 0, 1];
cube.kind.material.metallic = 0;
const sun = project.scene.objects.find(o => o.kind.type === "light");
sun.transform.translation = { x: 0, y: 30, z: 0 };
project.scene.objects = [terrain, sun, cube];
project.scene.activeCamera = null;
project.id = randomUUID();
project.name = "VP-20 Bryce";
project.assets = project.assets.filter(a => a.id === terrain.kind.asset || a.id === imageryAsset.id);
for (const asset of project.assets) asset.path = resolve(root, "samples", asset.path);
project.selection = [];
project.viewport = { mode: "material", gridVisible: false, hillshade: true };
Object.assign(project.render, { environment: null, sky: true, iblIntensity: 1,
  shadows: false, sunVisibility: false, width: 640, height: 360 });
project.cartography = [
  { id: randomUUID(), type: "imagery", name: "Bryce imagery", asset: imageryAsset.id, visible: true,
    opacity: 0.82, preserveColors: true, despeckle: false },
  { id: randomUUID(), type: "elevationRamp", name: "Viridis", visible: true, colormap: "viridis", strength: 1, legend: false },
];
const fixture = join(out, "bryce.studio3d");
await writeFile(fixture, j(project, null, 2));
report.fixture = { path: fixture, id: project.id, render: project.render,
  assets: await Promise.all(project.assets.map(async a => ({ ...a, sha256: sha256(await readFile(a.path)) }))) };

function installPage() {
  const probe = window.vp20 = { native: {}, rasters: [] };
  const fetch = window.fetch;
  window.fetch = async function (resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    const command = url.hostname === "ipc.localhost" && url.pathname.slice(1);
    const raster = command === "raster_preview" ? JSON.parse(init.body) : undefined;
    if (raster) {
      probe.rasters.push(raster);
      if (raster.path === probe.rasterMock?.path) {
        return new Response(JSON.stringify(probe.rasterMock), {
          headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
        });
      }
    }
    const response = await fetch.apply(this, arguments);
    const hold = probe.holdRaster;
    if (raster && raster.path === hold?.path) {
      hold.ready = true;
      await hold.promise;
      hold.delivered = true;
    }
    if (command === "render_frame" || command === "render_still") {
      const body = await response.clone().json();
      probe.native[command] = { ok: response.headers.get("Tauri-Response") === "ok",
        width: body?.width, height: body?.height, detail: typeof body === "string" ? body : undefined };
    }
    return response;
  };
}

async function observeGpu() {
  const { Forge3DRuntime, decodePng } = await import("/forge3d-web/index.js");
  vp20.decodePng = decodePng;
  const uploads = new WeakMap();
  for (const [method, getOverlays] of [
    ["setTerrain", input => input.overlays], ["setTerrainOverlays", input => input],
  ]) {
    const original = Forge3DRuntime.prototype[method];
    Forge3DRuntime.prototype[method] = function (input) {
      const result = original.call(this, input);
      uploads.set(this, getOverlays(input));
      return result;
    };
  }
  const render = Forge3DRuntime.prototype.render;
  Forge3DRuntime.prototype.render = function (...args) {
    const submitted = render.apply(this, args);
    if (submitted && window.forge3dViewportDiagnostics?.().terrainViewport.owns(this)) {
      vp20.runtime = this;
      vp20.submitted = uploads.get(this);
    }
    return submitted;
  };
  const postMessage = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (request, ...options) {
    const hold = vp20.holdMip;
    if (hold && request?.kind === "drape-mip" && Math.floor(request.image.width / 2 ** request.level) === hold.width) {
      hold.started = true;
      void hold.promise.then(() => postMessage.call(this, request, ...options));
      return;
    }
    return postMessage.call(this, request, ...options);
  };
}

async function editViewport(edits) {
  const viewport = document.querySelector(".viewport");
  let fiber = viewport[Object.keys(viewport).find(key => key.startsWith("__reactFiber"))];
  for (; fiber; fiber = fiber.return) {
    const session = fiber.memoizedProps?.value;
    if (!session?.actions?.apply || !session.state?.project) continue;
    const { project } = await __TAURI_INTERNALS__.invoke("project_state");
    const { mode, hillshade, imagery, strength, cube, asset } = edits;
    let command;
    if (mode !== undefined || hillshade !== undefined) {
      command = { type: "setViewport", viewport: { ...project.viewport,
        mode: mode ?? project.viewport.mode, hillshade: hillshade ?? project.viewport.hillshade } };
    } else if (cube) {
      command = { type: "setVisibility", id: cube.id, visible: cube.visible };
    } else if (asset) {
      command = { type: "setAssetPath", id: asset.id, path: asset.path, byteSize: asset.byteSize };
    } else {
      const layer = project.cartography.find(l => l.type === (imagery === undefined ? "elevationRamp" : "imagery"));
      command = { type: "updateCartographyLayer", id: layer.id, layer: { ...layer,
        strength: strength ?? layer.strength, visible: imagery ?? layer.visible } };
    }
    if (!(await session.actions.apply(command))) throw Error("Viewport edit was rejected");
    return;
  }
  throw Error("Studio session unavailable");
}

function toBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

function readEditor(runtime, terrainId) {
  const mesh = runtime.objects.get(terrainId).children.find(o => o.userData.elevation);
  const { scene, camera, renderer } = runtime;
  const gl = renderer.getContext();
  const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
  const bottomUp = new Uint8Array(width * height * 4);
  const background = scene.background, alpha = renderer.getClearAlpha();
  try {
    scene.background = null;
    renderer.setClearAlpha(0);
    renderer.render(scene, camera);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bottomUp);
  } finally {
    scene.background = background;
    renderer.setClearAlpha(alpha);
    runtime.needsRender = true;
  }
  const pixels = new Uint8Array(bottomUp.length);
  for (let y = 0; y < height; y++) {
    const start = (height - 1 - y) * width * 4;
    pixels.set(bottomUp.subarray(start, start + width * 4), y * width * 4);
  }
  return { pixels, width, height, resolution: Math.sqrt(mesh.geometry.attributes.position.count),
    eye: camera.position.toArray(), aim: runtime.orbit.target.toArray(), drape: !!mesh.userData.drape,
    ramp: mesh.material.vertexColors, shade: mesh.material.map === mesh.userData.hillshade,
    lighting: { sky: scene.environmentIntensity, sun: runtime.sun.intensity, castShadow: runtime.sun.castShadow } };
}

async function replay(cdp, role) {
  const gpu = role === "candidate";
  const diag = "forge3dViewportDiagnostics()";
  const host = diag + ".terrainViewport";
  const submission = host + ".diagnosticSubmission";
  const runtime = role === "field" ? "window.__vp01FieldDiagnostics?.().runtime" : "window.forge3dViewportDiagnostics?.().runtime";
  const mesh = `${runtime}?.objects.get(${j(TERRAIN_ID)})?.children.find(o => o.userData.elevation)`;
  const backend = 'document.querySelector("[data-viewport-backend]")?.textContent';
  const ev = expr => cdp.evaluate(expr);
  const wait = async expr => {
    try { await until(cdp, expr); }
    catch (error) {
      if (gpu) report.lastCandidate = await ev(`(() => {
        const d = window.forge3dViewportDiagnostics?.(), h = d?.terrainViewport;
        return { mode: d?.frame.settings.mode, hillshade: d?.frame.settings.hillshade,
          sequence: h?.diagnosticSubmission?.sequence, overlays: h?.diagnosticRuntime?.getTerrainOverlayReport(),
          sameRuntime: vp20.firstRuntime === vp20.runtime };
      })()`).catch(() => undefined);
      throw error;
    }
  };
  const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
  const edit = changes => ev(`(${editViewport})(${j(changes)})`);
  const layers = `(${host}.diagnosticRuntime?.getTerrainOverlayReport()?.layers ?? []).map(l => [l.name,l.blendMode])`;
  const series = `(${submission}?.sequence ?? 0)`;
  const ready = gpu ? `!!window.forge3dViewportDiagnostics && ${submission}?.projectId === ${j(project.id)} && ${submission}.terrain?.resolution === 96 &&
    ${submission}.width === ${width} && ${submission}.height === ${height} && vp20.runtime &&
    !document.querySelector(".viewport-canvas--terrain").hidden` :
    `!!(${mesh}) && ${runtime}.renderer.domElement.width === ${width} && ${runtime}.renderer.domElement.height === ${height}`;
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails }) => {
    (report.errors[role] ??= []).push(exceptionDetails.exception?.description ?? exceptionDetails.text);
  });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    (${instrument})(); (${installPage})();
    ${gpu ? `(${observeContexts})(true, "document"); window.vp20Start = () => (${observeGpu})();` : ""}` });
  assert.equal(await ev(`localStorage.setItem("studio.viewport.mapGrid", "0");
    localStorage.setItem("studio.viewport.renderer", ${j(role === "editor" ? "three" : "auto")});
    __TAURI_INTERNALS__.invoke("open_project", {path:${j(fixture)}}).then(s => s.project.id, e => { throw Error(String(e)) })`), project.id);
  await ev("window.vp20Leaving = true");
  await cdp.send("Page.reload", { ignoreCache: true });
  await wait(`!window.vp20Leaving && !!document.querySelector(".viewport")`);
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    void Object.assign(document.querySelector(".viewport").style,
      { boxSizing: "content-box", flex: "none", width: "${width}px", height: "${height}px" });`);
  await wait(ready);
  if (gpu) {
    assert.ok(await ev(`!${diag}.runtime && __vp01Contexts.some(c => c.requested === "webgl2") &&
      __vp01Contexts.filter(c => c.requested.includes("webgl")).every(c => c.result === null)`));
    await ev("vp20.firstRuntime = vp20.runtime");
  }
  const pose = async (position) => {
    const before = gpu ? await ev(series) : 0;
    await ev(role === "field" ? `{const r = ${runtime}; r.camera.position.fromArray(${j(position)});
      r.orbit.target.fromArray(${j(aim)}); r.orbit.update(); r.needsRender = true;}`
      : `${diag}.setOrbitPose(${j(position)},${j(aim)})`);
    if (gpu) await wait(`${series} > ${before}`);
    await ev(raf);
  };
  const grab = async (tag, expected, mip, editorReady = "true") => {
    if (gpu) await wait(`${ready} && JSON.stringify(${layers}) === ${j(j(expected))} && vp20.firstRuntime === vp20.runtime
      ${mip ? `&& ${host}.diagnosticAppearance?.drape?.width === ${mip} && ${host}.diagnosticAppearance.drape.settled` : ""}`);
    else await wait(`(${ready}) && (${editorReady})`);
    await ev(raf);
    const frame = await ev(gpu ? `(async () => {
      const h = ${host}, s = h.diagnosticSubmission, web = h.diagnosticRuntime;
      const pixels = await web.readRgba();
      const overlays = web.getTerrainOverlayReport();
      return { pixels: (${toBase64})(pixels), width: web.width, height: web.height, resolution: s.terrain.resolution,
        sequence: s.sequence, appearance: h.diagnosticAppearance, overlays, visibleIds: s.visibleIds,
        eye: s.camera.position.map((v,i) => v * s.placement.scale + s.placement.translation[i]),
        aim: s.camera.target.map((v,i) => v * s.placement.scale + s.placement.translation[i]),
        submitted: (vp20.submitted?.layers ?? []).map(l => ({ name: l.name, extent: l.extent,
          width: l.image.width, height: l.image.height, opaque: l.image.data.every((v,i) => i % 4 !== 3 || v === 255) })) };
    })()` : `(() => {const result = (${readEditor})(${runtime},${j(TERRAIN_ID)});
      return { ...result, pixels: (${toBase64})(result.pixels) };})()`);
    frame.dpr = await ev("devicePixelRatio");
    frame.backend = await ev(backend);
    assert.deepEqual([frame.width, frame.height, frame.dpr, frame.resolution], [width, height, 1, 96]);
    if (gpu) {
      assert.match(frame.backend, /forge3d-web · WebGPU available/);
      assert.deepEqual(frame.submitted.map(l => l.name), expected.map(([name]) => name));
      assert.ok(frame.submitted.every(l => l.opaque));
      assert.equal(frame.overlays?.enabled ?? false, expected.length > 0);
      if (mip) assert.deepEqual([frame.overlays.width, frame.overlays.height], [mip, mip]);
    } else {
      assert.equal(frame.lighting.castShadow, false);
      if (role === "editor") assert.match(frame.backend, /three\.js · View menu override/);
    }
    const png = `${role}-${tag}.png`;
    const pixels = Buffer.from(frame.pixels, "base64");
    assert.equal(pixels.length, width * height * 4);
    assert.ok(pixels.some((v, i) => i % 4 === 3 && v === 255), `${role} ${tag} has no terrain pixels`);
    await writeFile(join(out, png), Buffer.from(await (await encodePng(width, height, pixels)).arrayBuffer()));
    delete frame.pixels;
    report.frames[`${role}-${tag}`] = { png, sha256: sha256(pixels), ...frame };
    captures.set(`${role}-${tag}`, pixels);
    return frame;
  };

  await pose(eye);
  const draped = `(${mesh})?.material.map === (${mesh})?.userData.drape && !!(${mesh})?.userData.drape`;
  const shaded = `(${mesh})?.material.map === (${mesh})?.userData.hillshade`;
  await grab("imagery", imag, overviewWidth, draped);
  if (role === "editor") return;
  if (gpu) {
    await pose(zoom(0.16));
    await grab("close", imag, 2048);
    report.sourcePixels = await ev(`(async () => {
      const requested = vp20.rasters.filter(r => r.width === 2048);
      if (requested.length !== 1) throw Error("Expected one 2048 px bridge request before the close draw");
      const png = await __TAURI_INTERNALS__.invoke("raster_preview", requested[0]);
      const decoded = vp20.decodePng(Uint8Array.fromBase64(png.base64));
      const image = vp20.submitted.layers[0].image;
      let nonOpaque = 0;
      if (decoded.width !== image.width || decoded.height !== image.height) throw Error("Full imagery dimensions changed");
      for (let i = 0; i < decoded.data.length; i += 4) {
        if (decoded.data[i + 3] !== 255) nonOpaque++;
        if (decoded.data[i] !== image.data[i] || decoded.data[i + 1] !== image.data[i + 1] ||
            decoded.data[i + 2] !== image.data[i + 2] || image.data[i + 3] !== 255) throw Error("Full imagery bytes changed at " + i);
      }
      return { path: requested[0].path, width: image.width, height: image.height, nonOpaque };
    })()`);
    assert.equal(resolve(report.sourcePixels.path), imageryAsset.path);
    await pose(eye);
    await grab("restored", imag, overviewWidth);
    report.mips = ["imagery", "close", "restored"].map(tag => report.frames["candidate-" + tag].overlays.width);
    assert.deepEqual(report.mips, [overviewWidth, 2048, overviewWidth]);

    await ev(`vp20.normal = vp20.submitted;`);
    for (const axis of ["x", "y"]) {
      await ev(`(() => {
        const [layer] = vp20.normal.layers, {width, height, data} = layer.image;
        const flipped = new Uint8Array(data.length);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          const i = 4 * (y * width + x);
          const sourceX = ${j(axis)} === "x" ? width - 1 - x : x;
          const sourceY = ${j(axis)} === "y" ? height - 1 - y : y;
          const from = 4 * (sourceY * width + sourceX);
          flipped.set(data.subarray(from, from + 4), i);
        }
        vp20.runtime.setTerrainOverlays({ ...vp20.normal, layers: [{ ...layer, image: {width, height, data: flipped} }] });
      })()`);
      await pose(eye);
      await grab("flip-" + axis, imag, overviewWidth);
    }
    await ev("vp20.runtime.setTerrainOverlays(vp20.normal); delete vp20.normal");
    await pose(eye);

    await ev(`{const {promise,resolve} = Promise.withResolvers(); vp20.holdMip = { width: 512, promise, resolve };}`);
    try {
      await pose(zoom(1.65));
      await wait(`vp20.holdMip.started && ${host}.diagnosticAppearance?.drape?.settled === false`);
      report.pendingMip = await ev(`${host}.diagnosticRuntime.getTerrainOverlayReport()`);
      assert.equal(report.pendingMip.width, overviewWidth, "The previous mip must stay on the submitted terrain");
    } finally { await ev("vp20.holdMip.resolve(); delete vp20.holdMip"); }
    await grab("filtered", imag, 512);
    await pose(eye);

    await edit({ cube: { id: CUBE_ID, visible: true } });
    await wait(`${submission}.visibleIds.includes(${j(CUBE_ID)})`);
    await grab("cube", imag, overviewWidth);
    const before = captures.get("candidate-imagery"), after = captures.get("candidate-cube");
    report.cubePixels = 0;
    for (let i = 0; i < after.length; i += 4) {
      if (after[i] > after[i + 1] + 20 && after[i + 2] > after[i + 1] + 20 &&
          (after[i] !== before[i] || after[i + 1] !== before[i + 1] || after[i + 2] !== before[i + 2])) report.cubePixels++;
    }
    assert.ok(report.cubePixels > 0, "The cube must contribute pixels over the drape");
    await edit({ cube: { id: CUBE_ID, visible: false } });
    await wait(`!${submission}.visibleIds.includes(${j(CUBE_ID)})`);
  }
  await edit({ imagery: false });
  await grab("full", shadedRamp, undefined, `(${mesh})?.material.vertexColors && ${shaded}`);
  await edit({ strength: 0.25 });
  await grab("quarter", shadedRamp, undefined, `(${mesh})?.material.vertexColors && ${shaded}`);
  await edit({ hillshade: false });
  await grab("unshaded", ramp, undefined, `(${mesh})?.material.vertexColors && !(${mesh})?.material.map`);
  await edit({ mode: "solid" });
  await grab("solid", [], undefined, `!(${mesh})?.material.vertexColors && !(${mesh})?.material.map`);
  await edit({ mode: "material" });
  await grab("material", ramp, undefined, `(${mesh})?.material.vertexColors && !(${mesh})?.material.map`);
  await edit({ mode: "solid" });
  await grab("solid-restored", [], undefined, `!(${mesh})?.material.vertexColors && !(${mesh})?.material.map`);
  for (const [before, after] of [["full", "quarter"], ["quarter", "unshaded"], ["solid", "material"]]) {
    assert.notEqual(report.frames[`${role}-${before}`].sha256, report.frames[`${role}-${after}`].sha256);
  }
  assert.equal(report.frames[`${role}-solid`].sha256, report.frames[`${role}-solid-restored`].sha256);
  if (gpu) {
    // Hold Bryce's old reply while a new revision arrives with straight RGBA nodata pixels.
    const nodata = Uint8Array.of(11, 72, 191, 0, 213, 58, 31, 255, 141, 132, 9, 128, 34, 157, 83, 0);
    const png = Buffer.from(await (await encodePng(2, 2, nodata)).arrayBuffer());
    const replacement = { ...imageryAsset, path: join(out, "nodata-source.png"), byteSize: png.length };
    await writeFile(replacement.path, png);
    await ev(`{const {promise,resolve} = Promise.withResolvers();
      vp20.holdRaster = { path: ${j(report.sourcePixels.path)}, promise, resolve };
      vp20.rasterMock = ${j({ ...replacement, base64: png.toString("base64") })};
    }`);
    try {
      await edit({ mode: "material" });
      await edit({ imagery: true });
      await wait("vp20.holdRaster.ready");
      await edit({ asset: replacement });
      await grab("nodata", imag, 2);
      report.nodata = { original: Array.from(nodata), submitted: await ev("Array.from(vp20.submitted.layers[0].image.data)") };
      assert.deepEqual(report.nodata.submitted, report.nodata.original.map((v, i) => i % 4 === 3 ? 255 : v));
    } finally { await ev("vp20.holdRaster.resolve()"); }
    await wait("vp20.holdRaster.delivered");
    await grab("nodata-after-stale", imag, 2);
    assert.equal(report.frames["candidate-nodata"].sha256, report.frames["candidate-nodata-after-stale"].sha256);
    await edit({ imagery: false });
    await edit({ asset: imageryAsset });

    await ev(`void Object.assign(document.querySelector(".viewport").style, { width: "424px", height: "312px" })`);
    await ev(raf);
    await edit({ mode: "rendered" });
    await wait(`vp20.native.render_frame?.ok && !!document.querySelector(".viewport-rendered img")?.naturalWidth`);
    assert.match(await ev(backend), /native · Rendered mode/);
    const exported = join(out, "candidate-native-still.png");
    await ev(`probe.path = ${j(exported)};
      [...document.querySelectorAll(".topbar__actions button")].find(b => b.textContent.trim() === "Render").click()`);
    await wait("!!vp20.native.render_still");
    const bytes = await readFile(exported);
    const still = decodePng(bytes);
    assert.deepEqual([still.width, still.height], [640, 360]);
    report.native = { ...await ev("vp20.native"), exported, sha256: sha256(bytes) };
    assert.equal(report.native.render_still.ok, true);
  }
}

function compare(reference, candidate) {
  let n = 0, union = 0, error = 0;
  let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < reference.length; i += 4) {
    if (reference[i + 3] < 250 && candidate[i + 3] < 250) continue;
    union++;
    if (reference[i + 3] < 250 || candidate[i + 3] < 250) continue;
    const x = reference[i] + reference[i + 1] + reference[i + 2];
    const y = candidate[i] + candidate[i + 1] + candidate[i + 2];
    n++;
    sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
    for (let c = 0; c < 3; c++) error += Math.abs(reference[i + c] - candidate[i + c]);
  }
  assert.ok(n > 0);
  const correlation = (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return { terrainPixels: n, overlap: n / union, meanAbsoluteRgbError: error / (3 * n), correlation };
}

const failures = [];
for (const role of ["field", "candidate", "editor"]) {
  console.log("VP-20", role);
  try {
    await desktop({ root, field, out: profiles, values, report, role, direct: true,
      candidatePlugins: role === "candidate" ? [{ name: "vp20-observe", transform(code, id) {
        if (id.endsWith("/src/main.tsx")) return "await window.vp20Start?.();\n" + code;
      } }] : [],
    }, cdp => replay(cdp, role));
    assert.deepEqual(report.errors[role] ?? [], []);
  } catch (error) {
    failures.push(error);
    (report.errors[role] ??= []).push(error.stack ?? String(error));
    console.error(role, error.message);
  }
}
try {
  report.comparisons = {};
  for (const tag of ["imagery", "flip-x", "flip-y", "full", "quarter", "unshaded", "solid", "material", "solid-restored"]) {
    const reference = tag.startsWith("flip") ? "imagery" : tag;
    const a = report.frames["field-" + reference], b = report.frames["candidate-" + tag];
    if (!a || !b) continue;
    for (const key of ["eye", "aim"]) assert.ok(a[key].every((v, i) => Math.abs(v - b[key][i]) < 1e-5), tag + " camera");
    report.comparisons[tag] = compare(captures.get("field-" + reference), captures.get("candidate-" + tag));
  }
  const { imagery, "flip-x": flipX, "flip-y": flipY } = report.comparisons;
  if (!failures.length || (imagery && flipX && flipY)) {
    assert.ok(imagery.correlation > flipX.correlation && imagery.correlation > flipY.correlation,
      "Original imagery must correlate more closely with Field than either axis flip");
  }
} catch (error) {
  failures.push(error);
  report.errors.comparison = error.stack ?? String(error);
} finally {
  await writeFile(join(out, "results.json"), j(report, null, 2) + "\n");
}
if (failures.length) throw new AggregateError(failures, "VP-20 replay failed");
console.log("VP-20 passed", j({ mips: report.mips, comparisons: report.comparisons }));
