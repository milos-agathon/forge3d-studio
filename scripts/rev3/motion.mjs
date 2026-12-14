// Trusted input on the desktop viewport. Only the 120 ms settle timer is
// controlled. RAF, inertial updates, the draw and picks are the application's.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop,query} from "./suite.mjs";
import {beginWorldXDrag} from "../vp07-page.mjs";

// The selection repaint may already have published a newer hover by the
// time the desktop runner reads the trace. Match the picked presentation.
function hoverForPick(marks,pick,presented,x,y) {
  const next=marks.find(m=>m.type==="present"&&m.at>presented.at);
  return marks.findLast(m=>m.type==="hover"&&m.generation===pick.generation&&
    m.revision===pick.revision&&m.x===x&&m.y===y&&m.at>=presented.at&&
    (!next||m.at<next.at));
}

function observe() {
  performance.mark("forge3d:trace:display");
  const pending=new Map(), cancelled=[];
  let serial=0,now=0;
  const set=window.setTimeout,clear=window.clearTimeout;
  window.setTimeout=function(callback,ms,...args){
    if(ms!==120||typeof callback!=="function")return set.apply(this,arguments);
    pending.set(--serial,{due:now+ms,callback:()=>callback(...args)});
    return serial;
  };
  window.clearTimeout=function(id){
    if(!pending.has(id))return clear.apply(this,arguments);
    cancelled.push(pending.get(id));
    pending.delete(id);
  };
  const last=kind=>performance.getEntriesByName("forge3d:display:"+kind).at(-1)?.detail;
  const record=detail=>performance.mark("rev3:gesture",{detail});
  const layout=event=>{
    const surface=document.querySelector(".viewport canvas:not([hidden])");
    const box=surface?.getBoundingClientRect();
    return {type:"layout",event,at:performance.now(),dpr:devicePixelRatio,visibility:document.visibilityState,
      width:innerWidth,height:innerHeight,css:[box?.width,box?.height],pixels:[surface?.width,surface?.height],
      frame:last("present")?.revision,frameDpr:last("present")?.dpr,remap:last("remap")?.dpr};
  };
  window.layoutProbe=layout;
  for(const name of ["visibilitychange","resize","focus","blur"]){
    addEventListener(name,()=>record(layout(name)),true);
  }
  addEventListener("error",event=>record({type:"error",message:event.message,stack:event.error?.stack}));
  addEventListener("unhandledrejection",event=>record({type:"rejection",message:String(event.reason),stack:event.reason?.stack}));
  window.probe={pointer:0, advance(ms) {
    now+=ms;
    const before=pending.size;
    for(const [id,value] of pending)if(value.due<=now){pending.delete(id);value.callback();}
    return {before,after:pending.size,now};
  },stale(){const prior=cancelled.splice(0);for(const {callback} of prior)callback();return prior.length;}};
  for(const kind of ["pointerdown","pointerup","pointercancel","lostpointercapture","gotpointercapture","wheel"]){
    addEventListener(kind,e=>{
      if(!e.target.closest?.(".viewport"))return;
      if(kind==="pointerdown")probe.pointer=e.pointerId;
      record({type:kind,id:e.pointerId,x:e.clientX,y:e.clientY,trusted:e.isTrusted,
        grip:!!e.target.closest(".world-x-grip"),revision:last("present")?.revision});
    },true);
  }
  addEventListener("pointerup",e=>{
    if(e.target.closest?.(".viewport"))record({type:"end-of-up",frame:last("present")?.revision,pick:last("pick")?.revision});
  });
  const put=CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData=function(image,...rest) {
    const result=put.apply(this,[image,...rest]);
    if(this.canvas.classList.contains("viewport-canvas--compatibility")){
      record({type:"put",width:image.width,height:image.height});
    }
    return result;
  };
  // Holding a pointer still may update the coordinate readout. It must not
  // resize the viewport or trigger a new terrain presentation.
  const listen=new MutationObserver(changes=>{
    if(changes.some(m=>m.target.parentElement?.closest?.(".viewport-readout")))record({type:"readout"});
  });
  listen.observe(document.body,{subtree:true,characterData:true,childList:true});
}
const entries="performance.getEntriesByType('mark').filter(e=>e.name==='rev3:gesture'||e.name.startsWith('forge3d:display:')).map(e=>({at:e.startTime,type:e.name.split(':').at(-1),...e.detail}))";
const viewport="document.querySelector('.viewport')";
const last=kind=>"performance.getEntriesByName('forge3d:display:"+kind+"').at(-1)?.detail";
const size=f=>[f.rasterWidth,f.rasterHeight];
const raf="new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))";
await runDesktop("3.7, 4.1 and 6.5 motion, interruption and pick",async api=>{
  const {c,ev,wait,click,ui,state,submit,data}=api;
  const mouse=(type,x,y,extra={})=>c.send("Input.dispatchMouseEvent",{type,x,y,...extra});
  const press=(x,y)=>mouse("mousePressed",x,y,{button:"left",buttons:1,clickCount:1});
  const release=(x,y)=>mouse("mouseReleased",x,y,{button:"left",buttons:0,clickCount:1});
  const move=(x,y,held=false)=>mouse("mouseMoved",x,y,{button:held?"left":"none",buttons:held?1:0});
  const frame=()=>ev(last("present"));
  const events=since=>ev(entries+".filter(e=>e.at>="+since+")");
  const begin=()=>ev("performance.now()");
  const quiet=async()=>{
    let previous=-1,unchanged=0;
    for(let i=0;i<180;i++){
      await delay(80);
      const current=(await frame()).revision;
      unchanged=current===previous?unchanged+1:0;
      if(unchanged===3)return;
      previous=current;
    }
    throw new Error("Unsettled animation");
  };
  const metrics=deviceScaleFactor=>c.send("Emulation.setDeviceMetricsOverride",{deviceScaleFactor,width:1440,height:900,mobile:false});
  const settleSetup=async()=>{
    // Fit/orbit uses the same motion path as a drag. Drain that activity
    // before comparing the gesture against the idle framebuffer.
    await quiet();
    await ev("probe.advance(120)");
    await ev(raf);await quiet();
    assert.equal((await frame()).moving,false);
  };
  await ev("("+observe.toString()+")()");
  const scene=api.cases.includes("swiss")?"swiss":"bryce";
  const {after:project}=await submit("new "+scene+"; mode solid");
  const terrain=project.project.scene.objects.find(o=>o.kind.type==="terrain");
  const saved=project.project.scene.objects.find(o=>o.kind.type==="camera");
  const ready=async(backend,tier)=>{
    await wait(viewport+".dataset.terrainReady==='true'",120000);
    await wait(async()=>{
      const f=await frame();
      return f?.backend===backend && f.eco===(tier==="eco") && f.grids?.length===1 && f.grids[0]===(tier==="eco"?64:96);
    },90000);
    await quiet();
  };
  const cancel=async(kind,surface=viewport)=>{
    if(kind==="blur")return ev("dispatchEvent(new Event('blur'));true");
    if(kind==="cancel")return ev(surface+".dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,isPrimary:true,pointerId:probe.pointer}))");
    if(kind==="lost")return ev(surface+".releasePointerCapture(probe.pointer);true");
  };
  const gesture=async(kind,tier,backend)=>{
    const eco=tier==="eco"&&backend==="compatibility";
    if(kind==="fly"){await click("viewport.fly");await wait(last("present")+"?.owner==='fly'");await settleSetup();}
    const f=await frame();
    const x=Math.round(f.left+f.width*.514),y=Math.round(f.top+f.height*.507);
    await move(x,y);
    await delay(200);
    const start=await begin();
    if(kind==="wheel"){
      await mouse("mouseWheel",x,y,{deltaX:0,deltaY:-40});
    }else if(kind==="fly"){
      const key=type=>c.send("Input.dispatchKeyEvent",{type,key:"w",code:"KeyW",windowsVirtualKeyCode:87});
      await key("rawKeyDown");
      await wait(last("present")+".revision>"+f.revision,5500);
      await key("keyUp");
    }else{
      await press(x,y);
      assert.equal(await ev(viewport+".hasPointerCapture(probe.pointer)"),true);
      await move(x+19,y+6,true);
      await wait(last("present")+".revision>"+f.revision,5000);
      if(kind==="drag")await quiet();
      if(["blur","cancel","lost"].includes(kind)){
        await cancel(kind);
        if(kind==="lost")await move(x+19,y+6,true);
      }
      await release(x+19,y+6);
    }
    await ev(raf);
    await quiet();
    const active=(await events(start)).filter(e=>e.type==="present");
    assert.ok(active.length>0,kind);
    assert.ok(active.every(a=>a.moving===eco&&a.generation===f.generation));
    for(const a of active){
      if(eco)assert.ok(a.rasterWidth*a.rasterHeight<=180000);
      else assert.deepEqual(size(a),size(f));
    }
    const lastMoving=active.at(-1),boundary=await begin();
    const cancelled=await ev("probe.stale()");
    const early=await ev("probe.advance(119)");
    await ev(raf);
    assert.equal((await frame()).revision,lastMoving.revision,kind+" early settle");
    const due=await ev("probe.advance(1)");
    await ev(raf);await delay(200);
    const marks=await events(start),tail=marks.filter(e=>e.at>=boundary&&e.type==="present");
    assert.equal(early.before,eco?1:0,kind);assert.equal(due.after,0);
    assert.equal(tail.length,eco?1:0,kind+" settled presentations");
    const settled=await frame();
    assert.equal(settled.generation,f.generation);
    assert.equal(settled.moving,false);
    assert.deepEqual(size(settled),size(f));
    assert.deepEqual(settled.camera,lastMoving.camera);
    if(kind==="inertia")assert.ok(active.filter(e=>e.at>marks.find(m=>m.type==="pointerup").at).length>1);
    if(kind==="lost")assert.ok(marks.some(e=>e.type==="lostpointercapture"&&e.trusted));
    if(kind==="wheel"){
      const hover=marks.findLast(m=>m.type==="hover");
      assert.equal(hover.revision,settled.revision);
      assert.equal(hover.generation,settled.generation);
      assert.ok(Number.isFinite(hover.metres));
    }
    if(kind==="fly"){await click("viewport.fly");await wait(last("present")+"?.owner==='orbit'");await quiet();}
    const row={backend,tier,kind,dpr:f.dpr,frames:active.length,settled:tail.length,early,due,cancelled,
      first:f.revision,lastMoving:lastMoving.revision,final:settled.revision};
    data.observations.push(row);await ui.record("motion",row);
  };
  const immediate=async(backend,tier)=>{
    const original=await state();
    const f=await frame(),t=await begin();
    const x=Math.round(f.left+f.width*.514),y=Math.round(f.top+f.height*.507);
    await move(x-6,y);await move(x,y);
    await delay(170);
    const hoverOnly=await events(t);
    assert.equal(hoverOnly.filter(m=>m.type==="present").length,0,"readout-only repaint");
    const start=await begin();
    await mouse("mouseWheel",x,y,{deltaX:0,deltaY:30});
    await press(x,y);await release(x,y);
    await wait("performance.getEntriesByName('forge3d:display:pick').at(-1)?.startTime>"+start,10000);
    const marks=await events(start),pick=marks.findLast(m=>m.type==="pick");
    assert.equal(pick.hit.id,terrain.id);
    assert.equal(pick.generation,f.generation);
    const presented=marks.findLast(m=>m.type==="present"&&m.at<=pick.at);
    assert.ok(presented,JSON.stringify(marks.slice(0,7)));
    assert.deepEqual(pick.camera,presented.camera);
    assert.equal(pick.revision,presented.revision);
    assert.deepEqual(pick.pixel,[Math.floor((x-presented.left)*presented.scaleX),Math.floor((y-presented.top)*presented.scaleY)]);
    let matchedHover=null;
    if(backend==="compatibility"){
      const end=marks.findLast(m=>m.type==="end-of-up");
      assert.equal(end.frame,pick.revision);assert.equal(end.pick,pick.revision);
      assert.ok(pick.at<=end.at);
      const put=marks.findLast(m=>m.type==="put"&&m.at<=presented.at);
      assert.deepEqual([put.width,put.height],size(presented));
      assert.equal(pick.hit.frameRevision,pick.revision);
      assert.ok(pick.hit.distance>0&&pick.hit.worldPosition.every(Number.isFinite));
      const distance=Math.hypot(...pick.hit.worldPosition.map((n,i)=>n-pick.camera.eye[i]));
      assert.ok(Math.abs(distance-pick.hit.distance)<1e-6);
      await wait(async()=>{
        matchedHover=hoverForPick(await events(start),pick,presented,x,y);
        return !!matchedHover;
      },2000);
      assert.equal(matchedHover.generation,pick.generation);
      assert.equal(matchedHover.revision,pick.revision);
      assert.ok(Math.abs(matchedHover.metres-pick.hit.elevation)<.002);
    }
    await wait(async()=> (await state()).project.selection.includes(terrain.id));
    await ev("probe.advance(120)");await quiet();
    const before=await state();
    assert.deepEqual(before.project.scene.objects.find(o=>o.id===saved.id),saved);
    assert.equal(before.revision,original.revision);
    assert.equal(before.historyLen,original.historyLen);
    await ui.record("immediate",{backend,tier,dpr:f.dpr,pick,marks,hoverOnly,matchedHover});
  };
  const gizmo=async(backend,tier)=>{
    const before=(await state()).project.scene.objects;
    await click("viewport.add");await click("viewport.add.cube");
    await wait(async()=> (await state()).project.scene.objects.length===before.length+1);
    const initial=await state(),[id]=initial.project.selection;
    assert.ok(id&&!before.some(o=>o.id===id));
    const transform=s=>s.project.scene.objects.find(o=>o.id===id).transform;
    await click("tool.move");
    await wait(query("gizmo.world-x")+".getClientRects().length>0",8000);
    await quiet();
    for(const kind of ["blur","lost","cancel","commit"]){
      const f=await frame(),start=await begin();
      const finish=await beginWorldXDrag(c,expression=>wait(expression,6000));
      if(kind!=="commit")await cancel(kind,query("gizmo.world-x"));
      await finish();
      await delay(160);
      if(kind==="commit")await wait(async()=> (await state()).revision>initial.revision,7000);
      const after=await state(),marks=await events(start);
      const commits=marks.filter(m=>m.type==="transform");
      assert.equal(commits.length,kind==="commit"?1:0);
      if(kind==="commit"){
        assert.equal(commits[0].generation,f.generation);
        assert.equal(commits[0].id,id);assert.deepEqual(commits[0].camera,f.camera);
        assert.equal(commits[0].sequence,initial.projectSequence);
        assert.notEqual(transform(initial).translation.x,transform(after).translation.x);
        assert.equal(transform(initial).translation.y,transform(after).translation.y);
        assert.equal(transform(initial).translation.z,transform(after).translation.z);
        assert.equal(after.historyLen,initial.historyLen+1);
      }else assert.deepEqual(initial,after);
      assert.deepEqual(after.project.scene.objects.find(o=>o.id===saved.id),saved);
      await ui.record("gizmo",{kind,backend,tier,id,before:transform(initial),after:transform(after),marks});
    }
    await click("tool.select");await submit("undo; undo");await quiet();
    assert.deepEqual((await state()).project.scene.objects,before);
  };
  const backends=api.cases.filter(k=>["compatibility","webgpu"].includes(k));
  try{
    for(const backend of backends.length?backends:["compatibility","webgpu"]){
      await click("menu.view");await click("view.renderer."+(backend==="webgpu"?"forge3d-web":"compatibility"));
      for(const tier of ["eco","high"]){
        await submit("perf "+tier);
        await ready(backend,tier);
        await submit("cam fit; cam orbit 315 36");
        await settleSetup();
        for(const [dpr,kind] of [[1,"wheel"],[1.25,"drag"],[1.5,"blur"],[2,"lost"],[1,"cancel"],[1.5,"inertia"],[2,"fly"]]){
          console.log(backend,tier,dpr,kind);
          const before=await ev("layoutProbe('before')");
          await metrics(dpr);
          await wait("devicePixelRatio==="+dpr+" && innerWidth===1440 && innerHeight===900");
          await ev("requestAnimationFrame(()=>performance.mark('rev3:gesture',{detail:layoutProbe('firstAnimationFrame')}));true");
          // A DPR-only resize can finish on the watchdog. A quiet renderer
          // may still display the preceding device scale until it runs.
          try{
            const mapped="(()=>{const last=k=>performance.getEntriesByName('forge3d:display:'+k).at(-1);"+
              "const p=last('present'),m=last('remap');return (m?.startTime>p?.startTime?m:p)?.detail?.dpr})()";
            await wait(mapped+"==="+dpr+(tier==="high"?" && "+last("present")+"?.dpr==="+dpr:""),35000);
          }finally{
            const after=await ev("layoutProbe('after')");
            await ui.record("dpr-change",{backend,tier,kind,dpr,before,after,elapsed:after.at-before.at});
          }
          await quiet();
          await gesture(kind,tier,backend);
        }
        await submit("cam fit; cam orbit 315 36");
        await settleSetup();
        await immediate(backend,tier);
        await gizmo(backend,tier);
        await ui.write("motion-"+backend+"-"+tier,await events(0));
        await ev("for(const n of new Set(performance.getEntriesByType('mark').map(e=>e.name)))if(n.startsWith('forge3d:display:')||n==='rev3:gesture')performance.clearMarks(n);dispatchEvent(new Event('resize'));true");
      }
    }
  }finally{await ui.write("motion-final",await events(0));await c.send("Emulation.clearDeviceMetricsOverride");}
});
