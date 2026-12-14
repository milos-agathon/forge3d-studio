// Adapted from the earlier Studio Phase F qualification procedure f01_starters.mjs.
// W.3 qualification in a dedicated, unshared profile. Use the same profile
// again after switching editions to recheck every saved reference.
import assert from "node:assert/strict";
import {join,resolve,relative,dirname,basename,isAbsolute} from "node:path";
import {mkdir,readFile,writeFile,lstat,realpath,readdir} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {sha256File} from "../package-windows-inputs.mjs";
import {launchInstalledStudio} from "../phase-e/e04_webdriver.mjs";
import {invoke,until} from "../vp01/cdp.mjs";

const [shell,manifest,root,step]=process.argv.slice(2);
assert.ok(["download","switch-offline","switch-standard","restart"].includes(step));
const provenance=JSON.parse(await readFile(manifest,"utf8"));
const {starterData}=JSON.parse(await readFile(fileURLToPath(new URL("data-rights.json",import.meta.url)),"utf8"));
const names=["bryce","swiss","swiss-landcover","fuji-labels","luxembourg-rail"];
const out=resolve(root),profile=join(out,"profile"),cache=join(profile,"starter-data","v1");
const dir=join(out,step),projects=join(out,"projects"),exe=resolve(shell);
assert.equal(await sha256File(exe),provenance.shellSha256);
if(step==="download"){
  await mkdir(dirname(out),{recursive:true});await mkdir(out);await mkdir(profile);await mkdir(projects);
}
await mkdir(dir);
const report={step,passed:false,sourceFingerprint:provenance.sourceFingerprint,
  shellSha256:provenance.shellSha256,started:new Date().toISOString(),actions:[],opened:[]};
const store=()=>writeFile(join(dir,"starter-receipt.json"),JSON.stringify(report,null,2));
const checkAll=async expected=>{
  for(const [name,sha] of Object.entries(expected))assert.equal(await sha256File(name),sha,name);
};
const allProjects=async()=>Object.fromEntries(await Promise.all((await readdir(projects)).map(async name=>{
  const file=join(projects,name);return [file,await sha256File(file)];
})));
const inside=(root,file)=>{const tail=relative(root,file);return !!tail&&!isAbsolute(tail)&&!tail.startsWith("..");};
let session,cdp;
const start=async name=>{
  const env = {FORGE3D_STUDIO_PROFILE_DIR:profile,FORGE3D_NO_BOOTSTRAP:"1",PYTHONDONTWRITEBYTECODE:"1",PYTHONNOUSERSITE:"1"};
  for(const key of ["FORGE3D_STUDIO_PYTHON","FORGE3D_VERIFY_WHEEL","PYTHONPATH"])if(process.env[key])env[key]=process.env[key];
  session=await launchInstalledStudio({shell:exe,dir:join(dir,name),root:dirname(exe),
    endpoint:new URL("http://127.0.0.1:0"),blocked:true,packaged:true,autoDebugPort:true,env});
  cdp=session.cdp;
  await until(cdp,"!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector('.menu__button')");
  assert.equal(await invoke(cdp,"project_state"),null);
};
const close=async scene=>invoke(cdp,"close_project",{expectedSession:scene.sessionId,expectedSequence:scene.projectSequence,
  withSessionId:true,decision:{kind:"discard",target:{action:"close"}}});
const list=async()=>await invoke(cdp,"scene_presets",{availabilityOnly:true});
const metadata=async scene=>({
  id:scene.project.id,layers:scene.project.cartography,
  terrains:scene.project.scene.objects.filter(o=>o.kind.type==="terrain").map(o=>o.kind.asset),
  assets:await Promise.all(scene.project.assets.map(async a=>{
    const file=resolve(a.path), sha=await sha256File(file);
    const pin=Object.entries(starterData).find(([relative])=>basename(relative)===basename(file));
    assert.ok(pin && sha===pin[1].sha256,file);
    assert.ok(inside(cache,file),file);
    assert.equal(file,join(cache,sha,pin[0]));
    return {id:a.id,kind:a.kind,path:file,sha256:sha};
  })),
});
const refresh=async (name,expectedBytes)=>{
  const before=await allProjects();
  const t=Date.now();
  await invoke(cdp,"download_starter",{id:name});
  assert.equal(await invoke(cdp,"project_state"),null,"Download must not open a project");
  const ready=(await list()).find(p=>p.id===name);
  assert.ok(ready.available&&ready.downloadBytes==null);
  assert.deepEqual(await allProjects(),before);
  report.actions.push({name,expectedBytes,elapsedMs:Date.now()-t,ready,unchangedProjects:before});await store();
};
const index=join(out,"saved.json");
const reopen=async items=>{
  for(const saved of items) {
    await checkAll({[saved.path]:saved.sha256});
    const scene=await invoke(cdp,"open_project",{path:saved.path});
    const found=await metadata(scene);
    assert.deepEqual(found,saved.model);
    report.opened.push({file:saved.path,sha256:saved.sha256,model:found});
    await close(scene);await store();
  }
};
try{
  await start("first");
  await assert.rejects(invoke(cdp,"new_project",{preset:"not-in-registry"}),/Unknown starter/);
  await assert.rejects(invoke(cdp,"download_starter",{id:"none"}));
  assert.equal(await invoke(cdp,"project_state"),null);
  const items=step==="download"?[]:JSON.parse(await readFile(index,"utf8"));
  if(step!=="download")await reopen(items);
  if(step==="download"||step==="switch-offline"){
    const expected={bryce:15096542,swiss:29156558,"swiss-landcover":234276875,"fuji-labels":28183852,"luxembourg-rail":9289472};
    const initial=await list();
    assert.deepEqual(initial.map(p=>p.id).sort(),[...names].sort());
    report.initial=initial;
    for(const name of names){
      console.log(step,name);
      const preset=(await list()).find(p=>p.id===name);
      if(step==="download"){
        assert.equal(preset.available,false,"Standard should require an explicit download");
        assert.equal(preset.downloadBytes,expected[name],name);
        await assert.rejects(invoke(cdp,"new_project",{preset:name}));
        assert.equal(await invoke(cdp,"project_state"),null);
        await refresh(name,preset.downloadBytes);
      }else assert.ok(preset.available&&preset.downloadBytes==null);
      const scene=await invoke(cdp,"new_project",{preset:name,name});
      const model=await metadata(scene);
      assert.ok(model.terrains.length>0&&model.assets.length>0);
      assert.ok(model.assets.every(item=>inside(cache,item.path)));
      const path=join(projects,step+"-"+name+".studio3d");
      const saved=await invoke(cdp,"save_project",{path,exclusive:true,sessionId:scene.sessionId,expectedSequence:scene.projectSequence});
      assert.ok(!saved.dirty&&saved.project.id===model.id);
      items.push({name,path,sha256:await sha256File(path),model});
      await close(saved);
    }
    await writeFile(index,JSON.stringify(items,null,2));
  }
  if(step==="download"){
    // Corrupt one byte of our newly created, singly linked cache entry, then
    // require the exact byte count and hash before reopening the user projects.
    const all=items.flatMap(s=>s.model.assets);
    const unique=new Set(all.map(a=>a.sha256));
    assert.equal(unique.size,8);
    const dem=all.find(a=>basename(a.path)==="Bryce_Canyon_1024.tif");
    const path=dem.path;
    assert.equal(path,join(cache,dem.sha256,"assets/tif/Bryce_Canyon_1024.tif"));
    const info=await lstat(path);
    assert.ok(info.isFile()&&info.nlink===1&&inside(await realpath(cache),await realpath(path)));
    const bytes=await readFile(path);bytes[1024]^=1;
    const protectedFiles=await allProjects();
    await writeFile(path,bytes);
    const invalid=await sha256File(path);
    assert.notEqual(invalid,dem.sha256);
    const retry=(await list()).find(p=>p.id==="bryce");
    assert.equal(retry.available,false);assert.equal(retry.downloadBytes,bytes.length);
    await refresh("bryce",bytes.length);
    assert.equal(await sha256File(path),dem.sha256);
    assert.deepEqual(await allProjects(),protectedFiles);
    report.repair={invalid,restored:dem.sha256,retryBytes:bytes.length,preserved:protectedFiles};
  }
  await session.close();session=null;
  await start("relaunch");await reopen(items);
  assert.equal(await sha256File(exe),provenance.shellSha256);
  report.passed=true;
}catch(e){report.failure=String(e.stack??e);throw e;}
finally{if(session)await session.close();report.finished=new Date().toISOString();await store();}
console.log(step,report.opened.length,"validated projects");
