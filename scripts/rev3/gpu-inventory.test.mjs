import assert from "node:assert/strict";
import test from "node:test";

test("the pinned W12 facade wraps real createTexture allocation refusals without an OOM code",async()=>{
  const {allocationFailure}=await import("../../src/viewport/frameMemory.ts");
  const {Forge3DError}=await import("../../node_modules/@forge3d/web/dist/runtime-failure.js");
  const resize=Forge3DError.from(new RangeError("Allocation refusal for resize"));
  assert.equal(resize.code,"INTERNAL_ERROR");
  assert.ok(allocationFailure(resize));
  assert.ok(!allocationFailure(Forge3DError.from(new Error("recursive use of an object"))));
  assert.ok(!allocationFailure(Forge3DError.from(new Error("Could not compile the shadow shader"))));
  // The actual WebAssembly boundary can erase the createTexture exception.
  // Only a trap from the size-dependent allocation is retryable this way.
  const {resizeFrame,AllocationRecovery}=await import("../../src/viewport/frameMemory.ts");
  const trap=Forge3DError.from(new WebAssembly.RuntimeError("unreachable"));
  const dropped=new AllocationRecovery();
  assert.ok(!allocationFailure(trap));
  assert.throws(()=>resizeFrame(()=>{throw trap;}),error=>error.cause===trap&&
    dropped.reduce({width:720,height:662},error));
  const ordinary=Forge3DError.from(new Error("validation failure"));
  assert.throws(()=>resizeFrame(()=>{throw ordinary;}),error=>error===ordinary);
  // Reproduce W12's mutable WASM borrow. The JS driver can throw inside
  // createTexture, before Rust gets to release the borrow.
  const refusal=new RangeError("Texture allocation failed");
  let borrowed=false,retired=false;
  const device=Object.create({
    destroy(){assert.equal(this,device);retired=true;},
    createTexture({size}){
      assert.equal(this,device);
      if(size[0]>1)throw refusal;
      assert.ok(retired);
      return {valid:false};
    }
  });
  const allocateSurface=()=>{
    borrowed=true;
    const texture=device.createTexture({size:[720,662]});
    assert.ok(!texture.valid);
    borrowed=false;
  };
  assert.throws(()=>resizeFrame(allocateSurface,device),error=>error.cause===refusal);
  assert.ok(retired&&!borrowed);
  assert.equal(Object.hasOwn(device,"createTexture"),false);
  const own=()=>({valid:true});
  Object.defineProperty(device,"createTexture",{value:own,configurable:true});
  const prior=Object.getOwnPropertyDescriptor(device,"createTexture");
  resizeFrame(()=>assert.ok(device.createTexture({size:[720,662]}).valid),device);
  assert.deepEqual(Object.getOwnPropertyDescriptor(device,"createTexture"),prior);
  assert.throws(()=>resizeFrame(()=>{throw ordinary;},device),error=>error===ordinary);
  assert.deepEqual(Object.getOwnPropertyDescriptor(device,"createTexture"),prior);
  const plan=dropped.plan({width:720,height:662},{eco:true,drape:1024,runtimeBytes:384*1024**2},{webGpu:true});
  assert.ok(plan.width*plan.height<=720*662/2);
});

test("W12 admission includes all live terrain targets, startup generations, shadow maps and pitched copies",async()=>{
  const {planFrame,frameLedger,measuredFramePeak}=await import("../../src/viewport/frameMemory.ts");
  const {resolveBudget}=await import("../../src/state/performanceProfile.ts");
  const eco=resolveBudget("eco");
  // Recorded through the actual API on the RTX 3070. Width and height
  // describe the visible frame, independent of the canvas's CSS rectangle.
  for(const [width,height,reported] of [[378,534,113259832],[794,794,195261704],[787,601,165135406]]){
    const bytes=frameLedger({width,height},eco,{webGpu:true});
    assert.ok(bytes.attachments>=191.33*width*height);
    assert.ok(bytes.total>=reported+bytes.staging+bytes.readback+bytes.cpu+bytes.generation);
  }
  const previous={width:794,height:794};
  const retained={attachments:195261704,staging:0,readback:0,cpu:131072};
  const gpu={webGpu:true,retained,previousGeneration:frameLedger(previous,eco,{webGpu:true}).generation};
  const failed={width:1113,height:851};
  assert.equal(frameLedger(failed,eco,gpu).admitted,false);
  const plan=planFrame(failed,eco,gpu);
  assert.ok(plan.width<failed.width&&plan.height<failed.height);
  assert.ok(plan.ledger.total<=eco.runtimeBytes);
  const paid=plan.width*plan.height;
  assert.ok(plan.ledger.total>=paid*357.33+134217728+10485760+plan.ledger.staging+plan.ledger.readback+plan.ledger.cpu);
  const at={...retained,attachments:Math.ceil(paid*192)+75*1024**2};
  assert.ok(measuredFramePeak(plan.ledger,at,gpu.previousGeneration,eco)<=eco.runtimeBytes);
  for(const delta of [-1,0,1]){
    const planned=planFrame(plan,{...eco,runtimeBytes:plan.ledger.total+delta},gpu);
    assert.equal(planned.width===plan.width,delta>=0);
  }
  const ready=planFrame({width:3840,height:2160},eco,{webGpu:true});
  assert.ok(ready.ledger.admitted&&ready.width*ready.height<=640000);
  assert.ok(ready.width*ready.height>450000);
  assert.throws(()=>planFrame(previous,eco,{...gpu,retained:{...retained,attachments:eco.runtimeBytes}}),/memory/i);
});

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
