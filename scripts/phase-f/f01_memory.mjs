// Separate API allocations, Studio's admission estimate and the Windows
// process/GPU sampler. A logical WebGPU resource is not a WDDM allocation.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktop,stamp } from "./desktop_probe.mjs";
import { metrics,makePlane,newFaultMonitor,screenData,planeEvidence,displayed,changeRenderer,settled,view,sample } from "./f01_viewport.mjs";
import { ecoFrameBudget as b,ecoMaxPixels,resolveBudget } from "../../src/state/performanceProfile.ts";
import { admitFrame,frameLedger,measuredFramePeak,withFrameLimit } from "../../src/viewport/frameMemory.ts";
import { watchAllocation } from "../phase-e/e05_host.mjs";
import { applicationMemory } from "../phase-e/stats.mjs";

const eco = resolveBudget("eco");

export function consumeOffer(arm, entries, width, height, viewportWidth, viewportHeight) {
  if (!arm?.remaining || arm.viewport[0] !== viewportWidth || arm.viewport[1] !== viewportHeight) return;
  const entry = entries.length > arm.offerCount && entries.at(-1);
  const offer = entry && entry.detail;
  if (!offer || entry.startTime < arm.at ||
      offer.width !== width || offer.height !== height) return;
  arm.remaining--;
  arm.offerCount=entries.length;
  return { ...offer, offeredAt: entry.startTime };
}

function allocations(consumeOffer){
  const time=()=>performance.now();
  const t=window.__resources={bytes:0,peak:0,events:[],unclassified:[],lost:[],textureFaults:[],cpuFaults:[],arms:{},serial:0};
  const offers=backend=>performance.getEntriesByName("forge3d:allocation:"+backend+"-offer","mark");
  window.__armAllocation=(backend,count,width,height)=>{
    const arm={remaining:count,viewport:[width,height],at:time(),offerCount:offers(backend).length};
    t.arms[backend]=arm;
    return arm.at;
  };
  const maybeRefuse=(backend,w,h)=>consumeOffer(t.arms[backend],offers(backend),w,h,innerWidth,innerHeight);
  const createImage=CanvasRenderingContext2D.prototype.createImageData;
  CanvasRenderingContext2D.prototype.createImageData=function(w,h){
    const fault=this.canvas.matches(".viewport-canvas")&&t.arms.compatibility?.remaining&&maybeRefuse("compatibility",w,h);
    if(fault){
      t.cpuFaults.push({...fault,ms:time(),viewport:[innerWidth,innerHeight]});
      throw new RangeError("F01 image data allocation refusal");
    }
    return createImage.apply(this,arguments);
  };
  const devices=new WeakMap(), handles=new WeakMap();
  t.errors=[];
  window.addEventListener("error",event=>t.errors.push({ms:time(),error:String(event.error?.stack??event.message)}));
  window.addEventListener("unhandledrejection",event=>t.errors.push({ms:time(),reason:String(event.reason?.stack??event.reason)}));
  // Some browser objects release only on collection. The API high-water
  // mark is therefore an upper bound distinct from actual Windows usage.
  const collected=new FinalizationRegistry(rec=>free(rec,"collected"));
  window.__resourceCollector=collected;
  const formatBytes=format=>{
    if(/^r8/.test(format)||format==="stencil8")return 1;
    if(/^r16|^rg8|^depth16/.test(format))return 2;
    if(/^rgba8|^bgra8|^rg16|^r32|^depth(24|32)|^rgb10|^rg11|^rgb9/.test(format))return 4;
    if(/^rgba16|^rg32/.test(format))return 8;
    if(/^rgba32/.test(format))return 16;
  };
  function free(rec,source){
    if(rec.freed)return;
    rec.freed=true;
    rec.device.live.delete(rec);
    t.bytes-=rec.bytes;
    t.events.push({op:"release",source,ms:time(),id:rec.id,bytes:rec.bytes,live:t.bytes});
  }
  function record(device,item,detail,bytes){
    let d=devices.get(device);
    if(!d){
      d={live:new Set(),id:t.serial++};
      devices.set(device,d);
      device.lost.then(info=>{
        for(const entry of d.live)free(entry,"device.lost");
        t.lost.push({device:d.id,ms:time(),reason:info.reason,live:t.bytes});
      });
    }
    const rec={device:d,id:t.serial++,bytes};
    handles.set(item,rec);d.live.add(rec);
    collected.register(item,rec);
    t.bytes+=bytes;
    t.peak=Math.max(t.peak,t.bytes);
    t.events.push({op:"allocate",device:d.id,id:rec.id,ms:time(),...detail,bytes,live:t.bytes});
  }
  for(const [name,prototype] of [["createBuffer",GPUBuffer.prototype],["createTexture",GPUTexture.prototype]]){
    const create=GPUDevice.prototype[name],destroy=prototype.destroy;
    GPUDevice.prototype[name]=function(descriptor){
      const texture=name==="createTexture", size=descriptor.size;
      const w=size.width??size[0],h=size.height??size[1]??1;
      const fault=texture&&(descriptor.usage&GPUTextureUsage.RENDER_ATTACHMENT)&&t.arms.webgpu?.remaining&&maybeRefuse("webgpu",w,h);
      if(fault){
        t.textureFaults.push({...fault,ms:time(),viewport:[innerWidth,innerHeight],device:devices.get(this)?.id});
        throw new RangeError("F01 resize allocation refusal");
      }
      const item=create.apply(this,arguments);
      if(!texture){
        const access=(item.usage&GPUBufferUsage.MAP_READ)?"readback":
          (item.usage&GPUBufferUsage.MAP_WRITE||descriptor.mappedAtCreation)?"staging":"device";
        record(this,item,{type:"buffer",access,usage:item.usage},item.size);
        return item;
      }
      const bpp=formatBytes(item.format);
      if(!bpp){t.unclassified.push(item.format);return item;}
      let bytes=0;
      for(let i=0;i<item.mipLevelCount;i++){
        const layer=item.dimension==="3d"?Math.max(1,item.depthOrArrayLayers>>i):item.depthOrArrayLayers;
        bytes+=Math.max(1,item.width>>i)*Math.max(1,item.height>>i)*layer*item.sampleCount*bpp;
      }
      record(this,item,{type:"texture",format:item.format,width:item.width,height:item.height,depth:item.depthOrArrayLayers,
        samples:item.sampleCount,mips:item.mipLevelCount,usage:item.usage,attachment:!!(item.usage&GPUTextureUsage.RENDER_ATTACHMENT)},bytes);
      return item;
    };
    prototype.destroy=function(){
      const result=destroy.apply(this,arguments);
      const rec=handles.get(this);
      if(rec)free(rec,"destroy");
      return result;
    };
  }
  return true;
}
export function boundaries(){
  assert.deepEqual([b.fixedReserve,b.bytesPerPixel,b.generations,b.limit],[64*1024**2,124,2,384*1024**2]);
  assert.equal(b.textureReserve,Math.ceil(4*1024**2*4*4/3));
  const evidence=[];
  const resources={limit:b.limit};
  for(const offset of [-1,0,1]){
    const pixels=ecoMaxPixels+offset;
    const result=admitFrame(pixels,resources);
    assert.equal(result.ok,offset<=0);
    const calls=[];
    const actual=withFrameLimit({width:pixels,height:1},pixels,pixels,resources,(size,attempt,reserved)=>{
      calls.push({size,attempt,reserved});return size;
    });
    assert.ok(calls.every(r=>r.reserved<=b.limit));
    assert.equal(calls.length,1);
    assert.equal(calls[0].attempt,offset>0?1:0);
    assert.ok(actual.width*actual.height<=ecoMaxPixels);
    evidence.push({pixels,offset,result,calls});
  }
  const refusals=[];
  assert.throws(()=>withFrameLimit({width:1024,height:640},655360,8192,resources,(size,attempt)=>{
    refusals.push({size,attempt});throw new RangeError("allocation refusal");
  }),/allocation failed/);
  assert.deepEqual(refusals.map(r=>r.attempt),[0,1,2]);
  let called=false;
  assert.throws(()=>withFrameLimit({width:400,height:300},120000,8192,{...resources,liveBytes:b.limit},()=>{
    called=true;
  }),/memory budget/);
  assert.equal(called,false);
  const ledgerChecks=[];
  for(const [size,limits] of [
    [{width:800,height:603},{retained:{attachments:2400000,cpu:19200000,staging:0,readback:0},extraBytes:512**2*4}],
    [{width:690,height:646},{webGpu:true,shadowResolution:1024,previousGeneration:92000000,
      retained:{attachments:179000000,cpu:1800000,staging:1900000,readback:1900000}}],
    [{width:690,height:646},{webGpu:true,shadowResolution:4096,previousGeneration:92000000,
      retained:{attachments:179000000,cpu:1800000,staging:1900000,readback:1900000}}],
  ]){
    const planned=frameLedger(size,eco,limits);
    for(const delta of [-1,0,1]){
      const budget={...eco,runtimeBytes:planned.total+delta};
      assert.equal(frameLedger(size,budget,limits).admitted,delta>=0);
    }
    assert.equal(planned.staging,Math.ceil(size.width*4/256)*256*size.height);
    assert.equal(planned.readback,planned.staging);
    assert.ok(planned.overlap>=planned.generation);
    ledgerChecks.push({size,limits,planned});
  }
  assert.equal(ledgerChecks[2].planned.startup-ledgerChecks[1].planned.startup,(4096**2-1024**2)*4);
  return {budget:b,evidence,refusals,ledgerChecks};
}

function readbackReserve(width, height) {
  // Two four-byte planes with 256-byte WebGPU row alignment.
  return Math.ceil(width * 4 / 256) * 256 * height * 2;
}

export function verifyMeasuredAdmission(backend,a){
  assert.equal(a.limit,b.limit);
  assert.equal(a.limits.webGpu===true,backend==="webgpu");
  const ledger=frameLedger({width:a.width,height:a.height},eco,a.limits);
  assert.deepEqual(a.ledger,ledger);
  assert.equal(a.reserved,ledger.total);
  assert.ok(ledger.admitted&&a.reserved<=b.limit);
  assert.ok(ledger.overlap>=ledger.generation);
  if(backend==="compatibility"){
    assert.equal(a.rasterBytes,a.width*a.height*32);
    assert.ok(a.retainedBytes<=a.rasterBytes+(a.liveBytes??0));
    assert.ok(a.scratchBytes>0);
  }else{
    assert.ok(a.readbackBytes>=readbackReserve(a.width,a.height), "Both padded readback planes need a reservation");
    assert.ok(a.report.peakBytes<=b.limit&&a.report.currentBytes>0);
    assert.equal(a.peak,measuredFramePeak(ledger,a.actual,a.previousGeneration??0,eco));
    assert.ok(a.peak<=b.limit&&a.peak>=a.reserved);
  }
  return ledger;
}
const traces=api=>api.ev("performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:allocation:')).map(e=>({name:e.name,detail:e.detail,ms:e.startTime}))");
async function measure(api,fixture,backend,w,h,dpr,id,after=0) {
  const {ev,state,c,data}=api;
  const before=await state();
  await metrics(api,w,h,dpr);
  if(after) await api.wait(async()=>(await traces(api)).some(row=>row.ms>=after&&row.name.endsWith("allocation:"+backend)),75000);
  const f=await settled(api,backend,"eco");
  const s=await ev(screenData);
  assert.equal(s.dpr,dpr);
  assert.equal(await ev("innerWidth"),w);
  assert.equal(await ev("innerHeight"),h);
  const memory=await c.send("Runtime.getHeapUsage");
  const apiBytes=await ev("({current:__resources.bytes,peak:__resources.peak})");
  const allocations=await traces(api);
  const mark=allocations.findLast(record=>record.name==="forge3d:allocation:"+backend&&record.ms>=after&&
    record.detail.width===f.size.width&&record.detail.height===f.size.height);
  assert.ok(mark,JSON.stringify({id,backend,size:f.size,last:allocations.at(-1)}));
  const a=mark.detail;
  verifyMeasuredAdmission(backend,a);
  assert.deepEqual(stamp(before),stamp(await state()));
  data.observations.push({id,backend,w,h,dpr,frame:f,mark,memory,apiBytes});
  console.log(id,backend,f.size,mark.detail.attempt,mark.detail.reserved);
  await sample(api,fixture,backend,"eco",id+"-pick");
  return a;
}
async function qualify(api) {
  const {data,ev,wait,app,output,state}=api;
  data.boundary=boundaries();
  await newFaultMonitor(api);
  await ev("("+allocations.toString()+")("+consumeOffer.toString()+")");
  const sampler=watchAllocation(app.pid);
  try {
    await wait(()=>sampler.samples.length>=2,20000);
    const begin=Date.now();
    await metrics(api,1440,900,1);
    const fixture=await makePlane(api);
    await view(api,"profile-eco");
    await wait("document.querySelector('.app')?.dataset.profile==='eco'");
    await changeRenderer(api,"webgpu");
    for(const [w,h,dpr] of [[1024,640,1],[1440,900,1.25],[1920,1080,2],[3840,2160,1]]){
      await measure(api,fixture,"webgpu",w,h,dpr,"gpu-"+w);
    }
    const region=await state();
    // Refuse the backing size actually offered for the new layout.
    const gpuArm=await ev("__armAllocation('webgpu',1,1366,768)");
    const refused=await measure(api,fixture,"webgpu",1366,768,1,"gpu-refusal",gpuArm);
    const gpuFaults=await ev("__resources.textureFaults");
    assert.equal(gpuFaults.length,1);
    const [gpuFault]=gpuFaults;
    assert.equal(gpuFault.attempt,0);
    assert.equal(refused.attempt,1);
    assert.ok(refused.width*refused.height*2<=gpuFault.width*gpuFault.height);
    assert.ok(Number.isInteger(gpuFault.device));
    await wait("__resources.lost.some(event=>event.device==="+gpuFault.device+")");
    const retirement=await ev("__resources.lost.find(event=>event.device==="+gpuFault.device+")");
    assert.ok(retirement.ms>=gpuFault.ms);
    const failed=await traces(api);
    assert.ok(failed.some(row=>row.ms>=gpuArm&&row.name.endsWith("webgpu-refused")&&
      row.detail.width===gpuFault.width&&row.detail.height===gpuFault.height&&row.detail.attempt===0));
    assert.ok(failed.some(row=>row.ms>=gpuArm&&row.name.endsWith("webgpu-recovery")&&row.detail.attempt===1));
    data.gpuRefusal={offered:gpuFault,retirement,replacement:refused};
    await changeRenderer(api,"compatibility");
    await measure(api,fixture,"compatibility",1440,900,1,"cpu-full");
    const cpuArm=await ev("__armAllocation('compatibility',1,1280,720)");
    const reduced=await measure(api,fixture,"compatibility",1280,720,1,"cpu-refusal",cpuArm);
    const cpuFaults=await ev("__resources.cpuFaults");
    assert.equal(cpuFaults.length,1);
    const [cpuFault]=cpuFaults;
    assert.equal(cpuFault.attempt,0);
    assert.equal(reduced.attempt,1);
    assert.ok(reduced.width*reduced.height*2<=cpuFault.width*cpuFault.height);
    await view(api,"view.retry-webgpu");
    await settled(api,"compatibility","eco");
    // All four offers must come from the requested layout. Keep a fifth
    // armed through unrelated redraws to catch a restarted sequence.
    const exhaustedAt=await ev("__armAllocation('compatibility',5,1366,768)");
    await metrics(api,1366,768,1);
    await wait("__resources.cpuFaults.length>=5");
    await wait("/Viewport allocation failed/i.test(document.body.innerText)");
    await delay(300);
    const exhaustion=await ev("__resources.cpuFaults.slice(1)");
    assert.deepEqual(exhaustion.map(fault=>fault.attempt),[0,1,2,3]);
    assert.ok(exhaustion.every(fault=>fault.offeredAt>=exhaustedAt));
    for(let i=1;i<exhaustion.length;i++){
      const before=exhaustion[i-1],after=exhaustion[i];
      assert.ok(after.width*after.height*2<=before.width*before.height);
    }
    const error=await ev(screenData);
    assert.ok(!error.size);
    const notice=await ev("document.body.innerText.split(String.fromCharCode(10)).filter(line=>/allocation|budget|retry/i.test(line))");
    assert.ok(notice.some(line=>/Viewport allocation failed/i.test(line)),JSON.stringify(error));
    data.observations.push({id:"exhausted",error,notice,exhaustion,image:await api.screenshot("allocation-refused")});
    // Explicit retry recovers at the same layout without mutating the scene.
    await ev("__resources.arms.compatibility.remaining=0");
    const beforeRetry=await state();
    const retryAt=await ev("performance.now()");
    await view(api,"view.retry-webgpu");
    await settled(api,"compatibility","eco");
    const reset=(await traces(api)).findLast(row=>row.ms>=retryAt&&row.name.endsWith("allocation:compatibility"));
    assert.ok(reset);
    verifyMeasuredAdmission("compatibility",reset.detail);
    assert.equal(reset.detail.attempt,0);
    assert.deepEqual([reset.detail.width,reset.detail.height],[exhaustion[0].width,exhaustion[0].height]);
    assert.deepEqual(stamp(await state()),stamp(beforeRetry));
    data.cpuRefusal={offered:cpuFault,replacement:reduced,exhaustion,retry:reset};
    await measure(api,fixture,"compatibility",1440,900,1,"cpu-retry");
    await changeRenderer(api,"webgpu");
    await measure(api,fixture,"webgpu",1440,900,2,"gpu-restart");
    const finish=await state();
    assert.deepEqual(finish.project,{...region.project,updatedUnixMs:finish.project.updatedUnixMs});
    assert.deepEqual(stamp(finish),{...stamp(region),sequence:region.projectSequence+5});
    const all=await traces(api);
    const disposal=all.filter(m=>m.name.endsWith("compatibility-dispose"));
    assert.ok(disposal.length&&disposal.every(m=>!m.detail.retainedBytes&&!m.detail.scratchVertices));
    const actual=await ev("__resources");
    assert.deepEqual(actual.unclassified,[]);
    assert.deepEqual(actual.errors,[]);
    const attached=actual.events.filter(e=>e.attachment);
    assert.ok(attached.length>0&&actual.peak>0);
    const end=Date.now();
    await delay(1500);
    const {samples,...memory}=applicationMemory(sampler.samples,begin,end);
    assert.ok(memory.privateCoverage&&memory.gpuCoverage,JSON.stringify(memory));
    assert.deepEqual(sampler.errors,[]);
    data.memory={...memory,begin,end,apiPeakBytes:actual.peak,apiPeakIsUpperBound:true,attachmentCount:attached.length,
      bufferCount:actual.events.filter(e=>e.type==="buffer").length,
      readbackBytes:actual.events.filter(e=>e.access==="readback").reduce((n,e)=>n+e.bytes,0),
      stagingBytes:actual.events.filter(e=>e.access==="staging").reduce((n,e)=>n+e.bytes,0)};
  } finally{
    await sampler.close();
    data.lastFrame=await displayed(api).catch(()=>null);
    data.lastScreen=await ev(screenData).catch(()=>null);
    const save=(file,value)=>writeFile(join(output,file+".json"),JSON.stringify(value,null,2));
    await save("allocations",await traces(api));
    await save("host",{samples:sampler.samples,errors:sampler.errors});
    await save("device",await ev("__resources"));
    await save("events",await ev(planeEvidence));
  }
}
if(import.meta.main)await runDesktop("3.5 allocation boundary, overlapping resources, reduction and recovery",qualify);
