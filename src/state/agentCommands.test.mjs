import test from "node:test";
import assert from "node:assert/strict";
import { CommandFailure, completionStart, registry, buildGroup, parsePipeline } from "./agentCommands.ts";
import * as commands from "./agentCommands.ts";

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
  const steps = parsePipeline('layer add imagery C:/a.png; layer add vector C:/a.gpkg; layer add polygon C:/a.geojson; layer add ramp vik; layer add graticule; layer add plate "Study area"');
  assert.deepEqual(steps.map(step => step.value.kind), ["imagery", "vector", "polygon", "ramp", "graticule", "plate"]);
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

import { StillAdmissions } from "./renderQueue.ts";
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
