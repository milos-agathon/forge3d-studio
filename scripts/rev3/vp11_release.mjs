// Adapted from the earlier Studio Phase F qualification procedure vp11_release.mjs.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "../vp03/identity.mjs";
import { desktopRelease, observeReleaseViewport } from "../vp30-33/release.mjs";
import { until } from "../viewport-desktop.mjs";

// The observer holds references to objects from the packaged bundle. No scene,
// elevation or pick values are supplied by the test. Remove the breakpoint
// before any input, timer or readback assertion.
function connectCursor(field) {
  const view = window.vpReleaseViewport;
  if (field) {
    const { runtime, Raycaster } = view;
    const three = { Raycaster, Vector3: runtime.camera.position.constructor };
    window.__vp01FieldDiagnostics = () => ({ runtime, three });
  } else {
    window.forge3dViewportDiagnostics = () => {
      const pick = performance.getEntriesByName("forge3d:display:pick").at(-1)?.detail;
      const frame = performance.getEntriesByName("forge3d:display:present").at(-1)?.detail;
      return {
        terrainViewport: view.terrain, frame: view.frame, runtime: null,
        setOrbitPose: (eye, aim) => view.setPose(eye, aim),
        queryTerrain: (x, z) => view.terrain.queryTerrain(view.frame, x, z),
        lastPick: pick && pick.generation === frame?.generation && frame.projectGeneration === view.frame.projectGeneration
          ? { pixel: pick.pixel, hit: pick.hit } : undefined,
      };
    };
  }
  // With the release CSP WebView2 can fall back to postMessage. Observe
  // command dispatch exactly once, before the transport is chosen.
  const tauri = window.__TAURI_INTERNALS__;
  const original = tauri.invoke;
  const calls = [];
  if (window.chrome?.webview) {
    const webview = window.chrome.webview;
    const post = webview.postMessage;
    webview.postMessage = function(message) {
      let ipc;
      try { ipc = typeof message === "string" ? JSON.parse(message) : message; } catch { /* WebView service message */ }
      if (ipc?.cmd === "set_selection") calls.push({ cmd: ipc.cmd, args: ipc.payload });
      return post.call(this, message);
    };
  }
  const fetchCalls = probe.calls;
  // A command dispatched over fetch may retry via WebView messaging. Only
  // count the successful transport for the selection comparison.
  window.vp11SelectionCalls = () => calls.length ? calls : fetchCalls.filter(c => c.cmd === "set_selection");
  if (tauri.invoke !== original) throw Error("The native command bridge changed during observation");
}

export async function openFixture(cdp, entry, field, path) {
  const ready = await observeReleaseViewport(cdp, entry, field, { cursor: true });
  await cdp.evaluate(`(async () => {
    localStorage.setItem("studio.viewport.mapGrid","0");
    const api = window.__TAURI_INTERNALS__;
    const s = ${field} ? null : await api.invoke("project_state");
    const guard = s ? { expectedSession:s.sessionId, expectedSequence:s.projectSequence,
      ...(s.dirty ? { decision:{kind:"discard",target:{action:"open",path:${JSON.stringify(path)}}} } : {}) } : {};
    await api.invoke("open_project", { path: ${JSON.stringify(path)}, ...guard });
    window.leaving = true;
  })()`);
  await cdp.send("Page.reload", { ignoreCache:true });
  await until(cdp, "!window.leaving && !!window.releaseViewport && !!document.querySelector('.viewport')");
  await ready();
  await cdp.evaluate(`(${connectCursor})(${field})`);
}

export async function releaseCursor(config, run) {
  const { out, report, role } = config;
  const field = role === "field";
  const profile = join(out, role + "-profile");
  await mkdir(profile);
  const env = { FORGE3D_STUDIO_PROFILE_DIR: profile };
  if (field) {
    env.PYTHONPATH = process.env.FORGE3D_E03_FIELD_PYTHONPATH;
    env.FORGE3D_VERIFY_WHEEL = process.env.FORGE3D_E03_FIELD_VERIFY_WHEEL;
    assert.ok(env.PYTHONPATH && env.FORGE3D_VERIFY_WHEEL, "Supply the qualified Field runtime");
  }
  const wheel = env.FORGE3D_VERIFY_WHEEL ?? process.env.FORGE3D_VERIFY_WHEEL;
  const digest = sha256(await readFile(wheel));
  if (field) assert.equal(digest, "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5");
  report[role + "WheelSha256"] = digest;
  await desktopRelease({ ...config, env, traceAssets:true, beforeReload: cdp =>
    cdp.send("Page.addScriptToEvaluateOnNewDocument", { source:"performance.mark('forge3d:trace:display')" }) },
  async (cdp, { entry, trace }) => {
    try {
      await run(cdp, field, entry);
      const data = await trace();
      assert.deepEqual(data.uncaught, []);
      assert.deepEqual(data.errors, []);
      if (!field) assert.ok(data.contexts.some(c=>c.name === "webgpu" && c.result));
    } catch (error) {
      report[role + "Failure"] = { error:String(error.stack) };
      report[role + "Failure"].state = await cdp.evaluate(`({
        text:document.body.innerText, viewport:document.querySelector(".viewport")?.getBoundingClientRect()?.toJSON(),
        backend:document.querySelector("[data-viewport-backend]")?.textContent,
        hover:window.hoverSamples?.slice(-3), events:window.probe?.trace?.slice(-8),
        calls:window.probe?.calls?.slice(-4), marks:performance.getEntriesByType("mark").slice(-3).map(m => m.toJSON())
      })`).catch(() => undefined);
      throw error;
    }
  });
}
