// Delay a real, already-resolved autosave_status reply. The bridge and native
// failure path run unmodified. All fault injection stays in the test profile.
import assert from "node:assert/strict";
import {join,resolve} from "node:path";
import {mkdir,readFile,readdir,rename,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {invoke} from "../vp01/cdp.mjs";
import {desktop,options} from "./desktop.mjs";

const config=options();
assert.ok(!config.profile,"Use a new private profile");
await desktop(config,async({launch,profile,record})=>{
  const ui=await launch("response-order");
  const {ev,command,c,wait}=ui;
  const native=cmd=>invoke(c,cmd);
  const initial=await native("autosave_status");
  const root=resolve(profile,"recovery");
  assert.equal(resolve(initial.directory),root);
  await mkdir(root,{recursive:true});
  assert.deepEqual(await readdir(root),[]);
  assert.equal(initial.intervalSeconds,30);
  const saved=join(config.out,"source.studio3d");
  await command("new empty");
  await command('save "'+saved+'"');
  await command("exposure 2.45");
  const bytes=await readFile(saved);
  // A file in place of the recovery directory fails the actual native writer.
  const prior=root+".untouched";
  const fault="probe for a blocked recovery directory";
  const forceFailure=async()=>{
    await rename(root,prior);
    await writeFile(root,fault,{flag:"wx"});
    try {
      await assert.rejects(native("autosave_now"));
      const status=await native("autosave_status");
      assert.ok(status.lastError);
      await record("native-error",status);
      return status.lastError;
    }finally{
      assert.equal(await readFile(root,"utf8"),fault);
      await rename(root,root+".fault-"+Date.now());
      await rename(prior,root);
    }
  };
  const error=await forceFailure();
  const focus=()=>ev("window.dispatchEvent(new Event('focus'))");
  const failure="document.querySelector('.status-error')?.title";
  await focus();
  await wait(failure+"==="+JSON.stringify(error));
  await ui.shot("native-failure");
  const good=await native("autosave_now");
  assert.ok(good?.id);
  await focus();
  await wait("!"+failure);
  const healthy=await native("autosave_status");
  assert.equal(healthy.lastError,null);
  assert.equal(healthy.lastWriteUnixMs,good.writtenUnixMs);
  await record("retry",healthy);
  await command("exposure 2.46");
  const next=await forceFailure();
  await ev("("+function(){
    // Tauri switches from custom protocol fetch to postMessage when that
    // transport is unavailable. Delay a single resolved status callback on
    // either transport, preserving both the reply and the original callback.
    const callbacks=window.__TAURI_INTERNALS__.callbacks;
    if(!(callbacks instanceof Map)||Object.hasOwn(callbacks,"get"))
      throw Error("Tauri callback instrumentation is unavailable");
    const lookup=callbacks.get;
    Object.defineProperty(callbacks,"get",{configurable:true,value:function(id) {
      const original=lookup.call(this,id);
      if(!original)return original;
      return function(body) {
        if(!body || body.intervalSeconds!==30 || typeof body.directory!=="string" ||
           typeof body.lastError!=="string")return original(body);
        delete callbacks.get;
        performance.mark("rev3:held-status",{detail:body});
        window.addEventListener("rev3:release-status",()=>{
          original(body);
          performance.mark("rev3:sent-status",{detail:body});
        },{once:true});
      };
    }});
    window.dispatchEvent(new Event("focus"));
  }.toString()+")()");
  const old=await wait("performance.getEntriesByName('rev3:held-status')[0]?.detail");
  assert.equal(old.lastError,next);
  assert.equal(old.directory,initial.directory);
  assert.ok(await ev("!Object.hasOwn(window.__TAURI_INTERNALS__.callbacks,'get')"));
  const before=await native("project_state");
  await command("new empty",{answer:"discard"});
  const after=await native("project_state");
  assert.notEqual(after.sessionId,before.sessionId);
  await wait("!"+failure);
  const active=await native("autosave_status");
  assert.equal(active.lastError,null);
  await ev("window.dispatchEvent(new Event('rev3:release-status'))");
  await wait("performance.getEntriesByName('rev3:sent-status').length===1");
  assert.deepEqual(await ev("performance.getEntriesByName('rev3:sent-status')[0].detail"),old);
  await delay(500);
  assert.ok(!await ev(failure));
  assert.deepEqual(await readFile(saved),bytes);
  assert.equal((await native("project_state")).sessionId,after.sessionId);
  await record("replaced",{old,active,priorSession:before.sessionId,currentSession:after.sessionId,
    visibleError:(await ev(failure))??null,readyState:await c.evaluate("document.readyState")});
  await ui.shot("after-replacement");
});
