import assert from "node:assert/strict";
import test from "node:test";

test("Intel-only inventory succeeds with no NVIDIA utility", async () => {
  const { inventoryGpu } = await import("./gpu-inventory.mjs");
  const commands = [];
  const result = inventoryGpu(command => {
    commands.push(command);
    if (command === "powershell.exe") return JSON.stringify([{ Name: "Intel UHD Graphics", DriverVersion: "31.0.1" }]);
    throw new Error("utility was not installed");
  }, "win32");
  assert.deepEqual(commands, ["powershell.exe"]);
  assert.equal(result.windows.adapters[0].Name, "Intel UHD Graphics");
  assert.equal(result.nvidia.status, "not-applicable");
});

test("optional provider failures are reported and NVIDIA remains a control", async () => {
  const { inventoryGpu } = await import("./gpu-inventory.mjs");
  const result = inventoryGpu(command => {
    if (command === "powershell.exe") throw new Error("inventory inaccessible");
    return "NVIDIA GeForce RTX 3070, 610.60";
  }, "win32");
  assert.equal(result.windows.status, "unavailable");
  assert.equal(result.nvidia.status, "available");
  assert.match(result.nvidia.details, /RTX 3070/);
  const unavailable = inventoryGpu(() => { throw new Error("unavailable"); }, "win32");
  assert.equal(unavailable.nvidia.status, "unavailable");
});
