// Use the page clock throughout. Native commit times come from Instant in
// session.apply and are joined on session+sequence, never on wall clock.
import assert from "node:assert/strict";
import {join} from "node:path";
import {readFile} from "node:fs/promises";
import {runDesktop} from "./suite.mjs";
import {visible} from "./camera.mjs";
import {sha256File} from "../package-windows-inputs.mjs";

function watch() {
  performance.mark("forge3d:trace:commands");
  performance.mark("forge3d:trace:display");
  const mark=detail=>performance.mark("rev3:latency",{detail});
  const fetch=window.fetch;
  window.fetch=function(resource,init){
    const op=String(resource).split("?")[0].split("/").at(-1);
    if(!["apply_command","check_render_admission","render_still"].includes(op))return fetch.apply(this,arguments);
    mark({op,stage:"send",transport:"fetch"});
    return fetch.apply(this,arguments).then(reply=>{
      mark({op,stage:"reply",transport:"fetch"});return reply;
    });
  };
  // On Windows a blocked custom protocol falls back to WebView messaging.
  // Time that transport from message submission until the native result is
  // delivered. Do not retain request payloads or inject a response.
  const host=window.chrome?.webview;
  if(host?.postMessage){
    const post=host.postMessage;
    host.postMessage=function(message,...args) {
      let request=message;
      if(typeof message==="string"){
        try {request=JSON.parse(message);} catch {}
      }
      const op=request?.cmd;
      if(["apply_command","check_render_admission","render_still"].includes(op)){
        const key=request.callback;
        const callbacks=window.__TAURI_INTERNALS__.callbacks;
        const receive=callbacks.get(key);
        if(!receive)throw Error("Missing registered native response for "+op);
        callbacks.set(key,function(reply){
          mark({op,stage:"reply",transport:"webview",key});
          return receive(reply);
        });
        mark({op,stage:"send",transport:"webview",key});
      }
      return post.call(this,message,...args);
    };
  }
  addEventListener("submit",e=>{
    if(e.target.closest(".command-forge"))mark({stage:"submit"});
  },true);
  new MutationObserver(()=>{
    const raw=document.querySelector("#command-result")?.dataset.receipt;
    if(!raw)return;
    const r=JSON.parse(raw);
    mark({stage:"receipt",status:r.status,id:r.requestId,sequence:r.projectSequence,job:r.steps[0]?.jobId});
  }).observe(document.body,{attributes:true,attributeFilter:["data-receipt"],subtree:true});
}
const events="performance.getEntriesByName('rev3:latency').map(e=>({at:e.startTime,...e.detail}))";
const present="performance.getEntriesByName('forge3d:display:present').map(e=>({at:e.startTime,...e.detail}))";
const since="performance.getEntriesByName('rev3:latency').findLast(e=>e.detail.stage==='submit').startTime";
const stats=values=>{
  const a=values.toSorted((a,b)=>a-b);
  assert.ok(a.length&&a.every(Number.isFinite));
  const rank=q=>a[Math.ceil(a.length*q)-1];
  return {n:a.length,median:rank(.5),p95:rank(.95),worst:a.at(-1)};
};
process.env.RUST_LOG="warn,studio_commit=debug";
await runDesktop("6.7 warm form acknowledgement, model commit, presentation and export",async api=>{
  const {ev,ui,submit,state,workspace,wait,data,click}=api;
  await ev("("+watch.toString()+")()");
  const records=[],summaries=[];
  const smoke=api.cases.includes("smoke");
  const scenes=smoke?["bryce"]:["swiss","bryce"];
  const warmup=smoke?1:10,count=smoke?3:30;
  const warmCommandP95LimitMs=50;
  await ui.write("protocol",{warmup,count,warmCommandP95LimitMs,smoke,scenes,
    units:"ms",percentile:"nearest rank",measurement:"Form submit to terminal DOM receipt, including parser and IPC. First visible is the first successful viewport submission of that sequence. Native commit includes creation of the returned snapshot. IPC is inclusive of native commit and ends on fetch response headers or WebView callback delivery."});
  const timing=async()=>{
    const start=await ev(since);
    const list=await ev(events+".filter(e=>e.at>="+start+")");
    assert.equal(list.filter(e=>e.stage==="submit").length,1);
    const parses=await ev("performance.getEntriesByName('forge3d:command:parse').filter(e=>e.startTime>="+start+").map(e=>({at:e.startTime,duration:e.duration}))");
    assert.equal(parses.length,1,JSON.stringify(parses));
    return {start,list,parseMs:parses[0].duration};
  };
  for(const scene of scenes){
    await submit("new "+scene+"; size 512 448; mode solid",{decision:(await state())?.dirty?"discard":undefined});
    for(const backend of smoke?["webgpu"]:["webgpu","compatibility"]){
      await click("menu.view");await click("view.renderer."+(backend==="webgpu"?"forge3d-web":"compatibility"));
      for(const tier of smoke?["eco"]:["high","eco"]){
        await submit("perf "+tier);
        await wait(present+".at(-1)?.backend==="+JSON.stringify(backend)+"&&"+present+".at(-1)?.eco==="+(tier==="eco"));
        await visible(api);
        const samples=[];
        console.log(scene,backend,tier,warmup,count);
        for(let i=0;i<warmup+count;i++){
          const exposure=(80+i%10*5)/100;
          const {before,after,receipt}=await submit("exposure "+exposure,{keep:true});
          assert.ok(Math.abs(after.project.render.exposure-exposure)<1e-6);
          assert.equal(after.revision,before.revision+1);
          await wait(present+".some(f=>f.session==="+after.sessionId+"&&f.sequence==="+after.projectSequence+")",35000);
          const {start,list,parseMs}=await timing();
          const displayed=await ev(present+".find(f=>f.at>="+start+"&&f.session==="+after.sessionId+"&&f.sequence==="+after.projectSequence+")");
          assert.equal(displayed.backend,backend);
          assert.equal(displayed.eco,tier==="eco");
          const ack=list.find(e=>e.id===receipt.requestId&&e.status==="applied");
          assert.equal(ack.sequence,after.projectSequence);
          const send=list.filter(e=>e.op==="apply_command"&&e.stage==="send");
          const reply=list.filter(e=>e.op==="apply_command"&&e.stage==="reply");
          assert.equal(send.length,1);assert.equal(reply.length,1);
          assert.equal(send[0].transport,reply[0].transport);
          assert.equal(send[0].key,reply[0].key);
          const ipcMs=reply[0].at-send[0].at;
          assert.ok(send[0].at>=start&&ipcMs>=0&&ack.at>=reply[0].at);
          const log=await readFile(join(ui.session,"shell.err"),"utf8");
          const commit=log.match(new RegExp("session="+after.sessionId+" sequence="+after.projectSequence+" commit_ns=(\\d+)"));
          assert.ok(commit,"Missing native commit measurement");
          const commitMs=Number(commit[1])/1e6;
          const row={scene,backend,tier,warmup:i<warmup,exposure,request:receipt.requestId,session:after.sessionId,sequence:after.projectSequence,
            start,list,parseMs,commitMs,ipcMs,ackMs:ack.at-start,visibleMs:displayed.at-start,
            displayRevision:displayed.revision,owner:displayed.generation,modelRevision:displayed.modelRevision};
          assert.equal(displayed.modelRevision,after.revision);
          await ui.closePalette();
          await ui.record("sample",row);records.push(row);
          if(!row.warmup)samples.push(row);
        }
        const byStage=Object.fromEntries(["parseMs","ipcMs","commitMs","ackMs","visibleMs"].map(name=>[name,stats(samples.map(s=>s[name]))]));
        const met=byStage.ackMs.p95<=warmCommandP95LimitMs;
        summaries.push({scene,backend,tier,byStage,met,eligible:!smoke});
        await ui.write("samples",{records,summaries});
        const path=join(workspace,[scene,backend,tier].join("-")+".png");
        const r=await submit('render "' +path+'"',{keep:true,status:["queued","running","completed"],timeout:190000});
        const job=r.receipt.jobId;
        assert.ok(job);
        await wait(async()=>{
          const current=await ui.receipt();
          return current?.jobId===job&&["completed","failed","cancelled"].includes(current.status);
        },210000);
        const final=await ui.receipt();
        assert.equal(final.status,"completed",JSON.stringify(final));
        const {start,list,parseMs}=await timing();
        const admission=list.find(e=>e.job===job&&["queued","running"].includes(e.status));
        const end=list.find(e=>e.job===job&&e.status==="completed");
        assert.ok(admission&&end&&admission.at<end.at,JSON.stringify(list));
        const sidecar=JSON.parse(await readFile(path.replace(/\.png$/i,".json"),"utf8"));
        assert.equal(sidecar.jobId,job);assert.equal(sidecar.revision,r.before.revision);
        assert.equal(sidecar.engineIdentity.wheelSha256,data.wheelSha256);
        assert.equal(final.steps[0].publishedFiles.length,2);
        const files=Object.fromEntries(await Promise.all(final.steps[0].publishedFiles.map(async file=>[file,await sha256File(file)])));
        const sample={scene,backend,tier,job,files,start,list,parseMs,admissionMs:admission.at-start,exportMs:end.at-start,afterAdmissionMs:end.at-admission.at};
        await ui.record("export",sample);data.observations.push(sample);
        await ui.closePalette();
        await ev("performance.clearMarks('rev3:latency');performance.clearMeasures('forge3d:command:parse');true");
      }
    }
  }
  await ui.write("summary",{smoke,warmup,count,summaries,exports:data.observations});
  assert.equal(new Set(records.map(r=>r.request)).size,records.length);
  assert.equal(summaries.length,smoke?1:8);
  assert.ok(smoke||summaries.every(s=>s.met),"Withhold warm command claims above 50 ms");
});
