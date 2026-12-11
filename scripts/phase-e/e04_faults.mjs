import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rename, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launchInstalledStudio } from "./e04_webdriver.mjs";
import { connectStudio, invoke, until } from "../vp01/cdp.mjs";
import { throttledGitHubProxy } from "./starter_relay.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const { values } = parseArgs({ options: {
  exe: { type: "string" }, volume: { type: "string" }, out: { type: "string" },
  "second-user-config": { type: "string" },
  "missing-curl-only": { type: "boolean", default: false }, "missing-curl-receipt": { type: "string" },
} });
const secondUser = values["second-user-config"] && JSON.parse(await readFile(values["second-user-config"], "utf8"));
const edgeDriver = secondUser ? secondUser.edgeDriver : process.env.FORGE3D_E04_EDGEDRIVER;
assert.ok(secondUser || (values.exe && values.out && (values["missing-curl-only"] || values.volume)));
const exe = resolve(secondUser?.exe ?? values.exe);
const out = resolve(secondUser?.out ?? values.out);
const volume = values.volume && resolve(values.volume);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pins = { dem: ["assets/tif/Bryce_Canyon_1024.tif", "5d6f34b93f2c8a2d18ee077629b2b940e3a0ac610625854abb25f51fe37767db"],
  naip: ["assets/tif/Bryce_Canyon_naip.tif", "8a5ee2f2374ff17bb77daf5beedf647227f5e26f57a6e44bd3612a12f063bdf0"] };
const retryBytes = 15_096_542;
const qualify = { shellSha256: await sha256File(exe), cases: {}, passed: false };
if (!secondUser) await mkdir(out);
const cache = profile => join(profile, "starter-data", "v1");
async function contents(profile) {
  const entries = await readdir(cache(profile), { recursive: true, withFileTypes: true })
    .catch(error => { if (error.code === "ENOENT") return []; throw error; });
  return entries.filter(item => item.isFile()).map(item => join(item.parentPath, item.name));
}
async function appFor(name, profile, env) {
  await mkdir(profile, { recursive: true });
  const app = await launchInstalledStudio({ shell: exe, root: dirname(exe),
    endpoint: new URL("http://127.0.0.1:0"), dir: join(out, name), packaged: true, blocked: true, autoDebugPort: true,
    env: { FORGE3D_STUDIO_PROFILE_DIR: profile, FORGE3D_NO_BOOTSTRAP: "1", ...env } }, edgeDriver);
  try { await until(app.cdp, '!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector(".menu__button")'); }
  catch (error) { await app.close(); throw error; }
  return app;
}
const status = cdp => invoke(cdp, "scene_presets", { availabilityOnly: true }).then(items => items.find(row => row.id === "bryce"));
const download = cdp => invoke(cdp, "download_starter", { id: "bryce" });
async function reject(name, env, pattern, { profile = join(out, name + "-profile"), during, expectedBytes = retryBytes } = {}) {
  const app = await appFor(name, profile, env);
  let failure;
  try {
    const project = await invoke(app.cdp, "new_project", { name: name + " guard", preset: null });
    const before = await status(app.cdp);
    assert.equal(before.downloadBytes, expectedBytes);
    const started = Date.now();
    const pending = download(app.cdp).then(() => null, error => String(error));
    const observations = await during?.(profile);
    const error = await pending;
    assert.match(error ?? "", pattern);
    assert.deepEqual(await contents(profile), [], "Rejected transfer published bytes or left partials");
    const after = await status(app.cdp);
    assert.equal(after.downloadBytes, expectedBytes);
    assert.equal(after.available, false);
    assert.deepEqual(await invoke(app.cdp, "project_state"), project);
    return { passed: true, error, retryBytes: after.downloadBytes, elapsedMs: Date.now() - started, observations };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await app.close().catch(error => {
      throw Error(`${error.message} The case ${failure ? `had already failed: ${failure.message}` : "passed before Studio closed"}.`,
        { cause: error });
    });
  }
}

function proxyEnv(relay) {
  return { HTTPS_PROXY: relay.address, ALL_PROXY: relay.address, NO_PROXY: "" };
}

async function writeReceipt(path, value) {
  await writeFile(path + ".tmp", JSON.stringify(value));
  await rename(path + ".tmp", path);
}

async function runSecondUser(config) {
  delete process.env.FORGE3D_E04_GUEST_INTERACTIVE;
  process.env.FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS = "240000";
  const app = await appFor("studio", config.shared, proxyEnv(config.relay));
  try {
    await writeReceipt(join(out, "studio-ready.json"), { pid: app.pid, port: app.debugPort });
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (await stat(join(out, "stop")).catch(() => null)) return;
      await delay(100);
    }
    throw Error("Concurrent download coordinator did not finish");
  } finally { await app.close(); }
}

async function startSecondUser(first, shared, relay) {
  const dir = join(out, "concurrent-windows-user");
  await mkdir(dir);
  const config = join(dir, "launch.json");
  await writeReceipt(config, { exe, out: dir, shared, relay: { address: relay.address },
    firstPid: first.pid, node: process.execPath, runner: fileURLToPath(import.meta.url),
    edgeDriver: process.env.FORGE3D_E04_GUEST_INTERACTIVE === "1" ? null : edgeDriver });
  const ps = fileURLToPath(new URL("e04_guest_user.ps1", import.meta.url));
  const launcher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps,
    "-Config", config], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  launcher.stdout.on("data", chunk => { log += chunk; });
  launcher.stderr.on("data", chunk => { log += chunk; });
  let launchError;
  const done = new Promise((resolve, reject) => {
    launcher.once("error", error => { launchError = error; reject(error); });
    launcher.once("close", resolve);
  });
  done.catch(() => {});
  async function close() {
    await writeFile(join(dir, "stop"), "");
    try { assert.equal(await done, 0, "The guest account launcher failed"); }
    finally { await writeFile(join(dir, "launcher.log"), log); }
  }
  let cdp;
  try {
    const ready = join(dir, "verified-studio.json");
    const deadline = Date.now() + 300_000;
    let result;
    while (Date.now() < deadline) {
      if (launchError || launcher.exitCode !== null) throw launchError ?? Error(`Guest account launcher exited ${launcher.exitCode}`);
      const record = await readFile(ready, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
      if (record) {
        result = JSON.parse(record.replace(/^\uFEFF/, ""));
        break;
      }
      await delay(250);
    }
    assert.ok(result, "Timed out waiting for the second Windows user's Studio process");
    assert.ok(Number.isInteger(result.port) && result.port > 0 && result.port < 65_536);
    assert.equal(result.firstPid, first.pid);
    assert.ok(result.firstSid && result.secondSid && result.firstSid !== result.secondSid);
    cdp = await connectStudio(`http://127.0.0.1:${result.port}/`, { packaged: true });
    return { cdp, pid: result.secondPid, ownerSids: [result.firstSid, result.secondSid],
      close: async () => { cdp.close(); await close(); } };
  } catch (error) {
    cdp?.close();
    await close().catch(() => {});
    throw error;
  }
}

async function waitForPart(profile, relay) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const entries = (await contents(profile)).filter(path => path.endsWith(".part"));
    if (relay.traffic.paused && entries.length === 1 && (await stat(entries[0])).size >= 65_536) return entries[0];
    if (relay.traffic.upstreamError) throw Error(`GitHub transport failed: ${relay.traffic.upstreamError}`);
    await delay(50);
  }
  throw Error("No staged data was observed before the fault");
}

async function faultTransport(name, mode) {
  const relay = await throttledGitHubProxy();
  try {
    return await reject(name, proxyEnv(relay), mode === "cancel" ? /Download failed/ : /failed size or SHA-256/, {
      during: async profile => {
        const part = await waitForPart(profile, relay);
        const stagedBytes = (await stat(part)).size;
        assert.ok(stagedBytes < 3_321_356);
        if (mode === "cancel") await relay.close();
        else {
          const file = await open(part, "r+");
          try {
            const first = Buffer.alloc(1);
            assert.equal((await file.read(first, 0, 1, 0)).bytesRead, 1);
            first[0] ^= 0x80;
            assert.equal((await file.write(first, 0, 1, 0)).bytesWritten, 1);
            await file.sync();
          } finally { await file.close(); }
          relay.release();
        }
        return { stagedBytes, transportCancelled: mode === "cancel" };
      },
    });
  } finally { await relay.close(); }
}

async function missingCurl() {
  if (!values["missing-curl-only"]) {
    assert.ok(values["missing-curl-receipt"], "Run the missing-system-curl scenario on its restored guest and supply its evidence");
    const evidence = JSON.parse(await readFile(values["missing-curl-receipt"], "utf8"));
    assert.equal(evidence.shellSha256, qualify.shellSha256);
    assert.ok(evidence.cases["missing-curl"]?.systemCurlAbsent);
    return evidence.cases["missing-curl"];
  }
  const systemCurl = join(process.env.SystemRoot, "System32", "curl.exe");
  await assert.rejects(() => stat(systemCurl), { code: "ENOENT" });
  const result = await reject("missing-curl", {}, /System curl is unavailable/);
  return { ...result, systemCurlAbsent: true };
}

async function deniedRoute(name, responds) {
  const requests = [];
  const sockets = new Set();
  const proxy = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", data => {
      const header = data.toString("ascii");
      requests.push({ line: header.split("\r\n")[0], leakedAuthorization: /(?:^|\r\n)(?:Proxy-)?Authorization:/i.test(header) });
      if (responds) socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
  });
  await new Promise((ok, fail) => { proxy.once("error", fail); proxy.listen(0, "127.0.0.1", ok); });
  try {
    const proxyAddress = `http://127.0.0.1:${proxy.address().port}`;
    const config = join(out, name + "-curl-home");
    await mkdir(config);
    for (const filename of [".curlrc", "_curlrc"]) {
      await writeFile(join(config, filename), 'proxy-header = "Proxy-Authorization: phase-e-fixture-only"\n');
    }
    const result = await reject(name, { HTTPS_PROXY: proxyAddress, ALL_PROXY: proxyAddress, NO_PROXY: "",
      CURL_HOME: config }, /Download failed/);
    assert.ok(requests.length && requests.every(row =>
      /^CONNECT media\.githubusercontent\.com:443 HTTP\/1\.[01]$/.test(row.line) && !row.leakedAuthorization));
    if (!responds) assert.ok(result.elapsedMs >= 19_000 && result.elapsedMs < 120_000);
    return { ...result, requests };
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(ok => proxy.close(ok));
  }
}

async function diskFull() {
  const fs = await statfs(volume);
  assert.ok(fs.blocks * fs.bsize < 512 * 1024 ** 2, "Use a dedicated volume smaller than 512 MiB");
  const profile = await mkdtemp(join(volume, "forge3d-e04-"));
  const pad = join(profile, "fill");
  const file = await open(pad, "wx");
  try {
    const bytes = Buffer.alloc(1024 * 1024, 0x5a);
    for (let free = fs.bavail * fs.bsize; free > 512 * 1024;) {
      const target = Math.min(free - 512 * 1024, bytes.length);
      const { bytesWritten } = await file.write(bytes, 0, target);
      free -= bytesWritten;
    }
    await file.sync();
  } finally { await file.close(); }
  try {
    const free = await statfs(volume);
    const actualFreeBytes = free.bavail * free.bsize;
    assert.ok(actualFreeBytes < 3_321_356, "Disk-full fixture can still store the Bryce DEM");
    const relay = await throttledGitHubProxy();
    relay.release();
    try {
      const result = await reject("disk-full", proxyEnv(relay), /Cannot save starter data.*(space|112)/i, { profile });
      return { ...result, actualFreeBytes };
    } finally { await relay.close(); }
  } finally { await unlink(pad); }
}

async function concurrent() {
  const shared = join(out, "concurrent-shared-profile");
  const naip = join(cache(shared), pins.naip[1], pins.naip[0]);
  await mkdir(dirname(naip), { recursive: true });
  await copyFile(join(repo, pins.naip[0]), naip);
  assert.equal(await sha256File(naip), pins.naip[1]);
  const apps = [];
  const relays = [];
  let failure;
  try {
    for (let index = 0; index < 2; index++) {
      const relay = await throttledGitHubProxy();
      relays.push(relay);
      apps.push(index === 0 ? await appFor("concurrent-user-0", shared, proxyEnv(relay)) :
        await startSecondUser(apps[0], shared, relay));
      assert.equal((await status(apps[index].cdp)).downloadBytes, 3_321_356);
    }
    const transfers = apps.map(app => download(app.cdp));
    transfers.forEach(promise => promise.catch(() => {}));
    const deadline = Date.now() + 15_000;
    let staged = [];
    while (Date.now() < deadline) {
      staged = (await contents(shared)).filter(path => path.endsWith(".part"));
      if (staged.length === 2 && relays.every(relay => relay.traffic.paused)) break;
      await delay(50);
    }
    assert.equal(staged.length, 2, "Both installed sessions must have an in-flight transfer");
    assert.ok(relays.every(relay => relay.traffic.paused), "Both installed sessions must reach the paused transfer");
    for (const relay of relays) relay.release();
    await Promise.all(transfers);
    const dem = join(cache(shared), pins.dem[1], pins.dem[0]);
    assert.equal(await sha256File(dem), pins.dem[1]);
    assert.deepEqual((await contents(shared)).sort(), [dem, naip].sort());
    for (const app of apps) assert.equal((await status(app.cdp)).available, true);
    return { passed: true, stagedTransfers: staged.length, distinctProcesses: apps[0].pid !== apps[1].pid,
      ownerSids: apps[1].ownerSids,
      sharedCacheFiles: [dem, naip].map(path => ({ path })) };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const closed = await Promise.allSettled([...apps.map(app => app.close()), ...relays.map(relay => relay.close())]);
    const closeError = closed.find(result => result.status === "rejected")?.reason;
    if (closeError) {
      throw Error(`${closeError.message} The case ${failure ? `had already failed: ${failure.stack ?? failure.message}` : "passed before Studio closed"}.`);
    }
  }
}

if (secondUser) {
  // The elevated launcher cannot always read the exit code of a process started under
  // another account, so the worker records its own result.
  const failure = await runSecondUser(secondUser).then(() => null, error => error);
  await writeReceipt(join(out, "account-exit.json"),
    { exitCode: failure ? 1 : 0, error: failure ? String(failure.stack ?? failure) : null });
  if (failure) console.error(failure);
  process.exit(failure ? 1 : 0);
}

const checks = [["missing-curl", missingCurl]];
if (!values["missing-curl-only"]) checks.push(
  ["blocked-github", () => deniedRoute("blocked-github", true)], ["timeout", () => deniedRoute("timeout", false)],
  ["bad-digest", () => faultTransport("bad-digest", "digest")], ["cancelled", () => faultTransport("cancelled", "cancel")],
  ["disk-full", diskFull], ["concurrent", concurrent],
);
for (const [name, run] of checks) {
  try { qualify.cases[name] = await run(); }
  catch (error) { qualify.cases[name] = { passed: false, error: String(error.stack ?? error) }; }
}
qualify.passed = checks.every(([name]) => qualify.cases[name].passed);
await writeFile(join(out, "fault-receipt.json"), JSON.stringify(qualify, null, 2) + "\n");
process.exitCode = qualify.passed ? 0 : 1;
