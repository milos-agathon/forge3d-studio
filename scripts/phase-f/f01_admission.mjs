// Exercise production hooks with controlled native completion, failure and cancellation.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import * as queue from "../../src/state/renderQueue.ts";
import { sha256File } from "../package-windows-inputs.mjs";

const output = process.argv[2];
const path = "src/state/session.tsx";
const source = await readFile(path, "utf8");
const command = "src/components/CommandForge.tsx";
assert.ok((await readFile(command,"utf8")).includes('actions.commandStill(result.requestId + ":" + i, step.value)'));
const hashes = {};
for (const name of [path, command, "src/state/renderQueue.ts"]) hashes[name] = await sha256File(name);
const code = (start,end) => {
  const pos = source.indexOf(start), last = source.indexOf(end,pos);
  assert.ok(pos > 0 && last > pos);
  return source.slice(pos,last);
};
const hooks = ts.transpileModule(
  code("const pumpJobs =","/** Shared pre-enqueue") +
  code("const verifyAdmissionBeforeEnqueue =","/** Queue one still") +
  code("const enqueueStill =", "/**") +
  "const actions = { " + code("async commandStill(requestKey, path)","\n      },") + "\n}};",
  { compilerOptions:{ target:ts.ScriptTarget.ES2022 } }).outputText;
const transitions = [], dispatches = [];
const state = {sessionId:12,projectSequence:44,revision:35,project:{render:{width:320,height:240}}};
const jobsRef = {current:[]}, cancelledJobs = {current:new Set()}, jobSpecs = {current:new Map()};
const sessionIdRef = {current:12};
const admissions = {current:new queue.StillAdmissions()};
let pose = 17;
const bindings = {
  ...queue, state, jobsRef, jobSpecs, cancelledJobs, sessionIdRef, admissions,
  queueBusy:{current:false}, useCallback:fn=>fn, fail:()=>{}, flash:()=>{},
  viewStore:{resolve:async()=>({pose})}, engine:{identity:{fingerprint:"tested"}},
  commitJobs:jobs => {jobsRef.current=jobs;},
  updateJob:(id, patch) => {
    jobsRef.current=queue.patchJob(jobsRef.current,id,patch);
    if (patch.status) transitions.push({id,...patch});
  },
  bridge:{
    kind:"tauri",
    checkRenderAdmission:async()=>({admitted:true,engineFingerprint:"tested"}),
    renderStill:(...args)=>new Promise((resolve,reject)=>dispatches.push({args,resolve,reject})),
  },
};
const {commandStill} = new Function(...Object.keys(bindings),hooks+"\nreturn actions;")(...Object.values(bindings));
const tick = () => new Promise(resolve=>setImmediate(resolve));
const ids = await Promise.all(Array.from({length:64},()=>commandStill("req:0","a.png")));
assert.equal(new Set(ids).size,1);
assert.equal(jobsRef.current.length,1);
await assert.rejects(commandStill("req:0","b.png"),/different arguments/);
state.projectSequence++;
await assert.rejects(commandStill("req:0","a.png"),/different arguments/);
state.projectSequence--;
const failed = await commandStill("req:1","b.png");
const cancelled = await commandStill("req:2","c.png");
const retired = await commandStill("another:0","d.png");
assert.equal(new Set([ids[0],failed,cancelled,retired]).size,4);
assert.deepEqual(jobsRef.current.map(j=>j.status),["running","queued","queued","queued"]);
assert.ok(jobsRef.current.every(j=>j.revision===35 && j.sequence===44));
pose=48;
state.projectSequence++;
state.project.render.width=640;
assert.equal(dispatches.length,1);
dispatches[0].resolve({path:"a.png",outputFiles:["a.png","a.json"]});
await tick();
assert.deepEqual(dispatches[1].args,["b.png",{pose:17},12,true,44,"tested",failed,"req:1"]);
dispatches[1].reject(Error("stale revision"));
await tick();
cancelledJobs.current.add(cancelled);
dispatches[2].reject(Error("cancelled"));
sessionIdRef.current++;
await tick();
assert.deepEqual(jobsRef.current.map(j=>j.status),["done","failed","cancelled","cancelled"]);
assert.deepEqual(jobsRef.current[0].outputFiles,["a.png","a.json"]);
assert.ok(jobsRef.current.slice(1).every(j=>!j.outputFiles?.length));
assert.equal(dispatches.length,3);
assert.equal(jobSpecs.current.size,0);

let next = 0;
const live = new Set();
const registry = new queue.StillAdmissions();
const admit = (key,session=1,table=registry,enqueue=()=>{live.add(++next);return next;}) =>
  table.admit(session,key,"same",enqueue,id=>live.has(id));
const full = Array.from({length:256},(_,i)=>admit(String(i)));
assert.throws(()=>admit("overflow"),/full/);
assert.equal(next,256);
live.delete(full[109]);
assert.throws(()=>admit("overflow",1,registry,()=>{throw Error("failed enqueue");}),/failed enqueue/);
assert.equal(admit("109"),full[109]);
assert.equal(admit("overflow"),257);
for (let i=0;i<256;i++) if (i!==109) assert.equal(admit(String(i)),full[i]);
assert.throws(()=>admit("109"),/full/);
live.delete(257);
assert.equal(admit("0",2),258);
assert.equal(admit("0",1,new queue.StillAdmissions()),259);
await mkdir(output,{recursive:true});
await writeFile(join(output,"admission.json"),JSON.stringify({hashes,reviewer:"Codex", concurrent:ids.length,
  admitted:new Set(ids).size, protectedAtCapacity:256, remainingLiveVerified:255, transitions,
  dispatches:dispatches.map(item=>item.args), newSessionAndRestart:true, passed:true},null,2));
