// Real device destruction and controlled allocation refusals at the W12
// boundary. Instrument just this WebView, under the isolated desktop runner.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop} from "./suite.mjs";
import {verifyVectorCache} from "./vector-cache.mjs";
import {verifyIblCache} from "./ibl-cache.mjs";

async function observe() {
  performance.mark("forge3d:trace:display");
  const {Forge3DRuntime:R}=await import(new URL("forge3d-web/index.js",document.baseURI).href);
  const mark=detail=>performance.mark("rev3:runtime",{detail});
  addEventListener("error",event=>mark({method:"error",text:event.message,stack:event.error?.stack}));
  addEventListener("unhandledrejection",event=>mark({method:"rejection",text:String(event.reason),stack:event.reason?.stack}));
  const dispose=R.prototype.dispose;
  R.prototype.dispose=function(...args){
    try {return dispose.apply(this,args);}
    catch(error){mark({method:"disposeFailed",text:String(error),stack:error.stack});throw error;}
    finally {mark({method:"disposed",value:this.disposed});}
  };
  const create=R.create,resize=R.prototype.resize;
  const queues=new WeakMap();
  let mode="",left=0;
  addEventListener("rev3:refuse",event=>({mode,left}=event.detail));
  const check=(method,{width,height})=>{
    // The device test refuses re-creation, never resize. Chromium can
    // deliver the ResizeObserver callback before the device.lost promise.
    const reject=left>0&&(mode!=="device"||method==="create")?mode:"";
    mark({method,width,height,reject});
    if(!reject)return;
    left--;
    if(reject==="device")throw new Error("Intentional device re-creation refusal");
    throw new RangeError("Array buffer allocation failed during "+method);
  };
  R.create=async function(canvas,options,...args){
    check("create",options);
    const runtime=await create.call(this,canvas,options,...args);
    const device=canvas.getContext("webgpu")?.getConfiguration()?.device;
    if(device){
      const state={drained:false},drain=device.queue.onSubmittedWorkDone;
      queues.set(runtime,state);
      device.queue.onSubmittedWorkDone=function(...args){
        const done=drain.apply(this,args);
        done.then(()=>{state.drained=true;},()=>{});
        return done;
      };
    }
    device?.lost.then(info=>mark({method:"lost",text:info.message,reason:info.reason}));
    mark({method:"created",width:runtime.width,height:runtime.height});
    return runtime;
  };
  R.prototype.resize=function(options,...args) {
    const state=queues.get(this);
    if(state){
      mark({method:"resizeQueue",drained:state.drained});
      state.drained=false;
    }
    check("resize",options);
    try {return resize.call(this,options,...args);}
    catch(error){mark({method:"resizeFailed",code:error.code,text:String(error),stack:error.stack});throw error;}
  };
  let last="";
  new MutationObserver(()=>{
    const text=document.querySelector("[data-viewport-backend]")?.textContent;
    if(text&&text!==last)mark({method:"status",text:last=text});
  }).observe(document.body,{subtree:true,characterData:true,childList:true});
}

function lose() {
  const view=document.querySelector(".viewport");
  const canvas=[...view.querySelectorAll("canvas")].find(c=>!c.hidden&&c.getContext("webgpu")?.getConfiguration());
  if(!canvas)throw new Error("Missing presented WebGPU surface");
  const {device}=canvas.getContext("webgpu").getConfiguration();
  // Change the real CSS box in the same JavaScript turn as device loss.
  view.style.setProperty("width",Math.round(view.getBoundingClientRect().width-39)+"px","important");
  const css=view.clientWidth;
  dispatchEvent(new Event("resize"));
  performance.mark("rev3:runtime",{detail:{method:"loss",width:css,dpr:devicePixelRatio}});
  device.destroy();
  return css;
}
const entries="performance.getEntriesByType('mark').filter(e=>e.name==='rev3:runtime'||e.name.startsWith('forge3d:display:')).map(e=>({at:e.startTime,kind:e.name.split(':').at(-1),...e.detail}))";
const last=kind=>"performance.getEntriesByName('forge3d:display:"+kind+"').at(-1)?.detail";
const canvas="document.querySelector('.viewport')";
const area=f=>f.rasterWidth*f.rasterHeight;
const sameCamera=(a,b)=>{
  for(const key of ["eye","up"])a[key].forEach((value,i)=>assert.ok(Math.abs(value-b[key][i])<1e-5,key));
  assert.deepEqual(a.aim,b.aim);
};
await runDesktop("3.4–6 and 6.5 live WebGPU loss, refusal and retry",async api=>{
  await verifyIblCache(api);
  await verifyVectorCache(api);
  const {c,ev,wait,click,ui,state,submit,data}=api;
  const frame=()=>ev(last("present"));
  const events=()=>ev(entries);
  const metrics=deviceScaleFactor=>c.send("Emulation.setDeviceMetricsOverride",{deviceScaleFactor,width:1270,height:800,mobile:false});
  const ready=async(backend,tier,previous=0,retiring=0)=>{
    await wait(async()=>{
      const f=await frame();
      return f?.backend===backend && f.eco===(tier==="eco")&&f.revision>previous&&f.generation!==retiring&&
        f.grids?.length===1 && f.grids[0]===(tier==="eco"?64:96) &&
        await ev(canvas+".dataset.terrainReady==='true'");
    },105000);
    await delay(270);
    const f=await frame();
    assert.equal(f.backend,backend);
    if(backend==="webgpu"){
      assert.ok(f.memory.ledger.admitted&&f.memory.reported>0);
      assert.ok(f.memory.peak<=f.memory.deviceBudget);
    }else assert.ok(f.memory.retained>0&&f.memory.retained<=f.memory.peak);
    return f;
  };
  const refuse=(mode,left)=>ev("dispatchEvent(new CustomEvent('rev3:refuse',{detail:"+JSON.stringify({mode,left})+"}))");
  const retry=async(tier,revision)=>{
    await click("menu.view");await click("view.retry-webgpu");
    return ready("webgpu",tier,revision);
  };
  const width=px=>ev(canvas+".style."+(!px?"removeProperty('width')":"setProperty('width','"+px+"px','important')"));
  // WebView can update devicePixelRatio and remap the old surface while
  // a full-size redraw is still pending. Require a new presentation for
  // each CSS resize, so the control is the actual full-size frame.
  const unpin=async(backend,tier,dpr)=>{
    const previous=await frame();
    const pinned=await ev(canvas+".style.width!==''");
    await width();
    await metrics(dpr);
    await wait("devicePixelRatio==="+dpr+" && innerWidth===1270 && innerHeight===800");
    await wait(async()=>{
      const f=await frame();
      return f?.backend===backend && f.dpr===dpr && (!pinned||f.revision>previous.revision) &&
        f.width===await ev(canvas+".querySelector('canvas:not([hidden])')?.getBoundingClientRect().width");
    },105000);
    return ready(backend,tier,pinned?previous.revision:0);
  };
  const retired=async generation=>{
    const marked=(await events()).findLast(e=>e.kind==="dispose"&&e.generation===generation);
    assert.ok(marked?.disposed&&marked.backend==="webgpu",JSON.stringify(marked));
    assert.deepEqual(marked.cleanupErrors, [], JSON.stringify(marked));
    assert.deepEqual(marked.drape,{cached:0,transfer:0});
    assert.equal(marked.imports+marked.boxes,0);
    return marked;
  };
  const pointer=(type,x,y,extra={})=>c.send("Input.dispatchMouseEvent",{type,x,y,...extra});
  await metrics(1);
  await ev("("+observe.toString()+")()");
  const scene=api.cases.includes("swiss")?"swiss":"bryce";
  const {after:start}=await submit("new "+scene+"; mode solid; perf high");
  const terrain=start.project.scene.objects.find(o=>o.kind.type==="terrain");
  await click("menu.view");await click("view.renderer.forge3d-web");
  await ready("webgpu","high");
  await submit("select object "+terrain.id+"; cam fit; cam orbit 315 36");
  await delay(500);
  const initial=await state();
  await wait(last("present")+"?.sequence==="+initial.projectSequence,35000);
  const camera=(await frame()).camera;
  let accepted=initial;
  const unchanged=async f=>{
    const s=await state();
    assert.deepEqual(s.project,accepted.project);
    assert.equal(s.projectSequence,accepted.projectSequence);
    assert.equal(s.selectionOrder,accepted.selectionOrder);
    assert.equal(s.sessionId,initial.sessionId);
    assert.equal(s.revision,initial.revision);assert.equal(s.historyLen,initial.historyLen);
    sameCamera(f.camera,camera);
  };
  const pick=async f=>{
    await unchanged(f);
    const x=Math.round(f.left+f.width*.514),y=Math.round(f.top+f.height*.507);
    const time=await ev("performance.now()");
    await pointer("mouseMoved",x-3,y,{buttons:0});
    await pointer("mouseMoved",x,y,{buttons:0});
    await wait(last("hover")+"?.x==="+x+" && "+last("hover")+"?.revision==="+f.revision,12000);
    await pointer("mousePressed",x,y,{button:"left",buttons:1,clickCount:1});
    await pointer("mouseReleased",x,y,{button:"left",buttons:0,clickCount:1});
    await wait("performance.getEntriesByName('forge3d:display:pick').at(-1)?.startTime>"+time,12000);
    const seq=(await events()).filter(e=>e.at>time);
    const hover=seq.findLast(e=>e.kind==="hover"&&e.x===x),hit=seq.findLast(e=>e.kind==="pick");
    for(const entry of [hover,hit]){
      assert.equal(entry.generation,f.generation);
      assert.equal(entry.revision,f.revision);
    }
    assert.equal(hit.hit.id,terrain.id);
    assert.ok(Number.isFinite(hover.metres));
    if(f.backend==="compatibility")assert.ok(Math.abs(hover.metres-hit.hit.elevation)<.002);
    assert.deepEqual(hit.pixel,[Math.floor((x-f.left)*f.scaleX),Math.floor((y-f.top)*f.scaleY)]);
    // Editor::set_selection_ordered touches the project on accepted picks.
    // Check exactly one fresh native acknowledgement, without permitting
    // that timestamp change to mask any other change to the project.
    const previous=accepted;
    await wait(async()=> (await state()).selectionOrder>previous.selectionOrder,12000);
    accepted=await state();
    assert.equal(accepted.selectionOrder,previous.selectionOrder+1);
    assert.equal(accepted.projectSequence,previous.snapshotSequence+1);
    assert.ok(accepted.project.updatedUnixMs>=previous.project.updatedUnixMs);
    assert.deepEqual(accepted.project,{...previous.project,updatedUnixMs:accepted.project.updatedUnixMs});
    assert.equal(accepted.dirty,initial.dirty);
    await unchanged(f);
    return {hover,hit,order:accepted.selectionOrder,sequence:accepted.projectSequence,
      updatedUnixMs:accepted.project.updatedUnixMs};
  };
  try{
    for(const tier of ["high","eco"]){
      await submit("perf "+tier);
      await ready("webgpu",tier);
      for(const [dpr,fail] of [[1,false],[1.25,true],[1.5,false],[2,true]]){
        console.log(tier,dpr,"recovery refused:",fail);
        const before=await unpin("webgpu",tier,dpr);
        const since=await ev("performance.now()");
        await refuse("device",fail?1:0);
        const css=await ev("("+lose.toString()+")()");
        assert.notEqual(before.width,css);
        // A resize can submit the last old-owner frame before lost is delivered.
        // It is not proof of recovery, even when it has a newer revision.
        const after=await ready(fail?"compatibility":"webgpu",tier,before.revision,before.generation);
        assert.equal(after.dpr,dpr);
        assert.equal(await ev(canvas+".clientWidth"),css);
        assert.equal(after.width,await ev(canvas+".querySelector('canvas:not([hidden])').getBoundingClientRect().width"));
        assert.notEqual(after.generation,before.generation);
        const release=await retired(before.generation);
        const seq=(await events()).filter(e=>e.at>=since);
        const attempts=seq.filter(e=>e.method==="create");
        assert.ok(seq.some(e=>e.method==="lost"&&e.reason==="destroyed"));
        assert.equal(attempts.length,1,JSON.stringify(attempts));
        assert.equal(attempts[0].reject,fail?"device":"");
        assert.ok(!seq.some(e=>e.at>release.at&&e.generation===before.generation&&["hover","pick","present"].includes(e.kind)));
        const sample=await pick(after);
        await ui.shot(tier+"-"+dpr+"-"+after.backend);
        const restored=fail?await retry(tier,after.revision):after;
        assert.notEqual(restored.generation,before.generation);
        const resumed=fail?await pick(restored):sample;
        data.observations.push({tier,dpr,fail,before,after,release,sample,restored,resumed});
        await ui.record("device",data.observations.at(-1));
      }
      const full=await unpin("webgpu",tier,1);
      for(const failures of [1,4]){
        console.log(tier,"allocation refusals",failures);
        const before=await frame();
        const since=await ev("performance.now()");
        await refuse("memory",failures);
        await width(before.width-47);
        const shown=await ready(failures===1?"webgpu":"compatibility",tier,before.revision,before.generation);
        await retired(before.generation);
        const seq=(await events()).filter(e=>e.at>=since);
        const attempts=seq.filter(e=>["create","resize"].includes(e.method));
        assert.equal(attempts.filter(e=>e.reject==="memory").length,failures,JSON.stringify(attempts));
        assert.equal(attempts.length,failures===1?2:4);
        for(let i=1;i<attempts.length;i++){
          const a=attempts[i],prev=attempts[i-1];
          assert.ok(a.width*a.height<=prev.width*prev.height*.5,JSON.stringify(attempts));
        }
        if(failures===1)assert.ok(area(shown)<area(full)*.5);
        await unchanged(shown);
        const reduced=await unpin(shown.backend,tier,1);
        if(failures===1)assert.ok(area(reduced)<=area(full)*.5);
        const restored=await retry(tier,reduced.revision);
        assert.equal(area(restored),area(full));
        await unchanged(restored);
        data.observations.push({tier,failures,attempts,full,shown,reduced,restored});
        await ui.record("memory",data.observations.at(-1));
      }
    }
    const checks=(await events()).filter(x=>x.method==="resizeQueue");
    assert.ok(checks.length>0&&checks.every(x=>x.drained),JSON.stringify(checks));
    const errors=(await events()).filter(x=>["error","rejection","disposeFailed"].includes(x.method));
    assert.deepEqual(errors,[],"Device loss and allocation refusal must retire cleanly");
  }finally{
    await ui.write("lifetime",await events());
    await c.send("Emulation.clearDeviceMetricsOverride");
  }
});
