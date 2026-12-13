// Separate API allocations, Studio's admission estimate and the Windows
// process/GPU sampler. A logical WebGPU resource is not a WDDM allocation.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktop,stamp } from "./desktop_probe.mjs";
import { metrics,makePlane,newFaultMonitor,screenData,planeEvidence,displayed,changeRenderer,settled,view,sample } from "./f01_viewport.mjs";
import { ecoFrameBudget as b,ecoMaxPixels } from "../../src/state/performanceProfile.ts";
import { admitFrame,readbackReserve,withFrameLimit } from "../../src/viewport/frameMemory.ts";
import { watchAllocation } from "../phase-e/e05_host.mjs";
import { applicationMemory } from "../phase-e/stats.mjs";

function allocations(){
  const time=()=>performance.now();
  const t=window.__resources={bytes:0,peak:0,events:[],unclassified:[],lost:[],textureFaults:[],refuse:0,serial:0};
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
      const w=size.width??size[0],h=size.height??size[1];
      if(texture&&t.refuse>0&&w===720&&h===662&&innerWidth===1366&&innerHeight===768
          &&(descriptor.usage&GPUTextureUsage.RENDER_ATTACHMENT)){
        t.refuse--;
        t.textureFaults.push({w,h,ms:time(),viewport:[innerWidth,innerHeight]});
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
function boundaries(){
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
  return {budget:b,evidence,refusals};
}
const traces=api=>api.ev("performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:allocation:')).map(e=>({name:e.name,detail:e.detail,ms:e.startTime}))");
async function measure(api,fixture,backend,w,h,dpr,id) {
  const {ev,state,c,data}=api;
  const before=await state();
  await metrics(api,w,h,dpr);
  const f=await settled(api,backend,"eco");
  const s=await ev(screenData);
  assert.equal(s.dpr,dpr);
  assert.equal(await ev("innerWidth"),w);
  assert.equal(await ev("innerHeight"),h);
  const memory=await c.send("Runtime.getHeapUsage");
  const apiBytes=await ev("({current:__resources.bytes,peak:__resources.peak})");
  const allocations=await traces(api);
  const mark=allocations.findLast(record=>record.name==="forge3d:allocation:"+backend&&
    record.detail.width===f.size.width&&record.detail.height===f.size.height);
  assert.ok(mark,JSON.stringify({id,backend,size:f.size,last:allocations.at(-1)}));
  const a=mark.detail;
  assert.equal(a.limit,b.limit);
  assert.equal(admitFrame(a.width*a.height,a).total,a.reserved);
  assert.ok(a.reserved<=b.limit);
  if(backend==="compatibility"){
    assert.equal(a.rasterBytes,a.width*a.height*32);
    assert.ok(a.retainedBytes<=a.rasterBytes+(a.liveBytes??0));
    assert.ok(a.scratchBytes>0);
  }else{
    assert.ok(a.readbackBytes>=readbackReserve(a.width,a.height));
    assert.ok(a.report.peakBytes<=b.limit&&a.report.currentBytes>0);
  }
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
  await ev("("+allocations.toString()+")()");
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
    // Reduce once under a real attachment-creation exception.
    await ev("__resources.refuse=1");
    const refused=await measure(api,fixture,"webgpu",1366,768,1,"gpu-refusal");
    assert.equal(await ev("__resources.textureFaults.length"),1);
    assert.equal(refused.attempt,1);
    await changeRenderer(api,"compatibility");
    await measure(api,fixture,"compatibility",1440,900,1,"cpu-full");
    // A prior frame can still repaint between arming and the resize. It must
    // never consume the fault intended for the changed drawing surface.
    await ev("Object.assign(__plane,{refuse:1,refuseViewport:[1280,720],refuseSize:[634,614]});true");
    const reduced=await measure(api,fixture,"compatibility",1280,720,1,"cpu-refusal");
    assert.equal(reduced.attempt,1);
    const start=await ev("__plane.refusals.length");
    assert.equal(start,1);
    await ev("Object.assign(__plane,{refuse:3,refuseViewport:[1366,768],refuseSize:[720,662]});true");
    await metrics(api,1366,768,1);
    await wait("__plane.refusals.length===4");
    // The status appears on the next React commit. Let any unrelated paints
    // run too, so a fourth attempt cannot silently restore a stale surface.
    await wait("/Viewport allocation failed/i.test(document.body.innerText)");
    await delay(300);
    assert.equal(await ev("__plane.refusals.length"),4);
    const error=await ev(screenData);
    assert.ok(!error.size);
    const notice=await ev("document.body.innerText.split('\\n').filter(line=>/allocation|budget|retry/i.test(line))");
    assert.ok(notice.some(line=>/Viewport allocation failed/i.test(line)),JSON.stringify(error));
    data.observations.push({id:"exhausted",error,notice,image:await api.screenshot("allocation-refused")});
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
