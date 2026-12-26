import test from "node:test";
import assert from "node:assert/strict";
import { CommandFailure, completionStart, registry, buildGroup, parsePipeline } from "./agentCommands.ts";
import * as commands from "./agentCommands.ts";

test("command timing is opt-in, bounded and never records arguments or paths",()=>{
  const flag="forge3d:trace:commands",event="forge3d:command:parse";
  const read=()=>performance.getEntriesByName(event);
  const text='open "D:/private/scene with spaces.studio3d"';
  try{
    parsePipeline(text);
    assert.equal(read().length,0);
    performance.mark(flag);
    parsePipeline(text);
    assert.equal(read().length,1);
    assert.ok(read()[0].duration>=0);
    assert.ok(!JSON.stringify(read()).includes("private"));
    for(let i=0;i<1100;i++)parsePipeline("exposure 1");
    assert.ok(read().length>0&&read().length<=1024);
    performance.clearMarks(flag);
    const count=read().length;
    parsePipeline(text);
    assert.equal(read().length,count);
  }finally{performance.clearMarks(flag);performance.clearMeasures(event);}
});

test("every verb declares searchable help, typed arguments, grant, effect, units and result", () => {
  const verbs = "new open save close import relink dataset layer select delete duplicate solar map-look camera-view camera-capture cancel preset sun zscale mode exposure size shadows fog water clouds cam tab perf undo redo render hibernate".split(" ");
  assert.deepEqual(registry.map(item => item.id), verbs);
  for (const item of registry) {
    assert.equal(item.capability, item.id);
    assert.ok(item.syntax.startsWith(item.id) && item.effect && item.result);
    assert.ok(Array.isArray(item.aliases) && Array.isArray(item.args));
    assert.equal(item.requiresProject, !["new","open","hibernate","perf"].includes(item.id));
    assert.ok(item.args.length >= item.maxArgs);
    for (const arg of item.args) {
      assert.ok(arg.name && arg.type);
      if (arg.type === "number" || arg.type === "integer") {
        assert.ok(arg.unit && Number.isFinite(arg.min) && Number.isFinite(arg.max));
        assert.ok(item.help.includes(arg.unit));
      }
    }
    assert.ok(commands.commandSuggestions(item.id).includes(item));
  }
  assert.ok(commands.commandSuggestions("outdoorSun").some(r => r.id === "preset"));
  assert.equal(commands.commandSuggestions("BRYCE")[0].id, "new");
  assert.ok(commands.commandSuggestions("north").some(r => r.id === "cam"));
});

test("boundaries reject nearest invalid numeric values and preserve 8192 UTF-8 bytes exactly", () => {
  const bytes = 'open "C:/é;雪.studio3d"';
  const valid = bytes + " ".repeat(8192 - Buffer.byteLength(bytes));
  assert.equal(parsePipeline(valid)[0].value, "C:/é;雪.studio3d");
  assert.throws(() => parsePipeline(valid + " "), {code:"invalid"});
  for (const [prefix, bounds] of [["sun ", [0,360]],["sun 45 ",[-90,90]],["sun 45 45 ",[0,1e6]],
    ["zscale ",[.1,50]],["exposure ",[.05,8]],["size 64 ",[64,4096]],["size ",[64,4096]],
    ["cam zoom ",[.01,100]],["cam orbit 315 ",[-89.99,89.99]],["cam orbit 315 25 ",[.01,1e7]]]){
    const suffix = prefix === "sun " ? " 30" : prefix === "size " ? " 64" : "";
    for (const x of bounds) assert.equal(parsePipeline(prefix+x+suffix).length,1);
    for (const x of [bounds[0]-.000001, bounds[1]+.000001, "NaN", "1e999"])
      assert.throws(() => parsePipeline(prefix+x+suffix), { code:"invalid" }, prefix+x);
  }
  assert.throws(() => parsePipeline("size 64.5 64"));
  for (const recipe of ["outdoorSun","rainierShowcase","rainierRelief","studioPbr","toonViz"]) {
    const alias = recipe.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
    assert.equal(parsePipeline("preset "+recipe)[0].value, parsePipeline("preset "+alias)[0].value);
  }
});

test("parse the whole pipeline and preserve quoted local paths", () => {
  const steps = parsePipeline('open "C:\\Données\\a; b.studio3d"; sun 315 22; render "D:\\output day.png"');
  assert.deepEqual(steps.map(s=>s.id),["open","sun","render"]);
  assert.equal(steps[0].value, "C:\\Données\\a; b.studio3d");
  assert.equal(parsePipeline("save 'C:\\I''m here.studio3d'")[0].value, "C:\\I'm here.studio3d");
  for (const input of ["", "new bryce; bogus", "new swiss;", "tab 0", "sun NaN 0", "sun 315 91",
    "zscale Infinity", "cam orbit 45", "cam zoom 0", "save '../a.studio3d'", "render a.jpg",
    'open "C:\\name.studio3d', "open https://site/a.studio3d", "render \\\\host\\share\\file.png",
    "save "+ "é".repeat(4100)+".studio3d", Array(33).fill("undo").join(";")]) assert.throws(()=>parsePipeline(input),input);
  assert.throws(()=>parsePipeline("mode solid; undo",true));
});
test("selection resolves ambiguous targets, applying one complete edit group without mutating input",()=>{
  const project = { render:{ exposure:5 }, viewport:{ mode:"solid" }, selection:[], scene:{ objects:[
    {id:"a",kind:{type:"terrain"}}, {id:"b",kind:{type:"terrain"}},
    {id:"sun",kind:{type:"light",kind:"directional",intensity:1}},
  ]}};
  const edits = parsePipeline("preset rainier-relief; zscale 1.6; sun 315 22 4; mode material",true);
  assert.throws(()=>buildGroup(project,edits),/Ambiguous/);
  project.selection = ["b"];
  const original = structuredClone(project);
  const batch = buildGroup(project,edits);
  assert.equal(batch.type,"batch");
  assert.ok(batch.commands.some(c=>c.type==="setTerrainZScale" && c.id==="b" && c.zScale===1.6));
  assert.ok(batch.commands.every(c=>c.id!=="a"));
  assert.equal(batch.commands.at(-1).viewport.mode,"material");
  assert.deepEqual(project,original);
});
test("registry validates all six starters and five catalog aliases",()=>{
  for (const name of ["bryce","swiss","swiss-landcover","luxembourg-rail","fuji-labels","empty"])
    assert.equal(parsePipeline("new "+name)[0].value,name);
  for (const name of ["outdoor-sun","rainier-showcase","rainier-relief","studio-pbr","toon-viz"])
    assert.equal(parsePipeline("preset "+name)[0].effect,"edit");
});

test("complete settings edits evolve in order and preserve sibling fields",()=>{
  const source = {render:{exposure:1,shadows:true,fog:{density:.35},water:{level:14},clouds:{quality:"high"}}};
  const batch = buildGroup(source,parsePipeline("exposure 2; size 1024 768; fog on; shadows off; water on; clouds on",true));
  assert.deepEqual(batch.commands.at(-1).render,{
    width:1024,height:768,exposure:2,shadows:false,fog:{density:.35,enabled:true},
    water:{enabled:true,level:14},clouds:{enabled:true,quality:"high"},
  });
  assert.equal(batch.commands[0].render.shadows,true);
  for (const bad of ["shadows yes", "size 42 1080", "size 72.5 96", "exposure 0", "new empty; save relative.studio3d"])
    assert.throws(()=>parsePipeline(bad));
});

test("locked targets and ambiguous texture choices are never silently edited", () => {
  const project = {selection:["a","b"],scene:{objects:[
    {id:"a", name:"A",kind:{type:"mesh"}}, {id:"b",name:"B",kind:{type:"mesh"}},
    {id:"c",locked:true,kind:{type:"light",kind:"directional"}},
    {id:"d",locked:true,kind:{type:"terrain"}}
  ]}};
  for (const command of ["sun 0 30","zscale 2"]) {
    assert.throws(()=>buildGroup(project,parsePipeline(command)),{code:"unavailable",index:0});
  }
  assert.equal(commands.materialTarget(project),undefined);
  project.selection=["a"];
  assert.equal(commands.materialTarget(project).id,"a");
  project.scene.objects[0].locked = true;
  assert.equal(commands.materialTarget(project),undefined);
});

test("receipt offsets point to the failed child and preserve the source", () => {
  const project = {viewport:{mode:"solid"},selection:[],scene:{objects:[]}};
  const before = structuredClone(project);
  for (const [index, text] of ["zscale 1", "mode material; zscale 1", "mode material; mode solid; zscale 1"].entries()) {
    assert.throws(() => buildGroup(project, parsePipeline(text)), err =>
      err instanceof CommandFailure && err.code === "unavailable" && err.index === index);
    assert.deepEqual(project, before);
  }
  assert.throws(() => parsePipeline("new empty; mode solid; size 2 3"),
    err => err.index === 2 && err.code === "invalid");
});

test("completion and execution share quote boundaries, including unfinished input", () => {
  for (const value of ['open "C:/a;b.studio3d"', "open 'C:/a'';b.studio3d'"]) {
    assert.equal(completionStart(value), 0);
    assert.equal(completionStart("undo; " + value.slice(0,-1)), 5);
    assert.equal(completionStart(value + "; sav"), value.length + 1);
    assert.equal(parsePipeline(value).length, 1);
  }
  for (const entry of registry.filter(item=>["open","save","render"].includes(item.id))) {
    assert.equal(parsePipeline(entry.syntax.replace(/[\[\]]/g,""))[0].id, entry.id);
  }
});

test("orbit accepts finite wrapped bearings and rejects overflow", () => {
  for (const [raw, normalized] of [[-45,315],[360,0],[405,45],[-720,0],[0,0],[315,315]]) {
    assert.equal(parsePipeline("cam orbit "+raw+" 20")[0].value.bearing,normalized);
  }
  assert.throws(()=>parsePipeline("cam orbit 1e999 20"));
});

test("UTF-8 limits include the entire input and native device aliases are denied", () => {
  const maxSteps = Array(32).fill("undo").join(";");
  const padding = " ".repeat(8192 - Buffer.byteLength(maxSteps));
  assert.equal(parsePipeline(maxSteps + padding).length, 32);
  assert.throws(() => parsePipeline(maxSteps + padding + "é"), /8 KiB/);
  assert.throws(() => parsePipeline(maxSteps + ";undo"), /32 steps/);
  for (const path of [
    "C:/Maps/NUL.studio3d", "C:/Maps/COM¹.studio3d", "C:/AUX/maps.studio3d",
    "C:/Maps./scene.studio3d", "C:/Maps /scene.studio3d", "C:/Maps/../scene.studio3d",
    "C:/Maps/scene:stream.studio3d", "//host/share/scene.studio3d",
  ]) {
    assert.throws(() => parsePipeline('open "' + path + '"'), /absolute local/, path);
  }
});

test("a caller's command scope is checked across the complete input", () => {
  const allowed = new Set(["mode", "zscale"]);
  assert.equal(parsePipeline("mode material; zscale 2", false, allowed).length, 2);
  assert.throws(() => parsePipeline("mode material; render", false, allowed),
    error => error instanceof CommandFailure && error.code === "permission_denied" && error.index === 1);
});

test("the position of each native edit maps back to its source step", () => {
  const project = {
    viewport: { mode: "solid" }, selection: [], scene: { objects: [
      { id: "sun", kind: { type: "light", kind: "directional", intensity: 1 } },
    ] },
  };
  const group = commands.expandEditGroup(project, parsePipeline("mode material; sun 315 22 4; mode solid"));
  assert.deepEqual(group.command.commands.map(command => command.type),
    ["setViewport", "setLight", "setSunAngles", "setViewport"]);
  assert.deepEqual(group.stepIndices, [0, 1, 1, 2]);
});

test("import routes accept only the selected asset format and require an ordered barrier", () => {
  for (const [kind, suffix] of [["dem", "tiff"], ["gltf", "glb"], ["hdri", "hdr"], ["material", "jpeg"]]) {
    const path = "C:/Données/site;plan." + suffix;
    const input = 'import ' + kind + ' "' + path + '"';
    const [step] = parsePipeline(input);
    assert.equal(step.effect, "file");
    assert.deepEqual(step.value, { kind, path });
    assert.throws(() => parsePipeline(input, true), /Atomic/);
    assert.throws(() => parsePipeline('import ' + kind + ' "C:/asset.txt"'), /absolute local/);
  }
});

test("relink and cached dataset references preserve the target and file type", () => {
  const [relink, dataset] = parsePipeline('relink "Swiss DEM" "C:/Maps/Terrain.tif"; dataset dem swiss_dem');
  assert.deepEqual(relink.value, { target: "Swiss DEM", path: "C:/Maps/Terrain.tif" });
  assert.deepEqual(dataset.value, { kind: "dem", name: "swiss_dem" });
  assert.throws(() => parsePipeline('dataset url "https://example.test/a.tif"'));
});

test("each layer constructor has a distinct validated input", () => {
  const steps = parsePipeline('layer add imagery C:/a.png; layer add vector C:/a.gpkg; layer add polygon C:/a.geojson; layer add buildings C:/a.geojson; layer add ramp vik; layer add graticule; layer add plate "Study area"');
  assert.deepEqual(steps.map(step => step.value.kind), ["imagery", "vector", "polygon", "buildings", "ramp", "graticule", "plate"]);
  assert.throws(() => parsePipeline("layer add polygon C:/a.png"));
  assert.throws(() => parsePipeline("layer add ramp undefined"));
  assert.throws(() => parsePipeline("layer add graticule 42"));
});

test("stable IDs win over names, and ambiguous object and layer names are rejected", () => {
  const entries = [{ id: "uuid-a", name: "Ridge" }, { id: "uuid-b", name: "ridge" }];
  assert.deepEqual(commands.resolveNamedTarget(entries, "uuid-b", "Object"), entries[1]);
  assert.throws(() => commands.resolveNamedTarget(entries, "RIDGE", "Layer"),
    error => error.code === "ambiguous");
  assert.throws(() => commands.resolveNamedTarget(entries, "missing", "Object"),
    error => error.code === "unavailable");
  assert.deepEqual(parsePipeline("layer visibility uuid-a off; layer remove uuid-a; select object uuid-a; delete uuid-a; duplicate uuid-b copy")
    .map(step => step.id), ["layer", "layer", "select", "delete", "duplicate"]);
});

test("solar placement validates real dates and explicit offsets, with a separate map look", () => {
  const [solar, map] = parsePipeline('solar 46.5 8.1 "2024-02-29T13:00:00+01:00"; map-look');
  assert.equal(solar.value.datetimeUtc, "2024-02-29T12:00:00.000Z");
  assert.equal(map.id, "map-look");
  for (const bad of ["solar 91 0 2024-01-01T12:00:00Z", "solar 0 0 2023-02-29T12:00:00Z", "solar 0 0 2024-01-01T12:00:00", "solar 0 0 2024-01-01T12:00:00+32:00"]) {
    assert.throws(() => parsePipeline(bad), bad);
  }
});

test("viewing a saved camera and identifying a cancellation are explicit barriers", () => {
  const [view, cancel] = parsePipeline("camera-view saved; cancel 00000000-0000-4000-8000-000000000001");
  assert.equal(view.value, true);
  assert.equal(cancel.value, "00000000-0000-4000-8000-000000000001");
  assert.throws(() => parsePipeline("camera-view free", true));
  assert.throws(() => parsePipeline("cancel all"));
});

test("viewport camera capture is a typed barrier with no arguments, atomic execution or implicit scope", () => {
  const steps = parsePipeline("camera-view free; camera-capture; undo");
  assert.deepEqual(steps.map(step => [step.id, step.effect]), [
    ["camera-view", "ui"], ["camera-capture", "ui"], ["undo", "history"],
  ]);
  assert.throws(() => parsePipeline("camera-capture not-an-argument"), { code: "invalid" });
  assert.throws(() => parsePipeline("exposure 1; camera-capture", true), { code: "invalid", index: 1 });
  assert.throws(() => parsePipeline("camera-capture", false, new Set(["camera-view"])), { code: "permission_denied" });
});

import { StillAdmissions, reconcileCommandReceiptWithJobs } from "./renderQueue.ts";
import * as queue from "./renderQueue.ts";

test("a running still is cancellable by ID and native cancellation is terminal before the UI flag arrives", () => {
  const job = queue.newRenderJob({sessionId:12,kind:"still",label:"still",output:"a.png",total:1});
  const running = {...job,status:"running"};
  const cancelled = queue.renderJobFailure(running,12,false,{code:"cancelled",message:"stopped",outputFiles:["a.json"]});
  assert.equal(cancelled.status,"cancelled");
  assert.deepEqual(cancelled.outputFiles,["a.json"]);
  assert.equal(queue.canCancelJob(running), true);
  assert.equal(queue.canCancelJob({...running,...cancelled}),false);
  const finished = queue.patchJob([running],job.id,{status:"done"});
  assert.equal(queue.patchJob(finished,job.id,{status:"cancelled"})[0].status,"done");
});

test("render admission binds the engine, file, snapshot and step under concurrent identical retries",async () => {
  const admissions = new StillAdmissions();
  const snapshot = {sessionId:3,revision:9,projectSequence:41};
  let created=0;
  const admit = async (step=0,seq=41,path="C:/a.png",engine="one",request="R") => {
    await Promise.resolve();
    return admissions.admit(3,request+":"+step,queue.stillFingerprint({...snapshot,projectSequence:seq},path,engine),
      ()=>String(++created),()=>true);
  };
  assert.equal(new Set(await Promise.all(Array.from({length:64},()=>admit()))).size,1);
  assert.equal(created,1);
  await assert.rejects(admit(0,42),/different/);
  await assert.rejects(admit(0,41,"C:/b.png"),/different/);
  await assert.rejects(admit(0,41,"C:/a.png","two"),/different/);
  assert.equal(await admit(1),"2");
  assert.equal(await admit(0,41,"C:/a.png","one","next"),"3");
  assert.throws(()=>queue.stillFingerprint(snapshot,undefined,null),/engine/i);
});

test("syntax, confirmation and rollback receipts retain skipped steps, group boundaries and authoritative identity", () => {
  const source = 'new swiss; open "C:/é;a.studio3d"; bogus; undo';
  const receipt = commands.startReceipt(source, "request", {sessionId:1, revision:4, projectSequence:9});
  assert.deepEqual(receipt.steps.map(s => s.id), ["new", "open", "invalid", "undo"]);
  const failed = commands.rejectReceipt(receipt, new CommandFailure("invalid","Unknown verb",2), 0);
  assert.equal(failed.failedIndex, 2);
  assert.match(failed.message, /^Step 3 /);
  assert.deepEqual(failed.steps.map(s => s.status), ["skipped","skipped","failed","skipped"]);
  assert.equal(commands.startReceipt('tab 2; open "xxx', "x", null).steps.length, 2);
  const current = {sessionId:2, revision:0, projectSequence:12};
  const committed = {...receipt, completedGroups:1, groups:[{first:0,end:1}], steps:receipt.steps.map((s,i)=>i?s:{...s,status:"applied"})};
  const prompt = commands.confirmationReceipt(committed, 1, current);
  assert.deepEqual([prompt.version, prompt.requestId, prompt.status, prompt.code, prompt.sessionId, prompt.revision,
    prompt.projectSequence, prompt.completedGroups], [1,"request","awaiting_confirmation","confirmation_required",2,0,12,1]);
  assert.deepEqual(prompt.steps.map(s => s.status), ["applied","awaiting_confirmation","skipped","skipped"]);
  assert.equal(receipt.steps[1].status, "skipped");
  for (const index of [0,1,2,3]) {
    const r = commands.rejectReceipt(receipt,new CommandFailure("io","Disk full"), index);
    assert.equal(r.failedIndex,index);
    assert.equal(r.code,"io");
    assert.equal(r.steps[index].status, "failed");
    assert.ok(r.steps.slice(index+1).every(s=>s.status==="skipped"));
  }
  const group = commands.rejectReceipt(committed, new Error("Batch rejected"),1,3);
  assert.equal(group.failedIndex,null);
  assert.match(group.message,/^Steps 2–3 /);
  assert.deepEqual(group.steps.map(s=>s.status),["applied","uncommitted","uncommitted","skipped"]);
  const exact = commands.rejectReceipt(committed,new CommandFailure("invalid","Rejected",1),1,3);
  assert.equal(exact.failedIndex,2);
  assert.deepEqual(exact.steps.map(s=>s.status),["applied","uncommitted","failed","skipped"]);
  assert.equal(commands.rejectReceipt(committed, new DOMException("Cancelled","AbortError"),1).status,"cancelled");
  assert.equal(commands.rejectReceipt(committed, "studio.session_mismatch: Retry",1).code,"stale");
  assert.equal(commands.rejectReceipt(committed, "Access denied",1).code,"io");
  assert.throws(()=>commands.assertBarrierState("open", null),{code:"stale"});
  assert.doesNotThrow(()=>commands.assertBarrierState("close", null));
  assert.throws(()=>commands.assertBarrierState("close",current), {code:"stale"});
});

test("each render receipt follows its own job, durable partial files and terminal error without changing cancel or skipped steps", () => {
  const start = {status:"queued", code:null, message:"queued", jobId:"two", failedIndex:null, steps:[
    {id:"render",status:"queued",jobId:"one"},{id:"cancel",status:"applied",jobId:"one"},
    {id:"render",status:"queued",jobId:"two"},{id:"render",status:"skipped"}]};
  const a = {id:"one",status:"cancelled",error:"Cancelled",receipt:{publishedFiles:["a.png","a.json"],status:"partial"},outputFiles:["a.png"]};
  const b = {id:"two",status:"done",outputFiles:["b.png"],output:"b.png"};
  const result = reconcileCommandReceiptWithJobs(start,[a,b]);
  assert.equal(result.status,"cancelled");
  assert.equal(result.failedIndex,0);
  assert.equal(result.jobId,"one");
  assert.deepEqual(result.steps.map(s=>s.status),["cancelled","applied","completed","skipped"]);
  assert.deepEqual(result.steps[0].publishedFiles,["a.png","a.json"]);
  assert.equal(result.steps[0].partial,true);
  assert.deepEqual(result.publishedFiles,["a.png","a.json","b.png"]);
  assert.match(result.message,/Step 1/);
  assert.equal(reconcileCommandReceiptWithJobs(start,[{...a,status:"running"},b]).status,"running");
  assert.equal(reconcileCommandReceiptWithJobs(start,[{...a,status:"done"},b]).status,"completed");
  const rejected = {...start,status:"failed",failedIndex:3,message:"Step 4 · rejected",code:"invalid"};
  assert.equal(reconcileCommandReceiptWithJobs(rejected,[a,b]).failedIndex,3);
  assert.equal(reconcileCommandReceiptWithJobs(rejected,[a,b]).code,"invalid");
});
test("cancel acknowledges the request separately from its job and preserves durable output after stopping", () => {
  const start = {status:"applied",message:"1 step completed",code:null,
    steps:[{id:"cancel",status:"applied",jobId:"stopped"}]};
  const live = {id:"stopped",status:"running",output:"export",outputFiles:["0.png"]};
  const queued = reconcileCommandReceiptWithJobs(start,[live]);
  assert.equal(queued.steps[0].jobStatus,"running");
  assert.equal(queued.steps[0].status,"applied");
  assert.deepEqual(queued.steps[0].publishedFiles,["0.png"]);
  const cancelled = reconcileCommandReceiptWithJobs(start,[{...live,status:"cancelled",
    receipt:{publishedFiles:["0.png","1.exr"],status:"partial"}},{id:"other",status:"failed",outputFiles:["other.png"]}]);
  assert.equal(cancelled.status,"applied");
  assert.equal(cancelled.steps[0].jobStatus,"cancelled");
  assert.equal(cancelled.steps[0].partial,true);
  assert.deepEqual(cancelled.publishedFiles,["0.png","1.exr"]);
});

test("retries reuse one admission per session and step, preserving live entries under pressure", () => {
  const admissions = new StillAdmissions();
  let issued = 0;
  const admit = (session, key, fingerprint = "same", active = () => true) =>
    admissions.admit(session, key, fingerprint, () => String(++issued), active);
  assert.equal(admit(1,"a:0"), admit(1,"a:0"));
  assert.throws(()=>admit(1,"a:0","different"));
  assert.equal(admit(1,"a:1"), "2");
  assert.equal(admit(2,"a:0"), "3");
  for (let i=3; i<256; i++) admit(2, String(i));
  assert.throws(()=>admit(2,"full"));
  assert.equal(admit(2,"new","same", id=>id !== "2"), "257");
  assert.equal(admit(1,"a:0"),"1");
});

test("a failed admission preserves the oldest retry and a fresh process starts with no admissions", () => {
  const admissions = new StillAdmissions();
  for (let index = 0; index < 256; index++) {
    admissions.admit(1, String(index), "revision", () => String(index), () => false);
  }
  assert.throws(() => admissions.admit(1, "failed", "revision", () => { throw new Error("Cannot queue"); }, () => false));
  assert.equal(admissions.admit(1, "0", "revision", () => "wrong retry", () => false), "0");
  assert.equal(new StillAdmissions().admit(1, "0", "revision", () => "new job", () => false), "new job");
});
