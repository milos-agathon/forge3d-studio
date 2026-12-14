// Adapted from the earlier Studio Phase F qualification procedure f01_workflows.mjs.
// Result-checked workflows against the packaged app, plus the in-process
// command client connected to the same runtime. No file grants in the client.
import assert from "node:assert/strict";
import {join,basename} from "node:path";
import {readFile,writeFile,appendFile} from "node:fs/promises";
import {createCommandHarness} from "../rev3/command-harness.mjs";
import {registry} from "../../src/state/agentCommands.ts";
import {runDesktop,digests,query,stamp} from "./suite.mjs";

const quoted = path=>'"'+path.replaceAll('"','""')+'"';
const tabs=["render","scene","light","atmosphere","map","object","animation"];
const approx=(a,b)=>assert.ok(Math.abs(a-b)<1e-5,a+" ≠ "+b);
const unchanged = ({before,after})=>{
  assert.deepEqual(stamp(before),stamp(after));
  assert.deepEqual(before?.project,after?.project);
};
const unique = rows=>new Set(rows.map(r=>r.command)).size;
const invalid = ["exposure NaN","exposure 0.049","exposure 8.001","exposure Infinity","size 63 64",
  "size 1024 4097","size 91.25 90","cam orbit 91 -91","cam orbit 1 5 -1","cam snap south-by-west",
  "cam zoom 0","zscale 0","zscale 50.1","sun 12 95","mode xyz","fog yes","perf medium",
  "tab 8","cancel 0","import dem D:/malformed.jpg","import gltf D:/bad.obj","import hdri D:/bad.exr",
  "import material D:/bad.hdr","layer add ramp not-a-colormap","save D:/CON.studio3d",
  "open //files/project.studio3d","save D:/x/../y.studio3d","render D:/x.jpg",
  "new invalid-id","camera-view banana","delete","solar 5 10 2020-02-31T12:00Z",
  "open "+quoted("D:/invalid"+String.fromCharCode(1)+".studio3d")];
await runDesktop("6.2 Swiss and Bryce packaged and restricted workflows",async api=>{
  const {ev,state,wait,submit,output,workspace,data,native,c}=api;
  // On reload the native session is already live when React first mounts.
  // Arm the opt-in observer before mounting the viewport on every document.
  const mark="if (!performance.getEntriesByName('forge3d:trace:display').length) performance.mark('forge3d:trace:display')";
  await c.send("Page.enable");
  await c.send("Page.addScriptToEvaluateOnNewDocument",{source:mark});
  await ev(mark+";true");
  const rows=[];
  let lane,scene,operation;
  const selectedTab = ()=>ev("document.querySelector('[role=tab][aria-selected=true][data-agent-id^=tab-]')?.dataset.agentId");
  const runtime={
    read:async()=>({session:await state()}),
    execute:({text,atomic})=>submit(text,{...operation,atomic,byKey:false}),
  };
  // The unprivileged client has neither a file authorizer nor an implicit grant.
  const allowed=registry.map(r=>r.id);
  const harness=createCommandHarness(runtime,allowed);
  // A deny-all authorizer lets the client distinguish a missing path from an
  // explicit path that has not been granted. Both cases must remain non-mutating.
  const deniedPaths=createCommandHarness({...runtime,authorizePath:()=>false},allowed);
  const trace = async(command,family,options,check)=>{
    const files=await digests(workspace);
    const before=await state();
    const start=data.actions.length;
    operation=options;
    const failure=family==="permission"||family==="preflight"||family==="dirty-denied";
    let row;
    if(lane==="client" && (failure||family==="missing-path")){
      const code=family==="missing-path"?"path_required":family==="permission"?"permission_denied":family==="dirty-denied"?"confirmation_required":"invalid";
      const input={version:1,text:command,atomic:options.atomic};
      if(family==="missing-path"){
        await assert.rejects(harness.exec(input),{code:"permission_denied",index:options.index});
        assert.equal(data.actions.length,start);
        unchanged({before,after:await state()});
        assert.deepEqual(await digests(workspace),files);
        await assert.rejects(deniedPaths.exec(input),{code,index:options.index});
      }else{
        await assert.rejects(harness.exec(input),{code,index:options.index});
        if(family==="permission")await assert.rejects(deniedPaths.exec(input),{code,index:options.index});
      }
      assert.equal(data.actions.length,start);
      unchanged({before,after:await state()});
      row={scene,lane,command,family,code,index:options.index,rejectedBeforeExecution:true,before:stamp(before)};
      if(family==="missing-path"||family==="permission"){
        row.grants={absent:"permission_denied",denyAll:code,index:options.index,effects:data.actions.length-start};
      }
    }else{
      const r=lane==="client"?await harness.exec({version:1,text:command,atomic:options.atomic}):
        await submit(command,{...options,byKey:lane==="keyboard"});
      assert.equal(data.actions.length,start+1);
      const {receipt,after}=r;
      assert.equal(receipt.sessionId,after?.sessionId??null,command);
      assert.equal(receipt.projectSequence,after?.projectSequence??null,command);
      assert.equal(receipt.revision,after?.revision??null,command);
      assert.ok(receipt.steps.every(s=>!["running","awaiting_confirmation"].includes(s.status)),command);
      if(options.index!==undefined){
        assert.equal(receipt.failedIndex,options.index,command);
        assert.ok(receipt.steps.slice(options.index+1).every(s=>["skipped","uncommitted"].includes(s.status)),command);
      }
      if(options.code) assert.equal(receipt.code,options.code,command);
      if(options.untouched) unchanged(r);
      if(check) await check(r);
      row={scene,lane,command,family,requestId:receipt.requestId,status:receipt.status,before:stamp(before),after:stamp(after)};
    }
    const observed=await digests(workspace);
    if(options.create) {
      const expected=basename(options.create);
      assert.ok(!files[expected] && observed[expected],command);
      row.created={file:expected,sha256:observed[expected]};
      const { [expected]: added,...rest }=observed;
      assert.deepEqual(rest,files);
    }else assert.deepEqual(observed,files,command);
    assert.equal(await ev("document.querySelectorAll('dialog[open]').length"),0,command);
    rows.push(row);
    await appendFile(join(output,"workflows.ndjson"),JSON.stringify(row)+"\n");
    return row;
  };
  const ready=async()=>{
    await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'",100000);
    const current=await state();
    const terrain=current.project.scene.objects.find(o=>o.kind.type==="terrain");
    const source=current.project.assets.find(a=>a.id===terrain?.kind.asset);
    assert.equal(basename(source.path).toLowerCase(),scene==="bryce"?"bryce_canyon_1024.tif":"switzerland_dem.tif");
    return current;
  };
  const requested=api.cases;
  const routes=requested.length?requested:["keyboard","form","client"];
  data.observations=[];
  for(scene of ["bryce","swiss"])for(lane of routes) {
    assert.ok(["keyboard","form","client"].includes(lane));
    const prior=await state();
    await submit("new "+scene,{decision:prior?.dirty?"discard":undefined});
    const initial=await ready();
    const compact=await harness.getState();
    assert.ok(Buffer.byteLength(JSON.stringify(compact))<=2048);
    assert.equal(compact.sessionId,initial.sessionId);
    const camera=initial.project.scene.objects.find(o=>o.kind.type==="camera");
    const dem=initial.project.scene.objects.find(o=>o.kind.type==="terrain");
    const light=initial.project.scene.objects.find(o=>o.kind.type==="light");
    assert.ok(camera&&dem&&light);
    const baseline=rows.length;
    let activeOwner;
    const scoped=createCommandHarness(runtime,["exposure","mode","tab"]);
    const authorizeBefore=await state();
    for(const text of ["exposure 2; save","mode solid; tab 7; undo","exposure 2; render"]) {
      await assert.rejects(scoped.exec({version:1,text}),{code:"permission_denied"});
    }
    assert.deepEqual(await state(),authorizeBefore);
    for(let i=0;i<30;i++){
      const exposure=(55+i*7)/100, width=320+2*i, height=222+2*i;
      const scale=(60+11*i)/100, profile=["eco","high","auto"][i%3];
      const type=i%3, mode=i%2?"material":"solid", bool=i%2?"on":"off";
      const theme=["fog","clouds","shadows"][i%3];
      const command="exposure "+exposure+"; size "+width+" "+height+"; "+theme+" "+bool+"; zscale "+scale+"; mode "+mode;
      await trace(command,"edit-group",{atomic:type===0},({receipt:r,after:a,before:b})=>{
        assert.equal(r.completedGroups,1);assert.equal(r.steps.length,5);
        assert.equal(a.revision,b.revision+1);
        assert.equal(a.sessionId,b.sessionId);
        assert.equal(a.project.render.width,width);assert.equal(a.project.render.height,height);
        approx(a.project.render.exposure,exposure);
        assert.equal(theme==="shadows"?a.project.render[theme]:a.project.render[theme].enabled,!!(i%2));
        assert.equal(a.project.viewport.mode,mode);
        approx(a.project.scene.objects.find(o=>o.id===dem.id).kind.zScale,scale);
      });
      const idx=(i*3)%tabs.length;
      const orbit="cam orbit "+(i*13-70)+" "+(12+i)+" "+(3+i/5);
      const steps=["tab "+tabs[idx],orbit,"exposure "+(i+101)/100,"cam zoom "+(i*0.004+1.01).toFixed(3),"exposure "+(i+202)/100];
      if(i<3)steps.unshift("perf "+profile);
      await trace(steps.join("; "),"barriers",{},async({receipt:r,after:a,before:b})=>{
        assert.equal(r.completedGroups,steps.length);
        assert.equal(a.revision,b.revision+2);
        approx(a.project.render.exposure,(i+202)/100);
        assert.deepEqual(a.project.scene.objects.find(o=>o.id===camera.id),camera);
        await wait(async()=> (await selectedTab())==="tab-"+tabs[idx],3500);
        const latest="performance.getEntriesByName('forge3d:display:present').at(-1)?.detail";
        await wait(latest+"?.session==="+JSON.stringify(a.sessionId)+" && "+latest+"?.sequence==="+a.projectSequence,35000);
        const last=await ev(latest);
        assert.ok(last?.grids?.length===1 && last.session===a.sessionId);
        assert.equal(last.sequence,a.projectSequence);
        if(i>=3)assert.equal(last.generation,activeOwner,"A relief edit restarted the renderer");
        activeOwner=last.generation;
      });
    }
    for(const [i,bad] of invalid.entries()){
      const parts=["tab render","exposure 0.37","new empty","exposure 1.87"];
      const index=i%parts.length;
      parts.splice(index,0,bad);
      await trace(parts.join("; "),"preflight",{status:"failed",code:"invalid",index,untouched:true});
    }
    for(const [i,cmd] of ["select object missing","select layer nowhere","delete stale-id","duplicate absent",
      "layer remove missing","layer visibility absent on","cancel 00000000-0000-4000-8000-000000000001",
      "map-look missing","solar 12 45 2025-01-02T03:04:00Z missing"].entries()) {
      const prefix=["tab 1","tab 2","tab 3","tab 4"].slice(0,i%5);
      await trace([...prefix,cmd,"exposure 5"].join("; "),"unavailable",{status:"failed",index:prefix.length,untouched:true});
    }
    for(const [i,op] of ["select object "+camera.id,"select object "+light.id,"select object "+dem.id].entries()){
      await trace(op,"identity",{},({after:a})=>assert.deepEqual(a.project.selection,[[camera.id,light.id,dem.id][i]]));
    }
    for(const [i,op] of ["exposure 3.2; undo; redo","exposure 1.17; tab 7; undo; redo","exposure 2.67; cam fit; undo; redo"].entries()){
      await trace(op,"history",{},({after:a})=>approx(a.project.render.exposure,[3.2,1.17,2.67][i]));
    }
    const path=join(workspace,lane+" "+scene+"; é.studio3d");
    const target=quoted(path);
    const retry=join(workspace,lane+" "+scene+" retry.studio3d");
    const missing=quoted(join(workspace,"missing.studio3d"));
    if(lane==="client"){
      await trace("exposure 3; save","missing-path",{index:1});
      for(const op of ["open "+target,"save "+target,"render","render "+quoted(join(workspace,"denied.png")),
        "import dem "+quoted(join(workspace,"denied.tif")),"dataset dem swiss_dem","relink stale D:/blocked.tif","layer add vector D:/absent.gpkg"])
        await trace("exposure 3; "+op,"permission",{index:1});
      for(const op of ["new empty","new "+scene,"close"])await trace(op,"dirty-denied",{index:0});
    }else{
      await trace("save","missing-path",{status:"failed",index:0,code:"path_required",untouched:true});
      await trace("save "+target,"save",{create:path},async({after:a})=>{
        assert.equal(a.path,path);assert.equal(a.dirty,false);
        assert.equal(JSON.parse(await readFile(path)).id,a.project.id);
      });
      for(let index=0;index<4;index++){
        const steps=["tab 1","tab 3","tab 2"].slice(0,index);
        await trace([...steps,"save "+target,"exposure 7"].join("; "),"collision",{status:"failed",index,untouched:true});
      }
      await trace("save "+quoted(retry),"retry",{create:retry},({after:a})=>assert.equal(a.path,retry));
      await trace("exposure 1.81","edit-before-decision",{},({after:a})=>assert.ok(a.dirty));
      for(const op of ["new empty","new "+scene,"open "+target,"close"]){
        await trace(op+"; exposure 6","cancel",{status:"cancelled",decision:"cancel",index:0,untouched:true},
          ({confirmations})=>assert.equal(confirmations.length,1));
      }
      await trace("open "+missing+"; exposure 7","missing-file",{status:"failed",decision:"discard",index:0,untouched:true});
      await trace("open "+target+"; select object missing; exposure 7","post-open",{status:"failed",decision:"discard",index:1},
        ({after:a,before:b})=>{assert.equal(a.path,path);assert.notEqual(a.sessionId,b.sessionId);approx(a.project.render.exposure,2.67)});
      await ready();
      await trace("exposure 1.7; new "+scene+"; exposure 2.3","rebind",{decision:"discard"},({before:b,after:a,receipt:r})=>{
        assert.notEqual(a.sessionId,b.sessionId);approx(a.project.render.exposure,2.3);assert.equal(r.completedGroups,3);
      });
      await ready();
      let edited;
      await trace("new empty; exposure 1.125","stale-decision",{status:"failed",decision:"discard",index:0,code:"stale",
        hook:async()=>{
          const s=await state();
          const reply=await native("apply_command",{sessionId:s.sessionId,expectedSequence:s.projectSequence,
            command:{type:"setRenderSettings",render:{...s.project.render,exposure:2.68}}});
          assert.ok(reply.applied);edited=reply.state;
        }},({after:a})=>{assert.deepEqual(stamp(a),stamp(edited));approx(a.project.render.exposure,2.68)});
      const continued=await trace("exposure 2.67","concurrent-retry",{},({before:b,after:a})=>{
        assert.equal(a.revision,b.revision+1);approx(a.project.render.exposure,2.67);
      });
      assert.equal(continued.after.id,edited.sessionId);
      const oldDocument=await ev("performance.timeOrigin");
      await c.send("Page.reload",{scriptToEvaluateOnLoad:mark});
      await wait(()=>ev("performance.timeOrigin!=="+oldDocument+" && !!document.querySelector('.app') && !!"+query("open-command-forge"))
        .catch(()=>false));
      assert.equal(await ev("performance.getEntriesByName('forge3d:trace:display').length"),1);
      await ready();
      await wait("performance.getEntriesByName('forge3d:display:present').at(-1)?.detail?.session==="+edited.sessionId,35000);
      await trace("new "+scene+"; exposure 1.28","decision-retry",{decision:"discard"},({after:a,before:b})=>{
        assert.notEqual(a.sessionId,b.sessionId);approx(a.project.render.exposure,1.28);
      });
      await ready();
    }
    const batch=rows.slice(baseline);
    assert.ok(batch.length>=100 && unique(batch)>=100);
    const families=Object.fromEntries([...new Set(batch.map(b=>b.family))].map(f=>[f,batch.filter(b=>b.family===f).length]));
    const result={scene,lane,total:batch.length,distinct:unique(batch),families,files:await digests(workspace)};
    console.log("Qualified batch",result);data.observations.push(result);
    await writeFile(join(output,"coverage.json"),JSON.stringify(data.observations,null,2));
  }
});
