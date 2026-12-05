import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { nativeSourceHash, sha256 } from "./vp03/identity.mjs";
import { observeUpload, sampleStudio } from "./vp04/page.mjs";
import { readFrame } from "./vp05/page.mjs";
import { measureEditor, projectWebGpu, readEditorFrame, replayState, setPose, supplySaveDialogPath } from "./vp18/page.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "docs/vp18-fixtures");
const { values } = parseArgs({ options: {
  out: { type: "string" }, field: { type: "string" }, shell: { type: "string" }, "field-shell": { type: "string" },
} });
const out = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), "studio-vp18-"));
if (values.out) await mkdir(out);
console.log("VP-18 evidence", out);

process.env.PYTHONDONTWRITEBYTECODE = "1";
const field = fieldCheckout(root, values.field);
const revision = cwd => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
const manifestBytes = await readFile(join(source, "manifest.json"));
const manifest = JSON.parse(manifestBytes);
const cases = Object.entries(manifest);
const modes = ["solid", "material"];
const width = 794;
const height = 727;
const diagnostics = "window.forge3dViewportDiagnostics()";
const raf = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
const viewportMode = 'document.querySelector(\'[aria-label="Viewport mode"] .is-active\')?.textContent.trim().toLowerCase()';
const fileMenu = '[...document.querySelectorAll(".menu__button")].find(button => button.textContent.trim() === "File")';
const saveItem = `[...document.querySelectorAll('[role="menuitem"]')].find(item => item.querySelector("kbd")?.textContent === "Ctrl S")`;
const saveAsItem = `[...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent.includes("Save as…"))`;
const protectedSaveError = "Use Save As to preserve the original file. Choose a different path.";
const compatibilityCases = {
  A: { reason: "multipleTerrains", backendReason: "Multiple visible terrains",
    notice: "This project's multiple visible terrains open in three.js compatibility mode." },
  B: { reason: "terrainTransform", backendReason: "Terrain transform",
    notice: "This project's rotated or non-uniformly scaled terrain opens in three.js compatibility mode." },
};
const evaluate = (cdp, fn, ...args) => cdp.evaluate(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(",")})`);
const draw = (cdp, role) => role === "candidate"
  ? evaluate(cdp, readFrame, false)
  : evaluate(cdp, readEditorFrame, role);
const invoke = (cdp, command, args = {}) => cdp.evaluate(`__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})
  .catch(error => { throw Error(String(error)) })`);
const hash = async path => sha256(await readFile(path));
const report = { studio: revision(root), field: revision(field), nativeSourceSha256: await nativeSourceHash(root),
  backends: {}, threeJsComparison: {}, webgpuParity: {} };

function savedTerrainInventory(project, path) {
  return {
    terrain: project.scene.objects.filter(object => object.kind.type === "terrain").map(object => ({
      id: object.id, parent: object.parent, visible: object.visible, transform: object.transform,
      asset: object.kind.asset, albedo: object.kind.albedo, elevationRange: object.kind.elevationRange,
      zScale: object.kind.zScale, dimensions: object.kind.dimensions, worldOriginXz: object.kind.worldOriginXz,
      worldSpanXz: object.kind.worldSpanXz, spanMetresPerUnit: object.kind.spanMetresPerUnit ?? 1,
    })),
    assets: project.assets.map(asset => ({ ...asset, path: resolve(dirname(path), asset.path) })),
    layers: project.cartography.map(({ id, type, asset, source, visible }) => ({ id, type, asset, source, visible })),
  };
}

for (const [, fixture] of cases) {
  const file = join(source, fixture.project);
  assert.equal(await hash(file), fixture.sourceSha256);
  const project = JSON.parse(await readFile(file));
  assert.equal(project.id, fixture.projectId);
  assert.deepEqual(project.assets, fixture.assets.map(({ sha256: _digest, ...asset }) => asset));
  assert.deepEqual(project.cartography.map(({ id, type, asset, source }) => ({ id, type, asset, source })),
    fixture.layers.map(({ id, type, asset, source }) => ({ id, type, asset, source })));
  assert.deepEqual(project.scene.objects.filter(object => object.kind.type === "terrain")
    .map(({ id, kind, transform }) => ({ uuid: id, demAsset: kind.asset, transform, datum: kind.elevationRange[0] })),
  fixture.terrain.map(({ landmarks: _landmarks, ...terrain }) => terrain));
  for (const asset of fixture.assets) assert.equal(await hash(join(source, asset.path)), asset.sha256);
}
await writeFile(join(out, "manifest.json"), manifestBytes);

async function open(cdp, path, id) {
  const state = await invoke(cdp, "open_project", { path });
  assert.equal(state.project.id, id, `Did not open ${path}`);
  await cdp.evaluate(`localStorage.removeItem("studio.viewport.renderer");
    localStorage.setItem("studio.viewport.mapGrid", "0");
    window.vp18PreviousDocument = true`);
  await cdp.send("Page.reload", { ignoreCache: true });
  await until(cdp, '!window.vp18PreviousDocument && !!document.querySelector(".viewport")');
  await cdp.evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    Object.assign(document.querySelector(".viewport").style,
      { boxSizing: "content-box", flex: "none", width: "${width}px", height: "${height}px" });`);
  return state;
}

async function openFileMenu(cdp) {
  await cdp.evaluate(`if (${fileMenu}.getAttribute("aria-expanded") !== "true") ${fileMenu}.click()`);
  await until(cdp, `!!${saveItem} && !!${saveAsItem}`);
}

async function chooseSaveAs(cdp, path) {
  await evaluate(cdp, supplySaveDialogPath, path);
  await openFileMenu(cdp);
  await until(cdp, `${saveAsItem}?.disabled === false`);
  await cdp.evaluate(`${saveAsItem}.click()`);
}

async function waitForSave(cdp, path) {
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state")
    .then(state => state.path === ${JSON.stringify(path)} && !state.dirty)`);
}

async function saveAsFromMenu(cdp, path) {
  await chooseSaveAs(cdp, path);
  await waitForSave(cdp, path);
}

function assertCompatibility(state, policy, saveRequiresCopy = true) {
  assert.deepEqual(state.terrainCompatibility, { reason: policy.reason, saveRequiresCopy });
}

async function checkCompatibilityNotice(cdp, policy, saveRequiresCopy = true) {
  const notice = `document.querySelector('[data-terrain-compatibility="${policy.reason}"]')`;
  const expected = policy.notice + (saveRequiresCopy ? " Use Save As to preserve the original file." : "");
  await until(cdp, `${notice}?.textContent.trim() === ${JSON.stringify(expected)}`);
  return cdp.evaluate(`({ text: ${notice}.textContent.trim(), bounds: ${notice}.getBoundingClientRect().toJSON() })`);
}

async function checkRestrictedSaves(cdp, file, copy, fixture, originalInventory, opened, policy) {
  const sourceHash = await hash(file);
  const cubeId = fixture.occlusion.above;
  const cubeRow = `document.querySelector('[data-object-id="${cubeId}"]')`;
  const projectState = '__TAURI_INTERNALS__.invoke("project_state")';
  const cubeVisible = `s => s.project.scene.objects.find(object => object.id === "${cubeId}").visible`;
  const toggleCube = async visible => {
    const title = visible ? "Show object" : "Hide object";
    await cdp.evaluate(`${cubeRow}.querySelector('button[title="${title}"]').click()`);
    await until(cdp, `${projectState}.then(s => (${cubeVisible})(s) === ${visible} && s.dirty)`);
  };
  const saveError = async () => {
    const toast = 'document.querySelector(".toast--error")';
    await until(cdp, `${toast}?.textContent.includes(${JSON.stringify(protectedSaveError)})`);
    await cdp.evaluate(`${toast}.querySelector("button").click()`);
    await until(cdp, `!${toast}`);
    assert.equal(await hash(file), sourceHash);
    const state = await invoke(cdp, "project_state");
    assert.equal(state.path, file);
    assert.equal(state.dirty, true);
  };

  await openFileMenu(cdp);
  assert.equal(await cdp.evaluate(`${saveItem}.disabled && !${saveAsItem}.disabled`), true);
  await cdp.evaluate(`${fileMenu}.click(); ${cubeRow}.querySelector(".tree-name").click()`);
  await until(cdp, `${cubeRow}.getAttribute("aria-selected") === "true"`);
  await toggleCube(false);
  const shortcut = { key: "s", code: "KeyS", windowsVirtualKeyCode: 83, modifiers: 2 };
  await cdp.send("Input.dispatchKeyEvent", { ...shortcut, type: "rawKeyDown" });
  await cdp.send("Input.dispatchKeyEvent", { ...shortcut, type: "keyUp" });
  await saveError();
  await chooseSaveAs(cdp, file);
  await saveError();

  await saveAsFromMenu(cdp, copy);
  assertCompatibility(await invoke(cdp, "project_state"), policy, false);
  await checkCompatibilityNotice(cdp, policy, false);
  const saved = JSON.parse(await readFile(copy));
  assert.deepEqual(savedTerrainInventory(saved, copy), originalInventory);
  assert.equal(saved.scene.objects.find(object => object.id === cubeId).visible, false);
  await assert.rejects(invoke(cdp, "save_project", { path: file, sessionId: opened.sessionId }),
    /Use Save As to preserve the original file/);
  assert.equal(await hash(file), sourceHash);

  await toggleCube(true);
  await openFileMenu(cdp);
  assert.equal(await cdp.evaluate(`${saveItem}.disabled`), false);
  await cdp.evaluate(`${saveItem}.click()`);
  await waitForSave(cdp, copy);
  const bytes = await readFile(copy);
  const resaved = JSON.parse(bytes);
  assert.deepEqual(savedTerrainInventory(resaved, copy), originalInventory);
  assert.equal(resaved.scene.objects.find(object => object.id === cubeId).visible, true);
  const reopened = await open(cdp, copy, fixture.projectId);
  assertCompatibility(reopened, policy);
  assert.deepEqual(savedTerrainInventory(reopened.project, copy), originalInventory);
  await checkCompatibilityNotice(cdp, policy);
  await assert.rejects(invoke(cdp, "save_project", { sessionId: reopened.sessionId }),
    /Use Save As to preserve the original file/);
  const copyHash = sha256(bytes);
  assert.equal(await hash(copy), copyHash);
  return { reopened, evidence: { treeSelection: cubeId, visibilityEditsPersisted: true, sourceSaveBlocked: true,
    saveAsToSourceBlocked: true, sourceStillProtectedAfterSaveAs: true, copySaveAllowed: true,
    reopenedCopyProtected: true, action: "File > Save as…", file: copy, sha256: copyHash, terrain: originalInventory } };
}

function assertLandmarks(fixture, actual) {
  const expected = fixture.terrain.flatMap(({ uuid, landmarks }) => landmarks.map(landmark => ({ uuid, ...landmark })));
  assert.equal(actual.length, expected.length);
  for (const [i, point] of actual.entries()) {
    const ref = expected[i];
    assert.equal(point.uuid, ref.uuid);
    assert.equal(point.name, ref.name);
    assert.ok(Math.abs(point.rawElevation - ref.rawElevation) < 0.0001, JSON.stringify({ point, ref }));
    for (const [axis, v] of point.world.entries()) {
      assert.ok(Math.abs(v - ref.world[axis]) < 0.0001, JSON.stringify({ point, ref }));
    }
    assert.ok(point.pixel[0] >= 0 && point.pixel[0] < width && point.pixel[1] >= 0 && point.pixel[1] < height,
      `Landmark outside viewport: ${JSON.stringify(point)}`);
  }
}

function framebufferPixel(rgba, [x, y]) {
  assert.ok(x >= 0 && x < width && y >= 0 && y < height, `Offscreen probe at ${x},${y}`);
  const offset = (y * width + x) * 4;
  return [...rgba.subarray(offset, offset + 4)];
}

function assertDrawCoverage(rgba, landmarks) {
  for (const { name, pixel: [x, y] } of landmarks) {
    const left = Math.floor(x);
    const top = Math.floor(y);
    const adjacent = [left - 1, left, left + 1].flatMap(col => [top - 1, top, top + 1].map(row => [col, row]));
    assert.ok(adjacent.some(([col, row]) => col >= 0 && col < width && row >= 0 && row < height
      && Math.hypot(col + 0.5 - x, row + 0.5 - y) <= 1
      && framebufferPixel(rgba, [col, row])[3] > 0), `No WebGPU draw within one physical pixel of ${name} at ${x},${y}`);
  }
}

async function click(cdp, viewport, pixel, expectedId) {
  const [col, row] = pixel;
  const x = viewport.x + col + 0.5;
  const y = viewport.y + row + 0.5;
  const pointer = { x, y, button: "left", clickCount: 1 };
  await cdp.send("Input.dispatchMouseEvent", { ...pointer, type: "mousePressed", buttons: 1 });
  await cdp.send("Input.dispatchMouseEvent", { ...pointer, type: "mouseReleased", buttons: 0 });
  const expected = JSON.stringify(expectedId);
  await until(cdp, `(p => p?.pixel.join() === "${pixel.join()}" && (p.hit?.id ?? null) === ${expected})(${diagnostics}.lastPick)`);
  await until(cdp, `(document.querySelector('[data-object-id][aria-selected="true"]')?.dataset.objectId ?? null) === ${expected}`);
  const hit = await cdp.evaluate(`${diagnostics}.lastPick.hit`);
  const { project } = await invoke(cdp, "project_state");
  assert.deepEqual(project.selection, expectedId ? [expectedId] : []);
  return hit;
}

async function checkWebGpuDepth(cdp, view, fixture, project, landmarks, rgba) {
  const [terrain] = fixture.terrain;
  const [above, buried] = [fixture.occlusion.above, fixture.occlusion.buried];
  const cubeTop = id => {
    const cube = project.scene.objects.find(object => object.id === id);
    const { x, y, z } = cube.transform.translation;
    return [x, y + cube.transform.scale.y * cube.kind.source.primitive.size / 2, z];
  };
  const peak = landmarks.find(point => point.name === "peak");
  const [abovePixel, buriedPixel] = await evaluate(cdp, projectWebGpu, [cubeTop(above), cubeTop(buried)]);
  const setCubesVisible = async visible => {
    const title = visible ? "Show object" : "Hide object";
    await cdp.evaluate(`for (const id of ${JSON.stringify([above, buried])}) {
      document.querySelector(\`[data-object-id="\${id}"] button[title="${title}"]\`).click();
    }`);
    await until(cdp, `${diagnostics}.terrainViewport.diagnosticSubmission.objects
      .filter(o => ${JSON.stringify([above, buried])}.includes(o.id)).length === ${visible ? 2 : 0}`);
    await cdp.evaluate(raf);
  };
  // The actual framebuffer must change for the visible probe and stay identical for the buried probe.
  await setCubesVisible(false);
  const unoccluded = Buffer.from(await draw(cdp, "candidate"), "base64");
  const evidence = { abovePixel, buriedPixel,
    aboveWithCube: framebufferPixel(rgba, abovePixel), aboveWithoutCube: framebufferPixel(unoccluded, abovePixel),
    buriedWithCube: framebufferPixel(rgba, buriedPixel), buriedWithoutCube: framebufferPixel(unoccluded, buriedPixel) };
  assert.notDeepEqual(evidence.aboveWithCube, evidence.aboveWithoutCube, "Above-terrain cube did not cover the DEM");
  assert.deepEqual(evidence.buriedWithCube, evidence.buriedWithoutCube, "Buried cube leaked through the DEM");
  assert.ok(evidence.buriedWithCube[3] > 0, "Occlusion probe did not hit visible terrain");
  await setCubesVisible(true);

  await cdp.evaluate('document.querySelector(\'button[title^="Select ("]\')?.click()');
  evidence.above = await click(cdp, view.viewport, abovePixel, above);
  evidence.buried = await click(cdp, view.viewport, buriedPixel, terrain.uuid);
  evidence.peak = await click(cdp, view.viewport, peak.pixel.map(Math.floor), terrain.uuid);
  assert.ok(Math.abs(evidence.buried.elevation - terrain.datum) <= 0.0001, JSON.stringify(evidence.buried));
  assert.ok(Math.abs(evidence.peak.elevation - peak.rawElevation) <= 0.0001, JSON.stringify(evidence.peak));
  await click(cdp, view.viewport, [40, height - 80], null);
  return evidence;
}

async function checkTerrainCommands(cdp, fixture, session) {
  const expectBlocked = (command, message) => assert.rejects(invoke(cdp, "apply_command", { command, sessionId: session.sessionId }), message);
  for (const { uuid, transform } of fixture.terrain) {
    await expectBlocked({ type: "duplicateObject", id: uuid, name: null }, /use Change DEM to replace it/);
    await expectBlocked({ type: "setTransform", id: uuid, transform: {
      ...transform, translation: { ...transform.translation, x: transform.translation.x + 1 },
    } }, /terrain position is fixed/);
  }
  const afterRestrictions = await invoke(cdp, "project_state");
  assert.deepEqual(afterRestrictions.project, session.project);
  const before = session.project.scene.objects.filter(object => object.kind.type === "terrain");
  const replacement = join(source, fixture.project === "C.studio3d" ? "west.tif" : "control.tif");
  const changed = await invoke(cdp, "import_terrain_dem", { path: replacement, sessionId: session.sessionId });
  const terrain = changed.project.scene.objects.filter(object => object.kind.type === "terrain");
  assert.deepEqual(terrain.map(({ id, transform }) => ({ uuid: id, transform })),
    fixture.terrain.map(({ uuid, transform }) => ({ uuid, transform })));
  assert.notEqual(terrain[0].kind.asset, before[0].kind.asset);
  assert.deepEqual(terrain.slice(1), before.slice(1));
  const asset = changed.project.assets.find(asset => asset.id === terrain[0].kind.asset);
  assert.equal(asset.path, replacement);
  return { duplicateBlocked: true, transformBlocked: true, changeDem: { uuid: terrain[0].id, asset } };
}

async function checkNativeRender(cdp, role, code, fixture, session) {
  await evaluate(cdp, setPose, role, fixture.eye, fixture.aim);
  await cdp.evaluate('document.querySelector(\'button[title^="Rendered mode"]\').click()');
  await until(cdp, `document.querySelector("[data-viewport-backend]")?.textContent === "Viewport native · Rendered mode"
    && document.querySelector(".viewport-rendered img")?.naturalWidth > 0`);
  const preview = Buffer.from(await cdp.evaluate('document.querySelector(".viewport-rendered img").src.split(",")[1]'), "base64");
  await writeFile(join(out, role, `${code}-rendered.png`), preview);
  const path = join(out, role, `${code}-export.png`);
  const still = await invoke(cdp, "render_still", { path, sessionId: session.sessionId });
  assert.equal(still.path, path);
  assert.equal(still.renderPath, "mapscene");
  const exported = await readFile(path);
  assert.equal(exported.toString("ascii", 1, 4), "PNG");
  assert.deepEqual([exported.readUInt32BE(16), exported.readUInt32BE(20)], [width, height]);
  const sidecar = JSON.parse(await readFile(join(out, role, `${code}-export.json`)));
  assert.equal(sidecar.renderer, "forge3d.mapscene.render");
  return { previewSha256: sha256(preview), exportSha256: sha256(exported), renderer: sidecar.renderer,
    exportSize: [still.width, still.height], renderPath: still.renderPath };
}

async function observeCandidate(cdp) {
  const source = `(${observeContexts})(false, "document");
    window.vp18BeforeStudio = ${observeUpload};`;
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source, runImmediately: true });
}

async function replay(role, fixtures) {
  const backend = report.backends[role] = {};
  const gpu = role === "candidate";
  await desktop({
    root, field, out, values, report, role, observeCandidate,
    candidatePlugins: gpu ? [{ name: "vp18-observe-upload", transform(code, id) {
      if (id.endsWith("/src/main.tsx")) return "await window.vp18BeforeStudio();\n" + code;
    } }] : [],
  }, async cdp => {
    for (const [code, fixture] of fixtures) {
      const lane = backend[code] = {};
      const policy = role === "editor" ? compatibilityCases[code] : undefined;
      const fixtureDir = policy ? join(out, role, "sources") : source;
      if (policy) {
        await mkdir(fixtureDir, { recursive: true });
        await Promise.all([fixture.project, ...fixture.assets.map(asset => asset.path)]
          .map(name => copyFile(join(source, name), join(fixtureDir, name))));
      }
      const file = join(fixtureDir, fixture.project);
      lane.sourceBefore = await hash(file);
      assert.equal(lane.sourceBefore, fixture.sourceSha256);
      const loaded = await open(cdp, file, fixture.projectId);
      if (policy) assertCompatibility(loaded, policy);
      if (gpu) assert.equal(loaded.terrainCompatibility, undefined);
      const expectedInventory = savedTerrainInventory(JSON.parse(await readFile(file)), file);
      assert.deepEqual(savedTerrainInventory(loaded.project, file), expectedInventory);
      lane.sourceAfterOpen = await hash(file);
      assert.equal(lane.sourceAfterOpen, lane.sourceBefore);
      const ids = fixture.terrain.map(({ uuid }) => uuid);
      const state = `(${replayState})(${JSON.stringify(role)}, ${JSON.stringify(ids)})`;
      await until(cdp, `(s => s?.terrainIds.length === ${ids.length})(${state})`);
      await evaluate(cdp, setPose, role, fixture.eye, fixture.aim);

      for (const mode of modes) {
        console.log(role, code, mode);
        if (mode === "material") {
          await cdp.evaluate('document.querySelector(\'button[title^="Material preview"]\').click()');
        }
        await until(cdp, `${viewportMode} === "${mode}" && (s => s?.visible && s.terrainIds.length === ${ids.length}
          && s.dpr === 1 && s.size.join() === "${width},${height}" && s.eye?.every((v, i) =>
          Math.abs(v - ${JSON.stringify(fixture.eye)}[i]) < 1e-6))(${state})`);
        await cdp.evaluate(raf);
        const view = await cdp.evaluate(state);
        assert.deepEqual(view.terrainIds, ids);
        assert.ok(view.aim.every((v, i) => Math.abs(v - fixture.aim[i]) < 1e-6), `Wrong aim: ${view.aim}`);
        assert.equal(view.editorPresent, !gpu);
        assert.equal(view.api, gpu ? "GPUCanvasContext" : "WebGL2RenderingContext");
        if (gpu) {
          assert.equal(view.deviceState, "ready");
          assert.match(view.backend, /^Viewport forge3d-web · WebGPU available\b/);
        } else if (policy) {
          assert.equal(view.backend, "Viewport three.js · " + policy.backendReason);
          assert.equal(await cdp.evaluate(`!!${diagnostics}.terrainViewport.diagnosticSubmission`), false);
        }
        const png = await cdp.screenshot(view.viewport);
        await writeFile(join(out, role, `${code}-${mode}.png`), png);
        const rgba = Buffer.from(await draw(cdp, role), "base64");
        assert.equal(rgba.length, width * height * 4);
        await writeFile(join(out, role, `${code}-${mode}.rgba.gz`), gzipSync(rgba));
        let landmarks;
        if (gpu) {
          const [terrain] = fixture.terrain;
          const sample = await evaluate(cdp, sampleStudio, terrain.landmarks.map(({ sourceSample: [col, row], world }) =>
            ({ index: 96 * row + col, position: world })));
          assert.deepEqual(sample.grid, [96, 96]);
          assert.ok(sample.count > 0 && sample.count < width * height, "Terrain draw has no distinguishable coverage");
          landmarks = sample.landmarks.map(({ height, studio, pixel, hit }, i) => {
            assert.ok(hit && Math.abs(hit.elevation - terrain.landmarks[i].rawElevation) < 0.0001,
              `Incorrect WebGPU terrain query ${JSON.stringify(hit)}`);
            return { uuid: terrain.uuid, name: terrain.landmarks[i].name, rawElevation: height, world: studio, pixel };
          });
        } else {
          landmarks = await evaluate(cdp, measureEditor, role, fixture.terrain);
        }
        assertLandmarks(fixture, landmarks);
        lane[mode] = { view, landmarks, rgbaSha256: sha256(rgba), screenshotSha256: sha256(png) };
        if (gpu) {
          assertDrawCoverage(rgba, landmarks);
          lane[mode].depth = await checkWebGpuDepth(cdp, view, fixture, loaded.project, landmarks, rgba);
        } else if (policy) {
          const notice = await checkCompatibilityNotice(cdp, policy);
          await writeFile(join(out, role, `${code}-${mode}-notice.png`), await cdp.screenshot(notice.bounds));
          lane[mode].compatibilityNotice = notice.text;
          lane[mode].peakPicks = [];
          for (const point of landmarks.filter(point => point.name === "peak")) {
            const hit = await click(cdp, view.viewport, point.pixel.map(Math.floor), point.uuid);
            assert.ok(Math.abs(hit.elevation - point.rawElevation) < 0.0001, JSON.stringify(hit));
            lane[mode].peakPicks.push(hit);
          }
          await click(cdp, view.viewport, [40, height - 80], null);
        }
      }

      const savedFile = join(out, role, `${code}-save-as.studio3d`);
      let reopened;
      if (policy) {
        const save = await checkRestrictedSaves(cdp, file, savedFile, fixture, expectedInventory, loaded, policy);
        reopened = save.reopened;
        lane.saveAs = save.evidence;
        await until(cdp, `(s => s?.visible && s.terrainIds.length === ${ids.length}
          && s.backend === ${JSON.stringify("Viewport three.js · " + policy.backendReason)})(${state})`);
      } else if (gpu) {
        await saveAsFromMenu(cdp, savedFile);
        const savedBytes = await readFile(savedFile);
        assert.deepEqual(savedTerrainInventory(JSON.parse(savedBytes), savedFile), expectedInventory);
        reopened = await open(cdp, savedFile, fixture.projectId);
        assert.deepEqual(savedTerrainInventory(reopened.project, savedFile), expectedInventory);
        await until(cdp, `(s => s?.visible && s.terrainIds.length === ${ids.length}
          && s.api === "GPUCanvasContext" && s.deviceState === "ready")(${state})`);
        lane.saveAs = { action: "File > Save as…", file: savedFile, sha256: sha256(savedBytes), terrain: expectedInventory };
        lane.contexts = await cdp.evaluate("window.__vp01Contexts");
        assert.ok(lane.contexts.some(({ requested, result }) => requested === "webgpu" && result === "GPUCanvasContext"));
        assert.ok(lane.contexts.every(({ requested, result }) => !requested.includes("webgl") || result == null));
      }
      if (reopened) {
        lane.nativeRender = await checkNativeRender(cdp, role, code, fixture, reopened);
        lane.terrainCommands = await checkTerrainCommands(cdp, fixture, await invoke(cdp, "project_state"));
      }
      lane.sourceAfter = await hash(file);
      assert.equal(lane.sourceAfter, lane.sourceBefore, `${code} source changed during replay`);
    }
  });
}

function compareLandmarks(code, mode, actual, reference) {
  return actual.map((point, i) => {
    const ref = reference[i];
    assert.equal(point.uuid, ref.uuid);
    assert.equal(point.name, ref.name);
    const error = Math.hypot(point.pixel[0] - ref.pixel[0], point.pixel[1] - ref.pixel[1]);
    assert.ok(error <= 1, `${code} ${mode} ${point.uuid} ${point.name} differs by ${error} physical pixels`);
    return { uuid: point.uuid, name: point.name, physicalPixelError: error };
  });
}

try {
  await replay("editor", cases.filter(([code]) => code !== "C"));
  await replay("field", cases);
  for (const [code, actual] of Object.entries(report.backends.editor)) {
    report.threeJsComparison[code] = Object.fromEntries(modes.map(mode => [mode, compareLandmarks(code, mode,
      actual[mode].landmarks, report.backends.field[code][mode].landmarks)]));
  }
  await replay("candidate", cases.filter(([code]) => code === "C"));
  for (const [code, actual] of Object.entries(report.backends.candidate)) {
    report.webgpuParity[code] = Object.fromEntries(modes.map(mode => [mode, compareLandmarks(code, mode,
      actual[mode].landmarks, report.backends.field[code][mode].landmarks)]));
  }
  console.log("VP-18/19 compatibility and WebGPU control passed");
} finally {
  for (const [role, result] of Object.entries(report.backends)) {
    await mkdir(join(out, role), { recursive: true });
    await writeFile(join(out, role, "results.json"), JSON.stringify(result, null, 2) + "\n");
  }
  await writeFile(join(out, "results.json"), JSON.stringify(report, null, 2) + "\n");
}
