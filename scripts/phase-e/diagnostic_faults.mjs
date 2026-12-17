// P14. Test the production IPC, separate from the pure fault classifiers.
// Each injection owns a disposable Studio process and a previously unused profile.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { sha256File } from "../package-windows-inputs.mjs";
import { invoke } from "../vp01/cdp.mjs";
import { launchStudio } from "../vp03/desktop.mjs";

const { values } = parseArgs({ options: {
  exe: { type: "string" }, out: { type: "string" }, only: { type: "string" },
} });
assert.ok(process.platform === "win32" && values.exe && values.out);
const shell = resolve(values.exe), out = resolve(values.out);
const cases = ["rendererExit", "activeHang", "gpuLoss", "shellExit", "unwritable", "idle"];
if (values.only) assert.ok(cases.includes(values.only));
const summary = { shellSha256: await sha256File(shell), started: new Date().toISOString(), cases: [] };
await mkdir(out);
const save = (path, body) => writeFile(path, JSON.stringify(body, null, 2) + "\n");
const dom = id => `document.querySelector('[data-agent-id="${id}"]')`;
const wait = async (label, read, timeout = 60_000) => {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(40);
  } while (Date.now() < end);
  throw Error("Timeout waiting for " + label);
};
const click = async (cdp, id) => {
  const node = dom(id);
  await wait(id, () => cdp.evaluate(`!!${node} && !${node}.disabled`));
  await cdp.evaluate(`${node}.click()`);
};
const forbidden = /CanarySecret|private_project|credential_token|C:[\\/]|D:[\\/]|\/Users\/|\/home\/|exposure 1\.17/i;
const closed = bundle => {
  assert.strictEqual(bundle.version, 1);
  assert.strictEqual(bundle.capBytes, 65536);
  assert.doesNotMatch(JSON.stringify(bundle), forbidden);
};

async function stop(app) {
  // Close the main window gracefully, only after the child's image path matches.
  const source = `$ErrorActionPreference = 'Stop'
    $owned = Get-Process -Id $env:OWNED_CHILD
    if ($owned.Path -ne $env:OWNED_EXE) { throw 'Wrong Studio child' }
    if (!$owned.CloseMainWindow() -or !$owned.WaitForExit(20000)) { throw 'Owned Studio child did not close' }`;
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", source],
    { windowsHide: true, env: { ...process.env, OWNED_CHILD: String(app.pid), OWNED_EXE: shell } });
  await app.close();
}

async function start(dir, profile, row) {
  const app = await launchStudio({ shell, root: dirname(shell), dir, endpoint: new URL("http://127.0.0.1:0"),
    blocked: true, packaged: true, suppressCrashReporter: true, env: { FORGE3D_STUDIO_PROFILE_DIR: profile } });
  row.pids.push(app.pid);
  const cdp = app.cdp;
  try {
    cdp.on("Network.requestWillBeSent", ({ request }) => {
      const url = new URL(request.url);
      if (["http:", "https:", "ws:", "wss:"].includes(url.protocol) &&
          !["tauri.localhost", "ipc.localhost"].includes(url.hostname)) row.externalRequests++;
    });
    await cdp.send("Network.enable");
    await cdp.send("Page.enable");
    await wait("Studio menu", () => cdp.evaluate(`!!${dom("menu.file")}`));
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

async function terrain(cdp, loseDevice) {
  const source = `localStorage.setItem("studio.performance.tier", "eco");
    localStorage.setItem("studio.viewport.renderer", "forge3d-web");
    localStorage.setItem("studio.viewport.mapGrid", "0");`;
  await cdp.evaluate(source);
  if (loseDevice) {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      const devices = new Set(), request = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = async function (...args) {
        const device = await request.apply(this, args);
        devices.add(device);
        device.lost.then(() => devices.delete(device));
        return device;
      };
      window.loseTestDevices = () => {
        const count = devices.size;
        for (const device of devices) device.destroy();
        return count;
      };
    })()` });
  }
  await invoke(cdp, "new_project", { name: "private_project_CanarySecret", preset: "swiss" });
  await cdp.send("Page.reload");
  await wait("first WebGPU frame", () => cdp.evaluate(`(() => {
    const label = document.querySelector("[data-viewport-backend]")?.textContent ?? "";
    return !!document.querySelector('.viewport[data-terrain-ready="true"]') &&
      label.startsWith("Viewport forge3d-web") && !/unavailable|loading|preparing|starting|waiting/i.test(label);
  })()`));
  await assert.rejects(invoke(cdp, "diagnostic_event", {
    event: { type: "deviceLost", message: "credential_token exposure 1.17 C:/Users/CanarySecret" },
  }));
}

async function inspect(cdp, expected, dir) {
  const bundle = await invoke(cdp, "support_reports");
  closed(bundle);
  assert.equal(bundle.persistent, expected);
  await cdp.evaluate(`Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async text => { (window.copiedForInspection ??= []).push(text); }
  }}); true`);
  await click(cdp, "menu.file");
  await click(cdp, "file.about");
  await click(cdp, "about.reports");
  const text = await wait("readable report", () => cdp.evaluate(`${dom("about.report-text")}?.textContent`));
  assert.deepEqual(JSON.parse(text), bundle);
  assert.equal(await cdp.evaluate("window.copiedForInspection?.length ?? 0"), 0);
  if (!expected) assert.ok(await cdp.evaluate("!!document.querySelector('.about__reports [role=alert]')"));
  await click(cdp, "about.copy-reports");
  const copies = await wait("user copy", () => cdp.evaluate("window.copiedForInspection"));
  assert.deepEqual(copies, [text]);
  await save(join(dir, "support.json"), bundle);
  await click(cdp, "about.done");
  return bundle;
}

async function hang(cdp, current, row) {
  await cdp.send("Page.bringToFront");
  const { x, y } = await cdp.evaluate(`(() => {
    const r = document.querySelector(".viewport canvas.viewport-canvas:not([hidden])").getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const move = (type, dx, buttons) => cdp.send("Input.dispatchMouseEvent",
    { type, x: x + dx, y, button: "left", buttons, clickCount: 1 });
  await cdp.send("Debugger.enable");
  let paused = false;
  cdp.on("Debugger.paused", () => { paused = true; });
  await move("mouseMoved", 0, 0);
  await move("mousePressed", 0, 1);
  try {
    await move("mouseMoved", 25, 1);
    await wait("navigation", async () => (await current()).current?.navigationPending, 1500);
    // Pause just this view's JS thread after production navigation was observed.
    const started = Date.now();
    const halted = cdp.evaluate("debugger; true");
    try {
      await wait("paused JS", () => paused, 2000);
      row.blocked = await wait("native watchdog during hang", async () => {
        const { reports } = await current();
        return reports.find(r => r.fault === "activeHang");
      }, 10000);
      row.detectedAfterPauseMs = Date.now() - started;
    } finally {
      if (paused) await cdp.send("Debugger.resume");
      await halted;
    }
    await move("mouseMoved", 50, 1);
  } finally {
    await cdp.send("Debugger.disable");
    await move("mouseReleased", 50, 0);
  }
}

// Deny file creation to this test account in one newly created diagnostics
// directory only. Never change inheritance or edit a user's Studio profile.
async function denyReportCreation(folder, deny) {
  assert.equal(folder, join(out, "unwritable", "profile", "diagnostics"));
  const source = `$ErrorActionPreference = 'Stop'
    $folder = Get-Item -LiteralPath $env:OWNED_DIAGNOSTICS
    if (!$folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Expected an ordinary disposable directory'
    }
    $account = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      $account, [Security.AccessControl.FileSystemRights]::CreateFiles,
      [Security.AccessControl.AccessControlType]::Deny)
    $acl = $folder.GetAccessControl()
    if ($env:DENY_WRITE -eq 'yes') { $acl.AddAccessRule($rule) }
    else { $acl.RemoveAccessRuleSpecific($rule) }
    $folder.SetAccessControl($acl)`;
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", source],
    { windowsHide: true, env: { ...process.env, OWNED_DIAGNOSTICS: folder, DENY_WRITE: deny ? "yes" : "no" } });
}

async function probe(row) {
  const name = row.name, dir = join(out, name);
  const profile = join(dir, "profile"), folder = join(profile, "diagnostics");
  const path = join(folder, "reports-v1.json");
  const current = async () => JSON.parse(await readFile(path, "utf8"));
  await mkdir(profile, { recursive: true });
  const persistent = name !== "unwritable";
  const fault = persistent ? name : "gpuLoss";
  let app, denied = false;
  try {
    if (!persistent) {
      await mkdir(folder);
      await denyReportCreation(folder, true);
      denied = true;
      await assert.rejects(writeFile(join(folder, "probe"), "", { flag: "wx" }), error => {
        row.writeFailure = error.code;
        return ["EPERM", "EACCES"].includes(error.code);
      });
    }
    app = await start(join(dir, "inject"), profile, row);
    const { cdp } = app;
    await terrain(cdp, fault === "gpuLoss");
    if (persistent) {
      await wait("durable frame", async () => {
        const { current: session } = await current();
        return session.shellSha256 === summary.shellSha256 && session.lastFrame?.backend === "webgpu";
      });
      const base = await current();
      await save(join(dir, "before.json"), base);
      assert.deepEqual(base.reports, []);
    }
    const before = await invoke(cdp, "support_reports");
    assert.equal(before.persistent, persistent);
    assert.deepEqual(before.reports, []);
    row.injectedAt = Date.now();
    if (fault === "rendererExit") {
      // Only this disposable page is addressed. Page.crash may never send an ACK.
      void cdp.send("Page.crash").catch(error => { row.disconnect = error.code; });
    } else if (fault === "gpuLoss") {
      row.devices = await cdp.evaluate("window.loseTestDevices()");
      assert.ok(row.devices > 0);
    } else if (fault === "activeHang") {
      await hang(cdp, current, row);
    } else if (fault === "idle") {
      await delay(7000);
      assert.deepEqual((await current()).reports, []);
    } else {
      assert.equal(name, "shellExit");
      await app.close();
    }

    if (!persistent) {
      await wait("memory fallback", async () => (await invoke(cdp, "support_reports")).reports.length);
      const bundle = await inspect(cdp, false, dir);
      assert.deepEqual(bundle.reports.map(r => r.fault), ["gpuLoss"]);
      await stop(app);
      assert.deepEqual(await readdir(folder), []);
      row.aliveUntilClose = true;
      return;
    }
    if (fault !== "shellExit") {
      if (fault !== "idle") await wait("durable " + fault, async () => (await current()).reports.some(r => r.fault === fault));
      await stop(app);
      assert.equal((await current()).current, null);
    }
    await save(join(dir, "at-exit.json"), await current());
    app = await start(join(dir, "relaunch"), profile, row);
    await terrain(app.cdp, false);
    await wait("new frame", async () => (await current()).current.lastFrame?.backend === "webgpu");
    if (fault === "idle") {
      assert.deepEqual((await invoke(app.cdp, "support_reports")).reports, []);
    } else {
      const result = await inspect(app.cdp, true, dir);
      assert.deepEqual(result.reports.map(r => r.fault), [fault]);
      const incident = result.reports[0], snap = incident.snapshot;
      assert.equal(snap.shellSha256, summary.shellSha256);
      assert.match(snap.nativeBuild, /^[a-f0-9]{64}$/);
      assert.ok(snap.adapterPciVendorDevice?.every(n => Number.isInteger(n) && n > 0));
      assert.ok(snap.shellPrivateBytes > 0 && snap.startedAtMs <= snap.observedAtMs);
      assert.ok(snap.lastFrame.number > 0 && snap.lastFrame.atMs <= snap.observedAtMs);
      assert.ok(incident.operation && snap.lastSuccess && incident.relaunchedAtMs >= incident.detectedAtMs);
      assert.ok(incident.recoveredAtMs >= incident.detectedAtMs);
      assert.ok(["webgpuFrame", "compatibilityFrame"].includes(incident.recovery));
      assert.ok(incident.afterRelaunch?.atMs >= incident.relaunchedAtMs);
      assert.ok(["webgpuFrame", "compatibilityFrame"].includes(incident.afterRelaunch.outcome));
      row.afterRelaunch = incident.afterRelaunch;
      assert.equal(incident.category, { activeHang: "activeHang", gpuLoss: "gpuLoss" }[name] ?? "crash");
      row.operation = incident.operation;
      row.recovered = incident.recovery;
    }
    await stop(app);
    row.storedBytes = (await stat(path)).size;
    assert.ok(row.storedBytes <= 65536 && (await current()).current === null);
    assert.doesNotMatch(await readFile(path, "utf8"), forbidden);
  } finally {
    try {
      await app?.close();
    } finally {
      if (denied) {
        await denyReportCreation(folder, false);
        row.permissionsRestored = true;
      }
    }
  }
}

for (const name of cases) {
  if (values.only && name !== values.only) continue;
  const row = { name, pids: [], externalRequests: 0, passed: false };
  summary.cases.push(row);
  try {
    await probe(row);
    assert.equal(row.externalRequests, 0);
    row.passed = true;
  } catch (error) {
    row.error = String(error.stack ?? error);
    process.exitCode = 1;
  }
  console.log(JSON.stringify(row));
  await save(join(out, "faults.json"), summary);
}
summary.finished = new Date().toISOString();
summary.complete = summary.cases.length === cases.length && summary.cases.every(row => row.passed);
await save(join(out, "faults.json"), summary);
