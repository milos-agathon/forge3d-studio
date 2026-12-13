// F02 rollback rehearsal inside a disposable Windows profile.
//
//   --action seed      on the upgraded candidate: save a project and leave an autosave with an unsaved edit
//   --action rehearse  on the restored previous release: reopen the candidate's files, edit, render,
//                      save a copy, crash with unsaved work, recover, and compare every fixture hash
//
// Run by f02_rollback_vm.ps1. Each action writes rollback-<action>.json beside its logs.
import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { launchInstalledStudio } from "../phase-e/e04_webdriver.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const { values } = parseArgs({ options: Object.fromEntries(
  ["exe", "out", "profile", "fixtures", "action"].map(key => [key, { type: "string" }])) });
for (const key of ["exe", "out", "profile", "fixtures", "action"]) assert.ok(values[key], `Supply --${key}`);
const action = values.action;
assert.ok(["seed", "rehearse"].includes(action), "--action must be seed or rehearse");
const out = resolve(values.out);
const profile = resolve(values.profile);
const fixtures = resolve(values.fixtures);
const exe = resolve(values.exe);
const root = fileURLToPath(new URL("../../", import.meta.url));
const projectPath = join(fixtures, "rollback-project.studio3d");
const copyPath = join(fixtures, "rollback-project-copy.studio3d");
const statePath = join(fixtures, "rollback-seed.json");
const fixtureNames = ["A.studio3d", "east.tif", "west.tif", "survey.geojson"];
const savedExposure = 0.61;
const unsavedExposure = 0.73;
const previousEdit = 0.44;
const crashExposure = 0.88;

const engineEnv = {};
// The limited desktop worker starts in a separate logon environment. Forward an explicitly
// selected guest Vulkan driver to Studio and its renderer, including engine subprocesses.
if (process.env.FORGE3D_ROLLBACK_VULKAN_ICD) {
  const driver = resolve(process.env.FORGE3D_ROLLBACK_VULKAN_ICD);
  assert.ok((await stat(driver)).isFile());
  Object.assign(engineEnv, { VK_DRIVER_FILES: driver, VK_ICD_FILENAMES: driver,
    WGPU_BACKENDS: "vulkan", WGPU_BACKEND: "vulkan" });
}
for (const key of ["FORGE3D_STUDIO_PYTHON", "FORGE3D_VERIFY_WHEEL", "PYTHONPATH", "PYTHONNOUSERSITE",
  "PYTHONDONTWRITEBYTECODE"]) {
  if (process.env[key]) engineEnv[key] = process.env[key];
}

async function launch(label) {
  return launchInstalledStudio({ shell: exe, root: dirname(exe), endpoint: new URL("http://127.0.0.1:0"),
    dir: join(out, label), blocked: true, packaged: true,
    autoDebugPort: process.env.FORGE3D_E04_GUEST_INTERACTIVE === "1",
    env: { ...engineEnv, FORGE3D_STUDIO_PROFILE_DIR: profile, FORGE3D_NO_BOOTSTRAP: "1",
      HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "" } });
}

async function ready(cdp) {
  await until(cdp, '!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector(".menu__button")');
}

async function closeProject(cdp) {
  const project = await invoke(cdp, "project_state");
  if (project) await invoke(cdp, "close_project", { withSessionId: true, expectedSession: project.sessionId,
    expectedSequence: project.projectSequence, decision: { kind: "discard" } });
}

async function setExposure(cdp, state, exposure, dimensions = {}) {
  const edit = await invoke(cdp, "apply_command", { command: { type: "setRenderSettings",
    render: { ...state.project.render, ...dimensions, exposure } }, sessionId: state.sessionId, expectedSequence: state.projectSequence });
  assert.equal(edit.state.project.render.exposure, exposure);
  return edit.state;
}

async function hashes(paths) {
  return Object.fromEntries(await Promise.all(paths.map(async path => [path, await sha256File(path)])));
}

async function schemaOf(path) {
  return JSON.parse(await readFile(path, "utf8")).schemaVersion ?? null;
}

// Keep only the test project states. The surrounding guest profile is disposable.
async function retainRestored(name, project) {
  const file = join(out, name);
  await writeFile(file, JSON.stringify(project, null, 2) + "\n", { flag: "wx" });
  return sha256File(file);
}

const receipt = { action, shellSha256: await sha256File(exe), startedUtc: new Date().toISOString(), steps: [],
  passed: false };
const step = (name, detail = {}) => receipt.steps.push({ name, atUtc: new Date().toISOString(), ...detail });
await mkdir(out, { recursive: true });
await mkdir(fixtures, { recursive: true });
await mkdir(profile, { recursive: true });

let app;
try {
  if (action === "seed") {
    for (const name of fixtureNames) await copyFile(join(root, "docs/vp18-fixtures", name), join(fixtures, name));
    // The native still path requires visible terrain. Reuse the tracked DEM fixture and its relative files.
    // This older fixture requires Save As. Keep the input intact and use the candidate's new file.
    app = await launch("seed");
    await ready(app.cdp);
    const opened = await invoke(app.cdp, "open_project", { path: join(fixtures, "A.studio3d") });
    const edited = await setExposure(app.cdp, opened, savedExposure);
    const saved = await invoke(app.cdp, "save_project", { path: projectPath, exclusive: true, sessionId: edited.sessionId,
      expectedSequence: edited.projectSequence });
    step("saved-by-candidate", { exposure: savedExposure, schemaVersion: await schemaOf(projectPath) });
    await setExposure(app.cdp, saved, unsavedExposure);
    const snapshot = await invoke(app.cdp, "autosave_now");
    const listed = (await invoke(app.cdp, "list_recovery")).find(row => row.id === snapshot?.id);
    assert.ok(listed && listed.projectId === opened.project.id, "The candidate did not create a restorable autosave");
    await copyFile(listed.path, join(out, "candidate.autosave"));
    step("autosave-by-candidate", { snapshot: listed.id, exposure: unsavedExposure });
    await closeProject(app.cdp);
    const tracked = [...fixtureNames.map(name => join(fixtures, name)), projectPath, listed.path];
    receipt.seed = { projectId: opened.project.id, snapshot: listed, savedExposure, unsavedExposure,
      candidateSchemaVersion: await schemaOf(projectPath), files: await hashes(tracked) };
    await writeFile(statePath, JSON.stringify(receipt.seed, null, 2) + "\n");
  } else {
    const seed = JSON.parse(await readFile(statePath, "utf8"));
    const before = await hashes(Object.keys(seed.files));
    receipt.hashesBefore = before;
    receipt.fixtureHashesBefore = Object.entries(seed.files).every(([path, hash]) => before[path] === hash);
    assert.ok(receipt.fixtureHashesBefore, "Fixture or recovery files changed during the rollback installation");
    app = await launch("rehearse");
    await ready(app.cdp);
    const shell = await invoke(app.cdp, "shell_info").catch(() => null);
    step("previous-release-started", { shell });

    // Recover the candidate's autosave first. A later autosave of the same file may legitimately supersede it.
    const candidateRecovery = (await invoke(app.cdp, "list_recovery")).find(row => row.id === seed.snapshot.id);
    assert.ok(candidateRecovery, "The previous release cannot list the candidate's autosave");
    const candidateRestored = await invoke(app.cdp, "restore_recovery", { id: candidateRecovery.id,
      withSessionId: true, expectedSession: null });
    assert.equal(candidateRestored.project.id, seed.projectId);
    assert.equal(candidateRestored.project.render.exposure, seed.unsavedExposure,
      "The candidate's autosave lost its unsaved edit after rollback");
    await closeProject(app.cdp);
    step("restored-candidate-autosave", { snapshot: candidateRecovery.id,
      projectSha256: await retainRestored("candidate-restored.json", candidateRestored.project) });

    // Open: the previous release must read the project the candidate wrote.
    const opened = await invoke(app.cdp, "open_project", { path: projectPath });
    assert.equal(opened.project.id, seed.projectId);
    assert.equal(opened.project.render.exposure, seed.savedExposure, "Previous release lost the candidate's saved edit");
    step("opened-candidate-project", { exposure: opened.project.render.exposure });

    // Edit and render.
    // Keep the original project untouched. A small export also exercises software-only guests.
    const dimensions = process.env.FORGE3D_ROLLBACK_SMALL_STILL === "1" ? { width: 160, height: 144 } : {};
    if (process.env.FORGE3D_ROLLBACK_DEPTH === "1") {
      dimensions.stillAov = { albedo: false, normal: false, depth: true };
    }
    const edited = await setExposure(app.cdp, opened, previousEdit, dimensions);
    step("edited", { exposure: previousEdit, ...dimensions });
    const engine = await invoke(app.cdp, "forge3d_probe", { force: false });
    assert.ok(engineEnv.FORGE3D_VERIFY_WHEEL, "Specify the qualified previous wheel");
    const wheelSha256 = await sha256File(engineEnv.FORGE3D_VERIFY_WHEEL);
    if (engine.identity) {
      assert.equal(engine.identity.wheelSha256, wheelSha256, "Previous wheel mismatch");
    } else {
      // The pinned historical shell reports the interpreter and version only. Check the same
      // isolated import environment against the bytes inside the qualified wheel.
      assert.ok(engine.available, engine.detail);
      assert.equal(resolve(engine.python).toLowerCase(), resolve(engineEnv.FORGE3D_STUDIO_PYTHON).toLowerCase());
      const check = spawnSync(engineEnv.FORGE3D_STUDIO_PYTHON, ["-c", [
        "import hashlib, json, os, zipfile, pathlib, forge3d, forge3d._forge3d as native",
        "path = pathlib.Path(native.__file__).resolve()",
        "member = path.relative_to(pathlib.Path(os.environ['PYTHONPATH']).resolve()).as_posix()",
        "digest = hashlib.sha256(path.read_bytes()).hexdigest()",
        "with zipfile.ZipFile(os.environ['FORGE3D_VERIFY_WHEEL']) as wheel:",
        "    if hashlib.sha256(wheel.read(member)).hexdigest() != digest: raise ValueError('Native binary mismatch')",
        "print(json.dumps(dict(version=forge3d.__version__, member=member, sha256=digest)))",
      ].join("\n")], { cwd: dirname(exe), env: { ...process.env, ...engineEnv, FORGE3D_NO_BOOTSTRAP: "1" },
        encoding: "utf8", windowsHide: true, timeout: 120000 });
      assert.equal(check.status, 0, check.stderr);
      const control = JSON.parse(check.stdout.trim().split("\n").at(-1));
      assert.equal(engine.packageVersion, control.version);
      step("previous-engine-environment", { wheelSha256, control, status: engine });
    }
    const stillPath = join(out, "rollback-still.png");
    const still = await invoke(app.cdp, "render_still", { path: stillPath, view: null, sessionId: edited.sessionId,
      expectedSequence: edited.projectSequence, expectedEngineFingerprint: engine.identity?.fingerprint });
    assert.ok((await stat(stillPath)).size > 0, "Rendered still is empty");
    assert.equal(still.width, edited.project.render.width);
    assert.equal(still.height, edited.project.render.height);
    if (dimensions.stillAov) assert.equal(edited.project.render.stillAov.depth, true);
    step("rendered", { width: still.width, height: still.height, sha256: await sha256File(stillPath),
      engine: engine.identity ?? null, readiness: engine.readiness ?? null });

    // Save a copy. The original written by the candidate must stay byte-identical.
    const latest = await invoke(app.cdp, "project_state");
    await invoke(app.cdp, "save_project", { path: copyPath, exclusive: true, sessionId: latest.sessionId,
      expectedSequence: latest.projectSequence });
    assert.equal(await sha256File(projectPath), seed.files[projectPath], "Save a copy rewrote the original");
    step("saved-copy", { path: copyPath, sha256: await sha256File(copyPath), schemaVersion: await schemaOf(copyPath) });

    // Crash with unsaved work.
    const copyState = await invoke(app.cdp, "project_state");
    await setExposure(app.cdp, copyState, crashExposure);
    const crashSnapshot = await invoke(app.cdp, "autosave_now");
    assert.ok(crashSnapshot?.id, "No autosave before the crash");
    const crashEntry = (await invoke(app.cdp, "list_recovery")).find(row => row.id === crashSnapshot.id);
    assert.ok(crashEntry && crashEntry.projectId === seed.projectId, "No recovery file for the edited copy");
    const crashFile = join(out, "crash.autosave");
    await copyFile(crashEntry.path, crashFile);
    const crashHash = await sha256File(crashFile);
    // Terminate only this driver's verified shell. Never target unrelated processes with the same image name.
    assert.ok(Number.isSafeInteger(app.pid) && app.pid > 0, "Missing test shell PID");
    const killed = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; $p=Get-Process -Id $env:QA_PID; " +
      "if ($p.Path -ne $env:QA_SHELL) {throw 'Unexpected test process'}; $p.Kill(); $p.WaitForExit()"],
      { encoding: "utf8", windowsHide: true, timeout: 30000,
        env: { ...process.env, QA_PID: String(app.pid), QA_SHELL: exe } });
    assert.equal(killed.status, 0, `Could not terminate Studio: ${killed.stdout}${killed.stderr}`);
    await delay(2_000);
    await app.close().catch(() => {});
    app = undefined;
    step("crashed", { snapshot: crashSnapshot.id, terminated: basename(exe), sha256: crashHash });

    // Recover after the crash.
    app = await launch("recover");
    await ready(app.cdp);
    const recoveries = await invoke(app.cdp, "list_recovery");
    const afterCrash = recoveries.find(row => row.id === crashSnapshot.id);
    assert.ok(afterCrash, "The crash autosave was lost");
    assert.equal(await sha256File(afterCrash.path), crashHash, "Recovery file changed after terminating Studio");
    const restored = await invoke(app.cdp, "restore_recovery", { id: afterCrash.id, withSessionId: true,
      expectedSession: null });
    assert.equal(restored.project.render.exposure, crashExposure, "Crash recovery lost the unsaved edit");
    await closeProject(app.cdp);
    step("recovered", { crashSnapshot: afterCrash.id,
      projectSha256: await retainRestored("crash-restored.json", restored.project) });

    // The candidate's snapshot file was checked before launch and restored above; autosave may prune it since.
    const durable = Object.keys(seed.files).filter(path => path !== seed.snapshot.path);
    const after = await hashes(durable);
    receipt.durableHashesAfter = after;
    receipt.fixtureHashesAfter = durable.every(path => after[path] === seed.files[path]);
    receipt.changedFixtures = durable.filter(path => after[path] !== seed.files[path]);
    assert.ok(receipt.fixtureHashesAfter, `Fixture hashes changed: ${receipt.changedFixtures.join(", ")}`);
    await copyFile(projectPath, join(out, basename(projectPath)));
    await copyFile(copyPath, join(out, basename(copyPath)));
    receipt.rehearsal = { opened: true, edited: true, rendered: true, savedCopy: true, crashRecovered: true,
      candidateRecoveryRestored: true, candidateSchemaVersion: seed.candidateSchemaVersion };
  }
  receipt.passed = true;
} catch (error) {
  receipt.error = String(error?.stack ?? error);
  throw error;
} finally {
  await app?.close().catch(() => {});
  receipt.finishedUtc = new Date().toISOString();
  await writeFile(join(out, `rollback-${action}.json`), JSON.stringify(receipt, null, 2) + "\n");
}
