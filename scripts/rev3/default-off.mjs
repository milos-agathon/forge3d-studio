// Deliberately separate from default-off.ps1. This inspection launch uses
// the temporary WebView2 test transport, so it cannot prove socket absence.
import assert from "node:assert/strict";
import {runDesktop,query} from "./suite.mjs";
import {createCommandHarness} from "./command-harness.mjs";
import {registry} from "../../src/state/agentCommands.ts";
import {setTimeout as delay} from "node:timers/promises";
import {visible} from "./camera.mjs";
function inspect() {
  const pattern=/^(?:forge3d|__forge3d|studioAgent|studioAutomation|studioCommands|commandHarness|studioBridge|__studio|__playwright)/i;
  const exposed=Object.getOwnPropertyNames(globalThis).filter(key=>pattern.test(key));
  const names=["getState","exec","list","help","createCommandHarness","invoke"];
  const methods=names.filter(name=>typeof globalThis[name]==="function");
  return {exposed,methods,measurements:performance.getEntriesByName("forge3d:command:parse").length,
    marks:performance.getEntriesByType("mark").filter(e=>e.name.startsWith("forge3d:display:")).length,
    tier:document.querySelector(".app")?.dataset.profile,stored:localStorage.getItem("studio.performance.tier")};
}
await runDesktop("2.5–6, 3.3 and 4.4 packaged default and fallback",async api=>{
  const {ev,state,wait,submit,click,data,ui}=api;
  assert.equal(data.dev,false,"A development server contains diagnostic globals");
  const check=async stage=>{
    const report=await ev("("+inspect.toString()+")()");
    data.observations.push({stage,...report});
    await ui.record("defaults",{stage,...report});
    assert.deepEqual(report.exposed,[]);assert.deepEqual(report.methods,[]);
    assert.equal(report.tier,"high");assert.equal(report.measurements,0);
    assert.ok(report.stored===null||report.stored==="auto");
    return report;
  };
  assert.equal((await check("initial")).marks,0);
  const created=await submit("new bryce; exposure 1.18");
  // The Bryce camera recipe is a batch applied before the exposure edit.
  assert.equal(created.after.revision,2);
  assert.equal(created.receipt.completedGroups,2);
  assert.ok(Math.abs(created.after.project.render.exposure-1.18)<1e-5);
  assert.equal((await check("project")).marks,0);
  const invalid=["eval 1","javascript:1","evaluate 1","exposure 2; eval 1"];
  for(const text of invalid){
    const r=await submit(text,{status:"failed"});
    assert.equal(r.receipt.code,"invalid");
    assert.equal(r.receipt.completedGroups,0);
    assert.deepEqual(r.before,r.after);
  }
  const harness=createCommandHarness({read:async()=>({session:await state()}),
    execute:()=>assert.fail("External execution must remain unavailable")},registry.map(e=>e.id));
  for(const text of invalid)await assert.rejects(harness.exec({version:1,text}),{code:"invalid"});
  await assert.rejects(harness.exec({version:1,text:"exposure 2",evaluate:"1"}),{code:"invalid"});
  await assert.rejects(harness.exec({version:1,text:"exposure 2; render"}),{code:"permission_denied"});
  await assert.rejects(harness.exec({version:1,text:"exposure 2; save D:/no-grant.studio3d"}),{code:"permission_denied"});
  assert.deepEqual(await state(),created.after);
  await ev("performance.mark('forge3d:trace:display');true");
  await submit("close",{decision:"discard"});
  await submit("new bryce");
  await click("menu.view");await click("view.renderer.compatibility");
  await wait("document.querySelector('[data-viewport-backend]').textContent.includes('compatibility')");
  const current=await visible(api);
  assert.equal(current.backend,"compatibility");assert.equal(current.eco,false);
  const before=await state();
  const maxDpr=await ev("devicePixelRatio");
  for(const memory of [null,4,8]){
    const signals=await ev("(()=>{Object.defineProperty(navigator,'deviceMemory',{value:"+JSON.stringify(memory)+",configurable:true});"+
      "for(let i=0;i<5;i++)dispatchEvent(new Event('memorypressure'));dispatchEvent(new Event('resize'));"+
      "return {reported:navigator.deviceMemory,adapter:!!navigator.gpu}})()");
    await delay(350);
    const report=await check("simulated device memory "+memory);
    assert.equal(signals.reported,memory);
    assert.ok(report.marks>0);
    assert.equal(await ev(query("status-perf-tier")+".textContent"),"Auto · High");
    assert.deepEqual(await state(),before);
    await ui.record("simulated",{memory,signals,maxDpr});
  }
  // Continued operation on a first-party manual tier proves the fallback
  // remains useful. No policy changes from the synthetic signals are allowed.
  await submit("perf eco");
  await wait("document.querySelector('.app').dataset.profile==='eco'");
  await submit("perf auto");
  await wait("document.querySelector('.app').dataset.profile==='high'");
  await check("manual then auto");
  assert.deepEqual(await state(),before);
  await ui.shot("auto-high");
});
