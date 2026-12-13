import assert from "node:assert/strict";
import {join} from "node:path";
import {sha256File} from "../package-windows-inputs.mjs";
import {runDesktop} from "./desktop_probe.mjs";
import {q} from "./f01_assets.mjs";

await runDesktop("1.10 persisted local catalog references", async api=>{
  const {workspace,native,submit,state,data}=api;
  const registry=await native("dataset_list");
  for(const [dem,kind,name] of [["swiss","overlay","swiss-land-cover"],["luxembourg","vector","luxembourg-rail"]]){
    const identity=async(kind,name)=>{
      const matches=registry.filter(row=>row.kind===kind&&row.name===name);
      assert.equal(matches.length,1);
      const path=matches[0].path;
      assert.ok(path,"Required catalog test fixture is not present locally: "+name);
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
});
