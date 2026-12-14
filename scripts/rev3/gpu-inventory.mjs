import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function inventoryGpu(run = execFileSync, platform = process.platform) {
  const options = { encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] };
  let windows = { status: "not-applicable", adapters: [] };
  if (platform === "win32") {
    try {
      const raw = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference = 'Stop'; ConvertTo-Json -InputObject @(Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,CurrentHorizontalResolution,CurrentVerticalResolution,CurrentRefreshRate) -Compress"],
      options);
      const adapters = JSON.parse(raw.trim());
      if (!Array.isArray(adapters)) throw new Error("Missing controller list");
      windows = { status: adapters.length ? "available" : "unavailable", adapters };
    } catch (error) {
      windows = { status: "unavailable", adapters: [], reason: String(error.code ?? error.message).split(/\r?\n/)[0] };
    }
  }
  let nvidia = { status: "not-applicable" };
  if (windows.status !== "available" || windows.adapters.some(adapter => /nvidia/i.test(adapter.Name))) {
    try {
      const details = run("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"], options).trim();
      nvidia = details ? { status: "available", details } : { status: "unavailable", reason: "Empty inventory" };
    } catch (error) {
      nvidia = { status: "unavailable", reason: String(error.code ?? error.message).split(/\r?\n/)[0] };
    }
  }
  return { windows, nvidia };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {windows, nvidia} = inventoryGpu();
  console.log(JSON.stringify({windows, nvidia}, null, 2));
  if (process.argv.includes("--nvidia-control")) {
    const detected = windows.adapters.some(adapter => /nvidia/i.test(adapter.Name) &&
      nvidia.details?.toLowerCase().includes(adapter.Name.toLowerCase()));
    if (!detected || nvidia.status !== "available") process.exitCode = 1;
  }
}
