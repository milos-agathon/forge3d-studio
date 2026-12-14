// Adapted from the earlier Studio Phase F qualification procedure f01_relinks.mjs.
import assert from "node:assert/strict";
import {join,basename} from "node:path";
import {randomUUID} from "node:crypto";
import {readFile,writeFile,copyFile,stat} from "node:fs/promises";
import {runDesktop,query,digests,stamp} from "./suite.mjs";
import {makeSources,q,alert,openButton} from "./assets.mjs";
import {sha256File} from "../package-windows-inputs.mjs";

await runDesktop("1.10 relink and dataset identity",async api=>{
  const {workspace,data,submit,native,state,wait,ev,click}=api;
  const paths=await makeSources(workspace);
  const target=join(workspace,"alternative.tif");
  const source=join(workspace,"source.studio3d");
  const edited=join(workspace,"edited.studio3d");
  const bad=join(workspace,"malformed.tif");
  await copyFile("docs/vp18-fixtures/west.tif",target);
  await submit("new empty");
  await submit("import dem "+q(paths.dem));
  const result=await submit("save "+q(source));
  const terrain=result.after.project.scene.objects.find(o=>o.kind.type==="terrain");
  const id=terrain.kind.asset;
  const original=await sha256File(source);
  const setup=await digests(workspace);
  const stable=async(before)=>{
    const after=await state();
    assert.deepEqual(stamp(before),stamp(after));
    assert.deepEqual(before.project,after.project);
    assert.deepEqual(await digests(workspace),setup);
  };
  const rejected=async(text,code)=>{
    const {before,receipt}=await submit(text+"; exposure 6",{status:"failed"});
    assert.equal(receipt.failedIndex,0);
    if(code)assert.equal(receipt.code,code);
    assert.equal(receipt.steps[1].status,"skipped");
    await stable(before);
  };
  await rejected("relink "+randomUUID()+" "+q(target),"unavailable");
  for(const path of [join(workspace,"missing.tif"),bad,paths.material])await rejected("relink "+id+" "+q(path));
  let registry=[];
  try{registry=await native("dataset_list");}catch(e){data.catalogError=String(e);}
  data.catalog=registry.map(r=>({name:r.name,kind:r.kind,locallyAvailable:!!r.path}));
  for(const kind of ["dem","overlay","vector"]){
    await rejected("dataset "+kind+" unavailable-catalog-name");
    const unavailable=registry.find(r=>r.kind===kind&&!r.path);
    if(unavailable)await rejected("dataset "+kind+" "+q(unavailable.name),"unavailable");
  }
  await click("tab-scene");
  const control="asset."+id+".relink";
  await wait(query(control),5000);
  for(const path of [bad,paths.material]) {
    const before=await state();
    await openButton(api,control,"open",path);
    const reason=await alert(api);
    await stable(before);
    data.observations.push({rejected:basename(path),reason});
  }
  const checkLink=async(s)=>{
    assert.equal(s.project.scene.objects.find(o=>o.id===terrain.id).kind.asset,id);
    const asset=s.project.assets.find(a=>a.id===id);
    assert.equal(asset.path,target);
    assert.equal(asset.byteSize,(await stat(target)).size);
    assert.equal(await sha256File(source),original);
    data.observations.push({snapshot:stamp(s),linked:asset,sha256:await sha256File(target)});
  };
  const before=await state();
  await openButton(api,control,"open",target);
  await wait(async()=> (await state()).revision>before.revision || await ev("!!document.querySelector('.toast--error')"));
  const ui=await state();
  assert.equal(ui.historyLen,before.historyLen+1);
  await checkLink(ui);
  const undone=(await submit("undo")).after;
  assert.deepEqual(undone.project.assets,before.project.assets);
  const byName=await submit("relink "+q(basename(paths.dem))+" "+q(target));
  await checkLink(byName.after);
  assert.deepEqual(ui.project.assets,byName.after.project.assets);
  await submit("undo");
  const byId=await submit("relink "+id+" "+q(target));
  await checkLink(byId.after);
  await submit("save "+q(edited));
  await submit("close");
  const restored=(await submit("open "+q(edited))).after;
  await checkLink(restored);
  assert.deepEqual(restored.project.assets,byId.after.project.assets);
  const duplicate=JSON.parse(await readFile(source,"utf8"));
  const record=duplicate.assets.find(x=>x.id===id);
  duplicate.assets.push({...record,id:randomUUID(),path:target,byteSize:(await stat(target)).size});
  const fixture=join(workspace,"duplicates.studio3d");
  await writeFile(fixture,JSON.stringify(duplicate));
  const protection=await digests(workspace);
  const selected=(await submit("open "+q(fixture))).after;
  const ambiguous=await submit("relink "+q(record.name)+" "+q(target),{status:"failed"});
  assert.equal(ambiguous.receipt.code,"ambiguous");
  assert.deepEqual(stamp(ambiguous.after),stamp(selected));
  await checkLink((await submit("relink "+id+" "+q(target))).after);
  assert.deepEqual(await digests(workspace),protection);
  data.protected=protection;
});
