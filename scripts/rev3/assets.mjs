// Adapted from the earlier Studio Phase F qualification procedure f01_assets.mjs.
import assert from "node:assert/strict";
import {writeFile,readFile,copyFile,stat} from "node:fs/promises";
import {join,basename,resolve} from "node:path";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {once} from "node:events";
import {createCommandHarness} from "./command-harness.mjs";
import {setTimeout as delay} from "node:timers/promises";
import {gltfFixture,rgbaPng} from "../vp13/fixture.mjs";
import {runDesktop,stamp,digests,query} from "./suite.mjs";
import {sha256File} from "../package-windows-inputs.mjs";

const inputs={dem:["tif","dem"],gltf:["glb","glb"],hdri:["hdr","hdr"],material:["png","orthophoto"]};
export const q = file=>'"'+file+'"';
export async function makeSources(workspace) {
  const sources={};
  for(const [kind,[ext]] of Object.entries(inputs)) {
    const source=sources[kind]=join(workspace,kind+" local; Δ."+ext);
    if(kind==="gltf")await writeFile(source,gltfFixture({surface:"rear"}));
    if(kind==="dem")await copyFile("docs/vp18-fixtures/east.tif",source);
    if(kind==="material")await writeFile(source,rgbaPng([[[26,200,130,255],[10,10,160,255]],[[100,36,200,255],[180,224,112,255]]]));
    if(kind==="hdri"){
      const rgb=Buffer.alloc(32*16*4);
      for(let i=0;i<rgb.length;i+=4)rgb.set([29,86,155,128],i);
      await writeFile(source,Buffer.concat([Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 32\n"),rgb]));
    }
    await writeFile(join(workspace,"malformed."+ext),"not "+kind+"\n");
    await copyFile(source,join(workspace,kind+".txt"));
  }
  return sources;
}

function assetOf(project,file,kind){
  const found=project.assets.filter(a=>a.path===file);
  assert.equal(found.length,1,JSON.stringify(project.assets));
  const [asset]=found;
  assert.equal(asset.kind,inputs[kind][1]);
  const objects=project.scene.objects;
  if(kind==="hdri")assert.equal(project.render.environment,asset.id);
  if(kind==="material")assert.ok(objects.some(o=>o.kind.type==="mesh"&&o.kind.material.texture===asset.id));
  if(kind==="dem")assert.ok(objects.some(o=>o.kind.type==="terrain"&&o.kind.asset===asset.id));
  if(kind==="gltf")assert.ok(objects.some(o=>o.kind.type==="mesh"&&o.kind.source.asset===asset.id));
  return asset;
}
export async function openButton(api,id,operation,file) {
  const {focus,enter,fileDialog}=api;
  await focus(id);await enter();
  return fileDialog(operation,file);
}
export async function alert(api) {
  const {ev,wait,click}=api;
  await wait("!!document.querySelector('.toast--error')",24000);
  const reason=await ev("document.querySelector('.toast--error span').textContent");
  assert.ok(reason.trim().length>0);
  await click("error.dismiss");await wait("!document.querySelector('.toast--error')");
  return reason;
}
function noChange(before,after) {
  assert.deepEqual(stamp(before),stamp(after));
  assert.deepEqual(before.project,after.project);
}
async function denySource(api,route,kind,file,picker){
  const {workspace,submit,state,data}=api;
  const copy=join(workspace,"denied-"+route+"-"+kind+"."+inputs[kind][0]);
  const before=await state(), files=await digests(workspace);
  const reader=spawn("powershell.exe",["-NoProfile","-NonInteractive","-File",
    resolve("scripts/rev3/deny_read.ps1"),"-Source",file,"-TestCopy",copy],
    {windowsHide:true,stdio:["pipe","pipe","pipe"]});
  const closed=once(reader,"close");
  const lines=createInterface({input:reader.stdout})[Symbol.asyncIterator]();
  let errors="",reason;
  const deniedCodes=[];
  const verifyDenial=async()=>assert.rejects(readFile(copy),error=>{
    deniedCodes.push(error.code);
    // libuv in Node 24 reports Windows ERROR_ACCESS_DENIED as EPERM here.
    return error.syscall==="open" && error.path===copy && ["EACCES","EPERM"].includes(error.code);
  });
  reader.stderr.on("data",chunk=>errors+=chunk.toString());
  try{
    assert.equal((await lines.next()).value,"READ_DENIED",errors);
    await verifyDenial();
    if(route==="palette"){
      const r=await submit("import "+kind+" "+q(copy)+"; exposure 6",{status:"failed"});
      assert.equal(r.receipt.failedIndex,0);
      assert.equal(r.receipt.steps.at(-1).status,"skipped");
      reason=r.view;
    }else{
      const notice=await picker("denied",copy);
      reason=notice.deferred ? await alert(api) : notice.warning;
    }
    assert.ok(reason?.trim());
    noChange(before,await state());
    await verifyDenial();
  }finally{
    if(reader.stdin.writable)reader.stdin.end("\n");
    const [exit]=await closed;
    assert.equal(exit,0,errors);
    assert.equal((await lines.next()).value,"RESTORED");
  }
  const hash=await sha256File(file);
  assert.deepEqual(await digests(workspace),{...files,[basename(copy)]:hash});
  data.observations.push({route,kind,reason,deniedCodes,unauthorized:"Windows ReadData denial",hash,before:stamp(before),after:stamp(await state())});
}
async function imports(api,kind,file,route){
  const {workspace,submit,wait,state,click,ev,data}=api;
  await submit("new empty",{decision:(await state())?.dirty?"discard":undefined});
  const first=await state();
  const mesh=first.project.scene.objects.find(o=>o.kind.type==="mesh");
  assert.ok(mesh);
  if(kind==="material")await submit("select object "+mesh.id);
  const picker=async (op,path)=>{
    let id;
    if(kind==="gltf"||kind==="dem"){
      await click("viewport.add");
      id=kind==="dem"?"viewport.terrain":"viewport.gltf";
    }else{
      await click("tab-"+(kind==="material"?"object":"light"));
      id=kind==="material"?"object."+mesh.id+".material.texture":"environment.add";
    }
    return openButton(api,id,op,path);
  };
  if(route==="picker"){
    const prev=await state();
    await picker("cancel");await delay(200);
    noChange(prev,await state());
    data.observations.push({route,kind,cancelled:true});
  }
  const [ext] = inputs[kind];
  await denySource(api,route,kind,file,picker);
  const isolated=createCommandHarness({read:async()=>({session:await state()}),
    execute:()=>assert.fail("Denied imports must never be dispatched")},["import","exposure"]);
  const prior=await state();
  await assert.rejects(isolated.exec({version:1,text:"exposure 2; import "+kind+" "+q(file)}),
    {code:"permission_denied",index:1});
  noChange(prior,await state());
  const files=await digests(workspace);
  for(const bad of ["missing."+ext,"malformed."+ext,kind+".txt"]){
    const path=join(workspace,bad);
    console.log("Rejected case",route,kind,bad);
    const before=await state();
    let reason;
    if(route==="palette") {
      const r=await submit("import "+kind+" "+q(path)+"; exposure 6",{status:"failed"});
      assert.equal(r.receipt.failedIndex,0);
      assert.equal(r.receipt.steps.at(-1).status,"skipped");
      reason=r.view;
    }else if(bad.startsWith("missing.")){
      const message=await picker("missing",path);
      assert.ok(message.acknowledge && message.dismiss);
      reason=message.warning;
    }else{
      await picker("open",path);
      reason=await alert(api);
    }
    const after=await state();
    noChange(before,after);
    assert.deepEqual(await digests(workspace),files);
    data.observations.push({route,kind,bad,reason,before:stamp(before),after:stamp(after)});
  }
  const before=await state();
  console.log("Valid",kind,route);
  if(route==="palette") await submit("import "+kind+" "+q(file));
  else await picker("open",file);
  await wait(async()=> (await state()).project.assets.some(a=>a.path===file)||await ev("!!document.querySelector('.toast--error')"),45000);
  assert.equal(await ev("document.querySelector('.toast--error')?.innerText??''"),"");
  const after=await state();
  const asset=assetOf(after.project,file,kind);
  assert.equal(asset.byteSize,(await stat(file)).size);
  assert.equal(after.historyLen,before.historyLen+1);
  assert.equal(after.revision,before.revision+1);
  const undone=(await submit("undo")).after;
  assert.deepEqual(undone.project.assets,before.project.assets);
  assert.deepEqual(undone.project.scene,before.project.scene);
  assert.deepEqual(undone.project.render,before.project.render);
  assert.deepEqual(await digests(workspace),files);
  const digest=await sha256File(file);
  data.observations.push({route,kind,before:stamp(before),after:stamp(after),undone:stamp(undone),asset,digest});
  const {id,...identity}=asset;
  return {identity,digest};
}

if(import.meta.main)await runDesktop("1.9 picker and palette local imports",async api=>{
  const sources=await makeSources(api.workspace);
  const selected=api.cases;
  for(const [kind,file] of Object.entries(sources)){
    if(selected.length&&!selected.includes(kind))continue;
    const palette=await imports(api,kind,file,"palette");
    const picker=await imports(api,kind,file,"picker");
    assert.deepEqual(picker,palette);
  }
  api.data.expectedFiles=await digests(api.workspace);
});
