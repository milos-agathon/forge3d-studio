// Input/lifetime checks in the packaged WebView. The clock-boundary unit
// tests use a controlled clock. This probe records real pointer events, API
// calls, committed React components and settled presentation timestamps.
import assert from "node:assert/strict";
import { appendFile,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktop,query,stamp } from "./desktop_probe.mjs";
import { metrics,makePlane,newFaultMonitor,screenData,planeEvidence,displayed,changeRenderer,settled,view,
  centre,press,release,send,hover,sample } from "./f01_viewport.mjs";

function commitObserver(){
  // Record hook-list identity at each commit, without changing React state.
  // Updating the cursor subscription should not rerender its viewport parent.
  let currentRoot,lastParent,lastCursor;
  function parentHooks(selector) {
    const target=document.querySelector(selector);
    if(!target||!currentRoot)return;
    const queue=[currentRoot.current];
    while(queue.length){
      let node=queue.pop();
      if(node.stateNode===target){
        for(;node;node=node.return)if(typeof node.type==="function")return node.memoizedState;
      }
      for(let child=node.child;child;child=child.sibling)queue.push(child);
    }
  }
  window.__watchCommits=()=>{
    window.__commits=[];
    lastParent=parentHooks(".viewport");
    lastCursor=parentHooks(".viewport-readout__cursor dd");
    return !!lastParent&&!!lastCursor&&lastParent!==lastCursor;
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__={
    supportsFiber:true,inject(){return 1;},onCommitFiberRoot(id,root){
      currentRoot=root;
      if(!window.__commits)return;
      const cursor=parentHooks(".viewport-readout__cursor dd"),parent=parentHooks(".viewport");
      window.__commits.push({time:performance.now(),parent:parent!==lastParent,cursor:cursor!==lastCursor,
        label:document.querySelector(".viewport-readout__cursor dd")?.innerText});
      lastParent=parent;lastCursor=cursor;
    }
  };
}
async function observeReadout(api){
  const {ev,wait,data}=api;
  await send(api,{x:2,y:2});
  await wait("document.querySelector('.viewport-readout__cursor dd')?.textContent==='—'");
  await delay(240);
  const p=centre(await displayed(api));
  assert.equal(await ev("__watchCommits()"),true);
  const start=await ev("performance.now()");
  for(let i=0;i<5;i++){
    await hover(api,p);
    await send(api,{x:2,y:2});
    await wait("document.querySelector('.viewport-readout__cursor dd')?.textContent==='—'");
  }
  const commits=await ev("(()=>{const a=__commits;window.__commits=undefined;return a;})()");
  const affected=commits.filter(x=>x.cursor);
  const marks=await ev("performance.getEntriesByName('forge3d:display:present').filter(e=>e.startTime>="+start+").length");
  data.observations.push({name:"readout-only",commits,marks});
  assert.equal(affected.length,10,JSON.stringify(commits));
  assert.ok(affected.every(x=>!x.parent),JSON.stringify(affected));
  assert.equal(marks,0);
}
const markTime=api=>api.ev("performance.now()");
const getMarks=(api,from)=>api.ev("performance.getEntriesByType('mark').filter(e=>e.startTime>="+from+"&&/^forge3d:(display:|viewport:navigation)/.test(e.name)).map(e=>({ms:e.startTime,name:e.name,detail:e.detail}))");
const wheel=(api,p,deltaY)=>send(api,p,"mouseWheel",{deltaX:0,deltaY});
async function resetPose(api,backend,tier) {
  const prior=await displayed(api);
  await api.submit("cam fit; cam orbit 0 57");
  await api.wait(async()=>{
    const f=await displayed(api);
    return f&&f.revision>prior.revision&&f.owner==="orbit"&&f.renderer===backend;
  });
  await delay(230);
  return settled(api,backend,tier);
}
async function endMotion(api,from){
  await api.wait("performance.getEntriesByName('forge3d:viewport:navigation').at(-1)?.startTime>="+from,8000);
  await api.wait("performance.now()-performance.getEntriesByName('forge3d:viewport:navigation').at(-1).startTime>460",25000);
  await delay(120);
}
async function motion(api,backend,tier,kind){
  const {ev,state,wait,click,c,output,data}=api;
  const ecoCpu=backend==="compatibility"&&tier==="eco";
  const initial=await resetPose(api,backend,tier);
  const sheet=await state();
  const p=centre(initial);
  await hover(api,p);
  if(kind==="fly"){
    await click("viewport.fly");
    await wait(async()=>(await displayed(api))?.owner==="fly");
    await delay(250);
  }
  const from=await markTime(api);
  let interrupted;
  if(kind==="wheel"){
    await wheel(api,p,-80);
  }else if(kind==="fly"){
    const input={key:"w",code:"KeyW",windowsVirtualKeyCode:87};
    await c.send("Input.dispatchKeyEvent",{...input,type:"rawKeyDown"});
    await wait("performance.getEntriesByName('forge3d:viewport:navigation').at(-1)?.startTime>="+from);
    await c.send("Input.dispatchKeyEvent",{...input,type:"keyUp"});
  }else{
    await press(api,p);
    const q={x:p.x+17,y:p.y+3};
    await send(api,q,"mouseMoved",{button:"left",buttons:1});
    await wait("__plane.latestPointer?.id!=null");
    if(kind==="cancel"){
      interrupted=await ev("(()=>{ const {x,y,id}=__plane.latestPointer;document.querySelector('.viewport').dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:id,isPrimary:true,clientX:x,clientY:y}));return id;})()");
    }else if(kind==="lost"){
      interrupted=await ev("(()=>{const {id}=__plane.latestPointer,c=document.querySelector('.viewport');if(!c.hasPointerCapture(id))return null;c.releasePointerCapture(id);return id;})()");
      assert.ok(interrupted);
    }else if(kind==="blur"){
      interrupted=await ev("window.dispatchEvent(new FocusEvent('blur'));true");
    }
    await release(api,q);
  }
  await endMotion(api,from);
  const after=await settled(api,backend,tier);
  const all=await getMarks(api,from);
  const nav=all.filter(e=>e.name.endsWith(":navigation"));
  const events=all.filter(e=>e.name.endsWith(":settle"));
  const frames=all.filter(e=>e.name.endsWith(":present"));
  const pointers=await ev("__plane.completed.filter(e=>e.ms>="+from+")");
  const interval=events.length?events.at(-1).ms-nav.at(-1).ms:null;
  const name=[tier,backend,kind].join("-");
  const row={name,tier,backend,kind,from,interrupted,interval,initial,after,motionFrames:nav.length,settles:events.length,pointers};
  console.log(name,nav.length,events.length,interval,after.size);
  await writeFile(join(output,name+".json"),JSON.stringify({...row,all},null,2));
  data.observations.push(row);
  assert.ok(nav.length&&frames.length);
  assert.equal(events.length,ecoCpu?1:0,name);
  assert.ok(!all.some(e=>e.name.endsWith(":pick")),"Unexpected object pick");
  assert.deepEqual((await state()).project,sheet.project);
  assert.equal(after.moving,false);
  assert.deepEqual(after.size,initial.size);
  if(ecoCpu){
    // setTimeout may quantize the enqueue instant to the current millisecond.
    // The deterministic companion test independently asserts 119 and 120.
    assert.ok(interval>=119,JSON.stringify({name,interval}));
    assert.ok(frames.some(e=>e.detail.moving&&e.detail.size.width*e.detail.size.height<=180000));
    assert.equal(frames.filter(e=>e.ms>=events[0].ms&&!e.detail.moving).length,1);
  }else assert.ok(frames.every(e=>!e.detail.moving&&e.detail.size.width===initial.size.width&&e.detail.size.height===initial.size.height));
  if(kind==="lost")assert.ok(pointers.some(e=>e.type==="lostpointercapture"));
  if(kind==="cancel")assert.ok(pointers.some(e=>e.type==="pointercancel"));
  if(kind==="wheel")assert.equal((await ev(screenData)).cursor,"2,013 m","Stationary hover did not follow camera");
  if(kind==="drag"){
    const release=pointers.find(e=>e.type==="pointerup");
    assert.ok(release&&nav.some(e=>e.ms>release.ms),"No damped navigation after release");
  }
  if(kind==="fly"){
    await click("viewport.fly");
    await wait(async()=>(await displayed(api))?.owner==="orbit");
  }
}
async function suspension(api,fixture,backend) {
  const {ev,wait,data,state,c}=api;
  for (const kind of ["zero","hidden"]) {
    const before=await resetPose(api,backend,"eco");
    const s=stamp(await state());
    const p=centre(before);
    await press(api,p);
    const start=await markTime(api);
    // Keep hold of the old canvas only in this test, so it can receive an
    // intentionally late event. Never dispatch into a subsequent project.
    await ev("window.__priorSurface=document.querySelector('.viewport-canvas:not([hidden])');true");
    if(kind==="zero"){
      await ev("(()=>{const r=document.createElement('style');r.id='qualification-zero';r.textContent='.viewport{width:0!important;height:0!important;min-height:0!important;min-width:0!important;flex:none!important;}';document.head.append(r);return true;})()");
    }else{
      await ev("Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));true");
    }
    await wait("performance.getEntriesByName('forge3d:display:retired').at(-1)?.startTime>="+start);
    const during=await ev(screenData);
    assert.ok(!during.size||during.size.includes(0),JSON.stringify(during));
    await ev("__priorSurface.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,isPrimary:true,pointerId:__plane.latestPointer.id,clientX:"+p.x+",clientY:"+p.y+"}));true");
    await release(api,p);
    if(kind==="zero")await ev("document.querySelector('#qualification-zero').remove();true");
    else await ev("delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));true");
    const after=await settled(api,backend,"eco");
    await ev("delete window.__priorSurface");
    assert.ok(after.revision>before.revision&&after.generation===before.generation);
    const log=await getMarks(api,start);
    assert.ok(!log.some(e=>e.name.endsWith(":pick")));
    assert.deepEqual(stamp(await state()),s);
    assert.deepEqual(after.camera,before.camera);
    await sample(api,fixture,backend,"eco",kind+"-resume");
    data.observations.push({name:kind,backend,during,before,after,source:kind==="hidden"?"visibilitychange replay":"CSS layout suspension"});
  }
  // An isolated WebView watchdog test without a resize or media-query event.
  // f01_viewport separately changes the actual WebView scale through CDP.
  const baseline=await displayed(api),start=await markTime(api);
  try{
    await ev("window.__originalDpr=Object.getOwnPropertyDescriptor(window,'devicePixelRatio');"+
      "Object.defineProperty(window,'devicePixelRatio',{configurable:true,value:1.75});true");
    await wait(async()=> (await displayed(api))?.dpr===1.75,5000);
    const next=await displayed(api);
    assert.deepEqual(next.size,baseline.size);
    assert.deepEqual(next.camera,baseline.camera);
    data.observations.push({name:"watchdog",backend,elapsed:(await markTime(api))-start,baseline,next,source:"DPR property override only"});
  }finally{
    await ev("if(window.__originalDpr)Object.defineProperty(window,'devicePixelRatio',window.__originalDpr);"+
      "else delete window.devicePixelRatio;delete window.__originalDpr;true");
  }
  await settled(api,backend,"eco");
}
async function qualify(api){
  const {c,ev,wait,data,output}=api;
  await c.send("Page.addScriptToEvaluateOnNewDocument",{source:"("+commitObserver.toString()+")()"});
  await ev("window.__old=true");
  await c.send("Page.reload");
  await wait(async()=>ev("!window.__old&&!!window.__watchCommits&&!!"+query("preset-empty")).catch(()=>false));
  await metrics(api,1440,900,1);
  await newFaultMonitor(api);
  try {
    const fixture=await makePlane(api);
    for(const tier of ["eco","high"]){
      await view(api,"profile-"+tier);
      await wait("document.querySelector('.app')?.dataset.profile==="+JSON.stringify(tier));
      for(const backend of ["compatibility","webgpu"]){
        await changeRenderer(api,backend);
        await settled(api,backend,tier);
        if(tier==="eco"){
          await suspension(api,fixture,backend);
          await resetPose(api,backend,tier);
          await observeReadout(api);
        }
        for(const kind of ["wheel","drag","cancel","lost","blur","fly"]){
          await motion(api,backend,tier,kind);
        }
      }
    }
    assert.equal(data.observations.filter(o=>o.kind).length,24);
  } finally{
    data.lastFrame=await displayed(api).catch(()=>null);
    data.lastScreen=await ev(screenData).catch(()=>null);
    await writeFile(join(output,"events.json"),JSON.stringify(await ev(planeEvidence),null,2));
  }
}
if(import.meta.main)await runDesktop("3.4 and 3.7 motion, synchronous suspension and stationary hover",qualify);
