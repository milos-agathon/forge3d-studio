import assert from "node:assert/strict";
import test from "node:test";
import { ecoFrameBudget as b, ecoFrameBytes, ecoMaxPixels, resolveBudget } from "../state/performanceProfile.ts";

const api = () => import("./frameMemory.ts");
const eco = resolveBudget("eco");
test("drape accounting includes unique backing stores and the single in-flight mip transfer", async()=>{
  const {drapeMemory}=await api();
  const bytes=new Uint8Array(512);
  const levels=new Map([[0,{image:{data:bytes}}],[1,{image:{data:bytes.subarray(0,128)}}],
    [2,{image:{data:new Uint8Array(32)}}],[3,{}]]);
  const owner={levels,transferBytes:512};
  assert.deepEqual(drapeMemory(owner),{cached:544,transfer:512});
  levels.clear();
  owner.transferBytes=0;
  assert.deepEqual(drapeMemory(owner),{cached:0,transfer:0});
  assert.deepEqual(drapeMemory(undefined),{cached:0,transfer:0});
});
test("the PNG drape dimensions are bounded before either renderer decodes pixels",async()=>{
  const {checkDrapeHeader}=await api();
  const header=(width,height)=>{
    const data=Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000","hex");
    data.writeUInt32BE(width,16);
    data.writeUInt32BE(height,20);
    return data.toString("base64");
  };
  for(const size of [1024,2048]) {
    for (const [w,h] of [[size,size],[size,1],[1,size]])checkDrapeHeader(header(w,h),size);
    for (const [w,h] of [[size+1,1],[1,size+1],[size,0],[0,size],[size,0xffffffff]]) {
      assert.throws(()=>checkDrapeHeader(header(w,h),size),/active preview limit/);
    }
    for(const bad of ["","eA==","?".repeat(32),"a".repeat(32)])
      assert.throws(()=>checkDrapeHeader(bad,size),/PNG/);
  }
});
test("Eco resize counts a shared runtime once and still reserves both frame generations",async()=>{
  const {frameLedger,measuredFramePeak}=await api();
  // Reproduced on the physical reference GPU with Bryce at 1.25 -> 1.5 DPR.
  const before=frameLedger({width:634,height:714},eco);
  const actual={attachments:161271436,staging:0,readback:0,cpu:131072};
  const after=frameLedger({width:537,height:697},eco,{retained:actual});
  const peak=measuredFramePeak(after,actual,before.generation,eco);
  assert.ok(after.reserve+actual.attachments+after.overlap>eco.runtimeBytes);
  assert.equal(peak,Math.max(after.total,after.reserve+actual.attachments+
    after.staging+after.readback+after.cpu+before.generation));
  assert.ok(peak<eco.runtimeBytes);
  for(const delta of [-1,0,1]){
    const changed={...actual,attachments:actual.attachments+eco.runtimeBytes-peak+delta};
    assert.equal(measuredFramePeak(after,changed,before.generation,eco)<=eco.runtimeBytes,delta<=0);
  }
  const growth=frameLedger({width:1024,height:768},eco,{retained:actual});
  assert.ok(measuredFramePeak(growth,actual,before.generation,eco)>=ecoFrameBytes(1024*768));
});
test("admission preserves the two-generation Eco floor and rejects measured excess before allocation", async () => {
  const { planFrame, frameLedger } = await api();
  assert.equal(eco.runtimeBytes,384 * 1024**2);
  assert.equal(b.fixedReserve,64 * 1024**2);
  assert.equal(b.bytesPerPixel,124);
  assert.equal(b.generations,2);
  assert.ok(b.textureReserve >= 4 * (4 * (4**11 - 1) / 3));
  assert.equal(ecoMaxPixels, Math.floor((b.limit - ecoFrameBytes(0))/248));
  for (const delta of [-1,0,1]) {
    const pixels = ecoMaxPixels + delta;
    const footprint = frameLedger({width:pixels,height:1},eco);
    // The proposal is an independent lower bound. Aligned GPU copies can
    // refuse even the last nominally admissible row.
    const padding = Math.ceil(pixels * 4 / 256) * 256 - pixels * 4;
    assert.equal(ecoFrameBytes(pixels) <= b.limit,delta <= 0);
    assert.equal(footprint.total,ecoFrameBytes(pixels) + 4*padding);
    assert.equal(footprint.admitted,ecoFrameBytes(pixels) + 4*padding <= b.limit);
  }
  const aligned = {width:1024,height:640};
  const ledger = frameLedger(aligned,eco);
  assert.equal(ledger.total,ecoFrameBytes(1024*640));
  for (const delta of [-1,0,1]) {
    const exact = {...eco, runtimeBytes:ledger.total + delta};
    const planned = planFrame(aligned,exact);
    assert.equal(planned.width === aligned.width, delta >= 0);
    assert.ok(planned.ledger.admitted);
  }
  const old = {attachments:260*1024**2,staging:6*1024**2,readback:8*1024**2,cpu:5*1024**2};
  const reduced = planFrame(aligned,eco, {retained:old});
  assert.ok(reduced.width < aligned.width);
  assert.ok(reduced.ledger.total <= eco.runtimeBytes);
  assert.equal(reduced.ledger.overlap,Object.values(old).reduce((a,v)=>a+v,0));
  assert.throws(()=>planFrame(aligned,eco,{retained:{...old,attachments:b.limit}}),/memory|budget/i);
  assert.throws(()=>planFrame(aligned,eco,{retained:{...old,cpu:NaN}}),/invalid/i);
});
test("minimum device, memory and pixel constraints preserve proportional dimensions", async () => {
  const {planFrame} = await api();
  for (const maxDpr of [1,1.25,1.5,2]) {
    const size = {width:Math.floor(2304*maxDpr),height:Math.floor(1296*maxDpr)};
    for (const texture of [512,8192]) for (const pixels of [180000,640000,2500000]) {
      const plan = planFrame(size,eco,{texture,pixels});
      assert.ok(plan.width<=texture && plan.height<=texture && plan.width*plan.height<=pixels);
      assert.ok(plan.ledger.total<=b.limit && plan.ledger.admitted);
      assert.ok(Math.abs(plan.height-plan.width*9/16)<1);
    }
  }
  assert.equal(planFrame({width:0,height:1440},eco),undefined);
  assert.equal(planFrame({width:800,height:0},eco),undefined);
  assert.throws(()=>planFrame({width:640,height:480},eco,{texture:0}),/dimension|limit/i);
});
test("allocation recovery makes three reductions at most and never swallows unrelated errors", async () => {
  const {AllocationRecovery, runtimeFootprint} = await api();
  const recovery = new AllocationRecovery();
  const size = {width:1024,height:512};
  const memory = runtimeFootprint({
    currentBytes:12*1024, categories:{readback:1024,staging:2048}
  },{depth:4096,map:512,cpu:768});
  assert.deepEqual(memory,{attachments:13824,readback:1024,staging:2048,cpu:768});
  for (const error of [new Error("shader compile failed"),{code:"DEVICE_LOST"},null]) {
    assert.equal(recovery.reduce(size, error),false);
  }
  for (const error of [new RangeError("Array buffer allocation failed"),
    {code:"RESOURCE_LIMIT_EXCEEDED"},{name:"GPUOutOfMemoryError"}]) {
    const before = recovery.plan(size,eco);
    assert.ok(recovery.reduce(before,error));
    assert.ok(recovery.plan(size,eco).width<before.width);
  }
  assert.equal(recovery.reduce(size,{code:"RESOURCE_LIMIT_EXCEEDED"}),false);
  recovery.reset();
  assert.equal(recovery.plan(size,eco).width,size.width);
});

test("Eco sizes replacement shadows before allocation without losing the drape or two-generation floor",async()=>{
  const {planFrame,frameLedger}=await api();
  const view={width:794,height:794};
  const known={webGpu:true,shadowResolution:1024};
  const exact=planFrame(view,eco,known);
  assert.deepEqual([exact.width,exact.height],[794,794],"a 1024² replacement shadow cannot cost a second 4096² depth texture");
  const conservative=frameLedger(view,eco,{webGpu:true});
  assert.equal(exact.ledger.reserve,b.fixedReserve+12*1024**2+b.textureReserve);
  assert.equal(exact.ledger.startup,conservative.startup-b.fixedReserve+1024**2*4);
  assert.equal(exact.ledger.resize,conservative.resize);
  assert.ok(exact.ledger.total>=ecoFrameBytes(view.width*view.height));
  assert.ok(exact.ledger.total>=exact.ledger.reserve+2*exact.ledger.generation);
  assert.ok(exact.ledger.admitted&&exact.ledger.total<=b.limit);
  for(const size of [256,512,1024,2048,4096]){
    const cost=frameLedger(view,eco,{webGpu:true,shadowResolution:size});
    assert.equal(cost.startup,conservative.startup-b.fixedReserve+size**2*4);
    assert.ok(cost.total>=cost.reserve+cost.generation*2);
  }
  for(const size of [0,1,128,300,511,8192,-1,NaN,Infinity,undefined]){
    assert.deepEqual(frameLedger(view,eco,{webGpu:true,shadowResolution:size}),conservative);
  }
  const grown=planFrame(view,eco,{webGpu:true,shadowResolution:4096,previousGeneration:exact.ledger.generation});
  assert.ok(grown.width<794&&grown.height<794&&grown.ledger.admitted);
  assert.ok(grown.ledger.overlap>=exact.ledger.generation);
  assert.deepEqual(frameLedger(view,eco,{shadowResolution:1024}),frameLedger(view,eco));
  const high=resolveBudget("high");
  assert.deepEqual(frameLedger(view,high,known),frameLedger(view,high,{webGpu:true}));
});

test("a texture refused during startup rejects instead of trapping the runtime", async () => {
  const { startRuntime, FrameAllocationError, allocationFailure } = await api();
  const run = async (refuse, settle) => {
    const sizes = [], device = { destroyed: 0, destroy() { this.destroyed++; },
      createTexture({ size }) { if (refuse && !this.destroyed) throw refuse; sizes.push(size); return {}; } };
    const native = async () => device;
    globalThis.GPUAdapter = class {};
    GPUAdapter.prototype.requestDevice = native;
    let disposed = 0;
    const result = startRuntime(async () => {
      const got = await new GPUAdapter().requestDevice({});
      assert.equal(GPUAdapter.prototype.requestDevice, native, "only this startup is guarded");
      got.createTexture({ size: [640, 480, 1] });
      return settle({ dispose() { disposed++; } });
    });
    const outcome = await result.then(value => ({ value }), error => ({ error }));
    assert.equal(GPUAdapter.prototype.requestDevice, native);
    assert.equal(Object.hasOwn(device, "createTexture"), true);
    return { ...outcome, device, sizes, disposed };
  };
  const refusal = new RangeError("Array buffer allocation refused by driver");
  for (const settle of [value => value, () => { throw Error("device lost"); }]) {
    const { error, device, sizes } = await run(refusal, settle);
    assert.ok(error instanceof FrameAllocationError && error.cause === refusal);
    assert.ok(allocationFailure(error));
    assert.equal(device.destroyed, 1);
    assert.deepEqual(sizes, [[1, 1, 1]]);
  }
  assert.equal((await run(refusal, value => value)).disposed, 1);
  const good = await run(undefined, value => value);
  assert.ok(good.value && !good.disposed && !good.device.destroyed);
  assert.equal((await run(undefined, () => { throw Error("no adapter"); })).error.message, "no adapter");
  assert.equal((await run(new TypeError("bad descriptor"), value => value)).error.message, "bad descriptor");
  delete globalThis.GPUAdapter;
});

test("a texture refused during a vector upload ends that device without trapping", async () => {
  const { uploadFrameVectors, FrameAllocationError } = await api();
  const refusal = new RangeError("Array buffer allocation refused by driver"), sizes = [];
  let destroyed = 0;
  const device = { destroy() { destroyed++; }, createTexture({ size }) { if (!destroyed) throw refusal; sizes.push(size); return {}; } };
  const native = device.createTexture;
  assert.throws(() => uploadFrameVectors(() => device.createTexture({ size: [640, 480, 1] }), device),
    error => error instanceof FrameAllocationError && error.cause === refusal);
  assert.deepEqual([destroyed, sizes, device.createTexture], [1, [[1, 1, 1]], native]);
  const trap = Object.assign(Error("unreachable"), { code: "INTERNAL_ERROR" });
  assert.throws(() => uploadFrameVectors(() => { throw trap; }, device), error => error === trap);
  uploadFrameVectors(() => {}, undefined);
});
