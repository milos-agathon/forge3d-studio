import { execFileSync, spawn } from "node:child_process";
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
