// Exercise a single mounted project while WebView2's logical viewport and
// observed devicePixelRatio change. This is emulation on a physical GPU.
import assert from "node:assert/strict";
import * as THREE from "three";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop} from "./suite.mjs";
import {viewportDimensions} from "../../src/viewport/viewportState.ts";

const events="performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:display:'))";
const trace=events+".map(e=>({kind:e.name.slice('forge3d:display:'.length),at:e.startTime,...e.detail}))";
const last=kind=>"performance.getEntriesByName('forge3d:display:"+kind+"').at(-1)?.detail";
const canvas="document.querySelector('.viewport')";
const count=kind=>"performance.getEntriesByName('forge3d:display:"+kind+"').length";
const near=(a,b)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<1e-4,a+" compared to "+b);
const dimensions="(()=>{const root="+canvas+";return {w:root.clientWidth,h:root.clientHeight,dpr:devicePixelRatio,"+
  "visible:[...root.querySelectorAll('canvas')].filter(c=>!c.hidden&&c.getClientRects().length).map(c=>{"+
  "const r=c.getBoundingClientRect();return {className:c.className,left:r.left,top:r.top,width:r.width,height:r.height,"+
  "rasterWidth:c.width,rasterHeight:c.height}})}})()";
const pose=({camera})=>{
  const [x,y,z]=camera.eye.map((v,i)=>v-camera.aim.orbitTarget[i]);
  return {az:(Math.atan2(-x,z)*180/Math.PI+360)%360,tilt:Math.atan2(y,Math.hypot(x,z))*180/Math.PI,
    distance:Math.hypot(x,y,z),offset:[x,y,z]};
};
// VP11 measures the continuous pointer against the logical terrain mesh.
// VP06 selection instead casts through a raster pixel centre. Its reported
// ground elevation is bilinear at the hit XZ. Check the two independently.
function webTerrain(terrain,preview) {
  const {resolution:n,spanXz,minElevation,heights}=preview;
  assert.equal(heights.length,n*n);
  assert.equal(terrain.parent,null);
  assert.deepEqual(terrain.transform.rotationDeg,{x:0,y:0,z:0});
  const {translation:t,scale:s}=terrain.transform;
  assert.ok(s.x>0&&s.x===s.y&&s.x===s.z);
  const [width,depth]=spanXz.map(v=>v*(preview.spanMetresPerUnit??1));
  const unit=12/Math.max(width,depth),vertical=unit*terrain.kind.zScale;
  assert.ok(vertical>0);
  const positions=[],indices=[];
  for(let z=0;z<n;z++)for(let x=0;x<n;x++){
    const i=z*n+x;
    positions.push(x/(n-1)-.5,(heights[i]-minElevation)*vertical,z/(n-1)-.5);
    if(x+1<n&&z+1<n)indices.push(i,i+n,i+1,i+n,i+n+1,i+1);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute("position",new THREE.Float32BufferAttribute(positions,3));
  geometry.setIndex(indices);
  const mesh=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
  mesh.position.set(t.x,t.y,t.z);
  mesh.scale.set(width*unit*s.x,s.y,depth*unit*s.z);
  mesh.updateMatrixWorld(true);
  return (rect,f,hover,pick)=>{
    assert.deepEqual(f.grids,[n]);
    const p=f.camera;
    const lens=new THREE.PerspectiveCamera(p.fovYDegrees,rect.w/rect.h,p.near,p.far);
    lens.position.fromArray(p.eye);
    lens.up.fromArray(p.up);
    lens.lookAt(...p.aim.orbitTarget);
    lens.updateMatrixWorld(true);
    const ray=new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(
      2*(hover.x-rect.left)/rect.width-1,1-2*(hover.y-rect.top)/rect.height),lens);
    const hit=ray.intersectObject(mesh,false)[0];
    assert.ok(hit,"Expected a terrain triangle under the pointer");
    const expectedHover=mesh.worldToLocal(hit.point.clone()).y/vertical+minElevation;
    const [x,,z]=pick.hit.worldPosition;
    const col=((x-t.x)/mesh.scale.x+.5)*(n-1);
    const row=((z-t.z)/mesh.scale.z+.5)*(n-1);
    assert.ok(col>=0&&col<=n-1&&row>=0&&row<=n-1);
    const left=Math.min(n-2,Math.floor(col)),top=Math.min(n-2,Math.floor(row));
    const i=top*n+left,fx=col-left,fz=row-top;
    const line=k=>Math.fround(heights[k])*(1-fx)+Math.fround(heights[k+1])*fx;
    const expectedGround=line(i)*(1-fz)+line(i+n)*fz;
    return {rect,resolution:n,triangle:hit.faceIndex,column:col,row,expectedHover,expectedGround,
      hover: hover.metres,ground:pick.hit.elevation,revision:f.revision,generation:f.generation};
  };
}

export async function exercise(api){
  const {state,ev,wait,c,click,submit,ui,data}=api;
  const {record,write,shot}=ui;
  const mouse=(type,x,y,extra={})=>c.send("Input.dispatchMouseEvent",{type,x,y,...extra});
  const metrics=(deviceScaleFactor,width=1280,height=820)=>c.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor,mobile:false});
  const frame=()=>ev(last("present"));
  const ready=async(backend,tier)=>{
    await wait(canvas+".dataset.terrainReady==='true'",100000);
    await wait(async()=>{
      const f=await frame();
      return f?.backend===backend && f.eco===(tier==="eco") && !f.moving &&
        f.grids?.length===1 && f.grids[0]===(tier==="eco"?64:96);
    },65000);
    return frame();
  };
  const measure=async(label,backend,tier)=>{
    await delay(155);
    const marks=await ev(trace), layout=await ev(dimensions);
    const active=marks.findLast(m=>m.kind==="present");
    assert.ok(active,label+" live");
    const adjustment=marks.findLast(m=>m.kind==="remap"&&m.generation===active.generation&&m.revision===active.revision);
    const f=adjustment?{...active,...adjustment}:active;
    const visible=layout.visible.filter(x=>x.width===f.width&&x.height===f.height);
    const current=visible.find(x=>x.rasterWidth===f.rasterWidth&&x.rasterHeight===f.rasterHeight);
    await record("layout",{label,layout,f});
    assert.ok(current,label+" "+JSON.stringify(layout));
    for(const k of ["width","height","top","left","rasterWidth","rasterHeight"])assert.equal(f[k],current[k],label+" "+k);
    assert.deepEqual([f.scaleX,f.scaleY],[current.rasterWidth/current.width,current.rasterHeight/current.height]);
    assert.equal(f.dpr,layout.dpr);
    const eco=tier==="eco";
    assert.equal(f.eco,eco);assert.equal(f.backend,backend);
    const d=viewportDimensions(layout.w,layout.h,f.dpr,eco?1:2);
    assert.ok(f.rasterWidth<=d.width && f.rasterHeight<=d.height);
    const area=f.rasterWidth*f.rasterHeight;
    assert.ok(Math.abs(f.rasterWidth/f.rasterHeight-d.width/d.height)<(1+d.width/d.height)/f.rasterHeight,
      JSON.stringify({d,layout,f}));
    if(backend==="compatibility"){
      assert.ok(area<=(eco?640000:2500000));
      assert.ok(f.memory.retained>0&&f.memory.peak>=f.memory.retained);
    }else{
      assert.ok(f.memory.ledger.admitted&&f.memory.ledger.total<=f.memory.deviceBudget);
      assert.ok(f.memory.peak>=f.memory.ledger.total&&f.memory.peak<=f.memory.deviceBudget);
      assert.ok(f.memory.reported>0&&f.memory.actual.attachments>0);
    }
    return f;
  };
  const stable=async()=>{
    await ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    await delay(230);
  };
  await ev("performance.mark('forge3d:trace:display');true");
  await metrics(1);
  const scene=api.cases.includes("swiss")?"swiss":"bryce";
  const first=(await submit("new "+scene)).after;
  const terrain=first.project.scene.objects.find(o=>o.kind.type==="terrain");
  const camera=first.project.scene.objects.find(o=>o.kind.type==="camera");
  const chosen=api.cases.filter(s=>["webgpu","compatibility"].includes(s));
  try{
    for(const backend of (chosen.length?chosen:["webgpu","compatibility"])){
      await click("menu.view");
      await click("view.renderer."+(backend==="webgpu"?"forge3d-web":"compatibility"));
      for(const tier of ["high","eco"]){
        await submit("perf "+tier);
        await ready(backend,tier);
        await submit("cam fit; cam orbit 315 36");
        await stable();
        const label=backend+"-"+tier;
        let reference;
        if(backend==="webgpu"){
          const asset=first.project.assets.find(a=>a.id===terrain.kind.asset);
          const resolution=tier==="eco"?64:96;
          const preview=await api.native("terrain_preview",{path:asset.path,resolution});
          assert.ok(preview.ok&&preview.resolution===resolution);
          await write("mesh-"+tier,{asset,terrain,preview});
          reference=webTerrain(terrain,preview);
        }
        console.log(label);
        const owner=(await frame()).generation;
        for(const [dpr,width,height] of [[1,1280,820],[1.25,1280,820],[1.5,1183,803],[2,1183,803],[1,1280,820]]){
          const start=await ev(events+".length");
          await metrics(dpr,width,height);
          await wait("devicePixelRatio==="+dpr+" && innerWidth==="+width+" && innerHeight==="+height);
          await wait(async()=>{
            const list=await ev(trace);
            const current=list.findLast(m=>["present","remap"].includes(m.kind));
            return current?.dpr===dpr && current.width>0;
          },5000);
          const f=await measure(label+"-"+dpr,backend,tier);
          assert.equal(f.generation,owner,"unnecessary replacement of the "+label+" owner");
          const x=Math.round(f.left+f.width*.514),y=Math.round(f.top+f.height*.507);
          const priorHover=await ev(count("hover"));
          await mouse("mouseMoved",x-3,y,{buttons:0});
          await mouse("mouseMoved",x,y,{buttons:0});
          await wait(count("hover")+">"+priorHover+" && "+last("hover")+"?.x==="+x+" && "+last("hover")+"?.y==="+y,7500);
          const hover=await ev(last("hover"));
          assert.equal(hover.generation,f.generation);
          assert.equal(hover.revision,f.revision);
          assert.ok(Number.isFinite(hover.metres),JSON.stringify(hover));
          const shown=Math.round(hover.metres).toLocaleString("en-US")+" m";
          await wait("document.querySelector('.viewport-readout__cursor dd')?.textContent==="+JSON.stringify(shown),3000);
          const prior=await state();
          const rootRect=await ev("(()=>{const e="+canvas+",r=e.querySelector('.viewport-terrain-surface').getBoundingClientRect();return "+
            "{w:e.clientWidth,h:e.clientHeight,left:r.left,top:r.top,width:r.width,height:r.height}})()");
          const beforePick=await ev(count("pick"));
          await mouse("mousePressed",x,y,{button:"left",buttons:1,clickCount:1});
          await mouse("mouseReleased",x,y,{button:"left",buttons:0,clickCount:1});
          await wait(count("pick")+">"+beforePick,5500);
          const pick=await ev(last("pick"));
          assert.equal(pick.hit.id,terrain.id);
          assert.equal(pick.generation,f.generation);
          assert.deepEqual(pick.camera,f.camera);
          assert.deepEqual(pick.pixel,[Math.floor((x-f.left)*f.rasterWidth/f.width),Math.floor((y-f.top)*f.rasterHeight/f.height)]);
          if(backend==="compatibility")assert.ok(Math.abs(hover.metres-pick.hit.elevation)<.002);
          else{
            const sample=reference(rootRect,f,hover,pick);
            await record("terrain-reference",{label,dpr,...sample});
            // Existing VP11 submitted elevation and VP03 dataset tolerances.
            assert.ok(Math.abs(sample.hover-sample.expectedHover)<.002,JSON.stringify(sample));
            assert.ok(Math.abs(sample.ground-sample.expectedGround)<=.0005,JSON.stringify(sample));
          }
          // The object can already be selected. Require its new native
          // acknowledgement and the matching visible selection before we
          // start timing the independent wheel gesture.
          await wait(async()=> (await state()).selectionOrder>prior.selectionOrder,3000);
          const acknowledged=await state();
          assert.deepEqual(acknowledged.project.selection,[terrain.id]);
          assert.equal(acknowledged.selectionOrder,prior.selectionOrder+1);
          assert.equal(acknowledged.sessionId,prior.sessionId);
          assert.equal(acknowledged.projectSequence,prior.snapshotSequence+1);
          await wait("document.querySelector('[data-object-id=\""+terrain.id+"\"]')?.getAttribute('aria-selected')==='true'",7500);
          // Compatibility redraws selection. WebGPU updates the decoration
          // while preserving the original scene revision for in-flight picks.
          if(backend==="compatibility"){
            await wait(async()=> (await frame())?.sequence===acknowledged.projectSequence,7500);
          }else await stable();
          const selected=await frame();
          assert.equal(selected.generation,f.generation);
          assert.deepEqual(selected.camera,f.camera);
          if(backend==="webgpu"){
            assert.equal(selected.sequence,f.sequence);
            assert.equal(selected.revision,f.revision);
          }else assert.ok(selected.revision>f.revision);
          await record("selection-presented",{label,dpr,order:acknowledged.selectionOrder,
            sequence:acknowledged.projectSequence,shown:selected.sequence,
            generation:selected.generation,revision:selected.revision,object:terrain.id});
          const beforeMove=await ev(events+".length");
          await mouse("mouseWheel",x,y,{deltaX:0,deltaY:-50});
          await wait(events+".length>"+beforeMove);
          await stable();
          const sequence=(await ev(trace)).slice(beforeMove);
          const moved=sequence.filter(m=>m.kind==="present");
          const stationary=sequence.findLast(m=>m.kind==="hover");
          await record("scale-interaction",{label,dpr,hover,pick,stationary,start,frames:moved.length});
          assert.ok(moved.length>0&&moved.every(m=>m.generation===f.generation));
          assert.ok(moved.every(m=>m.sequence===acknowledged.projectSequence&&m.revision>selected.revision));
          assert.notDeepEqual(moved.at(-1).camera.eye,selected.camera.eye);
          if(tier==="eco" && backend==="compatibility"){
            assert.ok(moved.some(m=>m.moving));
            assert.ok(moved.filter(m=>m.moving).every(m=>m.rasterWidth*m.rasterHeight<=180000));
            assert.equal(moved.filter(m=>!m.moving).length,1);
          }else assert.ok(moved.every(m=>!m.moving&&m.rasterWidth===f.rasterWidth&&m.rasterHeight===f.rasterHeight));
          assert.ok(stationary && stationary.revision===moved.at(-1).revision,JSON.stringify({stationary,last:moved.at(-1).revision}));
          await shot(label+"-"+dpr+"-"+start);
          const actual=await state();
          assert.deepEqual(actual.project.scene.objects.find(o=>o.id===camera.id),camera);
          assert.equal(actual.revision,first.revision);
          assert.equal(actual.historyLen,first.historyLen);
          data.observations.push({scene,label,dpr,width,height,pick,hover,frames:moved.length,selection:actual.project.selection});
        }
        await submit("cam fit; cam orbit 0 23");
        await stable();
        for(const [i,name] of ["n","ne","e","se","s","sw","w","nw","iso","top"].entries()){
          await submit("cam snap "+name);
          await stable();
          const f=await frame();
          const observed=pose(f);
          await record("snap",{label,name,observed,camera:f.camera});
          if(i<8){
            near((observed.az-45*i+540)%360-180,0);
            near(observed.tilt,23);
          }else if(name==="iso"){
            near(observed.offset[0],observed.offset[1]);near(observed.offset[1],observed.offset[2]);
          }else{
            near(observed.tilt,90);
            near(f.camera.up[2],-1);
          }
        }
        const distance=pose(await frame()).distance;
        await submit("cam zoom 2");
        await stable();
        near(pose(await frame()).distance,distance/2);
        await submit("cam fit");
        await stable();
        const actual=await state();
        assert.equal(actual.revision,first.revision);
        assert.deepEqual(actual.project.scene.objects.find(o=>o.id===camera.id),camera);
        const retired=await ev(count("retired"));
        const surface=await frame();
        await ev(canvas+".style.setProperty('display','none','important')");
        await wait(count("retired")+">"+retired,5000);
        const p=await ev(count("pick"));
        await ev("window.dispatchEvent(new Event('focus'))");
        await delay(280);
        assert.equal(await ev(count("pick")),p);
        assert.equal((await frame()).revision,surface.revision);
        await ev(canvas+".style.removeProperty('display')");
        await wait(last("present")+"?.revision>"+surface.revision,5000);
        await ready(backend,tier);
        await write("trace-"+label,await ev(trace));
        await ev("for(const n of new Set("+events+".map(e=>e.name)))performance.clearMarks(n);true");
        await ev("window.dispatchEvent(new Event('resize'));true");
      }
    }
  }finally{
    await write("trace-final",await ev(trace));
    await c.send("Emulation.clearDeviceMetricsOverride");
  }
}
if(import.meta.main)await runDesktop("2.4, 3.4–7, 4.1 and 6.5 live scaling and camera",exercise);
