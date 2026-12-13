// Real packaged WebView2, not the debug build. Observe browser APIs while
// forwarding successful work unchanged. The only injected faults are opt-in
// allocation refusal, device destruction and device recreation rejection.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { stat,writeFile,appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktop,query,stamp } from "./desktop_probe.mjs";
import { sha256File } from "../package-windows-inputs.mjs";
import { frame,visible } from "./f01_camera.mjs";
import { q } from "./f01_assets.mjs";
import { viewportDimensions } from "../../src/viewport/viewportState.ts";
import { resolveBudget } from "../../src/state/performanceProfile.ts";

function instrument(){
  const marks=window.__plane={
    requests:0,losses:[],rejections:0,devices:[],released:0,refuse:0,refusals:[],
    copies:[], latestPointer:null, completed:[], turn:0, cpu:[], refusedAt:null
  };
  window.forge3dTraceViewportFrames=true;
  const time=()=>performance.now();
  function record(type,detail={}){
    marks.completed.push({type,ms:time(),turn:marks.turn,...detail});
  }
  for(const name of ["pointerdown","pointerup","pointercancel","lostpointercapture","wheel","pointermove"]){
    window.addEventListener(name,e=>{
      if(!e.target?.closest?.(".viewport"))return;
      ++marks.turn;
      marks.latestPointer={x:e.clientX,y:e.clientY,id:e.pointerId};
      record(name,marks.latestPointer);
    },true);
  }
  window.addEventListener("pointerup",()=>{
    if(!marks.latestPointer)return;
    const present=performance.getEntriesByType("mark").findLast(e=>e.name==="forge3d:display:present"||e.name==="forge3d:display:remap");
    const pick=performance.getEntriesByName("forge3d:display:pick").at(-1);
    record("release",{pick:pick?.detail,pickMs:pick?.startTime,shown:present?.detail,shownMs:present?.startTime});
  });
  const put=CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData=function(image,...rest){
    const t=time();
    const result=put.apply(this,[image,...rest]);
    if(this.canvas.matches(".viewport-canvas")) marks.copies.push({w:image.width,h:image.height,ms:time(),elapsed:time()-t});
    return result;
  };
  const make=CanvasRenderingContext2D.prototype.createImageData;
  CanvasRenderingContext2D.prototype.createImageData=function(w,h,...other){
    const watched=this.canvas.matches(".viewport-canvas");
    if(watched&&marks.refuse>0&&marks.refuseSize[0]===w&&marks.refuseSize[1]===h
        &&marks.refuseViewport[0]===innerWidth&&marks.refuseViewport[1]===innerHeight){
      --marks.refuse;
      marks.refusals.push({w,h,ms:time(),viewport:[innerWidth,innerHeight]});
      marks.refuseSize=[Math.floor(w/2),Math.floor(h/2)];
      throw new RangeError("F01 allocation refusal");
    }
    const result=make.apply(this,arguments);
    if(watched)marks.cpu.push({w,h,bytes:result.data.byteLength,ms:time()});
    return result;
  };
  const request=GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice=async function(...args) {
    ++marks.requests;
    if(marks.reject){
      marks.rejections++;
      throw new Error("F01 recovery refusal");
    }
    const device=await request.apply(this,args);
    const index=marks.devices.push(device)-1;
    device.lost.then(info=>marks.losses.push({index,reason:info.reason,ms:time()}));
    return device;
  };
  window.__planeLoss=()=>{
    const device=marks.devices.at(-1);
    if(!device)throw Error("No GPU device");
    const onResize=()=>{
      window.removeEventListener("resize",onResize);
      record("destroy-during-resize",{width:innerWidth,height:innerHeight,dpr:devicePixelRatio});
      marks.reject=true;
      device.destroy();
    };
    window.addEventListener("resize",onResize);
  };
  return true;
}

export const screenData=String.raw`(()=>{
  const canvas=document.querySelector(".viewport canvas.viewport-canvas:not([hidden])");
  const rect=canvas?.getBoundingClientRect();
  const viewport=document.querySelector(".viewport");
  return {renderer:document.querySelector("[data-viewport-backend]")?.textContent,
     tier:document.querySelector(".app")?.dataset.profile,ready:viewport?.dataset.terrainReady,
     width:viewport?.clientWidth,height:viewport?.clientHeight,mode:document.querySelector(".viewport-toolbar button.is-active[data-agent-id^='mode.']")?.dataset.agentId,
     size:canvas&&[canvas.width,canvas.height],css:rect&&[rect.x,rect.y,rect.width,rect.height],
     cursor:document.querySelector(".viewport-readout__cursor dd")?.innerText,dpr:devicePixelRatio,
     title:document.querySelector(".north-arrow")?.getAttribute("aria-label")};
})()`;
const cpu="compatibility",gpu="webgpu";
const effective=tier=>tier==="auto"?"high":tier;
export const newFaultMonitor=api=>api.ev("("+instrument.toString()+")()");
export const planeEvidence="JSON.parse(JSON.stringify(window.__plane,(key,value)=>key==='devices'?value.length:value))";
const lists=type=>"performance.getEntriesByName('forge3d:display:"+type+"')";
const mappings="performance.getEntriesByType('mark').filter(e=>e.name==='forge3d:display:present'||e.name==='forge3d:display:remap')";
export const displayed=api=>api.ev(mappings+".at(-1)?.detail??null");
const count=async(api,type)=>api.ev(lists(type)+".length");
const limit=async api=>api.ev("performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:allocation:')).map(e=>({name:e.name,detail:e.detail,ms:e.startTime}))");
export const metrics=(api,w,h,dpr)=>api.c.send("Emulation.setDeviceMetricsOverride",{width:w,height:h,mobile:false,deviceScaleFactor:dpr});
export const view=async(api,id)=>{await api.click("menu.view");await api.click(id);};
export const changeRenderer=async(api,backend,terrain=true)=>{
  await view(api,"view.renderer."+(backend===cpu?"compatibility":"forge3d-web"));
  await settled(api,backend,undefined,terrain);
};
export async function settled(api,backend,tier,terrain=true){
  const {ev,wait}=api;
  const ready=async()=>{
    const s=await ev(screenData),f=await displayed(api);
    const surface=terrain ? s.ready==="true"&&f?.grids?.some(g=>!api.data.plane||g.id===api.data.plane.id)
      : f?.grids?.length===0;
    return surface&&s.size&&s.size[0]>0&&s.size[1]>0&&f&&f.renderer===backend
      &&(!tier||s.tier===effective(tier))&&!f.moving&&f.dpr===s.dpr&&
      f.dimensions.cssWidth===s.width&&f.dimensions.cssHeight===s.height&&
      f.size.width===s.size[0]&&f.size.height===s.size[1]&&f.css.width===s.css[2]&&f.css.height===s.css[3]&&f;
  };
  await wait(ready,75000);
  await ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
  return wait(ready,75000);
}
export async function makePlane(api){
  const {workspace,submit,data}=api;
  const path=join(workspace,"fixture.studio3d"), demPath=join(workspace,"test-plane.tif");
  const seed=(await submit("new bryce")).after;
  const model=structuredClone(seed.project);
  const object=model.scene.objects.find(o=>o.kind.type==="terrain");
  const asset=model.assets.find(a=>a.id===object.kind.asset);
  // A planar analytic test surface has known elevation on every triangle.
  // Independent of the renderer's choice of grid, projection or resolution.
  execFileSync(process.env.FORGE3D_STUDIO_PYTHON,["-c",[
    "import numpy as np,rasterio,sys",
    "from rasterio.transform import from_origin",
    "with rasterio.open(sys.argv[1],'w',driver='GTiff',width=64,height=64,count=1,dtype='float32',crs='EPSG:32612',transform=from_origin(395000,4165000,2,2)) as ds:",
    " ds.write(np.full((64,64),2013.25,dtype='float32'),1)"
  ].join("\n"),demPath],{windowsHide:true});
  model.name="Device scale test plane";
  model.cartography=[];
  model.assets=[{kind:"dem",id:asset.id,path:demPath,name:"Test plane",byteSize:(await stat(demPath)).size}];
  delete object.kind.overlay;
  Object.assign(object.kind,{dimensions:[64,64],worldSpanXz:[128,128],worldOriginXz:[395001,-4164999],
    elevationRange:[2013.25,2013.25],spanMetresPerUnit:1});
  model.viewport.mode="solid";model.viewport.gridVisible=false;
  model.selection=[];
  await writeFile(path,JSON.stringify(model,null,2));
  data.plane={sha256:await sha256File(path),source:await sha256File(demPath),id:object.id,expectedMetres:2013.25};
  await submit("open "+q(path),seed.dirty?{decision:"discard"}:{});
  await visible(api);
  await submit("cam fit; cam orbit 0 57");
  return {object,path,demPath};
}

export function centre(f){
  return {x:Math.floor(f.css.x+f.css.width*.52),y:Math.floor(f.css.y+f.css.height*.51)};
}
export const send=(api,point,type="mouseMoved",extra={})=>api.c.send("Input.dispatchMouseEvent",{type,...point,...extra});
export const press=(api,p)=>send(api,p,"mousePressed",{button:"left",buttons:1,clickCount:1});
export const release=(api,p)=>send(api,p,"mouseReleased",{button:"left",buttons:0,clickCount:1});
export const hover=async(api,p)=>{
  await send(api,p);
  await api.wait("document.querySelector('.viewport-readout__cursor dd')?.textContent==='2,013 m'",6500);
  return api.ev("document.querySelector('.viewport-readout__cursor dd').textContent");
};
export async function sample(api,fixture,backend,tier,label) {
  const {ev,state,wait}=api;
  const f=await settled(api,backend,tier), s=await ev(screenData);
  assert.deepEqual(s.size,[f.size.width,f.size.height]);
  assert.deepEqual(s.css,[f.css.x,f.css.y,f.css.width,f.css.height]);
  assert.deepEqual(f.dimensions,viewportDimensions(s.width,s.height,s.dpr,resolveBudget(tier).maxDpr));
  assert.ok(f.size.width<=f.dimensions.width&&f.size.height<=f.dimensions.height);
  if(backend===cpu)assert.ok(f.size.width*f.size.height<=resolveBudget(tier).idlePixels);
  const xScale=f.size.width/f.css.width,yScale=f.size.height/f.css.height;
  assert.ok(Math.abs(xScale-yScale)<=2/Math.min(f.css.width,f.css.height),JSON.stringify({xScale,yScale}));
  const p=centre(f);
  const before=await count(api,"pick");
  const history=await state();
  const text=await hover(api,p);
  const until=await ev("performance.now()");
  await press(api,p);
  await release(api,p);
  await wait(lists("pick")+".length>"+before,9000);
  const mark=await ev(lists("pick")+".at(-1).detail");
  assert.equal(mark.object,fixture.object.id,label);
  const actual=await ev(mappings+".findLast(e=>e.detail.revision==="+mark.revision+"&&e.detail.generation==="+mark.generation+")?.detail");
  assert.ok(actual&&actual.renderer===backend);
  assert.deepEqual(actual.camera,f.camera);
  assert.deepEqual(actual.size,f.size);
  assert.deepEqual(actual.css,f.css);
  assert.equal(actual.dpr,s.dpr);
  assert.deepEqual(mark.pixel,[Math.floor((p.x-f.css.x)*xScale),Math.floor((p.y-f.css.y)*yScale)]);
  assert.ok(Math.abs(mark.elevation-2013.25)<.001,JSON.stringify(mark));
  assert.ok(mark.distance>0);
  const commit=await wait(async()=>{
    const s=await state();
    return s.projectSequence>history.projectSequence&&s.project.selection.length===1&&s.project.selection[0]===fixture.object.id?s:false;
  },10000);
  assert.equal(commit.revision,history.revision);
  assert.equal(commit.sessionId,history.sessionId);
  assert.deepEqual(stamp(commit),{...stamp(history),sequence:history.projectSequence+1});
  assert.deepEqual(commit.project,{...history.project,selection:[fixture.object.id],updatedUnixMs:commit.project.updatedUnixMs});
  assert.equal(await count(api,"pick"),before+1);
  const sameTurn=await ev("__plane.completed.findLast(e=>e.type==='release')");
  assert.ok(sameTurn&&sameTurn.ms>=until);
  if(backend===cpu){
    assert.ok(sameTurn.pickMs>=until&&sameTurn.pickMs<=sameTurn.ms,JSON.stringify(sameTurn));
    assert.deepEqual(sameTurn.pick,mark);
    assert.deepEqual(sameTurn.shown,actual);
    const copy=await ev("__plane.copies.findLast(e=>e.ms<="+sameTurn.shownMs+")");
    assert.ok(copy&&copy.w===f.size.width&&copy.h===f.size.height);
  }
  const obs={label,backend,tier,dpr:f.dpr,mode:s.mode,cursor:text,point:p,xScale,yScale,mark,shown:actual,release:sameTurn,
    commit:stamp(commit),selection:commit.project.selection};
  api.data.observations.push(obs);
  await appendFile(join(api.output,"observations.ndjson"),JSON.stringify(obs)+"\n");
  console.log("picked",label,f.dpr,backend,tier,s.mode,mark.pixel,mark.elevation);
}
async function drag(api,backend,tier) {
  const f=await settled(api,backend,tier), p=centre(f);
  const before=await api.state(), n=await count(api,"pick");
  await press(api,p);
  for(const d of [4,9,16,24])await send(api,{x:p.x+d,y:p.y+d*.25},"mouseMoved",{button:"left",buttons:1});
  await release(api,{x:p.x+24,y:p.y+6});
  await api.wait(async()=>JSON.stringify((await frame(api)).camera)!==JSON.stringify(f.camera),7500);
  // High and WebGPU keep full resolution even while the orbit is damping,
  // so moving=false alone cannot establish that the camera has settled.
  let pose="",changedAt=Date.now();
  await api.wait(async()=>{
    const f=await displayed(api),current=JSON.stringify(f?.camera);
    if(current!==pose){pose=current;changedAt=Date.now();}
    return f&&f.renderer===backend&&!f.moving&&Date.now()-changedAt>=220;
  },15000);
  await settled(api,backend,tier);
  assert.equal(await count(api,"pick"),n);
  assert.deepEqual((await api.state()).project,before.project);
}
async function changeMode(api,mode){
  await api.click("mode."+mode);
  await api.wait(query("mode."+mode)+".classList.contains('is-active')");
}
async function loss(api,fixture,tier,mode,w,h){
  const {ev,wait,state,click,data}=api;
  const initial=await state(), f=await settled(api,gpu,tier);
  const failures=await ev("__plane.rejections"), lost=await ev("__plane.losses.length");
  const at=await count(api,"pick");
  const previous=await ev("__plane.devices.length");
  assert.ok(previous>0);
  await ev("__planeLoss();true");
  await metrics(api,w,h,1.25);
  await wait("__plane.losses.length>"+lost+"&&__plane.rejections>"+failures,25000);
  await settled(api,cpu,tier);
  const after=await state();
  assert.deepEqual(after.project,initial.project);
  assert.deepEqual(stamp(after),stamp(initial));
  const fallback=await ev(screenData);
  assert.match(fallback.renderer,/compatibility/i);
  assert.equal(await count(api,"pick"),at);
  const id="resize-loss-"+tier+"-"+mode;
  await api.screenshot(id);
  await sample(api,fixture,cpu,tier,id+"-fallback");
  // The preceding pick is a separate accepted selection with its own
  // timestamp and project sequence. Retry must preserve it exactly.
  const selected=await state();
  await ev("__plane.reject=false");
  await view(api,"view.retry-webgpu");
  await wait("__plane.devices.length>"+previous);
  const retried=await settled(api,gpu,tier);
  const recovered=await state();
  assert.deepEqual(recovered.project,selected.project);
  assert.deepEqual(stamp(recovered),stamp(selected));
  assert.deepEqual(retried.camera,f.camera);
  await sample(api,fixture,gpu,tier,id+"-retry");
  data.observations.push({id,fallback,previous,recoveredDevice:await ev("__plane.devices.length")});
}
async function qualify(api){
  const {ev,c,data,output,state,wait,submit}=api;
  await metrics(api,1440,900,1);
  await newFaultMonitor(api);
  try{
    const fixture=await makePlane(api);
    const current=await state();
    const sizes=[[1024,640],[1440,900],[1920,1080]];
    const short=process.argv.includes("--diagnostic");
    data.diagnostic=short;
    const levels=short?["eco"]:["high","eco","auto"];
    for(const tier of levels) {
      await view(api,"profile-"+tier);
      await wait("document.querySelector('.app')?.dataset.profile==="+JSON.stringify(effective(tier)));
      for(const mode of ["solid","material"]){
        await changeMode(api,mode);
        for(const backend of [gpu,cpu]) {
          await changeRenderer(api,backend);
          for(const [w,h] of short?sizes.slice(0,1):sizes){
            for(const dpr of [1,1.25,1.5,2]){
              await metrics(api,w,h,dpr);
              await sample(api,fixture,backend,tier,[mode,w,h,dpr].join("-"));
            }
            await drag(api,backend,tier);
            await sample(api,fixture,backend,tier,"after-drag-"+w);
            await submit("cam fit; cam orbit 0 57");
          }
        }
        await changeRenderer(api,gpu);
        await loss(api,fixture,tier,mode,1280,720);
      }
    }
    const final=await state();
    assert.equal(current.sessionId,final.sessionId);
    assert.equal(await sha256File(fixture.path),data.plane.sha256);
    assert.equal(await sha256File(fixture.demPath),data.plane.source);
    data.picks=await count(api,"pick");
    assert.equal(data.picks,data.observations.filter(o=>o.mark).length);
    assert.equal(data.picks,levels.length*2*(2*(short?1:3)*5+2));
  } finally {
    data.lastFrame=await displayed(api).catch(()=>null);
    data.lastScreen=await ev(screenData).catch(()=>null);
    await writeFile(join(output,"device.json"),JSON.stringify(await ev(planeEvidence),null,2));
    await writeFile(join(output,"allocations.json"),JSON.stringify(await limit(api),null,2));
  }
}
if(import.meta.main)await runDesktop("3.4, 4.1 and 6.5 live DPR, selection, resize, loss and retry",qualify);
