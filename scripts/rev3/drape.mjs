// Deliberately hold successful native PNG replies. No substituted image
// data or renderer is involved. Both release orders use the same local TIFF.
import assert from "node:assert/strict";
import {copyFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop,stamp,digests} from "./suite.mjs";
const last="performance.getEntriesByName('forge3d:display:present').at(-1)?.detail";
const marks="performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:display:')).map(e=>({at:e.startTime,name:e.name,...e.detail}))";
const held="performance.getEntriesByName('rev3:drape-ready').map(e=>e.detail)";
const complete="performance.getEntriesByName('rev3:drape-return').map(e=>e.detail)";
function monitor(){
  performance.mark("forge3d:trace:display");
  // Tauri may deliver the real native reply through fetch or WebView.
  // Wait on the resolved callback so the original request runs either way.
  const callbacks=window.__TAURI_INTERNALS__.callbacks;
  if(!(callbacks instanceof Map)||Object.hasOwn(callbacks,"get"))
    throw Error("Tauri callback instrumentation is unavailable");
  const lookup=callbacks.get;
  let next=0;
  Object.defineProperty(callbacks,"get",{configurable:true,value:function(key){
    const original=lookup.call(this,key);
    if(!original)return original;
    return function(body) {
      if(body?.name!=="drape local.tif"||!body.base64?.startsWith("iVBORw0KGgo"))return original(body);
      const data=Uint8Array.from(atob(body.base64),c=>c.charCodeAt(0));
      const view=new DataView(data.buffer);
      const width=view.getUint32(16),height=view.getUint32(20);
      // The import validation is 64 px. Only hold actual viewport images.
      if(Math.max(width,height)<1024)return original(body);
      const id=++next;
      void crypto.subtle.digest("SHA-256",data).then(digest=>{
        const hash=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");
        const meta={id,hash,width,height,bytes:data.byteLength};
        performance.mark("rev3:drape-ready",{detail:meta});
        window.addEventListener("rev3:drape-"+id,()=>{
          original(body);
          performance.mark("rev3:drape-return",{detail:meta});
        },{once:true});
      });
    };
  }});
}
await runDesktop("3.6 terrain and imagery lifetime",async api=>{
  const {ev,wait,workspace,submit,click,state,ui,data}=api;
  const path=join(workspace,"drape local.tif");
  await copyFile("docs/vp18-fixtures/east.tif",path);
  const files=await digests(workspace);
  const rows=[];
  const release=async id=>{
    assert.ok(await ev("window.dispatchEvent(new Event('rev3:drape-"+id+"'))"));
    await wait(complete+".some(v=>v.id==="+id+")");
  };
  const entry=async id=>{
    await wait(held+".some(v=>v.id==="+id+")",120000);
    const info=await ev(held+".find(v=>v.id==="+id+")");
    assert.ok(info.width>0&&info.height>0&&info.bytes>0);
    await ui.record("png",info);
    return info;
  };
  const owner=async(backend,tier)=>{
    await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'",120000);
    await wait(async()=>{
      const f=await ev(last);
      return f?.backend===backend && f.eco===(tier==="eco") && f.grids?.length===1 && f.grids[0]===(tier==="eco"?64:96);
    },90000);
    return ev(last);
  };
  const choose=async backend=>{await click("menu.view");await click("view.renderer."+(backend==="webgpu"?"forge3d-web":"compatibility"))};
  await ev("("+monitor.toString()+")()");
  const {after:start}=await submit("new bryce; mode solid; perf high");
  const terrain=start.project.scene.objects.find(o=>o.kind.type==="terrain");
  await choose("webgpu");
  await owner("webgpu","high");
  await submit("select object "+terrain.id+"; cam fit; cam orbit 315 40");
  await submit('layer add imagery "' + path+'"');
  await submit("mode material");
  const initial=await state();
  await wait(last+"?.session==="+initial.sessionId+"&&"+last+"?.sequence==="+initial.projectSequence,35000);
  const camera=(await owner("webgpu","high")).camera;
  const compare=async f=>{
    const current=await state();
    assert.deepEqual(stamp(current),stamp(initial));
    assert.deepEqual(current.project,initial.project);
    assert.deepEqual(current.project.selection,[terrain.id]);
    assert.deepEqual(await digests(workspace),files);
    for(const k of ["eye","up"])f.camera[k].forEach((value,i)=>assert.ok(Math.abs(value-camera[k][i])<1e-5,k));
    assert.equal(f.sequence,initial.projectSequence);
  };
  try{
    let old;
    const lanes=[["webgpu","high"],["webgpu","eco"],["compatibility","eco"],["compatibility","high"],
      ["webgpu","high"],["compatibility","high"],["compatibility","eco"],["webgpu","eco"]];
    for(const [i,[backend,tier]] of lanes.entries()){
      if(i){
        const prev=lanes[i-1];
        if(prev[1]!==tier)await submit("perf "+tier);
        if(prev[0]!==backend)await choose(backend);
      }
      const request=await entry(i+1);
      const full=tier==="eco"?1024:2048;
      assert.equal(Math.max(request.width,request.height),full);
      await owner(backend,tier);
      let shown=await ev(last);
      await compare(shown);
      assert.ok(!shown.drape,JSON.stringify(shown));
      if(old){
        assert.notEqual(shown.generation,old.generation);
        const retired=(await ev(marks)).findLast(m=>m.name.endsWith(":dispose")&&m.generation===old.generation);
        assert.ok(retired,JSON.stringify({shown,old}));
        if(old.backend==="webgpu"){
          assert.equal(retired.disposed,true);
          assert.deepEqual(retired.drape,{cached:0,transfer:0});
          assert.equal(retired.imports+retired.boxes,0);
        }else assert.equal(retired.retained,0);
        if(i===2||i===4){
          // Release the obsolete response first. It must not reach a surface.
          const since=await ev("performance.now()");
          await release(i);await delay(400);
          assert.ok((await ev(marks)).filter(m=>m.at>since&&m.name.endsWith(":present")).every(m=>!m.drape&&m.generation===shown.generation));
          assert.ok(!(await ev(last)).drape);
        }
      }
      // Requests 1 and 5 outlive the next presentation. Requests 2 and 4
      // return while the next renderer is still preparing its imagery.
      if([2,5,6,7].includes(i)){
        await release(i+1);
        await wait(last+"?.drape?.settled===true",80000);
        const live=await ev(last);
        assert.equal(live.generation,shown.generation);
        const {width,height,level}=live.drape;
        assert.equal(width,Math.max(1,Math.floor(request.width/(2**level))));
        assert.equal(height,Math.max(1,Math.floor(request.height/(2**level))));
        if(backend==="webgpu")assert.ok(live.memory.drape.cached>=request.width*request.height*4);
        if(i===2||i===5){
          const since=await ev("performance.now()");
          await release(i===2?1:5);await delay(400);
          const tail=(await ev(marks)).filter(m=>m.at>since&&m.name.endsWith(":present"));
          for(const current of tail){
            assert.equal(current.generation,live.generation);
            assert.deepEqual(current.drape,live.drape);
          }
          assert.deepEqual((await ev(last)).drape,live.drape);
        }
        await compare(live);
        await ui.shot(backend+"-"+tier+"-"+i);
        shown=live;
      }
      rows.push({backend,tier,request,shown});
      await ui.record("drape",rows.at(-1));
      old=shown;
    }
    assert.equal(new Set(rows.filter(r=>r.tier==="eco").map(r=>r.request.hash)).size,1);
    assert.equal(new Set(rows.filter(r=>r.tier==="high").map(r=>r.request.hash)).size,1);
    assert.equal((await ev(held)).length,8);
    assert.deepEqual((await ev(complete)).map(r=>r.id),[2,3,1,4,6,5,7,8]);
    const sent=await ev(complete);
    for(const result of sent)assert.deepEqual(result,rows[result.id-1].request);
    data.observations.push(...rows);
  }finally{await ui.write("lifetime",{rows,sent:await ev(complete),received:await ev(held),marks:await ev(marks)});}
});
