import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectStudio } from "../vp01/cdp.mjs";
import { launchStudio } from "../vp03/desktop.mjs";

async function worker(config) {
  const { options } = JSON.parse(await readFile(config, "utf8"));
  const directory = dirname(config);
  const trace = message => appendFile(join(directory, "worker-trace.log"), `${new Date().toISOString()} ${message}\n`);
  await trace(`worker ${process.pid} starting Studio`);
  const app = await launchStudio({ ...options, dir: join(directory, "runtime"), endpoint: new URL(options.endpoint) });
  try {
    const ready = join(directory, "ready.json");
    await writeFile(ready + ".tmp", JSON.stringify({ pid: app.pid, port: app.debugPort }));
    await rename(ready + ".tmp", ready);
    await trace(`Studio ${app.pid} ready on port ${app.debugPort}`);
    const stop = join(directory, "stop");
    while (!await access(stop).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    })) await delay(250);
    await trace("stop requested");
  } finally {
    await app.close();
    await trace("Studio exited");
  }
}

export async function launchGuestStudio(options) {
  const directory = options.dir;
  const timeout = Number(process.env.FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS ?? 120_000);
  assert.ok(Number.isSafeInteger(timeout) && timeout > 0);
  await mkdir(directory);
  const config = join(directory, "interactive-launch.json");
  await writeFile(config, JSON.stringify({ options, node: process.execPath, timeout }));
  const script = fileURLToPath(new URL("e04_guest_app.ps1", import.meta.url));
  const controller = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-Config", config], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  let controllerError;
  controller.stdout.on("data", chunk => { log += chunk; });
  controller.stderr.on("data", chunk => { log += chunk; });
  const finished = new Promise(resolve => {
    controller.on("error", error => { controllerError = error; resolve(null); });
    controller.on("close", resolve);
  });
  let cdp;
  async function close() {
    cdp?.close();
    await writeFile(join(directory, "stop"), "");
    const watchdog = new AbortController();
    let exit;
    try { exit = await Promise.race([finished, delay(timeout + 30_000, null, { signal: watchdog.signal })]); }
    finally { watchdog.abort(); }
    await writeFile(join(directory, "launcher.log"), log);
    if (exit !== 0) throw controllerError ?? Error(`The guest desktop task did not finish cleanly (${exit}).`);
  }
  try {
    const deadline = Date.now() + timeout + 30_000;
    while (Date.now() < deadline) {
      if (controllerError || controller.exitCode !== null) throw controllerError ?? Error(`Guest launcher exited ${controller.exitCode}`);
      const contents = await readFile(join(directory, "ready.json"), "utf8").catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (contents) {
        const { pid, port } = JSON.parse(contents);
        assert.ok(Number.isInteger(pid) && pid > 0 && Number.isInteger(port) && port > 0 && port < 65_536);
        // The debugger port can answer before WebView2 lists the titled Studio page.
        let connectionError;
        while (!cdp && Date.now() < deadline) {
          if (controllerError || controller.exitCode !== null) throw controllerError ?? Error(`Guest launcher exited ${controller.exitCode}`);
          cdp = await connectStudio(`http://127.0.0.1:${port}/`, { packaged: true })
            .catch(error => { connectionError = error; return null; });
          if (!cdp) await delay(250);
        }
        if (!cdp) throw Error("The standard-user Studio page did not answer.", { cause: connectionError });
        return { cdp, pid, debugPort: port, close };
      }
      await delay(250);
    }
    throw Error("The standard-user Studio process did not connect.");
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

if (process.argv[1] && relative(process.argv[1], fileURLToPath(import.meta.url)) === "") {
  // The desktop task starts this worker without redirected output, so record failures here.
  const failed = await worker(process.argv[2]).then(() => false, async error => {
    await appendFile(join(dirname(process.argv[2]), "interactive.log"), `${error?.stack ?? error}\n`);
    return true;
  });
  // Handles inherited by processes Studio started must not keep the desktop task running.
  process.exit(failed ? 1 : 0);
}
