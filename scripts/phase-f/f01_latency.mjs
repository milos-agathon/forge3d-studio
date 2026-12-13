import assert from "node:assert/strict";
import { readFile,writeFile,appendFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { sha256File } from "../package-windows-inputs.mjs";
import { runDesktop } from "./desktop_probe.mjs";
import { q } from "./f01_assets.mjs";
import { metrics,settled,changeRenderer } from "./f01_viewport.mjs";

const diagnostic = process.argv.includes("--diagnostic");
const warmup = diagnostic ? 1 : 10, samples = diagnostic ? 3 : 30;
const rank = a => [...a].sort((a,b)=>a-b)[Math.ceil(.95*a.length)-1];
const byRequest = (api,requestId) => api.ev(`performance.getEntriesByType("mark")
  .filter(e=>e.name.startsWith("forge3d:command:") && e.detail.requestId===${JSON.stringify(requestId)})
  .map(e=>({stage:e.name.split(":").at(-1),at:e.startTime,...e.detail}))`);
function stage(events, name) {
  const found=events.filter(e=>e.stage===name);
  assert.equal(found.length,1,JSON.stringify({name,events}));
  return found[0];
}
function assertNonnegative(values){
  for(const [name,n] of Object.entries(values)) assert.ok(Number.isFinite(n) && n>=0, name+" "+n);
}
async function edit(api,i) {
  const {ev,submit,wait} = api;
  const exposure=(80+(i%10)*5)/100;
  const {before,after,receipt}=await submit("exposure "+exposure,{byKey:true});
  assert.equal(after.sessionId,before.sessionId);
  assert.equal(after.revision,before.revision+1);
  assert.ok(after.projectSequence>before.projectSequence);
  assert.ok(Math.abs(after.project.render.exposure-exposure)<1e-6);
  const {requestId}=receipt, events=await byRequest(api,requestId);
  const start=stage(events,"begin"), parsed=stage(events,"parsed"),ack=stage(events,"ack");
  assert.equal(ack.status,"applied");
  assert.equal(ack.sessionId,after.sessionId);assert.equal(ack.sequence,after.projectSequence);
  const marks=`performance.getEntriesByType("mark").filter(e=>
    ["forge3d:command:reply","forge3d:command:present"].includes(e.name)
    && e.startTime >= ${start.at} && e.detail.sessionId===${ack.sessionId} && e.detail.sequence===${ack.sequence})
    .map(e=>({stage:e.name.split(":").at(-1),at:e.startTime,...e.detail}))`;
  await wait(marks+'.some(e=>e.stage==="present")');
  const matched=await ev(marks);
  const reply=stage(matched,"reply"),frame=matched.find(e=>e.stage==="present");
  assert.ok(start.at<=parsed.at && parsed.at<=reply.at && reply.at<=ack.at && reply.at<=frame.at);
  assert.ok(reply.nativeMs>=reply.commitMs);
  // IPC includes browser and Rust serialization. The clocks differ in
  // resolution, so keep the signed residual as well as the clamped estimate.
  const residualMs=reply.roundTripMs-reply.nativeMs;
  assert.ok(residualMs>=-.25,"Round trip shorter than native work beyond clock granularity");
  const ms={parse:parsed.parseMs,roundTrip:reply.roundTripMs,ipc:Math.max(0,residualMs),
    native:reply.nativeMs,commit:reply.commitMs,acknowledgement:ack.at-start.at,
    visible:frame.at-start.at,replyToVisible:frame.at-reply.at};
  assertNonnegative(ms);
  return {i,warmup:i<warmup,requestId,exposure,events,reply,frame,residualMs,ms};
}
async function publication(api,id){
  const {submit,ev,wait,workspace} = api;
  await submit("size 320 240");
  const target=join(workspace,id+".png");
  const {receipt}=await submit("render "+q(target),{byKey:true,status:"queued",timeout:120000});
  const events=await byRequest(api,receipt.requestId);
  const begin=stage(events,"begin"),admission=stage(events,"admission"),queued=stage(events,"queued");
  assert.ok(queued.jobId && queued.jobId===receipt.jobId);
  assert.equal(stage(events,"ack").status,"queued");
  const job=`performance.getEntriesByName("forge3d:command:job")
    .filter(e=>e.detail.jobId===${JSON.stringify(queued.jobId)}).map(e=>({at:e.startTime,...e.detail}))`;
  await wait(job+'.some(e=>["done","failed","cancelled","error"].includes(e.status))',240000);
  const changes=await ev(job),done=changes.at(-1);
  assert.equal(done.status,"done",JSON.stringify(changes));
  assert.ok(done.published>0);
  const ms={admission:queued.at-admission.at,queued:queued.at-begin.at,completion:done.at-begin.at,afterQueue:done.at-queued.at};
  assertNonnegative(ms);
  const bytes=await readFile(target),image=await decodePng(new Uint8Array(bytes));
  assert.deepEqual([image.width,image.height],[320,240]);
  const colours=new Set();
  for(let i=0;i<image.data.length;i+=4) if(image.data[i+3]) colours.add((image.data[i]<<16)|(image.data[i+1]<<8)|image.data[i+2]);
  assert.ok(colours.size>32,"Blank or transparent export");
  return {requestId:receipt.requestId,jobId:queued.jobId,events,changes,ms,
    output:{id,sha256:await sha256File(target),bytes:bytes.length,colours:colours.size}};
}
await runDesktop("Command acknowledgement, presentation and publication",async api=>{
  const {data,state,submit,output}=api;
  data.diagnostic=diagnostic;
  data.protocol={samples,warmup,rank:"nearest rank",ackLimitMs:50,
    ipc:"Bridge round trip less native duration including commit. Clock resolution can produce a signed residual.",
    visible:"Submission of a visible surface with the acknowledged project sequence, before OS compositing.",
    export:"Job admission and actual PNG publication. Completion is not part of command acknowledgement."};
  await metrics(api,1440,900,1);
  const missed=[];
  for(const scene of ["swiss","bryce"]){
    await submit("new "+scene,{decision:(await state())?.dirty?"discard":undefined});
    for(const tier of ["eco","high"]){
      await submit("perf "+tier);
      for(const renderer of ["webgpu","compatibility"]){
        await changeRenderer(api,renderer);
        await settled(api,renderer,tier);
        const id=[scene,tier,renderer].join("-");
        console.log("Timing",id);
        const rows=[];
        for(let i=0;i<warmup+samples;i++){
          const row=await edit(api,i);
          await appendFile(join(output,id+".ndjson"),JSON.stringify(row)+"\n");
          if(!row.warmup) rows.push(row);
        }
        const p95=Object.fromEntries(Object.keys(rows[0].ms).map(key=>[key,rank(rows.map(row=>row.ms[key]))]));
        const met=p95.acknowledgement<=data.protocol.ackLimitMs;
        if(!met) missed.push(id);
        const publish=await publication(api,id);
        data.observations.push({id,met,p95,publish});
        await writeFile(join(output,id+"-export.json"),JSON.stringify(publish,null,2));
        console.log(id,p95,publish.ms);
      }
    }
  }
  assert.deepEqual(missed,[],"Warm acknowledgement p95 above the predeclared limit");
});
