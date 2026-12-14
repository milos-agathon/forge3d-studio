/**
 * Phase A03: Drive the REAL extracted Studio shell (`forge3d-studio-shell.exe`)
 * to render Swiss Alps and Bryce Canyon stills at 320x240 through Studio's actual
 * Rust export path (`commands.rs::render_still`, `OutputManifest`, `StillOutput`,
 * `still_sidecar`, `validate_destination`), verify engine identity, retry exact
 * same output paths for collision refusal, and confirm all 4 file hashes remain
 * unchanged per lane.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchStudio } from "../vp03/desktop.mjs";

const [extractedOfflineDir, pythonExe, laneRoot, expectedVersion, laneName, outDir] = process.argv.slice(2);
if (!extractedOfflineDir || !pythonExe || !laneRoot || !expectedVersion || !laneName || !outDir) {
  throw new Error("Usage: node a03_studio_stills.mjs <extractedOfflineDir> <pythonExe> <laneRoot> <expectedVersion> <laneName> <outDir>");
}

const sha = async file => {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest("hex");
};

function hasAncestorForge3d(dir, depth = 6) {
  let cur = resolve(dir);
  for (let i = 0; i < depth; i++) {
    if (existsSync(join(cur, "python", "forge3d", "__init__.py"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function neutralTempBase() {
  const candidates = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Temp"),
    process.env.USERPROFILE && join(process.env.USERPROFILE, "AppData", "Local", "Temp"),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (existsSync(cand) && !hasAncestorForge3d(cand)) return cand;
  }
  throw new Error("Could not find a neutral temp directory free of ancestor forge3d checkouts");
}

const outAbs = resolve(outDir);
await mkdir(outAbs, { recursive: true });

const neutralBase = neutralTempBase();
const launchRoot = await mkdtemp(join(neutralBase, `forge3d-phase-a-stills-${laneName}-`));
const profileDir = join(launchRoot, "profile");
const stageDir = join(launchRoot, "program");
const exportsDir = join(launchRoot, "exports");
const runDir = join(launchRoot, "run");
await Promise.all([profileDir, stageDir, exportsDir].map(d => mkdir(d, { recursive: true })));

const sourceShell = join(resolve(extractedOfflineDir), "forge3d-studio-shell.exe");
const stagedShell = join(stageDir, "forge3d-studio-shell.exe");
await copyFile(sourceShell, stagedShell);
const shellSha256 = await sha(stagedShell);

// Stage the bundled starter files used by Swiss and Bryce from the extracted Offline payload.
const starterAssets = [
  "assets/tif/switzerland_dem.tif",
  "assets/tif/Bryce_Canyon_1024.tif",
  "assets/tif/Bryce_Canyon_naip.tif",
];
const stagedAssetHashes = {};
for (const rel of starterAssets) {
  const src = join(resolve(extractedOfflineDir), rel);
  const dst = join(stageDir, rel);
  await mkdir(dirname(dst), { recursive: true });
  await copyFile(src, dst);
  stagedAssetHashes[rel] = await sha(dst);
}

// Configure exact lane environment for the Studio shell process.
process.env.FORGE3D_STUDIO_PROFILE_DIR = profileDir;
process.env.FORGE3D_STUDIO_PYTHON = resolve(pythonExe);
process.env.PYTHONPATH = resolve(laneRoot);
process.env.PYTHONNOUSERSITE = "1";
process.env.FORGE3D_NO_BOOTSTRAP = "1";
const sysRoot = process.env.SystemRoot || "C:\\Windows";
process.env.PATH = `${sysRoot}\\System32;${sysRoot}`;

const studio = await launchStudio({
  packaged: true,
  shell: stagedShell,
  root: stageDir,
  dir: runDir,
  origin: new URL("http://127.0.0.1:5840/"),
  endpoint: new URL("http://127.0.0.1:0/"),
});

try {
  const { cdp } = studio;
  const evalPage = src => cdp.evaluate(src);
  let callSeq = 0;
  const invokeRaw = async (cmd, args = {}, timeoutMs = 180_000) => {
    const slot = `__phaseACall_${++callSeq}`;
    await evalPage(`(() => {
      window[${JSON.stringify(slot)}] = { done: false };
      window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})
        .then(value => { window[${JSON.stringify(slot)}] = { done: true, ok: true, value }; })
        .catch(err => { window[${JSON.stringify(slot)}] = { done: true, ok: false, error: typeof err === "string" ? err : JSON.stringify(err) }; });
    })()`);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const state = await evalPage(`window[${JSON.stringify(slot)}]`);
      if (state && state.done) {
        await evalPage(`delete window[${JSON.stringify(slot)}]`);
        return state;
      }
      await delay(200);
    }
    throw new Error(`Tauri command ${cmd} timed out after ${timeoutMs}ms`);
  };
  const invoke = async (cmd, args = {}, timeoutMs = 180_000) => {
    const res = await invokeRaw(cmd, args, timeoutMs);
    if (!res.ok) throw new Error(`Tauri command ${cmd} failed: ${res.error}`);
    return res.value;
  };
  const invokeExpectErr = (cmd, args = {}, timeoutMs = 180_000) => invokeRaw(cmd, args, timeoutMs);

  // Wait until Tauri IPC bridge is ready
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const ready = await evalPage("Boolean(window.__TAURI_INTERNALS__?.invoke)");
    if (ready) break;
    await delay(100);
  }
  assert.equal(await evalPage("Boolean(window.__TAURI_INTERNALS__?.invoke)"), true, "Tauri IPC not ready");

  // Strictly verify Studio probed the exact intended interpreter and engine version
  const engine = await invoke("forge3d_probe", { force: true });
  assert.equal(engine.available, true, `Studio engine probe failed: ${engine.detail}`);
  assert.equal(
    engine.packageVersion,
    expectedVersion,
    `Studio loaded wrong engine version: expected ${expectedVersion}, got ${engine.packageVersion} (${engine.detail})`
  );
  assert.equal(
    resolve(engine.python).toLowerCase(),
    resolve(pythonExe).toLowerCase(),
    `Studio used unexpected python: ${engine.python}`
  );

  const scenes = {};
  let currentState = await invoke("project_state");
  for (const preset of ["swiss", "bryce"]) {
    // 1. Create starter project via Studio's real `new_project` command
    const newArgs = {
      name: preset === "swiss" ? "Swiss Alps A03" : "Bryce Canyon A03",
      preset,
    };
    if (currentState) {
      newArgs.expectedSession = currentState.sessionId;
      newArgs.expectedSequence = currentState.projectSequence;
      newArgs.decision = { kind: "discard", target: { action: "new", name: newArgs.name, preset } };
    }
    const created = await invoke("new_project", newArgs);
    assert.ok(created && created.sessionId, `new_project failed for ${preset}`);

    // 2. Set render dimensions to 320x240 via Studio's real `apply_command`
    const updatedRender = { ...created.project.render, width: 320, height: 240 };
    const edited = await invoke("apply_command", {
      command: { type: "setRenderSettings", render: updatedRender },
      sessionId: created.sessionId,
      expectedSequence: created.snapshotSequence,
    });
    const state = edited?.state ?? (await invoke("project_state"));
    currentState = state;
    assert.equal(state.project.render.width, 320);
    assert.equal(state.project.render.height, 240);

    // 3. Export still via Studio's REAL Rust `commands.rs::render_still`
    const destPng = join(exportsDir, `${preset}-still.png`);
    const destJson = join(exportsDir, `${preset}-still.json`);
    const frame = await invoke("render_still", {
      path: destPng,
      view: null,
      sessionId: state.sessionId,
      exclusive: true,
      expectedSequence: state.snapshotSequence,
    });
    assert.equal(frame.width, 320, `${preset}: render_still frame width mismatch`);
    assert.equal(frame.height, 240, `${preset}: render_still frame height mismatch`);
    assert.equal(existsSync(destPng), true, `${preset}: PNG missing after render_still`);
    assert.equal(existsSync(destJson), true, `${preset}: JSON sidecar missing after render_still`);

    const pngShaBefore = await sha(destPng);
    const jsonShaBefore = await sha(destJson);

    // 4. Retry EXACT same path via Studio's REAL `commands.rs::render_still` -> MUST refuse collision
    const retry = await invokeExpectErr("render_still", {
      path: destPng,
      view: null,
      sessionId: state.sessionId,
      exclusive: true,
      expectedSequence: state.snapshotSequence,
    });
    assert.equal(retry.ok, false, `${preset}: Studio render_still did NOT refuse collision!`);
    assert.match(
      String(retry.error),
      /already exists/i,
      `${preset}: unexpected collision error message: ${retry.error}`
    );

    const pngShaAfter = await sha(destPng);
    const jsonShaAfter = await sha(destJson);
    assert.equal(pngShaAfter, pngShaBefore, `${preset}: PNG hash changed after collision retry!`);
    assert.equal(jsonShaAfter, jsonShaBefore, `${preset}: JSON sidecar hash changed after collision retry!`);

    // 5. Copy Studio-produced PNG and JSON sidecar into retained evidence dir
    const retainedPng = join(outAbs, `${preset}-still.png`);
    const retainedJson = join(outAbs, `${preset}-still.json`);
    await copyFile(destPng, retainedPng);
    await copyFile(destJson, retainedJson);
    assert.equal(await sha(retainedPng), pngShaBefore);
    assert.equal(await sha(retainedJson), jsonShaBefore);

    const sidecarObj = JSON.parse(await readFile(retainedJson, "utf8"));
    scenes[preset] = {
      preset,
      sessionId: state.sessionId,
      revision: state.revision,
      requestedRenderSettings: state.project.render,
      expectedProjectTerrainName: state.project.assets.find(a => a.kind === "dem")?.path ?? null,
      frameResult: {
        width: frame.width,
        height: frame.height,
        ms: frame.ms,
        renderPath: frame.renderPath,
        temporal: frame.temporal,
        outputFiles: frame.outputFiles,
      },
      pngPath: retainedPng,
      jsonPath: retainedJson,
      pngSha256Before: pngShaBefore,
      pngSha256After: pngShaAfter,
      jsonSha256Before: jsonShaBefore,
      jsonSha256After: jsonShaAfter,
      collisionRefusedByStudioShell: true,
      collisionError: retry.error,
      allHashesUnchanged: pngShaBefore === pngShaAfter && jsonShaBefore === jsonShaAfter,
      sidecar: sidecarObj,
    };
  }

  const report = {
    lane: laneName,
    expectedVersion,
    shellSourcePath: sourceShell,
    shellSha256,
    stagedAssetHashes,
    engineProbeFromStudio: engine,
    scenes,
  };
  await writeFile(join(outAbs, "studio-stills-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    ok: true,
    lane: laneName,
    shellSha256,
    engineVersion: engine.packageVersion,
    adapter: engine.adapter,
    swissCollisionRefused: scenes.swiss.collisionRefusedByStudioShell,
    bryceCollisionRefused: scenes.bryce.collisionRefusedByStudioShell,
  }));
} finally {
  await studio.close();
  // Keep a copy of the shell logs for audit, then clean up launch sandbox
  try {
    await copyFile(join(runDir, "shell.log"), join(outAbs, "studio-shell.log"));
    await copyFile(join(runDir, "shell.err"), join(outAbs, "studio-shell.err"));
  } catch {}
  await rm(launchRoot, { recursive: true, force: true }).catch(() => {});
}
