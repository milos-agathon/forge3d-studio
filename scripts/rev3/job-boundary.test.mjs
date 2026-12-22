// Test the production queue callbacks with a controlled back end. Native
// file publication, reservation and cancellation have separate Rust tests.
import assert from "node:assert/strict";
import {test} from "node:test";
import {readFile} from "node:fs/promises";
import ts from "typescript";
import * as queue from "../../src/state/renderQueue.ts";
import {CommandFailure,rejectReceipt,startReceipt} from "../../src/state/agentCommands.ts";
import * as commands from "../../src/state/agentCommands.ts";
import {SessionSnapshots} from "../../src/state/sessionSnapshots.ts";

test("live success messages identify the completed action and distinguish queue admission from export",()=>{
  const {completedMessage,registry}=commands;
  for(const entry of registry){
    const text=completedMessage([entry],entry.id==="render");
    assert.ok(text && !/1 step completed/i.test(text),entry.id);
  }
  for(const [id,message] of Object.entries({exposure:"Exposure updated",save:"Project saved",
    new:"Project created",close:"Project closed",open:"Project opened",render:"Render queued"})){
    assert.equal(completedMessage([{id}],id==="render"),message);
  }
  const queued={status:"queued",message:"Render queued",steps:[{id:"render",status:"queued",jobId:"x"}]};
  assert.equal(queue.reconcileCommandReceiptWithJobs(queued,[{id:"x",status:"done"}]).message,"Render complete");
  assert.equal(completedMessage([{id:"exposure"},{id:"render"}],true),"2 steps completed · Render queued");
});

const source=await readFile(new URL("../../src/state/session.tsx",import.meta.url),"utf8");
const span=(start,end)=>{
  const at=source.indexOf(start),to=source.indexOf(end,at);
  assert.ok(at>0 && to>at,start);
  return source.slice(at,to);
};
const hooks=ts.transpileModule(
  span("const releaseReservation =","/**\n   * Queue the whole timeline")+
  span("const cancelRenderJob =","const cancelExport =")+
  "const actions={"+span("async commandStill(requestKey, path)","async renderStill()")+"};",
  {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test("reloading a closed project preserves its session guard before offering recovery",async()=>{
  const body=span("const [shellInfo, [generation, snapshot], entries]", "} catch (cause)");
  const load=new Function("bridge","snapshots","setRecovery","setInfo","cancelled","restoredSession",
    "return (async()=>{"+body+"})();");
  const published=[];
  const snapshots=new SessionSnapshots(reply=>published.push(reply));
  const guards=[],restoredSession={current:11};
  const bridge={info:async()=>({}),listRecovery:async()=>["snapshot"],initialSession:async()=>[12,null]};
  await load(bridge,snapshots,()=>guards.push(snapshots.generation),()=>{},false,restoredSession);
  assert.equal(restoredSession.current,undefined);
  assert.deepEqual(guards,[12]);
  assert.deepEqual(published,[null]);
  assert.equal(snapshots.replace({sessionId:11}),false);
  assert.ok(snapshots.replace({sessionId:13,project:{}}));
  await load(bridge,snapshots,()=>guards.push(snapshots.generation),()=>{},false,restoredSession);
  assert.deepEqual(guards,[12,13]);
  bridge.initialSession=async()=>[14,{sessionId:14,project:{}}];
  await load(bridge,new SessionSnapshots(()=>{}),()=>{},()=>{},false,restoredSession);
  assert.equal(restoredSession.current,14);
});

test("manual hibernate reports a busy barrier and cannot retire a reserved or active worker",async()=>{
  const body=span("const hibernate =","const pumpRender =");
  for(const flag of ["reserved","renderInFlight","pendingRender","queueBusy","native","epoch","idle"]){
    let attempts=0,stopped=0;
    const active=f=>({current:flag===f});
    const deps={
      policy:{current:Promise.resolve(flag==="epoch"?null:14)},
      reserved:flag==="reserved",renderInFlight:active("renderInFlight"),pendingRender:active("pendingRender"),
      queueBusy:active("queueBusy"),CommandFailure,flash:()=>++stopped,
      bridge:{renderHibernate:async(epoch,manual)=>{
        ++attempts;assert.equal(epoch,14);assert.ok(manual);
        return flag==="idle";
      }},
    };
    const hibernate=new Function(...Object.keys(deps),body+"\nreturn hibernate;")(...Object.values(deps));
    if(flag==="idle")await hibernate();
    else await assert.rejects(hibernate(),error=>{
      const start=startReceipt("hibernate; exposure 6","test",{sessionId:1,projectSequence:1,revision:1});
      const failure=rejectReceipt(start,error,0);
      assert.equal(failure.code,"busy");
      assert.equal(failure.failedIndex,0);
      assert.deepEqual(failure.steps.map(s=>s.status),["failed","skipped"]);
      return true;
    });
    assert.equal(stopped,flag==="idle"?1:0);
    assert.equal(attempts,["native","idle"].includes(flag)?1:0);
  }
});
function fixture(){
  const state={sessionId:12,revision:35,projectSequence:44,project:{render:{width:320,height:240}}};
  const jobsRef={current:[]},jobSpecs={current:new Map()},queueBusy={current:false};
  const sessionIdRef={current:12},cancelledJobs={current:new Set()};
  const engine={identity:{fingerprint:"native-a"}};
  const calls=[],writes=[],updates=[],errors=[],reserved=new Set();
  const viewStore={pose:17,resolve(){return Promise.resolve({pose:this.pose})}};
  const bridge={kind:"tauri",
    async checkRenderAdmission(...args){
      calls.push(args);
      if(reserved.size>=256)throw Error("native queue full");
      assert.ok(args[7]);
      reserved.add(args[5]);
      return {admitted:true,engineFingerprint:args[4]};
    },
    async renderJobControl(_session,id,op){
      if(op==="release")return reserved.delete(id);
      assert.equal(op,"cancel");
      return reserved.has(id);
    },
    renderStill:(...args)=>new Promise((resolve,reject)=>writes.push({args,resolve,reject})),
  };
  const bindings={...queue,state,engine,viewStore,bridge,jobsRef,jobSpecs,sessionIdRef,cancelledJobs,queueBusy,
    CommandFailure,admissions:{current:new queue.StillAdmissions()},snapshots:{projectAfterHistory:async()=>state},
    useCallback:fn=>fn,fail:error=>errors.push(error),flash:()=>{},
    commitJobs:jobs=>{jobsRef.current=jobs},
    updateJob:(id,patch)=>{
      jobsRef.current=queue.patchJob(jobsRef.current,id,patch);
      updates.push({id,...patch});
    }};
  const exec=new Function(...Object.keys(bindings),hooks+"\nreturn {...actions,cancelRenderJob};");
  return {...bindings,...exec(...Object.values(bindings)),calls,writes,updates,errors,reserved};
}

test("duplicate transports share native admission, even with 256 outstanding reservations",async()=>{
  const f=fixture();
  const run=(i=0,path="a.png")=>f.commandStill("request:"+i,path);
  const ids=await Promise.all(Array.from({length:64},()=>run()));
  assert.equal(new Set(ids).size,1);
  assert.equal(f.calls.length,1,"only one native reservation");
  assert.equal(f.reserved.size,1);
  await assert.rejects(run(0,"b.png"),/different arguments/);
  f.engine.identity.fingerprint="native-b";
  await assert.rejects(run(),/different arguments/);
  f.engine.identity.fingerprint="native-a";
  f.state.projectSequence++;
  await assert.rejects(run(),/different arguments/);
  f.state.projectSequence--;
  for(let i=1;i<256;i++)await run(i);
  assert.equal(f.reserved.size,256);
  assert.equal(await run(),ids[0]);
  assert.equal(f.calls.length,256);
  await assert.rejects(run(256),/full/);
  assert.equal(f.reserved.size,256);
  f.writes[0].resolve({path:"a.png",outputFiles:["a.png","a.json"]});
  await tick();
  const added=await run(256);
  assert.ok(!ids.includes(added));
  assert.equal(f.reserved.size,256);
  assert.equal(f.writes.length,2);
  assert.equal(f.errors.length,0);
});

test("in-flight request mismatch cannot join, failed admission frees its key for retry",async()=>{
  const f=fixture(), hold=Promise.withResolvers();
  const check=f.bridge.checkRenderAdmission;
  f.bridge.checkRenderAdmission=()=>hold.promise;
  const first=f.commandStill("retry:0","a.png");
  const invalid=f.commandStill("retry:0","b.png");
  const retry=f.commandStill("retry:0","a.png");
  const outcomes=Promise.allSettled([first,invalid,retry]);
  await tick();
  hold.reject(Error("request failed before admission"));
  const [a,b,c]=await outcomes;
  assert.match(a.reason.message,/before admission/);
  assert.match(c.reason.message,/before admission/);
  assert.match(b.reason.message,/different arguments/);
  f.bridge.checkRenderAdmission=check;
  assert.ok(await f.commandStill("retry:0","a.png"));
  assert.equal(f.reserved.size,1);
});

test("dispatches use the frozen pose and sequence, release all jobs on completion, failure and cancellation",async()=>{
  const f=fixture();
  const ids=[];
  for(let i=0;i<5;i++)ids.push(await f.commandStill("req:"+i,i+".png"));
  f.viewStore.pose=48;
  f.state.projectSequence++;
  f.state.project.render.width=640;
  assert.equal(f.writes.length,1);
  assert.ok(await f.cancelRenderJob(ids[3]));
  f.writes[0].resolve({path:"0.png",outputFiles:["0.png","0.json"]});
  await tick();
  assert.deepEqual(f.writes[1].args,["1.png",{pose:17},12,true,44,"native-a",ids[1],"req:1"]);
  f.writes[1].reject(Error("stale revision"));
  await tick();
  assert.ok(await f.cancelRenderJob(ids[2]));
  f.writes[2].reject({code:"cancelled",status:"partial",outputFiles:["2.json"],message:"Stopped"});
  f.sessionIdRef.current++;
  await tick();
  assert.deepEqual(f.jobsRef.current.map(j=>j.status),["done","failed","cancelled","cancelled","cancelled"]);
  assert.deepEqual(f.jobsRef.current[2].outputFiles,["2.json"]);
  assert.equal(f.writes.length,3);
  assert.equal(f.reserved.size,0);
  assert.equal(f.jobSpecs.current.size,0);
  assert.equal(f.queueBusy.current,false);
});

for(const dirty of [true,false]){
  test("transition keeps drawing until "+(dirty?"the discard prompt":"busy"),async()=>{
    const body=ts.transpileModule(span("const transition =","const transitionError ="),{
      compilerOptions:{target:ts.ScriptTarget.ES2022},
    }).outputText;
    const snapshots=new SessionSnapshots(()=>{});
    snapshots.initialize({sessionId:12,projectSequence:1,dirty,project:{name:"old"}});
    const edit=Promise.withResolvers(),opening=Promise.withResolvers();
    snapshots.orderHistory(12,()=>edit.promise);
    let prompt,busy=false;
    const held=()=>snapshots.deferFrame(12,()=>{});
    const deps={
      snapshots,useCallback:fn=>fn,setPrompt:p=>{prompt=p;},
      setBusy:b=>{busy=b;},bridge:{openProject:()=>opening.promise},
      replaceProject:reply=>snapshots.replace(reply),refreshRecovery:async()=>{},terrainResolution:96,
    };
    const transition=new Function(...Object.keys(deps),body+"\nreturn transition;")(...Object.values(deps));
    const pending=transition("open","next.studio3d");
    await assert.rejects(transition("close"),/already pending/);
    assert.equal(held(),false);
    assert.ok(!busy&&!prompt);
    edit.resolve();
    await tick();
    if(dirty){
      assert.ok(prompt&&!busy&&held());
      prompt.respond("discard");
      await tick();
    }
    assert.ok(busy&&held());
    opening.resolve({sessionId:13,project:{}});
    await pending;
    assert.ok(!busy&&held());
    assert.equal(snapshots.deferFrame(13,()=>{}),false);
  });
}
