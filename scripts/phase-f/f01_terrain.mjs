// Delay delivery of genuine Tauri responses without changing the bytes. A
// superseded sample must never be attached to a newer renderer or terrain.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktop,stamp,query } from "./desktop_probe.mjs";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { cogFixture,serveCog } from "../vp03/cog.mjs";
import { metrics,view,screenData,newFaultMonitor,settled,displayed,changeRenderer } from "./f01_viewport.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

function observeTransport(){
  const wanted=new Set(["terrain_preview","remote_cog_preview","raster_preview"]);
  const calls=window.__gridCalls=[], hold=window.__hold={},pending=new Map();
  const clock=()=>performance.now();
  function begin(command,args,transport){
    const id=calls.length;
    const param=command==="raster_preview"?args.width:args.resolution;
    const row={id,command,transport,param,started:clock()};
    calls.push(row);
    if(hold[command]===param){
      row.held=true;
      delete hold[command];
    }
    return async (ok,reply)=>{
      row.ok=ok;
      row.completed=clock();
      if(ok&&reply){
        if(command==="raster_preview"){
          const header=Uint8Array.from(atob(reply.base64.slice(0,40)),s=>s.charCodeAt(0));
          const bytes=new DataView(header.buffer);
          row.png=[bytes.getUint32(16),bytes.getUint32(20)];
        }else{
          row.resolution=reply.resolution;row.gridCount=reply.heights.length;
          row.width=reply.width;row.height=reply.height;
          row.level=reply.level;
        }
      }
      if(row.held)await new Promise(resolve=>pending.set(id,resolve));
      row.delivered=clock();
    };
  }
  window.__unhold=id=>{
    const resolve=pending.get(id);
    if(!resolve)return false;
    pending.delete(id);resolve();return true;
  };
  const lookup=body=>{
    if(typeof body==="string")return JSON.parse(body);
    if(Array.isArray(body)||ArrayBuffer.isView(body))return JSON.parse(new TextDecoder().decode(Uint8Array.from(body)));
    return body??{};
  };
  const fetch=window.fetch;
  window.fetch=async function(resource,init){
    const url=new URL(resource instanceof Request?resource.url:resource,location.href);
    const command=decodeURIComponent(url.pathname.slice(1));
    if(url.hostname!=="ipc.localhost"||!wanted.has(command))return fetch.apply(this,arguments);
    const done=begin(command,lookup(init?.body),"fetch");
    const response=await fetch.apply(this,arguments);
    const ok=response.headers.get("Tauri-Response")==="ok";
    await done(ok,ok?await response.clone().json():null);
    return response;
  };
  const host=window.chrome?.webview;
  if(host){
    const post=host.postMessage;
    host.postMessage=function(message,...args){
      let ipc;
      if(typeof message==="string"&&/terrain_preview|raster_preview|remote_cog_preview/.test(message)){
        try{ipc=JSON.parse(message);}catch{/* Unrelated message */}
      }
      if(wanted.has(ipc?.cmd)){
        const finish=begin(ipc.cmd,lookup(ipc.payload??ipc.args??ipc.body),"WebView2");
        const callbacks=window.__TAURI_INTERNALS__.callbacks;
        for(const [id,ok] of [[ipc.callback,true],[ipc.error,false]]){
          const original=callbacks.get(id);
          if(original)callbacks.set(id,async value=>{await finish(ok,value);return original(value);});
        }
      }
      return post.call(this,message,...args);
    };
  }
  return true;
}
async function patchHash(api,id) {
  const f=await displayed(api),r=f.css;
  const bytes=await api.c.screenshot(),screen=decodePng(bytes);
  const x=Math.floor(r.x+r.width*.53),y=Math.floor(r.y+r.height*.54);
  const hash=createHash("sha256"),colors=new Set();
  for(let j=0;j<90;j++){
    const start=4*((y+j)*screen.width+x);
    hash.update(screen.data.subarray(start,start+360));
    for(let i=0;i<360;i+=4)colors.add(screen.data.slice(start+i,start+i+3).join(","));
  }
  await writeFile(join(api.output,id+".png"),bytes);
  assert.ok(colors.size>18,"No textured ground in screenshot");
  return {x,y,width:90,height:90,count:colors.size,sha256:hash.digest("hex")};
}
const grids=async(api,n,backend,tier)=>{
  await api.wait(async()=>{
    const f=await displayed(api);
    return f&&f.renderer===backend&&f.terrainGrids.length===1&&f.terrainGrids[0].resolution===n;
  },80000);
  const f=await settled(api,backend,tier);
  assert.equal(f.terrainGrids[0].requested,n);
  return f;
};
const calls=api=>api.ev("__gridCalls");
const held=async(api,cmd,width)=>{
  const row=await api.wait(async()=>(await calls(api)).findLast(r=>r.command===cmd&&r.param===width&&r.held&&r.completed&&!r.delivered),80000);
  assert.ok(row.ok,JSON.stringify(row));
  return row.id;
};
const release=async(api,id)=>assert.equal(await api.ev("__unhold("+id+")"),true);
async function inspectLive(api,fixture) {
  const {ev,state,wait,click,focus,key,submit,data}=api;
  const opened=await state();
  const terrain=opened.project.scene.objects.find(o=>o.kind.type==="terrain");
  if(opened.project.viewport.mode!=="material")await submit("mode material");
  await grids(api,96,"webgpu","high");
  const drape=await held(api,"raster_preview",2048);
  await submit("select object "+terrain.id);
  await click("tab-object");
  const id="terrain."+terrain.kind.asset+".resolution";
  await focus(id);
  assert.equal(await ev(query(id)+".value"),"96");
  const initial=await state();
  const current=await displayed(api);
  await ev("__hold.terrain_preview=128");
  await key("ArrowRight","ArrowRight",39);
  await wait(query(id)+".value==='128'");
  const grid=await held(api,"terrain_preview",128);
  console.log("Holding real High samples",grid,drape);
  await view(api,"profile-eco");
  await wait(query(id)+".value==='64'&&"+query(id)+".max==='64'");
  await changeRenderer(api,"compatibility");
  const eco=await grids(api,64,"compatibility","eco");
  await wait("__gridCalls.some(r=>r.command==='raster_preview'&&r.param===1024&&r.delivered&&r.ok)",50000);
  await wait("/compatibility/i.test(document.querySelector('[data-viewport-backend]')?.textContent)");
  await delay(1200);
  const before=await patchHash(api,"eco-before-release");
  const t=await ev("performance.now()");
  await release(api,grid);await release(api,drape);
  await delay(850);
  const latest=await grids(api,64,"compatibility","eco");
  const after=await patchHash(api,"eco-after-release");
  assert.deepEqual(after,before);
  assert.deepEqual(eco.camera,current.camera);
  assert.deepEqual(latest.camera,eco.camera);
  assert.deepEqual((await state()).project,initial.project);
  assert.deepEqual(stamp(await state()),stamp(initial));
  const shown=await ev("performance.getEntriesByName('forge3d:display:present').filter(e=>e.startTime>="+t+").map(e=>e.detail)");
  assert.ok(shown.every(f=>f.renderer==="compatibility"&&f.terrainGrids.every(g=>g.resolution===64)));
  data.observations.push({name:"retire-local-and-imagery",drape,grid,current,eco,before,after,shown});
  await changeRenderer(api,"webgpu");
  await grids(api,64,"webgpu","eco");
  await wait("performance.getEntriesByName('forge3d:allocation:webgpu-drape').some(e=>e.detail.level===0&&e.detail.width<=1024&&e.detail.height<=1024)",50000);
  const loaded=await ev("performance.getEntriesByName('forge3d:allocation:webgpu-drape').map(e=>e.detail)");
  assert.ok(loaded.every(d=>d.width<=1024&&d.height<=1024));
  const lost=await ev("__plane.losses.length");
  await ev("__hold.raster_preview=2048");
  await view(api,"profile-high");
  await grids(api,128,"webgpu","high");
  const next=await held(api,"raster_preview",2048);
  await ev("__planeLoss();true");
  await metrics(api,1366,768,1);
  await wait("__plane.losses.length>"+lost+"&&__plane.rejections>0");
  const fallback=await grids(api,128,"compatibility","high");
  await release(api,next);
  await delay(700);
  assert.deepEqual((await state()).project,initial.project);
  assert.deepEqual(fallback.camera,eco.camera);
  await ev("__plane.reject=false");
  await view(api,"view.retry-webgpu");
  const retried=await grids(api,128,"webgpu","high");
  await wait("performance.getEntriesByName('forge3d:allocation:webgpu-drape').some(e=>e.detail.level===0&&e.detail.width>1024)",65000);
  const disposed=await ev("performance.getEntriesByType('mark').filter(e=>e.name.endsWith('dispose')).map(e=>({name:e.name,detail:e.detail}))");
  assert.ok(disposed.some(e=>e.name.endsWith("webgpu-drape-dispose")&&e.detail.retained===0));
  assert.ok(disposed.some(e=>e.name.endsWith("compatibility-dispose")&&e.detail.retainedAssets===0&&e.detail.retainedBytes===0));
  assert.deepEqual((await state()).project,initial.project);
  assert.deepEqual(retried.camera,eco.camera);
  assert.deepEqual(stamp(await state()),stamp(initial));
  data.observations.push({name:"pending-imagery-loss",loaded,fallback,retried,disposed});
  assert.equal(await sha256File(fixture.path),fixture.sha256);
}
async function inspectRemote(api,fixture) {
  const {ev,state,wait,submit,click,focus,c,data}=api;
  const remote=await serveCog(fixture.path);
  try{
    await submit("close",(await state()).dirty?{decision:"discard"}:{});
    await click("start.new");await click("remote.open");
    await focus("remote.url");
    await c.send("Input.insertText",{text:remote.url});
    await click("remote.probe");
    await wait("!!"+query("remote.import"),60000);
    await click("remote.import");
    const opened=await wait(state,75000);
    assert.ok(opened.project.assets.some(a=>a.path===remote.url));
    await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'",70000);
    const model=(await state()).project;
    const cases=[];
    for(const tier of ["high","eco"]){
      await view(api,"profile-"+tier);
      await wait("document.querySelector('.app')?.dataset.profile==="+JSON.stringify(tier));
      for(const renderer of ["webgpu","compatibility"]){
        await changeRenderer(api,renderer);
        const sizes=tier==="eco"?[64,96,160]:[96,160,256];
        for(const [index,distance] of [19,8,4,19].entries()){
          const size=sizes[index%3];
          const before=await calls(api);
          await submit("cam orbit 25 58 "+distance);
          const f=await grids(api,size,renderer,tier);
          const after=await calls(api);
          assert.deepEqual((await state()).project,model);
          const delta=after.slice(before.length).filter(r=>r.command==="remote_cog_preview");
          if(index===3)assert.equal(delta.length,0,"Returning to a validated rung should reuse its grid");
          cases.push({tier,renderer,distance,size,incrementalRequests:delta.length,f});
          console.log("Remote",tier,renderer,distance,size);
        }
      }
    }
    const observed=await calls(api);
    const served=observed.filter(r=>r.command==="remote_cog_preview"&&r.delivered&&r.ok);
    assert.deepEqual([...new Set(served.map(row=>row.resolution))].sort((a,b)=>a-b),[64,96,160,256]);
    assert.ok(remote.ranges.length&&remote.ranges.some(row=>row.status===206));
    data.observations.push({name:"remote-ladder",cases,requests:served});
    assert.equal(await sha256File(fixture.path),fixture.sha256);
  }finally{data.ranges=remote.ranges;remote.close();}
}
async function qualify(api) {
  const {data,ev,workspace,submit,output}=api;
  await metrics(api,1440,900,1);
  await newFaultMonitor(api);
  await ev("("+observeTransport.toString()+")()");
  try {
    await view(api,"profile-high");
    await view(api,"view.renderer.forge3d-web");
    await ev("__hold.raster_preview=2048");
    const seed=await submit("new bryce");
    const dem=seed.after.project.assets.find(a=>a.kind==="dem");
    const fixture=await cogFixture(dem.path,workspace);
    data.fixture=fixture;
    await inspectLive(api,fixture);
    await inspectRemote(api,fixture);
    const rows=await calls(api);
    for(const row of rows){
      assert.ok(row.delivered&&row.ok&&row.delivered>=row.completed,JSON.stringify(row));
      if(row.command==="raster_preview"){
        assert.ok(row.png[0]<=row.param&&row.png[1]<=row.param,JSON.stringify(row));
      }else{
        assert.equal(row.resolution,row.param);
        assert.equal(row.gridCount,row.param*row.param);
      }
    }
    assert.ok(rows.filter(r=>r.held).length>=3);
  } finally{
    data.lastFrame=await displayed(api).catch(()=>null);
    data.lastScreen=await ev(screenData).catch(()=>null);
    await writeFile(join(output,"requests.json"),JSON.stringify(await calls(api),null,2));
    await ev("for(const r of __gridCalls)if(r.held&&!r.delivered)__unhold(r.id);true");
  }
}
if(import.meta.main)await runDesktop("3.6 Local and remote grids, delayed drapes, retirement and recovery",qualify);
