// Adapted from the earlier Studio Phase F qualification procedure f01_dataset.mjs.
import assert from "node:assert/strict";
import {constants} from "node:fs";
import {copyFile,mkdir,readFile} from "node:fs/promises";
import {dirname,join} from "node:path";
import {options} from "./desktop.mjs";
import {sha256File} from "../package-windows-inputs.mjs";
import {digests,runDesktop,stamp} from "./suite.mjs";
import {q} from "./assets.mjs";

// The engine registry resolves an assets tree. The shell's content-addressed
// starter cache is independent. Exercise the missing state before provisioning.
const config=options();
const root=config.seed ? join(config.out,"catalog") : dirname(config.exe);
const names={
  swiss:"assets/tif/switzerland_dem.tif",
  "swiss-land-cover":"assets/tif/switzerland_land_cover.tif",
  luxembourg:"assets/tif/luxembourg_dem.tif",
  "luxembourg-rail":"assets/gpkg/luxembourg_rail.gpkg",
};
await runDesktop("1.10 persisted local catalog references", async api=>{
  const {workspace,native,submit,state,data}=api;
  const catalog=()=>native("dataset_list");
  if(config.seed){
    const missing=(await catalog()).filter(r=>Object.hasOwn(names,r.name));
    assert.deepEqual(missing.map(r=>r.name).sort(),Object.keys(names).sort());
    assert.ok(missing.every(row=>!row.path));
    await submit("new empty");
    const {before,after,receipt}=await submit("dataset dem swiss; exposure 6",{status:"failed"});
    assert.equal(receipt.code,"unavailable");
    assert.equal(receipt.failedIndex,0);
    assert.equal(receipt.steps[1].status,"skipped");
    assert.deepEqual(stamp(before),stamp(after));
    assert.deepEqual(before.project,after.project);
    assert.deepEqual(await digests(workspace),{});
    const pins=JSON.parse(await readFile(join(config.out,"provisioned.json"),"utf8"));
    await mkdir(root);
    for(const file of Object.values(names)){
      const sha=pins[file];
      assert.match(sha,/^[a-f0-9]{64}$/);
      const original=join(api.profile,"starter-data","v1",sha,file);
      const dest=join(root,file);
      assert.equal(await sha256File(original),sha);
      await mkdir(dirname(dest),{recursive:true});
      await copyFile(original,dest,constants.COPYFILE_EXCL);
      assert.equal(await sha256File(dest),sha);
    }
    data.initiallyUnavailable=missing.map(r=>r.name);
  }
  const registry=await catalog();
  for(const [dem,kind,name] of [["swiss","overlay","swiss-land-cover"],["luxembourg","vector","luxembourg-rail"]]){
    const identity=async(kind,name)=>{
      const matches=registry.filter(row=>row.kind===kind&&row.name===name);
      assert.equal(matches.length,1);
      const path=matches[0].path;
      assert.ok(path,"Required catalog test fixture is not present locally: "+name);
      assert.equal(path,join(root,names[name]));
      return {kind,name,path,sha256:await sha256File(path)};
    };
    const inputs=[await identity("dem",dem),await identity(kind,name)];
    await submit("new empty",{decision:(await state())?.dirty?"discard":undefined});
    const {after:ground}=await submit("dataset dem "+dem);
    const terrain=ground.project.scene.objects.find(o=>o.kind.type==="terrain");
    assert.ok(terrain);
    assert.ok(ground.project.assets.some(a=>a.id===terrain.kind.asset&&a.path===inputs[0].path));
    const {after:changed}=await submit("dataset "+kind+" "+name);
    assert.equal(changed.historyLen,ground.historyLen+1);
    const layer=changed.project.cartography.at(-1);
    assert.equal(layer.type,kind==="overlay"?"imagery":kind);
    assert.ok(changed.project.assets.some(a=>a.id===layer.asset&&a.path===inputs[1].path));
    const {after:undone}=await submit("undo");
    assert.deepEqual(undone.project.assets,ground.project.assets);
    assert.deepEqual(undone.project.cartography,ground.project.cartography);
    await submit("redo");
    const path=join(workspace,dem+".studio3d");
    await submit("save "+q(path));
    const saved=await sha256File(path);
    await submit("close");
    const {after:restored}=await submit("open "+q(path));
    assert.deepEqual(restored.project.assets,changed.project.assets);
    assert.deepEqual(restored.project.cartography,changed.project.cartography);
    for(const entry of inputs)assert.equal(await sha256File(entry.path),entry.sha256);
    assert.equal(await sha256File(path),saved);
    data.observations.push({inputs,layer,assets:restored.project.assets,projectSha256:saved});
  }
},{env:{FORGE3D_REPO_ROOT:root}});
