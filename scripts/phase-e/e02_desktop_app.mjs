/**
 * Phase E (E02) Extracted Standard & Offline Desktop App Verification.
 *
 * Launches extracted Standard and Offline shells outside the repo in fresh
 * disposable profiles and verifies:
 * 1. Offline: opens Empty without internet; creates, saves, closes, and reopens
 *    all 5 starter scenes using only bundled local assets (zero network).
 * 2. Standard: opens Empty without internet (fresh cache); verifies exact
 *    download sizes for all 5 starters; exercises Swiss Alps download + shared
 *    Swiss DEM reuse (switzerland-land-cover drops to exactly 234,276,875 B);
 *    verifies all eight downloaded digests, preserves the open project,
 *    rejects an exact-size corrupt transfer and opens cached starters offline.
 */
import assert from "node:assert/strict";
import { copyFile, mkdir, open, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { throttledGitHubProxy } from "./starter_relay.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const { values } = parseArgs({
  options: {
    "standard-exe": { type: "string" },
    "offline-exe": { type: "string" },
    "python": { type: "string" },
    "wheel-dir": { type: "string" },
    "verify-wheel": { type: "string" },
    "payload-report": { type: "string" },
    "tested-frontend": { type: "string" },
    out: { type: "string" },
    "skip-live-download": { type: "boolean", default: false },
  },
});

assert.ok(values["standard-exe"] && values["offline-exe"] && values.out && values["payload-report"] && values["tested-frontend"],
  "Supply --standard-exe, --offline-exe, --payload-report, --tested-frontend and --out");

const standardExe = resolve(values["standard-exe"]);
const offlineExe = resolve(values["offline-exe"]);
const out = resolve(values.out);
await mkdir(out, { recursive: true });
const payload = JSON.parse(await readFile(values["payload-report"], "utf8"));
const expectedFrontend = payload.frontendHashes;
const testedHtmlPath = join(resolve(values["tested-frontend"]), "index.html");
assert.equal(await sha256File(testedHtmlPath), expectedFrontend["index.html"]);
const testedHtml = await readFile(testedHtmlPath, "utf8");
const pinnedAssets = Object.entries(payload.variants.find(item => item.variant === "Offline").files)
  .filter(([path]) => path.startsWith("assets/"));
assert.equal(pinnedAssets.length, 8);

const engineEnv = {
  FORGE3D_NO_BOOTSTRAP: "1",
  PYTHONNOUSERSITE: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  ...(values.python ? { FORGE3D_STUDIO_PYTHON: resolve(values.python) } : {}),
  ...(values["wheel-dir"] ? { PYTHONPATH: resolve(values["wheel-dir"]) } : {}),
  ...(values["verify-wheel"] ? { FORGE3D_VERIFY_WHEEL: resolve(values["verify-wheel"]) } : {}),
};

const offlineNetwork = {
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  ALL_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "",
};

async function discardClose(cdp) {
  const cur = await invoke(cdp, "project_state");
  if (!cur) return;
  await invoke(cdp, "close_project", {
    withSessionId: true,
    expectedSession: cur.sessionId,
    expectedSequence: cur.projectSequence,
    decision: { kind: "discard", target: { action: "close" } },
  });
}

const ALL_FIVE_STARTERS = [
  "swiss",
  "swiss-landcover",
  "bryce",
  "fuji-labels",
  "luxembourg-rail",
];

async function withExtractedApp({ exe, profileDir, outDir, extraEnv = {} }, fn) {
  await mkdir(profileDir, { recursive: true });
  await mkdir(dirname(outDir), { recursive: true });
  const prevProfile = process.env.FORGE3D_STUDIO_PROFILE_DIR;
  const savedEnv = {};
  const mergedEnv = { ...engineEnv, FORGE3D_STUDIO_DEM: undefined, ...extraEnv };
  for (const [k, v] of Object.entries(mergedEnv)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  process.env.FORGE3D_STUDIO_PROFILE_DIR = profileDir;
  let app;
  try {
    app = await launchStudio({
      shell: exe,
      root: dirname(exe),
      endpoint: new URL("http://127.0.0.1:0"),
      dir: outDir,
      blocked: true,
      packaged: true,
    });
    await until(app.cdp, "!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector('.menu__button, .empty-state, .launch')");
    return await fn(app.cdp);
  } finally {
    await app?.close();
    if (prevProfile === undefined) delete process.env.FORGE3D_STUDIO_PROFILE_DIR;
    else process.env.FORGE3D_STUDIO_PROFILE_DIR = prevProfile;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function checkPackagedFrontend(cdp) {
  const files = Object.keys(expectedFrontend);
  assert.ok(files.includes("index.html") && files.some(path => path.endsWith(".wasm")));
  const hashes = await cdp.evaluate(`(async () => {
    const observed = {};
    let markupMatches;
    for (const path of ${JSON.stringify(files)}) {
      const response = await fetch("/" + path.split("/").map(encodeURIComponent).join("/"), { cache: "no-store" });
      if (!response.ok) throw Error(path + " returned " + response.status);
      const body = await response.arrayBuffer();
      const hash = await crypto.subtle.digest("SHA-256", body);
      observed[path] = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
      if (path === "index.html") {
        // Tauri serializes HTML during embedding for CSP. Compare parsed markup
        // with the independent Vite output and retain the actual response hash.
        const parse = html => {
          const doc = new DOMParser().parseFromString(html, "text/html");
          return [doc.doctype?.name, doc.documentElement.outerHTML];
        };
        const expected = parse(${JSON.stringify(testedHtml)});
        const actual = parse(new TextDecoder().decode(body));
        markupMatches = JSON.stringify(actual) === JSON.stringify(expected);
        if (!markupMatches) throw Error("Embedded index document differs: " + JSON.stringify({ expected, actual }));
      }
    }
    return { observed, markupMatches };
  })()`);
  assert.equal(hashes.markupMatches, true);
  const mismatches = files.filter(path => path !== "index.html" && hashes.observed[path] !== expectedFrontend[path]);
  assert.deepEqual(mismatches, [], "Embedded frontend differs from the independently built frontend");
  return hashes;
}

function assertStarterIds(presets) {
  assert.deepEqual(presets.map(preset => preset.id).sort(), [...ALL_FIVE_STARTERS].sort());
}

async function filesUnder(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
    .catch(error => { if (error.code === "ENOENT") return []; throw error; });
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

async function corruptTransfer() {
  const profileDir = join(out, "profiles", "corrupt-transfer");
  const cache = join(profileDir, "starter-data", "v1");
  assert.deepEqual(await filesUnder(cache), [], "Corrupt-transfer profile must start with an empty cache");
  const id = "swiss";
  const relay = await throttledGitHubProxy();
  try {
    return await withExtractedApp({
      exe: standardExe, profileDir, outDir: join(out, "logs", "corrupt-transfer"),
      extraEnv: { HTTPS_PROXY: relay.address, ALL_PROXY: relay.address, NO_PROXY: "" },
    }, async cdp => {
      const catalog = async () => (await invoke(cdp, "scene_presets", { availabilityOnly: true })).find(p => p.id === id);
      const before = await catalog();
      assert.equal(before.available, false);
      assert.equal(before.downloadBytes, 29_156_558);
      const project = await invoke(cdp, "new_project", { name: "Corrupt Transfer Guard", preset: "empty" });
      const result = invoke(cdp, "download_starter", { id }).then(() => null, error => String(error));
      let stagedBytes = 0;
      let changedByte;
      try {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const files = await filesUnder(cache);
          assert.ok(files.every(file => file.endsWith(".part")), "Transfer published before verification");
          if (relay.traffic.paused && files.length === 1) {
            stagedBytes = (await stat(files[0])).size;
            if (stagedBytes > 65_536 && stagedBytes < before.downloadBytes) {
              const file = await open(files[0], "r+");
              try {
                const byte = Buffer.alloc(1);
                assert.equal((await file.read(byte, 0, 1, 0)).bytesRead, 1);
                changedByte = [byte[0], byte[0] ^ 0x80];
                byte[0] = changedByte[1];
                assert.equal((await file.write(byte, 0, 1, 0)).bytesWritten, 1);
                await file.sync();
              } finally { await file.close(); }
              break;
            }
          }
          if (relay.traffic.upstreamError) throw Error(`GitHub transport failed: ${relay.traffic.upstreamError}`);
          await delay(50);
        }
        assert.ok(changedByte, "Did not inject a bad byte into the staged in-flight file");
      } finally { relay.release(); }
      const error = await result;
      assert.match(error ?? "", /Starter file failed size or SHA-256 verification/);
      assert.equal(relay.traffic.connectRequests, 1);
      assert.ok(relay.traffic.tunneledBytes >= before.downloadBytes);
      const after = await catalog();
      assert.equal(after.available, false);
      assert.equal(after.downloadBytes, before.downloadBytes);
      assert.deepEqual(await filesUnder(cache), [], "Rejected transfer left published or partial data");
      const current = await invoke(cdp, "project_state");
      assert.equal(current.sessionId, project.sessionId);
      assert.deepEqual(current.project, project.project);
      await discardClose(cdp);
      return { transport: "real system curl over HTTPS", injection: "mutated the partial file while the TLS relay was paused",
        stagedBytes, changedByte, error, retryBytes: after.downloadBytes, publishedFiles: 0, partialFiles: 0, ...relay.traffic };
    });
  } finally { await relay.close(); }
}

const summary = {
  requirement: "E02-desktop",
  offline: {},
  standard: {},
  passed: false,
};

// ---------------------------------------------------------------------------
// 1. Offline extracted app: Empty without internet + all 5 starters locally
// ---------------------------------------------------------------------------
console.log("[E02-desktop] Testing extracted Offline app ...", offlineExe);
const offlineProfile = join(out, "profiles", "offline");
const offlineSaves = join(out, "saves", "offline");
await mkdir(offlineSaves, { recursive: true });

await withExtractedApp({ exe: offlineExe, profileDir: offlineProfile, outDir: join(out, "logs", "offline"),
  extraEnv: offlineNetwork }, async cdp => {
  summary.offline.frontend = await checkPackagedFrontend(cdp);
  const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
  console.log("[E02-desktop] Offline presets:", presets.map(p => `${p.id}(avail=${p.available},dl=${p.downloadBytes})`).join(", "));
  const presetIds = presets.map(p => p.id);
  summary.offline.presets = presets.map(p => ({ id: p.id, available: p.available, downloadBytes: p.downloadBytes }));
  assertStarterIds(presets);
  for (const p of presets) {
    assert.equal(p.available, true, `Offline starter ${p.id} must be locally available`);
    assert.equal(p.downloadBytes ?? null, null, `Offline starter ${p.id} must require 0 download bytes`);
  }

  // Open Empty project without internet
  const emptyState = await invoke(cdp, "new_project", { name: "Offline Empty", preset: "empty" });
  assert.equal(emptyState.project.name, "Offline Empty");
  assert.ok(!emptyState.project.scene.objects.some(item => item.kind.type === "terrain"));
  summary.offline.emptyOpened = true;
  await discardClose(cdp);

  // Create, save, close, reopen all 5 starters
  const starterResults = {};
  for (const p of presets) {
    console.log(`[E02-desktop] Offline starter ${p.id} ...`);
    const created = await invoke(cdp, "new_project", { name: `Offline ${p.id}`, preset: p.id });
    assert.ok(created.project.scene.objects.length > 0, `Starter ${p.id} created empty scene`);
    const savePath = join(offlineSaves, `${p.id}.studio3d`);
    const saved = await invoke(cdp, "save_project", { path: savePath, sessionId: created.sessionId });
    const savedSha = await sha256File(savePath);
    await discardClose(cdp);
    const reopened = await invoke(cdp, "open_project", { path: savePath });
    assert.equal(reopened.project.name, created.project.name);
    await discardClose(cdp);
    starterResults[p.id] = { opened: true, saved: true, reopened: true, sha256: savedSha };
  }
  summary.offline.starters = starterResults;
  summary.offline.starterIds = presetIds;
  summary.offline.passed = true;
});

// ---------------------------------------------------------------------------
// 2. Standard extracted app: Empty without internet, download sizes,
//    shared Swiss DEM reuse, corrupt cache rejection, never replace open project,
//    and offline restart with cached starters.
// ---------------------------------------------------------------------------
console.log("[E02-desktop] Testing extracted Standard app ...", standardExe);
const standardProfile = join(out, "profiles", "standard");
const standardSaves = join(out, "saves", "standard");
const starterCacheRoot = join(standardProfile, "starter-data", "v1");
assert.deepEqual(await filesUnder(starterCacheRoot), [], "Standard download profile must have a fresh cache");
await mkdir(standardSaves, { recursive: true });

await withExtractedApp({ exe: standardExe, profileDir: standardProfile, outDir: join(out, "logs", "standard-fresh"),
  extraEnv: offlineNetwork }, async cdp => {
  summary.standard.frontend = await checkPackagedFrontend(cdp);
  const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
  console.log("[E02-desktop] Fresh Standard presets:", presets.map(p => `${p.id}(avail=${p.available},dl=${p.downloadBytes})`).join(", "));
  summary.standard.freshPresets = presets.map(p => ({ id: p.id, available: p.available, downloadBytes: p.downloadBytes }));
  assertStarterIds(presets);
  for (const p of presets) {
    assert.equal(p.available, false, `Fresh Standard starter ${p.id} must not be bundled locally`);
    assert.ok((p.downloadBytes ?? 0) > 0, `Fresh Standard starter ${p.id} must report positive downloadBytes`);
  }

  // Open Empty project without internet and keep it open
  const emptyOpen = await invoke(cdp, "new_project", { name: "Standard Open Guard", preset: "empty" });
  assert.equal(emptyOpen.project.name, "Standard Open Guard");
  assert.ok(!emptyOpen.project.scene.objects.some(item => item.kind.type === "terrain"));
  summary.standard.emptyOpened = true;
  await discardClose(cdp);
});

if (values["skip-live-download"]) {
  summary.standard.blocker = "Fresh Standard HTTPS download lanes were skipped";
  await writeFile(join(out, "e02-desktop-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  process.exit(1);
}

await withExtractedApp({ exe: standardExe, profileDir: standardProfile,
  outDir: join(out, "logs", "standard-online") }, async cdp => {
  const open = await invoke(cdp, "new_project", { name: "Standard Open Guard", preset: "empty" });
  // Reject unknown starter ID
  let unknownRejected = false;
  try {
    await invoke(cdp, "download_starter", { id: "nonexistent-starter-id" });
  } catch (err) {
    unknownRejected = /Unknown starter/i.test(String(err));
  }
  assert.ok(unknownRejected, "Standard must reject unknown starter ID");
  summary.standard.unknownStarterRejected = true;

  const catalog = () => invoke(cdp, "scene_presets", { availabilityOnly: true });
  summary.standard.liveDownloads = [];
  for (const id of ALL_FIVE_STARTERS) {
    const before = (await catalog()).find(p => p.id === id);
    assert.ok(!before.available && before.downloadBytes > 0, `Expected a missing starter before downloading ${id}`);
    if (id === "swiss-landcover") {
      assert.equal(before.downloadBytes, 234_276_875, "Swiss land cover must reuse the downloaded DEM");
      summary.standard.swissDemReuseRemainingBytes = before.downloadBytes;
    }
    console.log(`[E02-desktop] Downloading ${id} (${before.downloadBytes} bytes) ...`);
    await invoke(cdp, "download_starter", { id });
    const after = (await catalog()).find(p => p.id === id);
    assert.equal(after.available, true);
    assert.equal(after.downloadBytes ?? null, null);
    assert.deepEqual(await invoke(cdp, "project_state"), open, "Downloading replaced or changed the open project");
    summary.standard.liveDownloads.push({ id, bytes: before.downloadBytes, sessionPreserved: true });
  }
  assert.equal(summary.standard.liveDownloads.reduce((total, download) => total + download.bytes, 0), 316_003_299);
  await discardClose(cdp);
});

summary.standard.downloadedFiles = {};
const cachePaths = [];
for (const [path, expected] of pinnedAssets) {
  const dest = join(starterCacheRoot, expected.sha256, path);
  const actual = { bytes: (await stat(dest)).size, sha256: await sha256File(dest) };
  assert.deepEqual(actual, expected, `Downloaded data differs from pinned ${path}`);
  summary.standard.downloadedFiles[path] = actual;
  cachePaths.push(dest);
}
assert.deepEqual((await filesUnder(starterCacheRoot)).sort(), cachePaths.sort());
summary.standard.liveDownloadSucceeded = true;

// Check rejection of later cache corruption after the in-flight test.
// Corrupt Bryce_Canyon_1024.tif in Standard's cache and prove Standard rejects it
const bryceCachePath = join(
  starterCacheRoot,
  "5d6f34b93f2c8a2d18ee077629b2b940e3a0ac610625854abb25f51fe37767db",
  "assets/tif/Bryce_Canyon_1024.tif",
);
await writeFile(bryceCachePath, Buffer.from("corrupted-bryce-bytes"));

await withExtractedApp({ exe: standardExe, profileDir: standardProfile, outDir: join(out, "logs", "standard-corrupt"),
  extraEnv: offlineNetwork }, async cdp => {
  const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
  console.log("[E02-desktop] Standard presets after corrupting the cache:", presets.map(p => `${p.id}(avail=${p.available},dl=${p.downloadBytes})`).join(", "));
  const bryce = presets.find(p => p.id.includes("bryce"));
  assert.ok(bryce, "Bryce starter missing from catalog");
  assert.equal(bryce.available, false, "Corrupted Bryce cache entry must be rejected");
  assert.equal(bryce.downloadBytes, 3_321_356, "Corrupted Bryce cache must report exact retry size 3,321,356 B");
  summary.standard.corruptCacheRejected = {
    presetId: bryce.id,
    available: bryce.available,
    retryBytes: bryce.downloadBytes,
  };
});

// Restore valid Bryce file and restart Standard offline: all 5 starters open from cache with 0 transfer
await copyFile(join(dirname(offlineExe), "assets", "tif", "Bryce_Canyon_1024.tif"), bryceCachePath);

await withExtractedApp({ exe: standardExe, profileDir: standardProfile, outDir: join(out, "logs", "standard-cached-restart"),
  extraEnv: offlineNetwork }, async cdp => {
  const presets = await invoke(cdp, "scene_presets", { availabilityOnly: true });
  console.log("[E02-desktop] Standard presets on cached restart:", presets.map(p => `${p.id}(avail=${p.available},dl=${p.downloadBytes})`).join(", "));
  const reopenedStarters = {};
  for (const p of presets) {
    assert.equal(p.available, true, `Cached Standard starter ${p.id} must be available after restart`);
    assert.equal(p.downloadBytes ?? null, null, `Cached Standard starter ${p.id} must need 0 bytes`);
    const created = await invoke(cdp, "new_project", { name: `Standard ${p.id}`, preset: p.id });
    const savePath = join(standardSaves, `${p.id}.studio3d`);
    const saved = await invoke(cdp, "save_project", { path: savePath, sessionId: created.sessionId });
    const savedSha = await sha256File(savePath);
    await discardClose(cdp);
    const reopened = await invoke(cdp, "open_project", { path: savePath });
    assert.equal(reopened.project.name, created.project.name);
    await discardClose(cdp);
    reopenedStarters[p.id] = { opened: true, saved: true, reopened: true, sha256: savedSha };
  }
  summary.standard.cachedRestartStarters = reopenedStarters;
  summary.standard.passed = true;
});

try { summary.standard.corruptTransfer = await corruptTransfer(); }
catch (error) { summary.standard.corruptTransferError = String(error.stack ?? error); }
summary.passed = Boolean(summary.offline.passed && summary.standard.passed && summary.standard.corruptTransfer);
await writeFile(join(out, "e02-desktop-summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log("[E02-desktop] Done. passed=" + summary.passed);
process.exit(summary.passed ? 0 : 1);
