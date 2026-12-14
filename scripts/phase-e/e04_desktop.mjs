import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launchInstalledStudio } from "./e04_webdriver.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const { values } = parseArgs({ options: Object.fromEntries(
  ["exe", "out", "profile", "fixtures", "action"].map(key => [key, { type: "string" }])) });
for (const key of ["exe", "out", "profile", "fixtures", "action"]) assert.ok(values[key], `Supply --${key}`);
const action = values.action;
assert.ok(["seed", "reopen", "empty", "all-starters"].includes(action));
const out = resolve(values.out);
const profile = resolve(values.profile);
const fixtures = resolve(values.fixtures);
const exe = resolve(values.exe);
const root = fileURLToPath(new URL("../../", import.meta.url));
const projectPath = join(fixtures, "user-project.studio3d");
const recoverPath = join(fixtures, "tracked-fixtures.json");
const protectedPath = join(fixtures, "A.studio3d");
const exposure = 0.73;
const engineEnv = {};
for (const key of ["FORGE3D_STUDIO_PYTHON", "FORGE3D_VERIFY_WHEEL", "PYTHONPATH", "PYTHONNOUSERSITE",
  "PYTHONDONTWRITEBYTECODE"]) {
  if (process.env[key]) engineEnv[key] = process.env[key];
}
await mkdir(dirname(out), { recursive: true });
await mkdir(fixtures, { recursive: true });
await mkdir(profile, { recursive: true });
const receipt = { action, shellSha256: await sha256File(exe), passed: false };
const launch = dir => launchInstalledStudio({ shell: exe, root: dirname(exe),
  endpoint: new URL("http://127.0.0.1:0"), dir, blocked: true, packaged: true, autoDebugPort: true,
  env: { ...engineEnv, FORGE3D_STUDIO_PROFILE_DIR: profile, FORGE3D_NO_BOOTSTRAP: "1",
    HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "" } });
let app = await launch(out);
let cdp = app.cdp;
const assetIdentities = async scene => Promise.all(scene.project.assets.map(async asset => ({
  id:asset.id, kind:asset.kind, path:resolve(asset.path), sha256:await sha256File(asset.path),
})));
const close = async () => {
  const project = await invoke(cdp, "project_state");
  if (project) await invoke(cdp, "close_project", { withSessionId: true, expectedSession: project.sessionId,
    expectedSequence: project.projectSequence, decision: { kind: "discard", target: { action: "close" } } });
};
const fixtureNames = ["A.studio3d", "east.tif", "west.tif", "survey.geojson"];
const assertOfflineEmpty = async () => {
  const control = 'document.querySelector(\'button[data-agent-id="preset-empty"]\')';
  await until(cdp, `!!${control} && !${control}.disabled`);
  await cdp.evaluate(`${control}.click()`);
  await until(cdp, '__TAURI_INTERNALS__.invoke("project_state").then(state => !!state?.project)');
  const empty = await invoke(cdp, "project_state");
  assert.equal(empty.project.scene.objects.filter(item => item.kind.type === "terrain").length, 0);
  receipt.empty = true;
  receipt.emptyProject = { starter: "empty", name: empty.project.name, terrainObjects: 0 };
  await close();
};
try {
  await until(cdp, '!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector(".menu__button")');
  if (action === "seed") {
    for (const name of fixtureNames) await copyFile(join(root, "docs/vp18-fixtures", name), join(fixtures, name));
    const starter = JSON.parse(await readFile(join(root, "samples/cube-animation.studio3d"), "utf8"));
    starter.name = "Phase E saved project";
    await writeFile(projectPath, JSON.stringify(starter, null, 2));
    const locked = await invoke(cdp, "open_project", { path: protectedPath });
    assert.equal(locked.terrainCompatibility.saveRequiresCopy, true);
    await close();
    const saved = await invoke(cdp, "open_project", { path: projectPath });
    const edit = await invoke(cdp, "apply_command", { command: { type: "setRenderSettings", render: { ...saved.project.render, exposure } },
      sessionId: saved.sessionId, expectedSequence: saved.projectSequence });
    assert.equal(edit.state.project.render.exposure, exposure);
    const snapshot = await invoke(cdp, "autosave_now");
    const listed = (await invoke(cdp, "list_recovery")).find(row => row.id === snapshot?.id);
    assert.ok(listed && listed.projectId === saved.project.id, "The app did not create a restorable autosave");
    const tracked = [...fixtureNames.map(name => join(fixtures, name)), projectPath, listed.path];
    receipt.fixture = { exposure, projectId: saved.project.id, snapshot: listed,
      files: Object.fromEntries(await Promise.all(tracked.map(async path => [path, await sha256File(path)]))) };
    await writeFile(recoverPath, JSON.stringify(receipt.fixture, null, 2) + "\n");
  } else if (action === "reopen") {
    const expected = JSON.parse(await readFile(recoverPath, "utf8"));
    for (const [path, hash] of Object.entries(expected.files)) assert.equal(await sha256File(path), hash, path);
    const reopened = await invoke(cdp, "open_project", { path: projectPath });
    assert.equal(reopened.project.id, expected.projectId);
    assert.notEqual(reopened.project.render.exposure, exposure, "Saved project was overwritten by recovery edit");
    await close();
    const locked = await invoke(cdp, "open_project", { path: protectedPath });
    assert.equal(locked.terrainCompatibility.saveRequiresCopy, true);
    await close();
    const listed = (await invoke(cdp, "list_recovery")).find(row => row.id === expected.snapshot.id);
    assert.ok(listed && listed.projectId === expected.projectId, "Real recovery snapshot missing after transition");
    const restored = await invoke(cdp, "restore_recovery", { id: listed.id, withSessionId: true, expectedSession: null });
    assert.equal(restored.project.id, expected.projectId);
    assert.equal(restored.project.render.exposure, expected.exposure);
    await close();
    for (const [path, hash] of Object.entries(expected.files)) assert.equal(await sha256File(path), hash, path);
    receipt.recovery = { id: listed.id, projectId: restored.project.id, exposure, reopened: true, hashesIntact: true };
  } else {
    if (action === "empty") {
      const engine = await invoke(cdp, "forge3d_probe", { force:false });
      receipt.initialEngine = { readiness:engine.readiness, available:engine.available, remediation:engine.remediation };
      if (!engine.available) {
        assert.ok(["missing","incompatible"].includes(engine.readiness));
        await cdp.evaluate("document.querySelector('[data-agent-id=\"menu.file\"]').click()");
        await until(cdp, "!!document.querySelector('[data-agent-id=\"file.about\"]')");
        await cdp.evaluate("document.querySelector('[data-agent-id=\"file.about\"]').click()");
        await until(cdp, "!!document.querySelector('[data-engine-remediation]')");
        const shown = await cdp.evaluate("document.querySelector('[data-engine-remediation]').textContent");
        for (const needle of ["forge3d-1.53.1-cp310-abi3-win_amd64.whl",
          "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb",
          "FORGE3D_VERIFY_WHEEL", "FORGE3D_STUDIO_PYTHON"]) {
          assert.ok(shown.includes(needle) && engine.remediation.includes(needle), needle);
        }
        receipt.initialEngine.displayedGuidance = shown;
        await cdp.evaluate("document.querySelector('[data-agent-id=\"about.close\"]').click()");
        await until(cdp, "!document.querySelector('dialog[open]')");
      }
    }
    if (action === "all-starters") {
      // The first engine probe can still be in flight when the welcome screen
      // appears. Wait for the verified local wheel before issuing any edits.
      const engine = await invoke(cdp, "forge3d_probe", { force:false });
      const wheelSha256 = await sha256File(engineEnv.FORGE3D_VERIFY_WHEEL);
      assert.equal(wheelSha256,"56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb");
      receipt.initialEngine = {readiness:engine.readiness, available:engine.available, detail:engine.detail,
        identity:engine.identity, wheelSha256};
      // This clean VM need not have a Vulkan driver. Starter geometry is exercised
      // below even if the native still renderer cannot initialize on this host.
      if (engine.available) assert.equal(engine.identity?.wheelSha256, wheelSha256);
    }
    await assertOfflineEmpty();
    if (action === "all-starters") {
      const expected = ["bryce", "swiss", "swiss-landcover", "fuji-labels", "luxembourg-rail"].sort();
      const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
      assert.deepEqual(presets.map(item => item.id).sort(), expected);
      receipt.starters = [];
      receipt.previewGeometry = {};
      for (const preset of presets) {
        assert.ok(preset.available && preset.downloadBytes == null, `${preset.id} needs network data`);
        const scene = await invoke(cdp, "new_project", { name: preset.id, preset: preset.id });
        assert.ok(scene.project.scene.objects.some(item => item.kind.type === "terrain"));
        const path = join(fixtures, preset.id + ".studio3d");
        const assets = await assetIdentities(scene);
        assert.ok(assets.length > 0);
        const demPath = assets.find(asset => asset.kind === "dem")?.path;
        assert.ok(demPath);
        // The build system and Python sources do not exist on a clean Windows guest.
        // Exercise the same embedded preview modules as a live layer edit.
        if (preset.id === "swiss") {
          const grid = await invoke(cdp, "graticule_geometry", { demPath, intervalDeg: 1, labels: true });
          assert.ok(grid.ok && grid.lines.length > 0 && grid.lines.length === grid.labels.length);
          receipt.previewGeometry.grid = { lines: grid.lines.length, labels: grid.labels.length };
        }
        if (preset.id === "luxembourg-rail") {
          const vectorPath = assets.find(asset => asset.kind === "vector")?.path;
          assert.ok(vectorPath);
          const railway = await invoke(cdp, "vector_geometry", { demPath, vectorPath, labelField: "", legendField: "" });
          assert.ok(railway.ok && railway.lines.length > 0);
          receipt.previewGeometry.vector = { lines: railway.lines.length };
        }
        const saved = await invoke(cdp,"save_project",{path,exclusive:true,sessionId:scene.sessionId,
          expectedSequence:scene.projectSequence});
        assert.ok(!saved.dirty);
        assert.equal(saved.project.id,scene.project.id);
        receipt.starters.push({ id:preset.id, projectId:scene.project.id, path,
          projectSha256:await sha256File(path), assets, assetPaths:assets.map(a=>a.path),
          layers:scene.project.cartography, terrainIds:scene.project.scene.objects.filter(o=>o.kind.type==="terrain").map(o=>o.kind.asset) });
        await close();
      }
      await app.close();
      app = await launch(join(out, "relaunch"));
      cdp = app.cdp;
      await until(cdp, '!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector(".menu__button")');
      for (const row of receipt.starters) {
        const reopened = await invoke(cdp,"open_project",{path:row.path});
        assert.equal(reopened.project.id,row.projectId);
        assert.deepEqual(await assetIdentities(reopened),row.assets);
        assert.deepEqual(reopened.project.cartography,row.layers);
        assert.deepEqual(reopened.project.scene.objects.filter(o=>o.kind.type==="terrain").map(o=>o.kind.asset),row.terrainIds);
        assert.equal(await sha256File(row.path),row.projectSha256);
        row.reopenedAfterRestart = true;
        await close();
      }
    }
  }
  receipt.passed = true;
} finally {
  await app.close();
  await writeFile(join(out, "desktop-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
}
