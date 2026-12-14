// Count real Tauri IPC in an isolated WebView. No mocked native replies or
// accelerated timers. A failed assertion does not discard the recovery copy.
import assert from "node:assert/strict";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {invoke} from "../vp01/cdp.mjs";
import {sha256File} from "../package-windows-inputs.mjs";
import {desktop,dom,options} from "./desktop.mjs";

const config=options({quick:{type:"boolean"}});
const monitor="("+function(){
  const name="rev3:status";
  const mark=transport=>performance.mark(name,{detail:{transport,at:performance.now()}});
  const fetch=window.fetch;
  window.fetch=function(...args){
    if(String(args[0]).split("?")[0].endsWith("/autosave_status"))mark("fetch");
    return fetch.apply(this,args);
  };
  const host=window.chrome?.webview;
  if(host?.postMessage){
    const post=host.postMessage;
    host.postMessage=function(message,...args){
      if(message?.cmd==="autosave_status"||String(message).includes('"cmd":"autosave_status"')) mark("webview");
      return post.call(this,message,...args);
    };
  }
  performance.mark("rev3:monitor");
}.toString()+")()";
await desktop(config,async({launch,record,write})=>{
  const events=[],faults=[];
  const file=join(config.out,"saved.studio3d");
  const capture=async (ui,phase,expected,fn)=>{
    const entries=()=>ui.ev("performance.getEntriesByName('rev3:status').map(e=>e.detail)");
    const metrics=async()=>Object.fromEntries((await ui.c.send("Performance.getMetrics")).metrics.map(m=>[m.name,m.value]));
    const begin=await metrics(), start=performance.now(), offset=phase==="startup"?0:(await entries()).length;
    await fn();
    await delay(310);
    const end=await metrics(),observed=(await entries()).slice(offset);
    const elapsedMs=performance.now()-start;
    const event={phase,elapsedMs,before:begin,after:end,rendererTaskMs:(end.TaskDuration-begin.TaskDuration)*1000,
      expected,observed,calls:observed.length};
    events.push(event);
    if(expected==="one or more"?observed.length<1:observed.length!==expected)faults.push(phase);
    await record("autosave",event);
    await write("status",{events,faults});
  };
  const start=async name=>{
    const ui=await launch(name);
    await ui.c.send("Performance.enable");
    await ui.c.send("Page.enable");
    await ui.c.send("Page.addScriptToEvaluateOnNewDocument",{source:monitor});
    await ui.c.send("Page.reload");
    await ui.wait("performance.getEntriesByName('rev3:monitor').length && !!"+dom("preset-empty"));
    await capture(ui,"startup","one or more",async()=>{});
    return ui;
  };
  const ui=await start("before");
  const status=await invoke(ui.c,"autosave_status");
  assert.equal(status.intervalSeconds,30);
  assert.equal((await invoke(ui.c,"list_recovery")).length,0);
  await capture(ui,"new","one or more",()=>ui.command("new empty"));
  await capture(ui,"save-as","one or more",()=>ui.command('save "'+file+'"'));
  const original=await sha256File(file);
  const idle=()=>delay(31000);
  if(!config.quick)await capture(ui,"clean idle",0,idle);
  await capture(ui,"save clean","one or more",()=>ui.command("save"));
  await capture(ui,"edit","one or more",()=>ui.command("exposure 1.65"));
  await capture(ui,"focus",1,()=>ui.ev("window.dispatchEvent(new Event('focus'))"));
  if(!config.quick)await capture(ui,"dirty idle",3,idle);
  await capture(ui,"saved","one or more",()=>ui.command("save"));
  if(!config.quick)await capture(ui,"saved idle",0,idle);
  await capture(ui,"closed","one or more",()=>ui.command("close"));
  await capture(ui,"opened","one or more",()=>ui.command('open "'+file+'"'));
  const saved=await sha256File(file);
  assert.notEqual(saved,original);
  const state=(await ui.command("exposure 2.125")).state;
  await ui.wait("window.__TAURI_INTERNALS__.invoke('list_recovery').then(rows=>rows.some(row=>row.projectId==="+JSON.stringify(state.project.id)+"))",65000);
  const [snapshot]=await invoke(ui.c,"list_recovery");
  assert.equal(snapshot.projectId,state.project.id);
  await record("ungraceful-exit",{snapshot,pid:ui.pid,saved});
  await ui.close(); // launchStudio terminates this owned process without a save.
  const next=await start("restarted");
  const restore="recovery."+snapshot.id+".restore";
  await next.wait("!!"+dom(restore));
  await next.shot("recovery");
  await next.command("new empty");
  await next.click(restore);
  await next.wait("!!"+dom("dialog.dirty"));
  await next.key("Escape");
  await next.wait("!"+dom("dialog.dirty"));
  if(!await next.ev("!!"+dom(restore)))faults.push("cancellation hid recovery");
  assert.deepEqual((await invoke(next.c,"list_recovery"))[0],snapshot);
  if(await next.ev("!!"+dom(restore))){
    await capture(next,"restore","one or more",async()=>{
      await next.click(restore);await next.click("dirty.discard");
      await next.wait("window.__TAURI_INTERNALS__.invoke('project_state').then(s=>s.project.render.exposure===2.125)");
    });
    const recovered=await next.state();
    assert.equal(recovered.project.id,state.project.id);
    assert.ok(recovered.dirty);
    assert.equal(await sha256File(file),saved);
    await next.shot("restored");
  }
  await write("status",{events,faults});
  assert.deepEqual(faults,[]);
});
