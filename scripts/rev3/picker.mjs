// Adapted from the earlier Studio Phase F qualification procedure f01_picker.mjs.
import assert from "node:assert/strict";
import {copyFile,readFile,writeFile,mkdir} from "node:fs/promises";
import {join,resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {sha256File} from "../package-windows-inputs.mjs";
import {runDesktop,stamp,digests,query} from "./suite.mjs";

await runDesktop("native file pickers and protected copies",async api=>{
  const {workspace,data,wait,submit,click,focus,state,enter,fileDialog,key,ev}=api;
  await ev("window.pickerActions=[];for(const type of ['keydown','click'])document.addEventListener(type,e=>window.pickerActions.push([type,e.key,e.target?.dataset?.agentId,e.isTrusted]),true)");
  const pick = async(op,id,path)=>{
    await focus(id); await enter();
    console.log(op,id,await ev("window.pickerActions.splice(0)"));
    await fileDialog(op,path);
  };
  const path=join(workspace,"München; Δ.studio3d");
  const other=join(workspace,"Round trip.studio3d");
  // Open a local fixture first. Windows keeps a per-application last folder.
  for(const name of ["A.studio3d","east.tif","west.tif","survey.geojson"]){
    await copyFile(resolve("docs/vp18-fixtures",name),join(workspace,name));
  }
  const fixture=join(workspace,"A.studio3d");
  const setupFiles=await digests(workspace);
  await wait(query("preset-empty"));
  await pick("open","start.open",fixture);
  await wait(async()=> (await state())?.path===fixture,12000);
  await submit("close");
  await wait(query("preset-empty"));
  await key("6","Digit6",54);
  await wait("!!document.querySelector('.viewport')");
  const initial=await state();
  await pick("cancel","save-project");
  await wait("!"+query("save-project")+".disabled");
  assert.deepEqual(stamp(await state()),stamp(initial));
  assert.deepEqual(await digests(workspace),setupFiles);
  await pick("save","save-project",path);
  await wait(async()=> (await state())?.path===path,10000);
  const saved=await state();
  assert.ok(!saved.dirty);
  const original=await sha256File(path);
  const {after:edited}=await submit("exposure 1.75");
  assert.equal(edited.project.render.exposure,1.75);
  await click("menu.file");
  await pick("save","file.save-as",other);
  await wait(async()=> (await state())?.path===other,10000);
  assert.equal(await sha256File(path),original);
  const second=await sha256File(other);
  assert.notEqual(second,original);
  await click("menu.file");
  await pick("open","file.open",path);
  await wait(async()=> (await state())?.sessionId!==saved.sessionId,12000);
  assert.equal((await state()).project.render.exposure,saved.project.render.exposure);
  await key("o","KeyO",79,2);
  await fileDialog("open",other);
  await wait(async()=> (await state())?.path===other,15000);
  assert.equal((await state()).project.render.exposure,1.75);
  const protectedFiles = await digests(workspace);
  await key("o","KeyO",79,2);
  await fileDialog("open",fixture);
  await wait(async()=> (await state())?.path===fixture,15000);
  assert.ok((await state()).terrainCompatibility?.saveRequiresCopy);
  assert.ok(await ev(query("save-project")+".textContent.includes('Save as')"));
  const blocked=await submit("save",{status:"failed"});
  assert.equal(blocked.receipt.code,"path_required");
  assert.deepEqual(stamp(blocked.before),stamp(blocked.after));
  const copy=join(workspace,"Protected copy.studio3d");
  await key("s","KeyS",83,2);
  await fileDialog("save",copy);
  await wait(async()=> (await state())?.path===copy,15000);
  const all=await digests(workspace);
  assert.ok(all["Protected copy.studio3d"]);
  delete all["Protected copy.studio3d"];
  assert.deepEqual(all,protectedFiles);
  data.protected={expected:protectedFiles,observed:all,copy:await sha256File(copy)};
  await delay(50);
});
