import { execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const probeScript = fileURLToPath(new URL("./e05_windows.ps1", import.meta.url));

export function windows(mode, args = []) {
  const command = ["-NoProfile", "-File", probeScript, "-Mode", mode, ...args.map(String)];
  return JSON.parse(execFileSync("pwsh", command, { encoding: "utf8", timeout: 15_000, windowsHide: true }).trim());
}

export function nvidiaState() {
  try {
    const report = execFileSync("nvidia-smi", [
      "--query-gpu=name,driver_version,temperature.gpu,power.draw,memory.total,pstate",
      "--format=csv,noheader,nounits",
    ], { encoding: "utf8", timeout: 6_000, windowsHide: true }).trim();
    return report.split(/\r?\n/).map(line => {
      const [name, driver, temperatureC, powerW, vramMiB, powerState] = line.split(", ").map(field => field.trim());
      const numeric = value => value && Number.isFinite(Number(value)) ? Number(value) : null;
      return { name, driver, temperatureC: numeric(temperatureC), powerW: numeric(powerW), vramMiB: numeric(vramMiB), powerState };
    });
  } catch {
    return [];
  }
}

// The performance scene uses a fixed WebView2 viewport. The window's native
// scale is measured in the accessibility lane and does not identify the GPU.
export function referenceHardwareMatches(inventory, engine, browserAdapter) {
  return Boolean(inventory.os.endsWith(", x64)") && inventory.powerPlan.value &&
    inventory.windows.value?.controllers?.some(gpu => /NVIDIA.*RTX 3070$/i.test(gpu.Name) && gpu.DriverVersion) &&
    inventory.nvidia.some(gpu => /RTX 3070$/i.test(gpu.name) && gpu.driver &&
      Number.isFinite(gpu.temperatureC) && Number.isFinite(gpu.powerW) && gpu.vramMiB >= 8192) &&
    engine.software === false && /RTX 3070/i.test(engine.adapter ?? "") && browserAdapter?.fallback === false &&
    /nvidia|10de/i.test([browserAdapter.vendor, browserAdapter.description].join(" ")));
}

/**
 * Sample every Studio process below this Node process from before launch
 * through final shutdown. Start it before launching Studio. `close()` asks the
 * sampler to stop, then waits until every tracked process has exited (or the
 * grace period ends) so teardown is sampled too. The last record has
 * `final: true` and lists any process still alive as `residual`.
 */
export function watchProcessTree({ stopFile, graceMs = 30_000 }) {
  const child = spawn("pwsh", ["-NoProfile", "-File", probeScript, "-Mode", "Tree", "-RootPid", String(process.pid),
    "-StopFile", stopFile, "-GraceMs", String(graceMs)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const samples = [];
  const errors = [];
  const first = Promise.withResolvers();
  const stdout = createInterface({ input: child.stdout });
  stdout.on("line", line => {
    try {
      const record = JSON.parse(line);
      if (record.error) errors.push(record.error);
      else { samples.push(record); first.resolve(); }
    } catch { errors.push("Windows process-tree sampler returned a malformed record"); }
  });
  child.stderr.setEncoding("utf8").on("data", data => errors.push(data.trim()));
  child.on("error", error => errors.push(error.message));
  const closed = new Promise(resolve => child.once("close", resolve));
  return {
    samples, errors, pid: child.pid,
    async ready() {
      // Do not miss a fast shell launch while PowerShell/CIM initializes.
      const timer = setTimeout(() => first.reject(Error("No initial process-tree observation")), 15_000);
      try { await first.promise; } finally { clearTimeout(timer); }
    },
    async flushThrough(epochMs) {
      const deadline = Date.now() + 3500;
      while ((samples.at(-1)?.timeMs ?? 0) <= epochMs && Date.now() < deadline && child.exitCode === null) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    },
    final: () => samples.findLast(sample => sample.final) ?? null,
    async close() {
      if (child.exitCode === null) await writeFile(stopFile, "stop\n");
      const timeout = setTimeout(() => { errors.push("Process-tree sampler did not finish teardown"); child.kill(); }, graceMs + 15_000);
      await closed;
      clearTimeout(timeout);
      stdout.close();
    },
  };
}

export function watchAllocation(pid) {
  const child = spawn("pwsh", ["-NoProfile", "-File", probeScript, "-Mode", "Sample", "-StudioPid", String(pid)], {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const samples = [];
  const errors = [];
  const stdout = createInterface({ input: child.stdout });
  stdout.on("line", line => {
    try { samples.push(JSON.parse(line)); }
    catch { errors.push("Windows allocation sampler returned a malformed record"); }
  });
  child.stderr.setEncoding("utf8").on("data", data => errors.push(data.trim()));
  child.on("error", error => errors.push(error.message));
  const closed = new Promise(resolve => child.once("close", resolve));
  return {
    samples, errors,
    async close() {
      if (child.exitCode === null) child.kill();
      await closed;
      stdout.close();
    },
  };
}
