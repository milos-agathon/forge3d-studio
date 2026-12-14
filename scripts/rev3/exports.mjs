// Adapted from the earlier Studio Phase F qualification procedure f01_exports.mjs.
// Real, exclusive still publications and scoped cancellation in a packaged Studio session.
import assert from "node:assert/strict";
import {join,basename,dirname,resolve} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {decodePng} from "../../node_modules/@forge3d/web/dist/png-decode.js";
import {runDesktop,stamp,digests} from "./suite.mjs";
import {sha256File} from "../package-windows-inputs.mjs";
import {q} from "./assets.mjs";
import {visible} from "./camera.mjs";

const now=()=>Date.now();
const jobs=api=>api.ev("[...document.querySelectorAll('.render-job')].map(el=>({"+
  "status:el.className.split('render-job--')[1],output:el.querySelector('.render-job__label')?.title,"+
  "id:el.querySelector('[data-agent-id$=\".cancel\"]')?.dataset.agentId.split('.')[1],text:el.innerText}))");
const pathOf=(workspace,label)=>join(workspace,label+".png");
async function still(path,expected,engine,jobId) {
  const json=path.replace(/\.png$/i,".json");
  const sidecar=JSON.parse(await readFile(json,"utf8"));
  assert.equal(sidecar.sessionId,expected.sessionId);
  assert.equal(sidecar.revision,expected.revision);
  assert.equal(sidecar.sequence,expected.projectSequence);
  assert.equal(sidecar.jobId,jobId);
  assert.equal(sidecar.engineIdentity.wheelSha256,engine.identity.wheelSha256);
  const bytes=await readFile(path);
  const image=decodePng(bytes);
  assert.deepEqual([image.width,image.height],[expected.project.render.width,expected.project.render.height]);
  const colours=new Set();
  for(let i=0;i<image.data.length;i+=4)colours.add(image.data[i]+image.data[i+1]*256+image.data[i+2]*65536);
  assert.ok(colours.size>1);
  return {jobId,path,sha256:await sha256File(path),json,sidecarSha256:await sha256File(json),bytes:bytes.length,colours:colours.size};
}
async function qualify(api) {
  const {workspace,submit,data,wait,native,readReceipt,closePalette,state}=api;
  await api.ev('performance.mark("forge3d:trace:display");true');
  const engine=await native("forge3d_probe",{force:false});
  assert.equal(engine.readiness,"verified");
  assert.equal(engine.identity.wheelSha256,data.wheelSha256);
  data.adapter=engine.identity.adapter;
  const completed=async (result,outcome)=>{
    await wait(async()=>{
      const reply=await readReceipt();
      return reply?.requestId===result.receipt.requestId&&!["queued","running"].includes(reply.status)&&reply.steps.every(step=>!["queued","running"].includes(step.status));
    },170000);
    const final=await readReceipt();
    console.log("Render finished",final.status,final.message);
    data.observations.push({type:"completion",final,jobs:await jobs(api)});
    assert.equal(final.status,outcome,JSON.stringify(final));
    await closePalette();return final;
  };
  const submitRender=(command,keep=true)=>submit(command,{status:["queued","running","completed","failed"],keep,timeout:150000});
  const scenes=api.cases;
  for(const name of scenes.length?scenes:["bryce","swiss"]){
    console.log("Scene",name);
    await submit("new "+name,{decision:(await state())?.dirty?"discard":undefined});
    await visible(api);
    const path=join(workspace,name+".studio3d");
    await submit("size 512 448; save "+q(path));
    const prior=await state();
    const source=await sha256File(path);
    const normal=await completed(await submitRender("render"),"completed");
    const defaultFiles=normal.steps[0].publishedFiles;
    assert.equal(defaultFiles.length,2);
    const image=defaultFiles.find(f=>f.endsWith(".png"));
    assert.equal(dirname(resolve(image)),join(workspace,"renders"));
    data.observations.push(await still(image,prior,engine,normal.steps[0].jobId));
    for(const extension of ["png","json"]){
      const target=pathOf(workspace,name+"-collision-"+extension);
      const collision=target.replace(/\.png$/,"."+extension);
      await writeFile(collision,"protected "+extension);
      const before=await digests(workspace);
      const failure=await completed(await submitRender("render "+q(target)),"failed");
      assert.equal(failure.failedIndex,0);
      assert.equal(failure.steps[0].publishedFiles?.length??0,0);
      assert.deepEqual(await digests(workspace),before);
      assert.deepEqual(stamp(await state()),stamp(prior));
    }
    const invalid=await submit("cancel 10aa1bbb-e907-46c5-b840-706685800321; exposure 6",{status:"failed"});
    assert.equal(invalid.receipt.code,"unavailable");
    assert.deepEqual(stamp(invalid.after),stamp(prior));
    const dims=name==="bryce"?"1792 1344":"1536 1152";
    await submit("size "+dims);
    const current=await state();
    const files=[0,1,2].map(n=>pathOf(workspace,name+"-"+n));
    const before=await digests(workspace);
    const started=now();
    const run=await submitRender(files.map(path=>"render "+q(path)).join("; "),false);
    assert.ok(["queued","running"].includes(run.receipt.status),JSON.stringify(run.receipt));
    const ids=run.receipt.steps.map(step=>step.jobId);
    assert.equal(new Set(ids).size,3);
    const list=await jobs(api);
    const active=ids.map(id=>list.find(j=>j.id===id)?.status);
    assert.deepEqual(active,["running","queued","queued"],JSON.stringify(list));
    const busy=await submit("hibernate; exposure 6",{status:"failed"});
    assert.equal(busy.receipt.code,"busy");
    assert.match(busy.view,/Renderer in use/);
    assert.equal(busy.receipt.failedIndex,0);
    assert.deepEqual(busy.receipt.steps.map(s=>s.status),["failed","skipped"]);
    assert.deepEqual(stamp(busy.after),stamp(current));
    data.observations.push({type:"busy",name,ids,receipt:busy.receipt});
    const queued=await submit("cancel "+ids[1]);
    assert.equal(queued.receipt.steps[0].jobId,ids[1]);
    assert.equal(queued.receipt.steps[0].jobStatus,"cancelled");
    const mid=await jobs(api);
    assert.equal(mid.find(j=>j.id===ids[0])?.status,"running");
    assert.equal(mid.find(j=>j.id===ids[2])?.status,"queued");
    const stopped=await submit("cancel "+ids[0],{keep:true});
    await wait(async()=>(await readReceipt()).steps[0].jobStatus==="cancelled",100000);
    const stoppedReceipt=await readReceipt();
    assert.equal(stoppedReceipt.steps[0].jobId,ids[0]);
    assert.equal(stoppedReceipt.steps[0].publishedFiles.length,0);
    await closePalette();
    await wait(async()=> (await jobs(api)).some(j=>j.output===files[2]&&["failed","done"].includes(j.status)),170000);
    const observed=await jobs(api);
    assert.deepEqual(files.map(f=>observed.find(j=>j.output===f)?.status),["cancelled","cancelled","done"],JSON.stringify(observed));
    const unaffected=await still(files[2],current,engine,ids[2]);
    const after=await digests(workspace);
    const created=Object.keys(after).filter(k=>!(k in before)).sort();
    assert.deepEqual(created,[basename(unaffected.json),basename(unaffected.path)].sort());
    for(const [file,sha] of Object.entries(before))assert.equal(after[file],sha);
    assert.equal(await sha256File(path),source);
    assert.deepEqual(stamp(await state()),stamp(current));
    await delay(350);
    assert.deepEqual(await digests(workspace),after);
    data.observations.push({type:"cancellation",name,ids,elapsedMs:now()-started,active,mid,observed,
      queued:queued.receipt,running:stopped.receipt,stoppedReceipt,unaffected,created});
    await api.click("queue.clear");
    await wait("!document.querySelector('.render-job')");
    const idle=await submit("hibernate");
    assert.equal(idle.receipt.steps[0].status,"applied");
    assert.deepEqual(stamp(idle.after),stamp(current));
  }
  data.files=await digests(workspace);
}
if(import.meta.main)await runDesktop("1.4 1.5 1.8 1.14 still cancellation and publication",qualify);
