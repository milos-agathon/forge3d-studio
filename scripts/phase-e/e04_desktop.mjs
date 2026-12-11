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
const app = await launchInstalledStudio({ shell: exe, root: dirname(exe),
  endpoint: new URL("http://127.0.0.1:0"), dir: out, blocked: true, packaged: true, autoDebugPort: true,
  env: { ...engineEnv, FORGE3D_STUDIO_PROFILE_DIR: profile, FORGE3D_NO_BOOTSTRAP: "1",
    HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "" } });
const { cdp } = app;
const close = async () => {
  const project = await invoke(cdp, "project_state");
  if (project) await invoke(cdp, "close_project", { withSessionId: true, expectedSession: project.sessionId,
    expectedSequence: project.projectSequence, decision: { kind: "discard" } });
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
    await assertOfflineEmpty();
    if (action === "all-starters") {
      const expected = ["bryce", "swiss", "swiss-landcover", "fuji-labels", "luxembourg-rail"].sort();
      const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
      assert.deepEqual(presets.map(item => item.id).sort(), expected);
      receipt.starters = [];
      for (const preset of presets) {
        assert.ok(preset.available && preset.downloadBytes == null, `${preset.id} needs network data`);
        const scene = await invoke(cdp, "new_project", { name: preset.id, preset: preset.id });
        assert.ok(scene.project.scene.objects.some(item => item.kind.type === "terrain"));
        receipt.starters.push({ id: preset.id, assetPaths: scene.project.assets.map(asset => asset.path) });
        await close();
      }
    }
  }
  receipt.passed = true;
} finally {
  await app.close();
  await writeFile(join(out, "desktop-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
}
