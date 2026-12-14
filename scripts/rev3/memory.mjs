// Count WebGPU allocations independently of W12's getMemoryReport.
// The API handle counter is adapted from the Phase F resource monitor.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop} from "./suite.mjs";
import {verifyMemoryEvents} from "./memory-events.mjs";
import {watchAllocation} from "../phase-e/e05_host.mjs";
import {applicationMemory} from "../phase-e/stats.mjs";
import {resolveBudget,ecoFrameBudget as b,ecoMaxPixels,ecoFrameBytes} from "../../src/state/performanceProfile.ts";
import {frameLedger,planFrame} from "../../src/viewport/frameMemory.ts";
async function allocations(){
  const time=()=>performance.now();
  const t=window.__resources={bytes:0,peak:0,events:[],unclassified:[],lost:[],textureFaults:[],refuse:0,serial:0};
  const devices=new WeakMap(), handles=new WeakMap();
  t.errors=[];
  const {Forge3DRuntime:R}=await import(new URL("forge3d-web/index.js",document.baseURI).href);
  const resize=R.prototype.resize;
  t.resizes=[];
  R.prototype.resize=function(size,...args){
    const record={ms:time(),size};
    t.resizes.push(record);
    try {return resize.call(this,size,...args);}
    catch(error){
      record.error={message:error.message,code:error.code,name:error.name,stack:error.stack};
      throw error;
    }
  };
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
      if(texture&&t.refuse>0&&w>=320&&h>=240&&(descriptor.usage&GPUTextureUsage.RENDER_ATTACHMENT)){
        t.refuse--;
        window.__refusedDevice=new WeakRef(this);
        t.textureFaults.push({w,h,ms:time()});
        throw new RangeError("Allocation refusal for resize");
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
  const make=CanvasRenderingContext2D.prototype.createImageData;
  t.planes=[];t.rejectPlanes=0;
  CanvasRenderingContext2D.prototype.createImageData=function(w,h,...args){
    if(this.canvas.classList.contains("viewport-canvas--compatibility")){
      const rejected=t.rejectPlanes>0;
      t.planes.push({w,h,rejected,ms:time()});
      if(rejected){
        t.rejectPlanes--;
        throw new RangeError("Array buffer allocation refused by driver");
      }
    }
    return make.call(this,w,h,...args);
  };
  performance.mark("forge3d:trace:display");
  return true;
}

const tier=resolveBudget("eco");
function boundaries(){
  assert.deepEqual([b.fixedReserve,b.bytesPerPixel,b.generations,b.limit],[64*1024**2,124,2,384*1024**2]);
  assert.equal(b.textureReserve,Math.ceil(4*1024**2*4*4/3));
  return [-1,0,1].map(offset=>{
    const pixels=ecoMaxPixels+offset;
    assert.equal(ecoFrameBytes(pixels)<=b.limit,offset<=0);
    // Actual row-pitch accounting can lower this theoretical maximum.
    const measured=frameLedger({width:pixels,height:1},tier);
    const plan=planFrame({width:pixels,height:1},tier,{texture:pixels});
    assert.ok(plan.ledger.admitted&&plan.width<=ecoMaxPixels);
    assert.equal(measured.admitted,plan.width===pixels);
    return {pixels,estimate:ecoFrameBytes(pixels),measured,plan};
  });
}
const view="document.querySelector('.viewport')";
const most="performance.getEntriesByName('forge3d:display:present').at(-1)?.detail";
const lastOn="performance.getEntriesByType('mark').filter(e=>e.name.endsWith(':present')||e.name.endsWith(':remap')).at(-1)?.detail";
const marks="performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:display:')).map(e=>({at:e.startTime,...e.detail,name:e.name}))";
const extent=f=>f.rasterWidth*f.rasterHeight;
await runDesktop("3.5 independent API, process and allocation measurements",async api=>{
  const {ev,state,wait,ui,submit,c,click,data}=api;
  data.boundary=boundaries();
  const sampler=watchAllocation(ui.pid);
  await ev("("+allocations.toString()+")()");
  const select=async name=>{await click("menu.view");await click("view.renderer."+name);};
  const frame=()=>ev(most);
  const metrics=(width,height,deviceScaleFactor)=>c.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor,mobile:false});
  const ready=async(backend,after)=>{
    await wait(async()=>{
      const f=await frame();
      return f&&f.revision>after&&!f.moving&&f.backend===backend&&f.eco&&f.grids[0]===64&&
        await ev(view+".dataset.terrainReady==='true'");
    },100000);
    await delay(350);
    const f=await frame();
    assert.equal(f.backend,backend);
    return f;
  };
  const measure=async(label,backend,w,h,dpr)=>{
    const prior=await state();
    const before=(await frame()).revision;
    await metrics(w,h,dpr);
    await wait("devicePixelRatio==="+dpr+" && innerWidth==="+w+" && innerHeight==="+h);
    await wait(lastOn+"?.dpr==="+dpr);
    const f=await ready(backend,before);
    const bytes=await ev("({current:__resources.bytes,peak:__resources.peak})");
    const heap=await c.send("Runtime.getHeapUsage");
    const record={label,w,h,dpr,f,bytes,heap,time:Date.now()};
    await ui.record("size",record);data.observations.push(record);
    assert.equal(f.dpr,dpr);
    const surface=view+".querySelector('canvas:not([hidden])').getBoundingClientRect()";
    assert.equal(f.width,await ev(surface+".width"));
    assert.equal(f.height,await ev(surface+".height"));
    const m=f.memory;
    if(backend==="webgpu"){
      assert.equal(m.deviceBudget,b.limit);
      assert.ok(m.peak<=b.limit&&m.reported>0&&m.ledger.admitted);
      assert.ok(m.ledger.readback>=extent(f)*4);
      assert.ok(m.ledger.overlap>=m.ledger.generation&&bytes.current>0);
    }else{
      assert.ok(m.raster>=extent(f)*32&&m.scratch>0&&m.scene>0);
      assert.ok(m.retained<=m.peak&&m.peak<=b.limit);
      assert.ok(extent(f)<=tier.idlePixels);
    }
    assert.deepEqual((await state()).project,prior.project);
    console.log(label,extent(f),m.peak,bytes);
    return f;
  };
  try{
    await wait(()=>sampler.samples.length>=2,30000);
    const begin=Date.now();
    await metrics(1280,800,1);
    await submit("perf eco; new bryce; mode solid");
    await select("forge3d-web");
    await ready("webgpu",0);
    for(const [w,h,dpr] of [[1024,640,1],[1440,900,1.25],[1920,1080,2],[3840,2160,1]]){
      await measure("gpu-"+w,"webgpu",w,h,dpr);
    }
    await ev("__resources.refuse=1");
    const reduced=await measure("gpu-refusal","webgpu",1366,768,1);
    assert.equal(await ev("__resources.textureFaults.length"),1);
    await ui.record("refusals",await ev("__resources.resizes.filter(r=>r.error)"));
    assert.ok(extent(reduced)<=reduced.width*reduced.height/2);
    const retired=(await ev(marks)).findLast(m=>m.name.endsWith(":dispose")&&m.backend==="webgpu");
    assert.ok(retired?.disposed&&retired.generation!==reduced.generation);
    assert.deepEqual(retired.cleanupErrors,[]);
    for(let i=0;i<3;i++){
      await c.send("HeapProfiler.collectGarbage");
      await delay(400);
    }
    const reachable=await ev("!!window.__refusedDevice.deref()");
    await ui.record("failed-device",{retired,reachable});
    assert.equal(reachable,false,"Failed texture allocation retained the retired device");
    await select("compatibility");
    await ready("compatibility",reduced.revision);
    await measure("cpu-full","compatibility",1440,900,1);
    await ev("__resources.rejectPlanes=1");
    const half=await measure("cpu-refusal","compatibility",1280,720,1);
    assert.ok(extent(half)<=half.width*half.height/2);
    assert.equal(await ev("__resources.planes.filter(p=>p.rejected).length"),1);
    await ev("__resources.rejectPlanes=3");
    await metrics(1366,768,1);
    await wait("__resources.planes.filter(p=>p.rejected).length===4",15000);
    await delay(650);
    const attempts=await ev("__resources.planes.filter(p=>p.rejected)");
    assert.equal(attempts.length,4);
    for(let i=2;i<4;i++)assert.ok(attempts[i].w*attempts[i].h<=attempts[i-1].w*attempts[i-1].h/2);
    assert.equal(await ev("document.querySelectorAll('.viewport canvas:not([hidden])').length"),0);
    const warning=await ev("document.querySelector('[data-viewport-backend]').innerText");
    await ui.record("exhausted",{attempts,warning});
    assert.match(warning,/memory|budget|allocation/i);
    await ui.shot("allocation-refused");
    await measure("cpu-retry","compatibility",1440,900,1);
    await select("forge3d-web");
    const revived=await ready("webgpu",half.revision);
    await measure("gpu-restart","webgpu",1280,800,2);
    assert.notEqual(revived.generation,reduced.generation);
    await verifyMemoryEvents(api);
    const dispose=(await ev(marks)).filter(m=>m.name.endsWith(":dispose")&&m.backend==="compatibility");
    assert.ok(dispose.length&&dispose.every(m=>m.retained===0&&m.scratch===0));
    const actual=await ev("__resources");
    assert.deepEqual(actual.unclassified,[]);
    assert.deepEqual(actual.errors,[]);
    const attached=actual.events.filter(e=>e.attachment);
    assert.ok(attached.length>0&&actual.peak>0);
    const end=Date.now();
    await delay(1500);
    const {samples,...memory}=applicationMemory(sampler.samples,begin,end);
    data.memory={...memory,begin,end,apiPeakBytes:actual.peak,apiPeakIsUpperBound:true,attachmentCount:attached.length,
      bufferCount:actual.events.filter(e=>e.type==="buffer").length,
      readbackBytes:actual.events.filter(e=>e.access==="readback").reduce((n,e)=>n+e.bytes,0),
      stagingBytes:actual.events.filter(e=>e.access==="staging").reduce((n,e)=>n+e.bytes,0)};
    assert.ok(memory.privateCoverage&&memory.gpuCoverage,JSON.stringify(memory));
    assert.deepEqual(sampler.errors,[]);
  }finally{
    await sampler.close();
    await ui.write("allocations",await ev(marks));
    await ui.write("host",{samples:sampler.samples,errors:sampler.errors});
    await ui.write("device",await ev("__resources"));
    await c.send("Emulation.clearDeviceMetricsOverride");
  }
});
