import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CUBE_ID, runtimeArchivePath, verifyProvenance } from "./vp01/fixture.mjs";
import { connectStudio } from "./vp01/cdp.mjs";
import { verifyRuntimeAssets } from "./vp01/startup.mjs";
import { launchStudio } from "./vp03/desktop.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { fieldCheckout, until } from "./viewport-desktop.mjs";
import { makeReleaseFixtures, retain, structure } from "./vp30-33/fixtures.mjs";
import { activate, attachTrace, backend, canvasScreenshot, cubePick, fitViewport, invoke, moveCube, open,
  raf, rotateAndScaleCube, saveReopen, screenshot, state } from "./vp30-33/page.mjs";
import { desktopRelease, observeReleaseViewport, releaseProbe } from "./vp30-33/release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values, positionals: [gate] } = parseArgs({ allowPositionals: true, options: {
  out: { type: "string" }, shell: { type: "string" }, "field-shell": { type: "string" }, field: { type: "string" },
  installer: { type: "string" }, installed: { type: "string" }, "install-receipt": { type: "string" },
} });
assert.ok(values.out && ["cutover", "offline", "offline-app", "native", "perf"].includes(gate),
  "Usage: node scripts/vp30-33.mjs <cutover|offline|offline-app|native|perf> --out <new evidence directory>");
assert.ok(gate !== "offline" || values["install-receipt"], "VP-30 requires a clean-profile installation receipt. Use offline-app to replay an existing install.");
const out = resolve(values.out);
await mkdir(dirname(out), { recursive: true });
await mkdir(out);
console.log(`VP-30–33 ${gate} evidence`, out);
process.env.PYTHONDONTWRITEBYTECODE = "1";
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const files = git("ls-files", "--cached", "--others", "--exclude-standard", "--", "src", "src-tauri", "crates", "public", "vendor",
  "package.json", "package-lock.json", "Cargo.toml", "Cargo.lock", "index.html", "vite.config.ts", "tsconfig.json").split(/\r?\n/);
const inputs = {};
for (const path of files) {
  try { inputs[path] = sha256(await readFile(join(root, path))); }
  catch (error) { if (error.code === "ENOENT") inputs[path] = null; else throw error; }
}
const report = { base: git("rev-parse", "HEAD"), sourceSha256: sha256(JSON.stringify(inputs)),
  runtime: await verifyProvenance(), gate, cases: {} };
await retain(join(out, "source-inputs.json"), inputs);
const fixtures = await makeReleaseFixtures(root, join(out, "fixtures"));
const waitGpu = cdp => until(cdp, `${backend}?.includes("WebGPU available") && !document.querySelector(".viewport-canvas--terrain").hidden`);
const setPose = (cdp, eye = [0, 5, 9.5], aim = [0, 1, 0]) => cdp.evaluate(`${releaseProbe}.setPose(${JSON.stringify(eye)}, ${JSON.stringify(aim)})`);
const magenta = image => image.data.reduce((count, channel, index, bytes) => count +
  Number(index % 4 === 0 && channel > bytes[index + 1] + 25 && bytes[index + 2] > bytes[index + 1] + 25), 0);
const colorCount = ({ data, width, height }) => new Set(Uint32Array.from({ length: width * height }, (_, i) =>
  data[i * 4] * 65536 + data[i * 4 + 1] * 256 + data[i * 4 + 2])).size;

function webGpuOnly(trace) {
  assert.deepEqual(trace.canvases, [{ name: "viewport-canvas viewport-canvas--terrain", hidden: false }]);
  assert.equal(trace.live.length, 1);
  assert.equal(trace.live[0].type, "webgpu");
  assert.deepEqual(trace.contexts.filter(call => call.name.includes("webgl")), []);
  assert.deepEqual(trace.imports.filter(url => /threeEditor|three\.module|OrbitControls|TransformControls|editorPicking|editorMapComposite/.test(url)), []);
  assert.deepEqual(trace.uncaught, []);
  assert.deepEqual(trace.errors, []);
}

async function cutover() {
  const submitted = releaseProbe + ".terrain.diagnosticSubmission";
  await desktopRelease({ root, out, report, role: "candidate", values }, async (cdp, { entry, trace }) => {
    const observed = await observeReleaseViewport(cdp, entry, false);
    await cdp.evaluate('localStorage.setItem("studio.viewport.mapGrid", "0")');
    try {
      for (const [name, path] of Object.entries({ empty: fixtures.empty, bryce: fixtures.bryce, mixed: fixtures.mixed,
        shadowed: fixtures.shadowed, hdr: fixtures.offline, c: fixtures.compatibility.C })) {
        const project = await open(cdp, path);
        await fitViewport(cdp);
        if (name === "empty") await observed();
        if (["mixed", "hdr"].includes(name)) await setPose(cdp);
        await waitGpu(cdp);
        const visible = project.scene.objects.filter(object => object.visible && object.kind.type !== "group").map(object => object.id);
        await until(cdp, `${JSON.stringify(visible)}.every(id => ${submitted}?.visibleIds.includes(id))`);
        if (name === "hdr") await until(cdp, `${releaseProbe}.terrain.diagnosticAppearance?.backgroundIntensity > 0`);
        const image = await screenshot(cdp, out, name);
        const result = report.cases[name] = { backend: await cdp.evaluate(backend), submission: await cdp.evaluate(submitted), sha256: image.sha256,
          viewport: await trace() };
        webGpuOnly(result.viewport);
        const pixels = await cdp.evaluate(`(async () => {
          const bytes = await ${releaseProbe}.terrain.diagnosticRuntime.readRgba();
          let opaque = 0;
          for (let i = 3; i < bytes.length; i += 4) opaque += +(bytes[i] > 0);
          return opaque;
        })()`);
        result.scenePixels = pixels;
        if (name === "empty") assert.equal(pixels, 0);
        else assert.ok(pixels > 1_000, `${name} produced no scene coverage`);
        if (name === "hdr") {
          const blue = image.data.reduce((count, r, i, data) => count + Number(i % 4 === 0 && i < image.width * 4 * 180 &&
            data[i + 2] > data[i + 1] + 18 && data[i + 1] > r + 10), 0);
          assert.ok(blue > 2_000, "Expected the blue HDR panorama behind the scene");
          result.hdrPixels = blue;
        }
        let cubeId;
        if (name === "mixed" || name === "hdr") {
          assert.ok(magenta(image) > 10);
          result.pick = await cubePick(cdp, image, CUBE_ID);
          cubeId = CUBE_ID;
        } else cubeId = await addCube(cdp);
        await until(cdp, `${submitted}?.visibleIds.includes(${JSON.stringify(cubeId)})`);
        result.edit = await moveCube(cdp, cubeId);
        if (name === "mixed") result.additionalEdits = await rotateAndScaleCube(cdp, cubeId, releaseProbe);
        const editedTransform = (await state(cdp)).project.scene.objects.find(object => object.id === cubeId).transform;
        const reopenedPath = join(out, "fixtures", `${name}-edited.studio3d`);
        const reopened = await saveReopen(cdp, reopenedPath, true);
        assert.deepEqual(reopened.scene.objects.find(object => object.id === cubeId).transform, editedTransform);
        await waitGpu(cdp);
        await until(cdp, `${submitted}?.visibleIds.includes(${JSON.stringify(cubeId)})`);
        result.reopened = { path: reopenedPath, id: cubeId, transform: editedTransform,
          sha256: sha256(await readFile(reopenedPath)), image: (await screenshot(cdp, out, `${name}-reopened`)).sha256 };
        webGpuOnly(await trace());
      }
    } finally { report.cutoverTrace = await trace(); }
  });

  const project = await structure(fixtures.mixed);
  project.name = "Cold fallback";
  project.scene.objects = project.scene.objects.filter(object => object.id === CUBE_ID);
  project.scene.objects[0].transform.translation = { x: 0, y: .85, z: 0 };
  project.cartography = [];
  project.assets = [];
  const path = join(out, "fixtures", "fallback.studio3d");
  await retain(path, project);
  const fallbackOut = join(out, "cold-start");
  await mkdir(fallbackOut);
  await desktopRelease({ root, out: fallbackOut, report, role: "editor", values, rejectWebGpu: true }, async (cdp, { entry, trace }) => {
    const observed = await observeReleaseViewport(cdp, entry, false);
    try {
      await open(cdp, path);
      await fitViewport(cdp);
      await observed();
      await until(cdp, `${backend}?.includes("three.js · WebGPU startup failed") && !!${releaseProbe}.runtime`);
      await cdp.evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click()`);
      await setPose(cdp, [0, 5, 8], [0, .85, 0]);
      await cdp.evaluate(raf);
      const image = await screenshot(cdp, fallbackOut, "fallback");
      const result = report.cases.fallback = { backend: await cdp.evaluate(backend), pick: await cubePick(cdp, image, CUBE_ID), sha256: image.sha256 };
      await activate(cdp, 'document.querySelector(\'button[title="Move (G)"]\')');
      await cdp.evaluate(raf);
      const points = await cdp.evaluate(`(() => {
        const { runtime: r } = ${releaseProbe};
        const { camera, gizmo, renderer } = r;
        const pivot = gizmo.object.getWorldPosition(camera.position.clone());
        const distance = camera.position.distanceTo(pivot);
        const rect = renderer.domElement.getBoundingClientRect();
        return [.075, .06, .09, .045, .105].flatMap(fraction => {
          const point = pivot.clone();
          point.x += distance * fraction;
          point.project(camera);
          const x = rect.left + (1 + point.x) * rect.width / 2, y = rect.top + (1 - point.y) * rect.height / 2;
          return document.elementFromPoint(x, y) === renderer.domElement ? [[x, y]] : [];
        });
      })()`);
      let point;
      for (const [x, y] of points) {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        if (await cdp.evaluate(`${releaseProbe}.runtime.gizmo.axis === "X"`)) { point = [x, y]; break; }
      }
      assert.ok(point, "Expected the fallback X handle to accept the pointer");
      const [x, y] = point;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + 44, y, button: "left", buttons: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x + 44, y, button: "left", clickCount: 1 });
      await until(cdp, '__TAURI_INTERNALS__.invoke("project_state").then(s => s.dirty)');
      result.reopened = await saveReopen(cdp, path);
      assert.ok(result.reopened.scene.objects[0].transform.translation.x > 0);
      result.trace = await trace();
      assert.ok(result.trace.requests.length > 0);
      assert.deepEqual(result.trace.live.map(item => item.type), ["webgl2"]);
      assert.ok(result.trace.imports.some(url => url.includes("threeEditor")));
    } finally { report.fallbackTrace = await trace(); }
  });

  const compatibleOut = join(out, "compatibility");
  await mkdir(compatibleOut);
  await desktopRelease({ root, out: compatibleOut, report, role: "compatibility", values }, async (cdp, { entry, trace }) => {
    const observed = await observeReleaseViewport(cdp, entry, false);
    for (const [name, reason] of [["A", "multipleTerrains"], ["B", "terrainTransform"]]) {
      const original = fixtures.compatibility[name];
      const before = sha256(await readFile(original));
      await open(cdp, original);
      await fitViewport(cdp);
      if (name === "A") await observed();
      await until(cdp, `!!${releaseProbe}.runtime && !!document.querySelector('[data-terrain-compatibility="${reason}"]')`);
      const snapshot = await state(cdp);
      assert.equal(snapshot.terrainCompatibility.saveRequiresCopy, true);
      await assert.rejects(invoke(cdp, "save_project", { sessionId: snapshot.sessionId }), /Save As/);
      const copy = join(dirname(original), name + "-copy.studio3d");
      const reopened = await saveReopen(cdp, copy, true);
      assert.equal(sha256(await readFile(original)), before);
      assert.equal((await state(cdp)).terrainCompatibility.saveRequiresCopy, true);
      report.cases[name] = { backend: await cdp.evaluate(backend), sourceSha256: before, reopened, viewport: await trace() };
      const image = await screenshot(cdp, compatibleOut, name);
      report.cases[name].sha256 = image.sha256;
    }
  });
}

async function addCube(cdp) {
  const before = (await state(cdp)).project.scene.objects.map(object => object.id);
  await activate(cdp, `[...document.querySelectorAll('.viewport-toolbar button')].find(button => button.textContent.trim() === 'Add')`);
  await activate(cdp, `[...document.querySelectorAll('.viewport-toolbar [role="menuitem"]')].find(item => item.textContent.trim() === 'Cube')`);
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.project.selection.some(id => !${JSON.stringify(before)}.includes(id)))`);
  const snapshot = await state(cdp);
  return snapshot.project.selection.find(id => !before.includes(id));
}

async function offline() {
  const receiptPath = values["install-receipt"] && resolve(values["install-receipt"]);
  const receipt = receiptPath && await structure(receiptPath);
  assert.ok(values.installer && (values.installed || receipt), "Supply the installer and the clean installation receipt or executable");
  if (receipt) {
    assert.ok(receipt.freshStudioProfile && receipt.freshWebViewProfile && receipt.blockedBeforeInstall && receipt.blockedAfterInstall);
    assert.equal(receipt.exitCode, 0);
    assert.ok(!receipt.error, receipt.error);
    const firewall = await structure(join(dirname(receiptPath), "firewall-receipt.json"));
    assert.ok(firewall.cleanBeforeLogon && firewall.firewall.enabled === "True" && firewall.firewall.action === "Block");
    assert.equal(firewall.firewall.direction, "Outbound");
    assert.equal(firewall.qaSid, receipt.qaSid);
    assert.ok(firewall.firewall.localUser.includes(receipt.qaSid));
  }
  const installed = resolve(receipt?.installed ?? values.installed), installer = resolve(values.installer);
  report.install = { installed, installer, archive: await runtimeArchivePath(), executableSha256: sha256(await readFile(installed)),
    installerSha256: sha256(await readFile(installer)), cleanWindowsReceipt: receipt };
  if (receipt) {
    assert.equal(report.install.installerSha256, receipt.installerSha256.toLowerCase());
    assert.equal(report.install.executableSha256, receipt.executableSha256.toLowerCase());
  }
  const app = receipt ? await connectInstallerReplay(receipt.endpoint)
    : await launchStudio({ shell: installed, root: dirname(installed), endpoint: new URL("http://127.0.0.1:0"),
      dir: join(out, "installed"), blocked: true, packaged: true });
  const { cdp } = app;
  report.install.capture = receipt ? "Live WebGPU viewport canvas PNG" : "WebView compositor screenshot";
  const takeScreenshot = async (name, expectedPixels) => {
    if (!receipt) return screenshot(cdp, out, name);
    const deadline = Date.now() + 60_000;
    do {
      const frame = await canvasScreenshot(cdp, out, name);
      if (expectedPixels(frame)) return frame;
      await delay(250);
    } while (Date.now() < deadline);
    throw Error(`The installed viewport did not submit the expected pixels for ${name}`);
  };
  let trace;
  try {
    trace = await attachTrace(cdp, { blockWebgl: true, packaged: true });
    await cdp.send("Page.bringToFront");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.reload", { ignoreCache: true });
    await until(cdp, '!!window.releaseViewport && !!document.querySelector(".menu__button")');
    report.install.flags = receipt?.webViewFlags ?? app.flags;
    report.install.webView = await cdp.send("Browser.getVersion");
    assert.equal(await cdp.evaluate("typeof window.forge3dViewportDiagnostics"), "undefined");
    await cdp.evaluate('localStorage.setItem("studio.viewport.mapGrid", "0")');
    const bryceProject = receipt ? await stageOfflineAssets(fixtures.bryce) : fixtures.bryce;
    await open(cdp, bryceProject);
    await fitViewport(cdp);
    await waitGpu(cdp);
    report.install.documentVisibility = await cdp.evaluate("document.visibilityState");
    const bryce = await takeScreenshot("bryce-installed", image => colorCount(image) > 200);
    assert.ok(colorCount(bryce) > 200);
    report.cases.bryce = { sha256: bryce.sha256, backend: await cdp.evaluate(backend) };
    await open(cdp, receipt ? await stageOfflineAssets(fixtures.offline) : fixtures.offline);
    await waitGpu(cdp);
    await until(cdp, '!!document.querySelector(\'[data-object-id="' + CUBE_ID + '"]\')');
    await cdp.evaluate(raf);
    const local = await takeScreenshot("local-installed", image => magenta(image) > 10);
    report.cases.local = { sha256: local.sha256, pick: await cubePick(cdp, local, CUBE_ID), edit: await moveCube(cdp, CUBE_ID) };
    const imageName = "local.png";
    await activate(cdp, `document.querySelector('[aria-label="Properties"] [role="tab"][aria-label="Scene"]')`);
    await cdp.evaluate(`probe.path = ${JSON.stringify(fixtures.replacement)}`);
    await activate(cdp, `[...document.querySelectorAll("li")].find(li => li.querySelector("span")?.textContent === ${JSON.stringify(imageName)})?.querySelector("button")`);
    await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.project.assets.find(a => a.id === ${JSON.stringify(fixtures.imageId)})?.path.endsWith("replacement.png"))`);
    const reopened = await saveReopen(cdp, fixtures.offline);
    assert.ok(reopened.assets.find(asset => asset.id === fixtures.imageId).path.endsWith("replacement.png"));
    assert.deepEqual(reopened.scene.objects.find(object => object.id === CUBE_ID).transform, report.cases.local.edit.after);
    await waitGpu(cdp);
    await takeScreenshot("reopened-installed", image => magenta(image) > 10);
    await retain(join(out, "reopened-installed.studio3d"), reopened);

    const origin = new URL(cdp.page.url).origin;
    const applicationTraffic = await trace();
    const usedRuntimePaths = [...new Set(applicationTraffic.network.filter(entry => entry.status === 200 && entry.url?.includes("/forge3d-web/"))
      .map(entry => new URL(entry.url).pathname))];
    assert.ok(usedRuntimePaths.includes("/forge3d-web/index.js"));
    assert.ok(applicationTraffic.network.some(entry => entry.url?.endsWith("forge3d_web_bg.wasm") && entry.mime === "application/wasm" && entry.status === 200));
    const archive = await verifyRuntimeAssets(origin, async url => Buffer.from(await cdp.evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(url.href)});
      if (!response.ok) throw Error(response.status + " " + response.url);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let raw = "";
      for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return btoa(raw);
    })()`), "base64"));
    await retain(join(out, "served-runtime-sha256.json"), archive);
    assert.ok(usedRuntimePaths.every(path => archive[path]), "The app loaded a runtime file missing from the package archive");
    const observed = await trace();
    const csp = observed.network.find(entry => entry.csp)?.csp;
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/);
    const external = observed.network.filter(entry => entry.url && /^https?:/.test(entry.url) &&
      ![origin, "http://ipc.localhost", "https://ipc.localhost", "http://asset.localhost", "https://asset.localhost"].includes(new URL(entry.url).origin));
    assert.deepEqual(external, []);
    report.cases.local.servedFiles = Object.keys(archive).length;
    report.cases.local.loadedRuntimePaths = usedRuntimePaths;
    webGpuOnly(observed);
  } finally {
    if (trace) report.offlineTrace = await trace();
    await app.close();
  }
  if (receiptPath) await writeFile(join(dirname(receiptPath), "app-replay-finished"), "passed\n");
}

async function stageOfflineAssets(path) {
  const project = await structure(path);
  const assets = join(out, "local-assets");
  await mkdir(assets, { recursive: true });
  for (const asset of project.assets) {
    const source = resolve(dirname(path), asset.path);
    if (!relative(out, source).startsWith("..")) continue;
    asset.path = join(assets, `${asset.id}-${basename(source)}`);
    await copyFile(source, asset.path);
  }
  await retain(path, project);
  return path;
}

async function connectInstallerReplay(endpoint) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const cdp = await connectStudio(endpoint, { packaged: true });
      return { cdp, close: () => cdp.close() };
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

try {
  if (gate === "cutover") await cutover();
  else if (gate === "offline" || gate === "offline-app") await offline();
  else {
    const { runNative, runPerformance } = await import("./vp30-33/paired.mjs");
    const field = fieldCheckout(root, values.field);
    const options = { root, out, field, fixtures, values, report };
    if (gate === "native") await runNative(options);
    else await runPerformance(options);
  }
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  throw error;
} finally {
  await retain(join(out, "results.json"), report);
}
