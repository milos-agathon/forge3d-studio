// Real process restarts. The app and WebView2 profiles are private to the run.
import assert from "node:assert/strict";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {desktop,dom,options,summary} from "./desktop.mjs";
import {sha256File} from "../package-windows-inputs.mjs";

const opt=options();
assert.ok(!opt.profile);
const frozen={};
const file=join(opt.out,"unchanged.studio3d");
const quote=path=>'"'+path+'"';
const env={FORGE3D_STUDIO_PYTHON:join(opt.out,"absent-python.exe"),FORGE3D_VERIFY_WHEEL:"",
  PYTHONPATH:"",PATH:"C:\\Windows\\System32"};
const preference="localStorage.getItem('studio.performance.tier')";
const effective=tier=>tier==="eco"?"eco":"high";
const label={auto:"Auto",eco:"Eco",high:"High"};
await desktop(opt,async({launch,write,record})=>{
  const inspect=async(ui,requested,name)=>{
    const {ev,state,wait,click,shot,key}=ui;
    const before=await state();
    const effectiveTier=await ev("document.querySelector('.app').dataset.profile");
    assert.equal(effectiveTier,effective(requested));
    assert.equal(await ev(dom("status-perf-tier")+".textContent"),requested==="auto"?"Auto · High":label[requested]);
    await click("menu.view");
    const text=await wait(dom("profile.limits")+"?.innerText");
    assert.ok(text.includes("Requested "+label[requested]+" · Effective "+label[effectiveTier]),text);
    const checked=await ev("[...document.querySelectorAll('[data-agent-id^=\"profile-\"][aria-checked=true]')].map(e=>e.dataset.agentId)");
    assert.deepEqual(checked,["profile-"+requested]);
    const limits=requested==="eco"
      ?["1×","1024 px","Local grid 64","64 / 96 / 160","180,000 / 640,000","384 MiB","30 s","low-power"]
      :["2×","2048 px","Local grid 96","96 / 160 / 256","2,500,000 / 2,500,000","1024 MiB","off","high-performance"];
    for(const limit of limits)assert.ok(text.includes(limit),limit+" missing from "+text);
    assert.ok(text.includes(requested==="auto"?"pending":"Manual"));
    const stored=await ev(preference);
    const stateLabel=await ev(dom("status.engine")+".dataset.engineReadiness");
    await shot(name);
    await key("Escape");
    assert.deepEqual(await state(),before);
    const result={requested,stored,effectiveTier,checked,text,pid:ui.pid,before:summary(before),stateLabel};
    await record("profile",result);
    return result;
  };
  let ui=await launch("absent",{env});
  await ui.wait("!!"+dom("preset-empty")+" && !"+dom("preset-empty")+".disabled");
  await ui.wait(dom("status.engine")+".dataset.engineReadiness==='missing' && "+dom("status.engine")+".textContent==='No engine'",90000);
  const initial=await inspect(ui,"auto","no-engine");
  assert.equal(initial.stored,null);
  assert.equal(await ui.state(),null);
  // A repeated launch keystroke, the IME and the New dialog cannot create work.
  for(const key of ["1","2","3","4","5","6"]){
    await ui.ev("window.dispatchEvent(new KeyboardEvent('keydown',{key:"+JSON.stringify(key)+",isComposing:true,bubbles:true}))");
    await ui.key(key,0,{autoRepeat:true});
  }
  await delay(250);
  assert.equal(await ui.state(),null);
  await ui.click("start.new");
  await ui.wait("!!"+dom("dialog.new")+"?.open");
  for(const digit of "123456")await ui.key(digit);
  assert.equal(await ui.state(),null);
  await ui.key("Escape");
  await ui.wait("!"+dom("dialog.new"));
  await ui.key("6");
  await ui.wait("!!document.querySelector('.viewport')");
  const live=await ui.state();
  assert.equal(live.sessionId,1);
  assert.ok(!live.project.scene.objects.some(o=>o.kind.type==="terrain"));
  await ui.command("size 368 206; exposure 1.53; save "+quote(file));
  const saved=await ui.state();
  assert.equal(saved.dirty,false);
  const sha=await sha256File(file);
  const processes=new Set([ui.pid]);
  for(const tier of ["eco","high","auto"]){
    const before=await ui.state();
    await ui.click("menu.view");await ui.click("profile-"+tier);
    await ui.wait(preference+"==="+JSON.stringify(tier));
    const set=await inspect(ui,tier,"set-"+tier);
    assert.deepEqual(await ui.state(),before);
    assert.equal(await sha256File(file),sha);
    // Allow Chromium to flush its private local storage before process death.
    await delay(1500);
    ui=await launch("restart-"+tier,{env});
    assert.ok(!processes.has(ui.pid));processes.add(ui.pid);
    const restart=await inspect(ui,tier,"restart-"+tier);
    assert.equal(restart.stored,tier);
    await ui.command("open "+quote(file));
    const restored=await ui.state();
    assert.deepEqual(restored.project.render,saved.project.render);
    assert.deepEqual(restored.project.scene,saved.project.scene);
    assert.equal(await sha256File(file),sha);
    frozen[tier]={set,restart,restored:summary(restored)};
  }
  await ui.ev("localStorage.setItem('studio.performance.tier','unexpected-tier')");
  await delay(1500);
  ui=await launch("unknown",{env});
  const unknown=await inspect(ui,"auto","unknown-tier");
  assert.equal(unknown.stored,"unexpected-tier");
  await ui.command("open "+quote(file));
  assert.equal(await sha256File(file),sha);
  assert.deepEqual((await ui.state()).project.render,saved.project.render);
  await write("profiles",{initial,frozen,unknown,source:sha,passed:true});
});
