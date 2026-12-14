import test from "node:test";
import assert from "node:assert/strict";
import * as commands from "../../src/state/agentCommands.ts";
import { canCancelJob, reconcileCommandReceiptWithJobs, renderJobFailure } from "../../src/state/renderQueue.ts";
import { completedMessage, newReceipt, identify, inProgress, recordFailure, verifyBarrierReply } from "../../src/state/commandReceipt.ts";
import { createCommandHarness } from "../rev3/command-harness.mjs";

const { registry, parsePipeline, resolveNamedTarget } = commands;
test("1.5 spoken results distinguish project transitions, edits, queued jobs and multiple steps", () => {
  for (const [command, expected] of [["open", "Project opened"], ["save", "Project saved"],
    ["close", "Project closed"], ["new", "Project created"], ["exposure", "Exposure updated"]]) {
    assert.equal(completedMessage([{id:command}],false),expected);
  }
  assert.equal(completedMessage([{id:"render"}],true),"Render queued");
  assert.equal(completedMessage([{id:"save"},{id:"render"}],true),"2 steps completed · Render queued");
  assert.equal(completedMessage([{id:"size"},{id:"undo"}],false),"2 steps completed");
});
test("1.9 picker and command imports use the same local-only per-format authorization", () => {
  for (const [kind, suffixes] of Object.entries({dem:["tif","tiff"], gltf:["glb","gltf"], hdri:["hdr"], material:["png","jpg","jpeg"]})) {
    for (const ext of suffixes) {
      const source = "C:\\München; Δ\\photo." + ext;
      assert.equal(commands.validateImportPath(source,kind),source);
      assert.equal(parsePipeline('import '+kind+' "' + source + '"')[0].value.path,source);
      for (const invalid of ["\\\\share\\file."+ext, "D:/dir/../x."+ext, "D:/x.txt", "D:/NUL."+ext]) {
        assert.throws(()=>commands.validateImportPath(invalid,kind));
        assert.throws(()=>parsePipeline('import '+kind+' "' + invalid + '"'));
      }
    }
  }
});
test("1.7 unattended command permission alone never grants local file access", async () => {
  let effects = 0;
  const harness = createCommandHarness({read: async () => ({session:{dirty:false}}),execute: () => {effects++;}},
    registry.map(r=>r.id));
  for (const step of ["open D:/x.studio3d", "save D:/x.studio3d", "save", "render", "render D:/x.png",
    "import dem D:/x.tif", "relink item D:/x.tif", "dataset dem swiss_dem", "layer add imagery D:/x.png"]) {
    await assert.rejects(harness.exec({version:1,text:"tab scene; "+step}),{index:1,code:"permission_denied"});
  }
  assert.equal(effects,0);
});
test("1.5 preflight, confirmation and failures before and after the lifecycle barrier", () => {
  const before = {sessionId:1, revision:2, projectSequence:4};
  const after = {sessionId:2, revision:0, projectSequence:1};
  for (const id of ["open","new","save","undo","redo","import","relink","dataset","layer","camera-capture","mode"]) {
    assert.throws(() => verifyBarrierReply(id,before,null),{code:"stale"});
    if (["new","open"].includes(id)) {
      assert.throws(() => verifyBarrierReply(id,before,before),{code:"stale"});
      verifyBarrierReply(id,before,after);
    } else {
      assert.throws(() => verifyBarrierReply(id,before,after),{code:"stale"});
      assert.throws(() => verifyBarrierReply(id,before,{...before,projectSequence:3}),{code:"stale"});
    }
  }
  verifyBarrierReply("close",before,null);
  assert.throws(() => verifyBarrierReply("close",before,before),{code:"stale"});
  for (let i=0;i<5;i++) {
    const r = newReceipt("mode solid; tab 1; new empty; tab 2; mode material");
    for (let j=0;j<i;j++) {
      r.steps[j].status="applied"; r.groups.push({first:j,end:j+1}); r.completedGroups++;
    }
    const live = i<=2 ? before : after;
    const pending = inProgress(identify(r,live),i,i===2);
    assert.equal(pending.steps[i].status,i===2?"awaiting_confirmation":"running");
    assert.equal(pending.sessionId,live.sessionId);
    assert.equal(pending.requestId,r.requestId);
    recordFailure(r,new Error("Native I/O failure"),i,i+1,false);
    const final = identify(r,live);
    assert.ok(final.stateVerified && final.version===1 && final.failedIndex===i);
    assert.equal(final.message,"Step "+(i+1)+" · Native I/O failure");
    assert.equal(final.completedGroups,final.groups.length);
    assert.equal(final.completedGroups,i);
    assert.deepEqual(final.steps.map(s=>s.status),Array.from({length:5},(_,k)=>k<i?"applied":k===i?"failed":"skipped"));
  }
  const group = newReceipt("new empty; mode solid; exposure 1; undo");
  recordFailure(group,new Error("Rejected"),1,3,false);
  assert.deepEqual(group.failedGroup,{first:1,end:3});
  assert.equal(group.failedIndex,null);
  assert.match(group.message,/^Steps 2–3/);
  const known = newReceipt("new empty; mode solid; exposure 1; undo");
  recordFailure(known,new commands.CommandFailure("invalid","bad child",1),1,3,false);
  assert.equal(known.failedIndex,2);
  assert.deepEqual(known.steps.slice(1).map(s=>s.status),["uncommitted","failed","skipped"]);
  const cancelled = newReceipt("open D:/x.studio3d; undo");
  recordFailure(cancelled,new DOMException("Cancelled","AbortError"),0,0,false);
  assert.equal(cancelled.status,"cancelled");
  assert.equal(identify(cancelled,undefined).stateVerified,false);
  assert.equal(identify(cancelled,null).stateVerified,true);
});

test("1.14 running still is cancellable and late native cancellation keeps the durable prefix", () => {
  const still = {kind:"still",status:"running",sessionId:1,id:"owned"};
  assert.equal(canCancelJob(still),true);
  assert.equal(canCancelJob({...still,status:"done"}),false);
  assert.equal(canCancelJob({...still,status:"cancelled"}),false);
  const failure = renderJobFailure(still,1,false,{code:"cancelled",message:"stopped",outputFiles:["render.json"]});
  assert.equal(failure.status,"cancelled");
  assert.deepEqual(failure.outputFiles,["render.json"]);
});
test("1.1 every grammar has complete metadata and produces the scoped help and completion", () => {
  const ids = registry.map(r => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length >= 33);
  for (const r of registry) {
    const allowed = new Set([r.id]);
    assert.equal(r.capability, r.id);
    assert.ok(r.syntax.startsWith(r.id) && r.result && r.effect, r.id);
    assert.ok(Array.isArray(r.aliases) && Array.isArray(r.ranges), r.id);
    assert.ok(Number.isInteger(r.minArgs) && r.minArgs >= 0 && r.maxArgs >= r.minArgs, r.id);
    for (const { name, min, max, unit } of r.ranges) {
      assert.ok(name && unit && Number.isFinite(min) && Number.isFinite(max) && min <= max, r.id);
    }
    const { parse, ...spec } = r;
    assert.deepEqual(createCommandHarness({}, allowed).help().commands, [spec]);
    assert.deepEqual(commands.commandMatches("new empty; " + r.id, allowed).map(x => x.id), [r.id]);
    assert.deepEqual(commands.commandMatches("", new Set()), []);
    assert.throws(() => parse(new Array(r.maxArgs + 1).fill("a")));
    assert.throws(() => parsePipeline(r.id, false, new Set()), { code: "permission_denied" });
  }
  for (const key of ["sun", "size", "exposure", "solar", "cam", "zscale", "tab"]) {
    assert.ok(registry.find(r => r.id === key).ranges.length, key);
  }
  assert.ok(registry.find(r => r.id === "preset").aliases.includes("outdoorSun"));
  assert.equal(commands.commandMatches("outdoorsun")[0].id, "preset");
});

test("1.1 quote, UTF-8 byte and step boundaries, root, UNC, traversal, reserved names and ambiguity", () => {
  const input = 'layer add plate "Lac ""été""; 水"';
  const exact = input.padEnd(input.length + 8192 - Buffer.byteLength(input), " ");
  assert.equal(parsePipeline(exact)[0].value.title, 'Lac "été"; 水');
  assert.throws(() => parsePipeline(exact + " "), { code: "invalid" });
  assert.equal(parsePipeline(Array(32).fill("undo").join(";")).length, 32);
  assert.throws(() => parsePipeline(Array(33).fill("redo").join(";")), { code: "invalid", index: 32 });
  assert.equal(parsePipeline('open "D:\\é; 茶.studio3d"')[0].value, "D:\\é; 茶.studio3d");
  for (const path of ["D:/", "D:relative", "D:/./test", "//share/folder/name", "\\\\?\\C:\\test",
    "D:/a/../b", "D:/subdir./test", "C:/lpt².dat", "D:/COM1", "C:/aux", "C:/NUL.txt",
    "C:/foo:stream", "D:/bad\u0000", "D:/bad\n", "\\\\server\\share\\test"]) {
    const target = path === "D:/" ? path : path + ".studio3d";
    assert.throws(() => parsePipeline('open "' + target + '"'), { code: "invalid" }, path);
  }
  for (const invalid of ["sun NaN 0", "size 12.5 300", "cam zoom Infinity", "cam orbit 315 -90", "exposure 9", "fog yes", "zscale 0"]) {
    assert.throws(() => parsePipeline(invalid), { code: "invalid" });
  }
  const targets = [{name:"Café",id:"a"},{name:"CAFE\u0301",id:"b"}];
  assert.throws(() => resolveNamedTarget(targets,"Café","Node"),{code:"ambiguous"});
  assert.equal(resolveNamedTarget(targets,"a","Node").id,"a");
});

test("1.1 a denied or malformed final step executes nothing", async () => {
  let effects = 0, reads = 0;
  const harness = createCommandHarness({read: async () => {reads++;return {};},execute() {effects++;}},["new","mode","size"]);
  for (const [last, code] of [["open C:/x.studio3d","permission_denied"],["render","permission_denied"],["size 500 NaN","invalid"]]) {
    await assert.rejects(harness.exec({version:1,text:"new empty; mode solid; "+last}),{code,index:2});
  }
  assert.deepEqual({effects,reads},{effects:0,reads:0});
});

test("1.5 rejected pipelines name all steps without retaining unknown text or arguments", () => {
  assert.deepEqual(commands.pipelineIds('new empty; bad-secret token; open "D:/a;b.studio3d"; undo'), ["new","unknown","open","undo"]);
  assert.deepEqual(commands.pipelineIds('mode rendered; layer add plate "open; close'), ["mode","layer"]);
  assert.deepEqual(commands.pipelineIds("undo;;redo"), ["undo","unknown","redo"]);
  assert.equal(commands.pipelineIds(Array(100).fill("redo").join(";")).length, 33);
});

test("1.5 multi-job receipts preserve per-job outputs, failures and independent cancellation", () => {
  const receipt = {version:1,requestId:"r",status:"queued",code:null,message:"queued",failedIndex:null,jobId:"last",
    steps:[{id:"render",jobId:"first",status:"queued"},{id:"undo",status:"applied"},{id:"render",jobId:"last",status:"queued"}]};
  const jobs = [{id:"last",status:"done",outputFiles:["last.png"]},
    {id:"first",status:"failed",errorCode:"io",error:"sidecar failed",outputFiles:["first.png"]}];
  const r = reconcileCommandReceiptWithJobs(receipt,jobs);
  assert.equal(r.status,"failed");
  assert.equal(r.failedIndex,0);
  assert.equal(r.code,"io");
  assert.match(r.message,/Step 1.*sidecar failed/);
  assert.deepEqual(r.steps.map(s=>s.status),["failed","applied","completed"]);
  assert.deepEqual(r.steps[2].publishedFiles,["last.png"]);
  assert.deepEqual(r.publishedFiles,["first.png","last.png"]);
  assert.equal(r.steps[0].partial,true);
  assert.deepEqual(r.steps[0].outputFiles,["first.png"]);
  assert.deepEqual(r.steps[2].outputFiles,["last.png"]);
  assert.deepEqual(receipt.steps.map(s=>s.status),["queued","applied","queued"]);
  const both = reconcileCommandReceiptWithJobs(receipt,[{...jobs[0],status:"cancelled"},jobs[1]]);
  assert.deepEqual(both.steps.map(s=>s.status),["failed","applied","cancelled"]);
  const cancelling = {status:"applied",code:null,message:"OK",steps:[{id:"cancel",jobId:"last",status:"applied"}]};
  assert.equal(reconcileCommandReceiptWithJobs(cancelling,[{id:"last",status:"cancelled"}]).status,"applied");
  const laterFailure = {...receipt,status:"failed",code:"stale",message:"Step 2 · stale",failedIndex:1,
    steps:[receipt.steps[0],{id:"undo",status:"failed"},{id:"render",status:"skipped"}]};
  const preserved = reconcileCommandReceiptWithJobs(laterFailure,jobs);
  assert.deepEqual([preserved.code,preserved.failedIndex,preserved.steps[2].status],["stale",1,"skipped"]);
});
