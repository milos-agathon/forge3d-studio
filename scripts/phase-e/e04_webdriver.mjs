import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectStudio } from "../vp01/cdp.mjs";
import { launchStudio } from "../vp03/desktop.mjs";
import { launchGuestStudio } from "./e04_guest_app.mjs";

export async function launchInstalledStudio(options, driver = process.env.FORGE3D_E04_EDGEDRIVER) {
  if (process.env.FORGE3D_E04_GUEST_INTERACTIVE === "1") return launchGuestStudio(options);
  if (!driver) return launchStudio(options);

  const { dir, root, shell, env, blocked } = options;
  const timeoutMs = Number(process.env.FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS ?? 120_000);
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs > 0);
  await mkdir(dir);
  const binding = createServer().listen(0, "127.0.0.1");
  await once(binding, "listening");
  const { port } = binding.address();
  await new Promise((ok, reject) => binding.close(error => error ? reject(error) : ok()));
  const driverEnv = { ...process.env, ...env, WEBVIEW2_USER_DATA_FOLDER: join(dir, "webview") };
  delete driverEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
  const child = spawn(driver, [`--port=${port}`, "--allowed-ips=127.0.0.1", "--verbose",
    `--log-path=${join(dir, "edgedriver.log")}`], { cwd: root, env: driverEnv, windowsHide: true,
    stdio: "ignore" });
  let spawnError;
  let cdp;
  let sessionId;
  child.once("error", error => { spawnError = error; });
  const deadline = Date.now() + timeoutMs;

  async function request(path, method = "GET", body, watchdog = 5_000) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, signal: AbortSignal.timeout(watchdog),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const reply = await response.json();
    if (!response.ok || reply.value?.error) throw Error(reply.value?.message ?? `EdgeDriver HTTP ${response.status}`);
    return reply.value;
  }

  async function close() {
    cdp?.close();
    if (sessionId) await request(`/session/${sessionId}`, "DELETE").catch(() => {});
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const closed = once(child, "exit");
      child.kill();
      await closed;
    }
  }

  try {
    while (true) {
      if (spawnError || child.exitCode !== null) throw spawnError ?? Error(`EdgeDriver exited ${child.exitCode}`);
      const status = await request("/status").catch(() => null);
      if (status?.ready) break;
      assert.ok(Date.now() < deadline, "Timed out waiting for the local EdgeDriver service");
      await delay(150);
    }
    const additionalBrowserArguments = ["--force-device-scale-factor=1", "--disable-background-networking",
      "--proxy-server=127.0.0.1:9", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows"];
    if (blocked) additionalBrowserArguments.push("--disable-webgl");
    const session = await request("/session", "POST", { capabilities: { alwaysMatch: {
      browserName: "webview2", pageLoadStrategy: "none", "ms:edgeOptions": {
        binary: shell, webviewOptions: { additionalBrowserArguments },
      },
    } } }, Math.max(1, deadline - Date.now()));
    sessionId = session.sessionId;
    const pid = session.capabilities["goog:processID"];
    assert.ok(Number.isInteger(pid) && pid > 0, "EdgeDriver did not identify the launched Studio process");
    const browser = session.capabilities["ms:edgeOptions"]?.debuggerAddress;
    assert.ok(browser, "EdgeDriver did not report the Studio debugger address");
    const address = new URL(`http://${browser}`);
    let connectionError;
    while (!cdp && Date.now() < deadline) {
      cdp = await connectStudio(address.href, { packaged: true }).catch(error => { connectionError = error; return null; });
      if (!cdp) await delay(150);
    }
    if (!cdp) throw Error("EdgeDriver launched Studio but its packaged page did not answer", { cause: connectionError });
    return { cdp, pid, debugPort: Number(address.port), close };
  } catch (error) {
    await close();
    throw error;
  }
}
