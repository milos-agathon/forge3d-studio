import assert from "node:assert/strict";
import { writeFile,readFile } from "node:fs/promises";
import { inventoryGpu } from "../rev3/gpu-inventory.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const [manifest,target]=process.argv.slice(2);
const {sourceFingerprint,shellSha256}=JSON.parse(await readFile(manifest,"utf8"));
assert.equal(process.platform,"win32");
assert.match(sourceFingerprint,/^[a-f0-9]{64}$/i);
assert.match(shellSha256,/^[a-f0-9]{64}$/i);
const calls=[];
const providerFixture=inventoryGpu(tool=>{
  calls.push(tool);
  assert.match(tool,/powershell/i);
  return JSON.stringify([{Name:"Intel(R) Graphics",DriverVersion:"fixture"}]);
},"win32");
assert.equal(calls.length,1);
assert.equal(providerFixture.windows.status,"available");
assert.equal(providerFixture.nvidia.status,"not-applicable");
const optionalCalls=[];
const missingNvidiaUtility=inventoryGpu(tool=>{
  optionalCalls.push(tool);
  if(tool==="powershell.exe") return JSON.stringify([{Name:"NVIDIA GeForce RTX 3070",DriverVersion:"fixture"}]);
  throw Object.assign(new Error("Fixture program unavailable"),{code:"ENOENT"});
},"win32");
assert.deepEqual(optionalCalls,["powershell.exe","nvidia-smi"]);
assert.equal(missingNvidiaUtility.windows.status,"available");
assert.deepEqual(missingNvidiaUtility.nvidia,{status:"unavailable",reason:"ENOENT"});
const reference=inventoryGpu();
assert.equal(reference.windows.status,"available");
assert.equal(reference.nvidia.status,"available");
assert.ok(reference.windows.adapters.some(a=>/RTX 3070/i.test(a.Name)));
assert.match(reference.nvidia.details,/RTX 3070/);
const report={sourceFingerprint,shellSha256,driverProviderSha256:await sha256File("scripts/rev3/gpu-inventory.mjs"),
  observedUtc:new Date().toISOString(),providerFixture,calls,missingNvidiaUtility,optionalCalls,reference,passed:true,
  scope:"Provider fixture for absent NVIDIA tools. Hardware qualification covers the local RTX 3070 only."};
await writeFile(target,JSON.stringify(report,null,2)+"\n",{flag:"wx"});
console.log(report);
