// Adapted from the earlier Studio Phase F qualification procedure f01_replacements.mjs.
// Real packaged File menu, native file dialog, dirty choices and recovery banner.
import assert from "node:assert/strict";
import {join,resolve,dirname} from "node:path";
import {mkdir,readFile,writeFile,rename,appendFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop,stamp,query,digests} from "./suite.mjs";
import {sha256File} from "../package-windows-inputs.mjs";
import {alert,q,openButton} from "./assets.mjs";

const names=["empty","bryce","swiss","swiss-landcover","fuji-labels","luxembourg-rail"];
const same=(a,b)=>{assert.deepEqual(stamp(a),stamp(b));assert.deepEqual(a.project,b.project);};
const guard=(s,op="new_project",args={preset:"empty"})=>({
  expectedSession:s.sessionId,expectedSequence:s.projectSequence,
  decision:{kind:"discard",target:{action:{new_project:"new",restore_recovery:"restore",open_project:"open"}[op],...args}}
});
const near=(x,y)=>assert.ok(Math.abs(x-y)<1e-4);
const isScene=(s,name)=>{
  const terrain=s.project.scene.objects.filter(item=>item.kind.type==="terrain");
  if(name==="empty")assert.equal(terrain.length,0);
  else {
    assert.equal(terrain.length,1);
    const expected={bryce:"Bryce_Canyon_1024.tif",swiss:"switzerland_dem.tif",
      "swiss-landcover":"switzerland_dem.tif","fuji-labels":"Mount_Fuji_30m.tif","luxembourg-rail":"luxembourg_dem.tif"}[name];
    assert.equal(s.project.assets.find(a=>a.id===terrain[0].kind.asset).name,expected);
    if(name==="swiss-landcover")assert.ok(s.project.cartography.some(l=>l.type==="imagery"));
  }
};
export async function newByMenu(api,name){
  await api.click("menu.file");await api.click("file.new");
  await api.click(name==="empty"?"new.empty":"new.preset."+name);
}
async function qualify(api) {
  const {ev,state,click,wait,profile,workspace,submit,native,c,output,data}=api;
  const recovery=join(profile,"recovery");
  const location=await native("autosave_status");
  assert.equal(resolve(location.directory).toLowerCase(),resolve(recovery).toLowerCase());
  await mkdir(recovery,{recursive:true});
  const snapshot=()=>digests(recovery);
  const history=async record=>{
    data.observations.push(record);
    await appendFile(join(output,"results.ndjson"),JSON.stringify(record)+"\n");
  };
  const reload=async()=>{
    await ev("window.__f01OldDocument=true");
    await c.send("Page.reload");
    await wait(async()=>ev("!window.__f01OldDocument && !!document.querySelector('.app') && !!"+query("open-command-forge")).catch(()=>false));
    await wait("!!"+query("menu.file"));
  };
  const dirtyPrompt=async()=>{
    await wait("!!document.querySelector('.confirm-project[open]')");
    assert.equal(await ev("document.querySelectorAll('.confirm-project[open]').length"),1);
    return ev("document.querySelector('.confirm-project').innerText");
  };
  const autosave=async s=>{
    const report=await native("autosave_now");
    const newest=(await native("list_recovery"))[0];
    assert.ok(newest?.id);
    if (report) assert.equal(newest.id,report.id);
    assert.equal(newest.sourcePath,s.path);
    assert.equal(await native("autosave_now"),null);
    assert.equal(dirname(join(recovery,newest.id)),recovery);
    return newest;
  };
  const accounts={};
  const remember=async (key,s,route)=>{
    isScene(s,key);
    const file=join(workspace,route+"-"+key+".studio3d");
    const saved=(await submit("save "+q(file))).after;
    assert.equal(saved.dirty,false);
    accounts[key]=saved;
    await history({route,key,created:stamp(s),saved:stamp(saved),sha256:await sha256File(file)});
  };
  const selected=api.cases;
  if(!selected.length||selected.includes("presets")){
    for(const key of names){
      console.log("Menu and palette",key);
      const old=await state();
      await newByMenu(api,key);
      await wait(async()=> (await state())?.sessionId>(old?.sessionId??0));
      const created=await state();
      if(old)assert.equal(created.sessionId,old.sessionId+1);
      await remember(key,created,"menu");
      const second=await submit("new "+key);
      assert.equal(second.after.sessionId,created.sessionId+1);
      await remember(key,second.after,"palette");
    }
  }
  if(!accounts.empty){
    const first=(await submit("new empty")).after;
    await remember("empty",first,"menu");
  }
  const target=accounts.empty.path;
  const invalid=join(workspace,"invalid.studio3d");
  await writeFile(invalid,"{invalid json");
  const targetHash=await sha256File(target);
  let count=0;
  async function current(route) {
    const s=await state();
    await submit("new empty",{decision:s?.dirty?"discard":undefined});
    const path=join(workspace,"live-"+route+"-"+(++count)+".studio3d");
    const fresh=(await submit("save "+q(path))).after;
    assert.equal(await native("autosave_now"),null);
    const edited=(await submit("exposure 1.792")).after;
    assert.ok(edited.dirty&&edited.sessionId===fresh.sessionId);
    return {path,edited,entry:await autosave(edited),sha:await sha256File(path)};
  }
  const attempt=async (route,decision,{entry,hook,bad=false}={})=>{
    if(route==="restore")await click("recovery."+entry.id+".restore");
    else if(route==="open"){
      await click("menu.file");await openButton(api,"file.open","open",bad?invalid:target);
    }else await newByMenu(api,route==="new"?"empty":"bryce");
    const prompt=await dirtyPrompt();
    if(hook)await hook();
    await click("dirty."+decision);
    await wait("!document.querySelector('.confirm-project[open]')");
    return prompt;
  };
  async function edit(s) {
    const result=await native("apply_command",{sessionId:s.sessionId,expectedSequence:s.projectSequence,
      command:{type:"setRenderSettings",render:{...s.project.render,exposure:2.683}}});
    assert.ok(result.applied);
    return result.state;
  }
  for(const route of ["new","starter","open","restore"]){
    if(selected.length&&!selected.includes(route))continue;
    console.log("Testing",route);
    let {path,edited,entry,sha}=await current(route);
    await reload();
    await wait("!!"+query("recovery."+entry.id+".restore"));
    const cancelBefore=await snapshot();
    const prompt=await attempt(route,"cancel",{entry});
    await delay(160);
    same(edited,await state());
    assert.deepEqual(await snapshot(),cancelBefore);
    await history({route,decision:"cancel",prompt,before:stamp(edited),sha,recovery:cancelBefore});
    // Replace only our fixture's own saved file with a different identity.
    // The failed save must not overwrite it or publish the candidate.
    assert.equal(dirname(path),workspace);
    const retained=path+".retained";
    await rename(path,retained);await writeFile(path,"different file\n");
    const protectedFiles=await digests(workspace);
    const recoveryBefore=await snapshot();
    await attempt(route,"save",{entry});
    const rejected=await alert(api);
    same(edited,await state());
    assert.deepEqual(await digests(workspace),protectedFiles);
    assert.deepEqual(await snapshot(),recoveryBefore);
    assert.equal(await sha256File(retained),sha);
    await rename(path,path+".rejected");await rename(retained,path);
    await history({route,decision:"save failed",rejected,before:stamp(edited),files:protectedFiles,recovery:recoveryBefore});
    // Force a real invalid or pruned target. Empty itself has no seed payload,
    // so the malformed explicit preset is checked at the native boundary.
    let expectedSnapshots=await snapshot();
    const failures=[];
    const assertFailure=async (op,args,pattern)=>{
      await assert.rejects(native(op,{...args,...guard(edited,op,args)}),error=>{
        const text=String(error);assert.match(text,pattern);failures.push(text);return true;
      });
      same(edited,await state());
    };
    if(route==="open"){
      await attempt(route,"save",{entry,bad:true});
      failures.push(await alert(api));
      await assertFailure("open_project",{path:join(workspace,"missing.studio3d")},/missing|not find|cannot|failed|open|os error/i);
    }else if(route==="restore"){
      await attempt(route,"save",{entry,hook:async()=>{
        await native("discard_recovery",{id:entry.id});
        expectedSnapshots=await snapshot();
        assert.equal(expectedSnapshots[entry.id],undefined);
      }});
      failures.push(await alert(api));
      await assertFailure("restore_recovery",{id:entry.id},/not find|missing|no longer|recovery|os error/i);
    }else{
      await assertFailure("new_project",{preset:"not-in-registry"},/unknown starter/i);
      await assertFailure("new_project",{preset:"dataset:unregistered-fixture-name"},/unknown|registered|not found|dataset/i);
    }
    same(edited,await state());
    assert.equal(await sha256File(path),sha);
    assert.deepEqual(await snapshot(),expectedSnapshots);
    await history({route,decision:"invalid target",failures,recovery:expectedSnapshots});
    if(route==="restore"){
      edited=await edit(edited);entry=await autosave(edited);
      await reload();await wait("!!"+query("recovery."+entry.id+".restore"));
    }
    let concurrent;
    let racingSnapshots;
    await attempt(route,"discard",{entry,hook:async()=>{
      const reply=await native("apply_command",{sessionId:edited.sessionId,expectedSequence:edited.projectSequence,
        command:{type:"setRenderSettings",render:{...edited.project.render,exposure:2.144}}});
      assert.ok(reply.applied);concurrent=reply.state;await autosave(concurrent);
      racingSnapshots=await snapshot();
    }});
    const stale=await alert(api);
    same(concurrent,await state());
    assert.equal(await sha256File(path),sha);
    assert.deepEqual(await snapshot(),racingSnapshots);
    await history({route,decision:"discard after concurrent edit",stale,before:stamp(edited),after:stamp(concurrent),recovery:racingSnapshots});
    await reload();
    for(const choice of ["discard","save"]){
      if(choice==="save"){
        ({path,edited,entry,sha}=await current(route));
        await reload();
      }else {
        edited=concurrent;
        entry=(await native("list_recovery"))[0];
      }
      if(route==="restore")await wait("!!"+query("recovery."+entry.id+".restore"));
      const prior=await snapshot();
      await attempt(route,choice,{entry});
      await wait(async()=> (await state()).sessionId!==edited.sessionId||await ev("!!document.querySelector('.toast--error')"));
      assert.equal(await ev("document.querySelector('.toast--error')?.innerText??''"),"");
      const next=await state();
      assert.equal(next.sessionId,edited.sessionId+1);
      if(route==="open")assert.equal(next.project.id,accounts.empty.project.id);
      if(route==="restore"){
        assert.equal(next.project.id,edited.project.id);assert.equal(next.path,path);
        assert.equal(next.dirty,true);near(next.project.render.exposure,edited.project.render.exposure);
      }
      if(route==="new"||route==="starter")isScene(next,route==="new"?"empty":"bryce");
      const hash=await sha256File(path);
      if(choice==="save"){
        assert.notEqual(hash,sha);
        const disk=JSON.parse(await readFile(path,"utf8"));
        near(disk.render.exposure,edited.project.render.exposure);
      }else assert.equal(hash,sha);
      await assert.rejects(native("new_project",{preset:"empty",...guard(edited)}),/changed|stale|session/i);
      same(next,await state());
      await history({route,decision:choice,prior,afterRecovery:await snapshot(),before:stamp(edited),after:stamp(next),hash});
    }
    assert.equal(await sha256File(target),targetHash);
  }
  data.files=await digests(workspace);
}
if(import.meta.main)await runDesktop("0.4 and 1.2 replacement, recovery and dirty decisions",qualify);
