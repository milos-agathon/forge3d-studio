import assert from "node:assert/strict";
import { appendFile,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sha256File } from "../package-windows-inputs.mjs";
import { runDesktop,stamp } from "./desktop_probe.mjs";
import { centre,changeRenderer,displayed,makePlane,metrics,newFaultMonitor,press,release,send,settled } from "./f01_viewport.mjs";

// A real mouse press and release enclose an extra move inside the click
// radius. Dispatch that move during release capture to rule out any chance
// for the browser to service another rAF before the viewport picks.
function monitor() {
  const observations=window.syncPick={rows:[],armed:false};
  const copy=CanvasRenderingContext2D.prototype.putImageData;
  let latest,record;
  CanvasRenderingContext2D.prototype.putImageData=function(image,...rest) {
    const start=performance.now();
    const result=copy.apply(this,[image,...rest]);
    if(this.canvas.classList.contains("viewport-canvas--compatibility")){
      latest={image,canvas:this.canvas,putStart:start,putEnd:performance.now()};
      if(record) record.puts+=1;
    }
    return result;
  };
  window.addEventListener("pointerup",event=>{
    if(!observations.armed) return;
    observations.armed=false;
    const marks=()=>performance.getEntriesByName("forge3d:display:pick");
    record={start:performance.now(),input:[event.clientX,event.clientY],trusted:event.isTrusted,
      puts:0,picksBefore:marks().length,prior:performance.getEntriesByName("forge3d:display:present").at(-1)?.detail};
    if(observations.move){
      event.target.dispatchEvent(new PointerEvent("pointermove",{isPrimary:true,pointerType:event.pointerType,
        pointerId:event.pointerId,clientX:event.clientX+2,clientY:event.clientY+1,
        button:-1,buttons:1,bubbles:true,cancelable:true}));
    }
  },true);
  window.addEventListener("pointerup",()=>{
    if(!record)return;
    const picked=performance.getEntriesByName("forge3d:display:pick");
    const winner=picked.at(-1),shown=performance.getEntriesByType("mark")
      .findLast(e=>e.name==="forge3d:display:present"||e.name==="forge3d:display:remap");
    Object.assign(record,{picksAfter:picked.length,mark:winner?.detail,pickMs:winner?.startTime,
      frame:shown?.detail,frameMs:shown?.startTime,end:performance.now()});
    if(latest&&winner){
      const {image,canvas,putStart,putEnd}=latest,[x,y]=winner.detail.pixel,offset=4*(y*image.width+x);
      const r=canvas.getBoundingClientRect();
      Object.assign(record,{putStart,putEnd,size:[image.width,image.height],css:[r.x,r.y,r.width,r.height],
        expected:[...image.data.subarray(offset,offset+4)],actual:[...canvas.getContext("2d").getImageData(x,y,1,1).data]});
    }
    observations.rows.push(record);record=null;
  });
}
const norm=v=>Math.hypot(...v);
const diff=(a,b)=>a.map((v,i)=>v-b[i]);
const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
const unit=a=>a.map(v=>v/norm(a));
const cross=([x,y,z],[a,b,c])=>[y*c-z*b,z*a-x*c,x*b-y*a];
const checked=(x,y,tolerance=1e-4)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<=tolerance,JSON.stringify({x,y,tolerance}));
function projection(f){
  const {eye,aim,up,fovYDegrees}=f.camera;
  const forward=unit(diff(aim.orbitTarget,eye)),right=unit(cross(forward,up)),vertical=cross(right,forward);
  const half=Math.tan(fovYDegrees*Math.PI/360);
  const focal=f.size.height/(2*half);
  return {
    project:world=>{
      const delta=diff(world,eye),depth=dot(delta,forward);
      return [f.css.x+f.css.width*(.5+dot(delta,right)*focal/depth/f.size.width),
              f.css.y+f.css.height*(.5-dot(delta,vertical)*focal/depth/f.size.height)];
    },
    distance:([x,y],planeY)=>{
      const u=(x+.5-f.size.width/2)/focal,v=(f.size.height/2-y-.5)/focal;
      const direction=unit(forward.map((n,i)=>n+u*right[i]+v*vertical[i]));
      return (planeY-eye[1])/direction[1];
    },
    handleLength:world=>2*norm(diff(eye,world))*half*76/f.css.height,
  };
}
async function pick(api,target,p,move) {
  const {ev,wait,state}=api;
  const before=await state();
  await send(api,p);await press(api,p);
  const count=await ev("syncPick.move="+Boolean(move)+";syncPick.armed=true;syncPick.rows.length");
  await release(api,p);
  await wait("syncPick.rows.length==="+(count+1),5000);
  const r=await ev("syncPick.rows.at(-1)");
  await appendFile(join(api.output,"turns.ndjson"),JSON.stringify(r)+"\n");
  assert.ok(r.trusted);
  assert.equal(r.picksAfter,r.picksBefore+1);
  assert.ok(r.frameMs<=r.pickMs&&r.pickMs>=r.start&&r.pickMs<=r.end);
  const f=r.frame;
  assert.equal(r.mark.object,target.id);
  assert.equal(r.mark.revision,f.revision);assert.equal(r.mark.generation,f.generation);
  assert.deepEqual(r.mark.pixel,[Math.floor((p.x-f.css.x)*f.size.width/f.css.width),Math.floor((p.y-f.css.y)*f.size.height/f.css.height)]);
  assert.ok(r.mark.distance>0);
  if(move){
    assert.notDeepEqual(f.camera,r.prior.camera);
    assert.ok(f.revision>r.prior.revision&&r.frameMs>=r.start);
  }
  if(f.renderer==="compatibility"){
    if(move)assert.ok(r.puts===1&&r.putStart>=r.start);
    assert.ok(r.putEnd<=r.frameMs);
    assert.deepEqual(r.css,[f.css.x,f.css.y,f.css.width,f.css.height]);
    assert.deepEqual(r.size,[f.size.width,f.size.height]);assert.deepEqual(r.actual,r.expected);
    assert.equal(r.actual[3],255);
    if(target.kind.type==="terrain"){
      checked(r.mark.distance,projection(f).distance(r.mark.pixel,target.transform.translation.y),.0001);
      checked(r.mark.elevation,2013.25,.0001);
    }
  }
  const after=await wait(async()=>{const s=await state();return s.projectSequence>before.projectSequence&&s.project.selection.length===1&&s.project.selection[0]===target.id?s:false;});
  assert.equal(after.sessionId,before.sessionId);assert.equal(after.revision,before.revision);
  return {r,commit:stamp(after)};
}
async function handles(api,target,tier,renderer,dpr){
  const {ev,state,wait,click,submit}=api;
  const position=target.transform.translation;
  const world=[position.x,position.y,position.z];
  await click("tool.select");
  await submit("cam fit; cam orbit 0 29 9");
  const f=await settled(api,renderer,tier,false);
  const [x,y]=projection(f).project(world);
  const onObject={x:Math.floor(x),y:Math.floor(y)};
  const picked=await pick(api,target,onObject,true);
  await click("tool.move");await click("axes.world");
  const grip="document.querySelector('.world-x-grip')";
  await wait(grip+".getBoundingClientRect().width>0",8000);
  const snapshot=await ev(`(()=>{
    const r=${grip}.getBoundingClientRect();
    const canvas=document.querySelector(".viewport-canvas:not([hidden])").getBoundingClientRect();
    const frame=performance.getEntriesByType("mark").findLast(e=>["forge3d:display:present","forge3d:display:remap"].includes(e.name)).detail;
    const rect=document.querySelector(".transform-handles").getBoundingClientRect();
    return {grip:[r.x+r.width/2,r.y+r.height/2],canvas:[canvas.x,canvas.y,canvas.width,canvas.height],
        rect:[rect.x,rect.y,rect.width,rect.height],frame,time:performance.now()};
  })()`);
  const geometry=projection(snapshot.frame);
  const projected=geometry.project([world[0]+geometry.handleLength(world),world[1],world[2]]);
  const row={tier,renderer,dpr,snapshot,projected,picked};
  const name=[tier,renderer,dpr].join("-");
  await writeFile(join(api.output,name+".json"),JSON.stringify(row,null,2));
  assert.equal(snapshot.frame.renderer,renderer);
  for(let i=0;i<2;++i)checked(projected[i],snapshot.grip[i],.8);
  snapshot.canvas.forEach((v,i)=>checked(v,snapshot.rect[i],.1));
  const p={x:Math.round(snapshot.grip[0]),y:Math.round(snapshot.grip[1])};
  const b=await state();
  const next={x:p.x+24,y:p.y};
  await press(api,p);
  const active=await ev(`({captured:${grip}.hasPointerCapture(__plane.latestPointer.id),axis:document.querySelector(".transform-handles").dataset.axis})`);
  assert.deepEqual(active,{captured:true,axis:"X"});
  await send(api,next,"mouseMoved",{button:"left",buttons:1});
  await release(api,next);
  const a=await wait(async()=>{const s=await state();return s.revision>b.revision?s:false;},9000);
  const moved=a.project.scene.objects.find(o=>o.id===target.id);
  assert.equal(a.revision,b.revision+1);
  assert.deepEqual(a.project.selection,[target.id]);
  assert.ok(moved.transform.translation.x>position.x);
  checked(moved.transform.translation.y,position.y);checked(moved.transform.translation.z,position.z);
  const undo=(await submit("undo")).after;
  assert.deepEqual(undo.project.scene,b.project.scene);
  api.data.observations.push({...row,active,after:moved.transform,commit:stamp(a),undo:stamp(undo)});
  console.log("Grip",name,projected,snapshot.grip,moved.transform.translation.x);
}
await runDesktop("4.1 synchronous Canvas 2D publication and gizmo",async api=>{
  const {data,ev,state,submit}=api;
  await metrics(api,1440,900,1);
  await api.ev("window.forge3dTraceRasterCosts=true");
  await newFaultMonitor(api);
  await ev("("+monitor+")()");
  const fixture=await makePlane(api);
  await changeRenderer(api,"compatibility");
  for(const tier of ["eco","high"]){
    await submit("perf "+tier);
    for(const dpr of [1,1.25,1.5,2]){
      await metrics(api,dpr===1?1387:1439,dpr===2?867:901,dpr);
      const f=await settled(api,"compatibility",tier);
      const first=await pick(api,fixture.object,centre(f),true);
      assert.equal(first.r.frame.moving,tier==="eco");
      await delay(550);
      const after=await settled(api,"compatibility",tier);
      const second=await pick(api,fixture.object,centre(after),false);
      assert.equal(second.r.frame.moving,false);
      data.observations.push({tier,dpr,first,second});
      console.log("Same turn",tier,dpr,first.r.mark.distance,second.r.mark.distance);
    }
  }
  assert.equal(await sha256File(fixture.path),data.plane.sha256);
  const empty=(await submit("new empty",{decision:(await state())?.dirty?"discard":undefined})).after;
  const mesh=empty.project.scene.objects.find(o=>o.kind.type==="mesh");
  for(const tier of ["eco","high"]){
    await submit("perf "+tier);
    for(const renderer of ["compatibility","webgpu"]){
      await changeRenderer(api,renderer,false);
      for(const dpr of [1,1.25,1.5,2]){
        await metrics(api,1439,901,dpr);
        await settled(api,renderer,tier,false);
        await handles(api,mesh,tier,renderer,dpr);
      }
    }
  }
  assert.equal(data.observations.length,24);
  const costs=await ev("performance.getEntriesByName('forge3d:raster:frame').map(e=>({...e.detail,at:e.startTime}))");
  const picks=await ev("performance.getEntriesByName('forge3d:raster:pick').map(e=>({...e.detail,at:e.startTime}))");
  assert.ok(costs.length>=24&&picks.length>=24);
  for(const entry of costs) {
    for(const key of ["shadows","scene","stage","outlines","draw","resize","copy","publish","clear",
      "vertices","backdrop","raster","sort","blend","total"]) {
      assert.ok(entry[key+"Ms"]>=0,key);
    }
    checked(entry.totalMs,entry.sceneMs+entry.shadowsMs+entry.stageMs+entry.outlinesMs+
      entry.drawMs+entry.resizeMs+entry.copyMs+entry.publishMs,.01);
    assert.ok(entry.retainedBytes>=32*entry.width*entry.height);
  }
  assert.ok(picks.every(row=>row.pickMs>=0));
  data.costs={frames:costs.length,picks:picks.length,peakBytes:Math.max(...costs.map(r=>r.retainedBytes))};
  await writeFile(join(api.output,"raster-costs.json"),JSON.stringify({costs,picks}));
});
