// Adapted from the earlier Studio Phase F qualification procedure f01_camera.mjs.
// Compare the active camera command to the physical End key and the last presented pose.
import assert from "node:assert/strict";
import {join} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop,stamp,query} from "./suite.mjs";
import {q} from "./assets.mjs";

const camera=s=>s.project.scene.objects.find(o=>o.id===s.project.scene.activeCamera);
const checkState=(a,b)=>{assert.deepEqual(a.project,b.project);assert.deepEqual(stamp(a),stamp(b));};
const near=(x,y)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<0.0001,x+" vs "+y);
const point=(p,b)=>["x","y","z"].forEach((axis,i)=>near(p[axis],b[i]));
export const frame=api=>api.ev("performance.getEntriesByName('forge3d:display:present').at(-1)?.detail??null");
export async function visible(api,owner){
  const {ev,wait}=api;
  await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'",100000);
  await wait(async()=>{
    const latest=await frame(api);
    return latest&&latest.camera&&(!owner||latest.owner===owner)&&!latest.moving;
  },60000);
  await ev("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
  return frame(api);
}
async function qualify(api) {
  const {c,workspace,data,ev,state,wait,submit,key}=api;
  await ev('performance.mark("forge3d:trace:display");true');
  const failure=async(text,code)=>{
    const start=Date.now();
    const result=await submit(text+"; exposure 6",{status:"failed",timeout:52000});
    checkState(result.before,result.after);
    assert.equal(result.receipt.failedIndex,0);
    assert.equal(result.receipt.steps.at(-1).status,"skipped");
    assert.ok(result.view.length>12);
    if(code)assert.equal(result.receipt.code,code,result.view);
    data.observations.push({text,elapsed:Date.now()-start,receipt:result.receipt});
  };
  const presets=api.cases;
  for(const name of (presets.length?presets:["bryce","swiss"])){
    const before=await state();
    await submit("new "+name,{decision:before?.dirty?"discard":undefined});
    const path=join(workspace,name+".studio3d");
    await submit("save "+q(path));
    await visible(api);
    const start=await state();
    const original=camera(start);
    assert.equal(original.kind.type,"camera");
    const poses=[];
    for(const trigger of ["palette","End"]){
      const base=await state();
      const initial=await submit("camera-view free; cam fit; cam orbit 36 27 9.5");
      assert.deepEqual(camera(initial.after),original);
      assert.equal(initial.after.historyLen,base.historyLen);
      assert.equal(initial.after.revision,base.revision);
      const displayed=await visible(api,"orbit");
      const prev=await state();
      if(trigger==="End"){
        await ev("document.activeElement?.blur()");
        await key("End","End",35);
      }else await submit("camera-capture");
      await wait(async()=> (await state()).revision>prev.revision,6000);
      const saved=await state();
      assert.equal(saved.sessionId,prev.sessionId);
      assert.equal(saved.revision,prev.revision+1);
      assert.equal(saved.historyLen,prev.historyLen+1);
      const savedCamera=camera(saved);
      assert.equal(savedCamera.id,original.id);
      point(savedCamera.transform.translation,displayed.camera.eye);
      const rendered=await visible(api,"camera");
      point(savedCamera.transform.translation,rendered.camera.eye);
      assert.notDeepEqual(savedCamera.transform,original.transform);
      poses.push(savedCamera);
      if(trigger==="palette"){
        await failure("cam orbit 12 4 2","unavailable");
        await api.prepare("camera-capture");
        await key("End","End",35);
        await delay(150);checkState(saved,await state());
        await api.closePalette();
      }
      const undone=(await submit("undo")).after;
      assert.deepEqual(camera(undone),original);
      assert.equal(undone.project.scene.activeCamera,original.id);
      assert.equal(undone.historyLen,prev.historyLen);
      data.observations.push({name,trigger,before:stamp(prev),after:stamp(saved),undo:stamp(undone),
        displayed,rendered,camera:savedCamera});
    }
    assert.deepEqual(poses[0],poses[1]);
    await submit("camera-view free");
    await visible(api,"orbit");
    const retired=await ev("performance.getEntriesByName('forge3d:display:retired').length");
    await ev("document.querySelector('.viewport').style.setProperty('display','none','important')");
    try {
      await wait("performance.getEntriesByName('forge3d:display:retired').length>"+retired,5000);
      await failure("camera-capture","timeout");
    } finally { await ev("document.querySelector('.viewport').style.removeProperty('display')"); }
    const shown=await visible(api,"orbit");
    // Command activation with an outstanding pointer drag cannot capture a new camera.
    const {x,y,width,height}=shown.css;
    const mouse=(type,buttons,delta=0)=>c.send("Input.dispatchMouseEvent",{type,button:"left",buttons,clickCount:1,
      x:Math.round(x+width*0.68+delta),y:Math.round(y+height*0.65)});
    await mouse("mousePressed",1);
    try{
      await mouse("mouseMoved",1,14);
      const previous=await state();
      await key("End","End",35);
      await delay(180);
      checkState(previous,await state());
      const message=await ev("document.body.innerText.split('\\n').filter(t=>/gesture|recording/i.test(t))");
      assert.ok(message.length>0,JSON.stringify(message));
      data.observations.push({name,case:"capture during pointer ownership",message,previous:stamp(previous)});
    }finally{await mouse("mouseReleased",0,14);}
    const doc=JSON.parse(await readFile(path,"utf8"));
    const active=doc.scene.objects.find(o=>o.id===doc.scene.activeCamera);
    const locked=join(workspace,name+"-locked.studio3d");
    active.locked=true;
    await writeFile(locked,JSON.stringify(doc));
    const s=await state();
    await submit("open "+q(locked),{decision:s.dirty?"discard":undefined});
    await visible(api);
    await failure("camera-capture","unavailable");
  }
}
if(import.meta.main)await runDesktop("1.4 and 1.14 camera gestures and saved views",qualify);
