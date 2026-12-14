// Real user decisions are sent to the active WebView, never to a mocked bridge.
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdir,readFile,rename,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {invoke} from "../vp01/cdp.mjs";
import {sha256File} from "../package-windows-inputs.mjs";
import {desktop,dom,hash,options,summary} from "./desktop.mjs";

const config=options({stale:{type:"boolean"}});
const dir=join(config.out,"Édition ; Ångström");
const presets=["bryce","swiss","swiss-landcover","luxembourg-rail","fuji-labels","empty"];
const signature=s=>({
  scene:s.project.scene.objects.map(o=>[o.kind.type,o.name]),
  sources:s.project.assets.map(o=>[o.kind,o.name,o.byteSize]),
  layers:s.project.cartography.map(o=>[o.name,o.kind?.type]),
});
await desktop(config,async ({launch,record,write})=>{
  const ui=await launch("lifecycle");
  const {c,command,state,key,shot,wait,ev,click,focus}=ui;
  const query=(name,args)=>invoke(c,name,args);
  const observed={};
  await mkdir(dir);
  const dirtyPrompt=async answer=>{
    await wait("!!"+dom("dialog.dirty")+"?.open");
    assert.equal(await focus(),"dirty.cancel");
    await key("k",2);
    await key("1");
    assert.equal(await focus(),"dirty.cancel");
    if(answer==="cancel") await key("Escape");
    else await click("dirty."+answer);
    await wait("!"+dom("dialog.dirty"));
  };
  const expectedState=async pred=>{
    const limit=performance.now()+90_000;
    do{
      const s=await state();
      if(pred(s))return s;
      await delay(50);
    }while(performance.now()<limit);
    throw Error("Session did not reach expected state: "+JSON.stringify(summary(await state())));
  };
  const path=join(dir,"original.studio3d");
  await command('new empty; save "' + path + '"; exposure 1.25');
  const stale=async verb=>{
    const original=await state();
    assert.ok(original.dirty);
    const originalBytes=await sha256File(original.path);
    let concurrent;
    const value=original.project.render.exposure===1.75?1.55:1.75;
    const result=await command(verb+"; exposure 6.25",{expected:"failed",answer:async()=>{
      await shot("stale-"+verb.split(" ")[0]);
      concurrent=(await query("apply_command",{sessionId:original.sessionId,expectedSequence:original.projectSequence,
        command:{type:"setRenderSettings",render:{...original.project.render,exposure:value}}})).state;
      await dirtyPrompt("save");
    }});
    assert.equal(result.result.failedIndex,0);
    assert.equal(result.result.code,"stale");
    assert.equal(result.result.steps[1].status,"skipped");
    assert.equal(result.result.revision,concurrent.revision);
    assert.equal(result.result.projectSequence,concurrent.projectSequence);
    assert.equal(result.result.sessionId,original.sessionId);
    assert.deepEqual(result.state,concurrent);
    assert.equal(await sha256File(original.path),originalBytes);
    await click("tab-render");
    await wait("!!"+dom("render.output.exposure"));
    const displayed=await ev("Number("+dom("render.output.exposure")+".value)");
    await record("concurrent",{verb,expected:value,displayed,authoritative:summary(result.state)});
    assert.equal(displayed,value,"a rejected confirmation must refresh the inspector with the concurrent edit");
    const retry=await command("exposure 1.35");
    assert.equal(retry.state.project.render.exposure,1.35);
    assert.equal(retry.state.revision,concurrent.revision+1);
  };
  await stale("new empty");
  await stale('open "' + path + '"');
  await stale("close");
  if(config.stale)return;
  const catalog=await query("scene_presets",{availabilityOnly:true});
  await write("catalog",catalog);
  assert.deepEqual(catalog.filter(p=>p.available).map(p=>p.id),presets.slice(0,5));
  const guardFile=join(dir,"save-failure.studio3d");
  await command('save "' + guardFile + '"; exposure 1.64');
  // Replace only this own disposable file with a directory to force native Save to fail.
  await rename(guardFile,guardFile+".intact");
  await mkdir(guardFile);
  const survivor=await sha256File(guardFile+".intact");
  for(const verb of ["new empty","new bryce",'open "' + path + '"',"close"]) {
    const reply=await command(verb+"; exposure 4.12",{expected:"failed",answer:"save"});
    assert.deepEqual(reply.before,reply.after);
    assert.equal(reply.result.steps[1].status,"skipped");
    assert.equal(await sha256File(guardFile+".intact"),survivor);
  }
  await command('save "' + join(dir,"valid-copy.studio3d") + '"; exposure 1.49');
  const broken=join(dir,"broken.studio3d");
  await writeFile(broken,'{"schemaVersion":5');
  for(const source of [broken,join(dir,"missing.studio3d")]){
    const before=await state(),saved=await sha256File(before.path);
    const result=await command('open "' + source + '"; undo',{answer:"save",expected:"failed"});
    assert.deepEqual(result.state,before);
    assert.equal(await sha256File(before.path),saved);
  }
  for(const [index,id] of presets.entries()){
    const current=await state();
    const before=await sha256File(current.path);
    const cancelled=await command("new "+id,{expected:"cancelled",answer:()=>dirtyPrompt("cancel")});
    assert.deepEqual(cancelled.state,current);
    assert.equal(await sha256File(current.path),before);
    const created=await command("new "+id,{answer:()=>dirtyPrompt("save")});
    const saved=JSON.parse(await readFile(current.path,"utf8"));
    assert.equal(saved.id,current.project.id);
    assert.equal(saved.render.exposure,current.project.render.exposure);
    assert.notEqual(await sha256File(current.path),before);
    assert.equal(created.state.sessionId,current.sessionId+1);
    const expected=signature(created.state);
    assert.equal(expected.scene.filter(([kind])=>kind==="terrain").length,id==="empty"?0:1);
    observed[id]={command:expected};
    const output=join(dir,"cmd "+id+".studio3d");
    await command('save "' + output + '"; exposure 1.72');
    const original=await sha256File(output);
    for(const mode of ["cancel","discard"]){
      const prior=await state();
      await click("menu.file");await click("file.new");
      await click(id==="empty"?"new.empty":"new.preset."+id);
      await dirtyPrompt(mode);
      if(mode==="cancel")assert.deepEqual(await state(),prior);
      else {
        const after=await expectedState(s=>s && s.sessionId===prior.sessionId+1);
        observed[id].menu=signature(after);
        assert.deepEqual(observed[id].menu,expected);
      }
      assert.equal(await sha256File(output),original);
    }
    const menuFile=join(dir,"menu "+id+".studio3d");
    const prior=(await command('save "' + menuFile + '"; exposure 1.37')).state;
    const reopened=await command('open "' + output + '"',{answer:"save"});
    assert.deepEqual(signature(reopened.state),expected);
    assert.equal(reopened.state.sessionId,prior.sessionId+1);
    assert.equal(JSON.parse(await readFile(menuFile,"utf8")).render.exposure,1.37);
    await command("close");
    await wait("!!"+dom("preset-"+id));
    // Two entries dispatched within one browser task hit the actual launch guard.
    await ev("for(const key of ['"+(index+1)+"','"+(index+1)+"'])window.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}))");
    const launched=await expectedState(s=>!!s);
    assert.equal(launched.sessionId,reopened.state.sessionId+2);
    observed[id].launch=signature(launched);
    assert.deepEqual(observed[id].launch,expected);
    await wait("!!document.querySelector('.viewport')");
    assert.equal((await state()).sessionId,launched.sessionId);
    await shot("starter-"+id);
    await write("equivalence",observed);
    await record("starter",{id,signature:hash(expected),launch:summary(launched)});
    await command('save "' + join(dir,"key "+id+".studio3d") + '"; exposure 1.29');
  }
  await command("close",{answer:"discard"});
  assert.equal(await state(),null);
});
