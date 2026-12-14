// Extended from the Studio F01 inspector replay. All command assertions use
// the same receipt and desktop checks as the other Rev 3 procedures.
import assert from "node:assert/strict";
import { readFile,mkdir,writeFile,cp } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {runDesktop} from "./suite.mjs";
import { sha256File } from "../package-windows-inputs.mjs";
import { resolveBudget } from "../../src/state/performanceProfile.ts";
import { previewResolutionForDistance, TERRAIN_RUNGS } from "../../src/state/terrainLadder.ts";
import { viewportDimensions } from "../../src/viewport/viewportState.ts";
import { parsePipeline, expandEditGroup } from "../../src/state/agentCommands.ts";
import { RECIPES } from "../../src/state/recipes.ts";


await runDesktop("1.3, 1.12–13, 2.2, 3.2–3 inspector and profile parity",async api=>{
const {ev,c,data,output,state,wait,submit,key}=api;
data.tabs=[];
await ev("performance.mark('forge3d:trace:display');true");
const click=async selector=>{
  const target="document.querySelector("+JSON.stringify(selector)+")";
  await wait("!!"+target+" && !"+target+".disabled");
  await ev(target+".click()");
};
async function command(text,expected="applied",atomic=false) {
  const r=await submit(text,{status:expected,atomic});
  return r.after;
}
const tabs="render scene light atmosphere map object animation".split(" ");
async function selected(id,focus=true){
  const wanted="props-tab-"+id;
  await wait("document.querySelector('.props__rail [aria-selected=true]')?.id==="+JSON.stringify(wanted)+
    (focus?" && document.activeElement?.id==="+JSON.stringify(wanted):""));
  const observed=await ev("({active:document.activeElement?.id,stored:localStorage.getItem('studio.propsTab'),"+
    "selected:[...document.querySelectorAll('.props__rail [aria-selected=true]')].map(t=>t.id),"+
    "controls:document.querySelector('.props__rail [aria-selected=true]').getAttribute('aria-controls'),"+
    "panel:document.querySelector('#props-panel[role=tabpanel]').getAttribute('aria-labelledby'),"+
    "roving:[...document.querySelectorAll('.props__rail [tabindex=\"0\"]')].map(t=>t.id)})");
  assert.deepEqual(observed.selected,[wanted]);
  assert.deepEqual(observed.roving,[wanted]);
  assert.equal(observed.controls,"props-panel");
  assert.equal(observed.panel,wanted);
  assert.equal(observed.stored,id);
  data.tabs.push(observed);
}
async function alt(index){
  await key(String(index),"Digit"+index,48+index,1);
  await selected(tabs[index-1]);
}
const content=state=>({scene:state.project.scene,render:state.project.render,layers:state.project.cartography,
  viewport:state.project.viewport});
async function checkGroups(){
  const first=await command("new swiss"), source=first.project;
  const original=structuredClone(source);
  const valid=["sun 0 -90 0","sun 360 90 1000000","zscale 0.1","zscale 50","exposure 0.05","exposure 8",
    "size 64 64","size 4096 4096","mode material","mode rendered","mode solid"];
  const invalid=["sun -0.001 0","sun 360.001 0","sun 0 -90.001","sun 0 90.001","sun 0 0 -0.001",
    "sun 0 0 1000001","zscale 0.099","zscale 50.001","exposure 0.049","exposure 8.001","size 63 64",
    "size 64 63","size 4097 64","size 64 4097","size 64.1 64","mode bogus","preset missing"];
  for(const name of ["shadows","fog","water","clouds"]){
    valid.push(name+" on",name+" off");
    invalid.push(name+" maybe");
  }
  for(const recipe of RECIPES){
    const alias="preset "+recipe.id.replace(/[A-Z]/g,x=>"-"+x.toLowerCase());
    const canonical="preset "+recipe.id;
    valid.push(alias,canonical);
    assert.deepEqual(expandEditGroup(source,parsePipeline(alias)),expandEditGroup(source,parsePipeline(canonical)));
  }
  for(const text of valid) assert.ok(expandEditGroup(source,parsePipeline(text,true)).command.commands.length);
  for(const text of invalid) assert.throws(()=>parsePipeline(text,true));
  for(const [type,verb] of [["light","sun 315 20"],["terrain","zscale 1.2"]]){
    const copy=structuredClone(source);
    const target=copy.scene.objects.find(o=>o.kind.type===type);
    copy.selection=[];
    copy.scene.objects=copy.scene.objects.filter(o=>o.kind.type!==type);
    assert.throws(()=>expandEditGroup(copy,parsePipeline(verb)));
    copy.scene.objects.push(target,{...structuredClone(target),id:crypto.randomUUID()});
    assert.throws(()=>expandEditGroup(copy,parsePipeline(verb)));
    for (const t of copy.scene.objects.filter(o=>o.kind.type===type)){
      copy.selection=[t.id];
      assert.equal(expandEditGroup(copy,parsePipeline(verb)).command.commands[0].id,t.id);
    }
  }
  assert.deepEqual(source,original);
  data.boundaries={valid,invalid};
  const group="preset outdoor-sun; zscale 1.75; sun 305 37 2; mode material; exposure 1.6; size 640 480; shadows on; fog on; water on; clouds on";
  const edited=await command(group);
  assert.equal(edited.revision,first.revision+1);
  const p=edited.project;
  const r=p.render;
  assert.deepEqual([r.width,r.height,r.shadows,r.fog.enabled,r.water.enabled,r.clouds.enabled,p.viewport.mode],
    [640,480,true,true,true,true,"material"]);
  assert.ok(Math.abs(r.exposure-1.6)<1e-5);
  assert.equal(p.scene.objects.find(o=>o.kind.type==="terrain").kind.zScale,1.75);
  assert.equal(p.scene.objects.find(o=>o.kind.type==="light").kind.intensity,2);
  assert.deepEqual(content(await command("undo")),content(first));
  assert.deepEqual(content(await command("redo")),content(edited));
  const mixed="exposure 2; cam snap top; exposure 3";
  assert.throws(()=>parsePipeline(mixed,true));
  const atomicBefore=await state();
  await command(mixed,"failed",true);
  assert.deepEqual(await state(),atomicBefore);
  const split=await command(mixed);
  assert.equal(split.revision,atomicBefore.revision+2);
  assert.equal(split.project.render.exposure,3);
  assert.equal((await command("undo")).project.render.exposure,2);
  assert.deepEqual(content(await command("undo")),content(edited));
  data.groups={initial:first.revision,group:edited.revision,afterRedo:atomicBefore.revision,split:split.revision,passed:true};
  await writeFile(join(output,"groups.json"),JSON.stringify(data,null,2));
}
async function checkProfiles(){
  const menu=async()=> {
    await ev("[...document.querySelectorAll('.menu__button')].find(b=>b.innerText==='View').click()");
    await wait("!!document.querySelector('.menu__profile-detail')");
  };
  await c.send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
  await command("new swiss");
  await click("#workspace-tab-scene");
  const terrain=(await state()).project.scene.objects.find(o=>o.kind.type==="terrain");
  await click('[data-agent-id="object.'+terrain.id+'"]');
  await alt(6);
  data.profiles=[];
  for(const renderer of ["forge3d-web","Compatibility editor"]){
    await menu();
    await ev("[...document.querySelectorAll('[role=menuitemradio]')].find(b=>b.innerText.startsWith("+JSON.stringify(renderer)+")).click()");
    await wait("document.querySelector('[data-viewport-backend]')?.innerText.toLowerCase().includes("+
      JSON.stringify(renderer.split(" ")[0].toLowerCase())+")");
    const initial=await state();
    for (const tier of ["auto","eco","high"]){
      const eco=tier==="eco";
      const expected=eco
        ? [1,1024,180000,640000,30000,[64,96,160],384*1024**2,"low-power"]
        : [2,2048,2500000,2500000,0,[96,160,256],1024**3,"high-performance"];
      const budget=resolveBudget(tier);
      assert.deepEqual([budget.maxDpr,budget.drape,budget.motionPixels,budget.idlePixels,budget.timeout,
        budget.rungs,budget.runtimeBytes,budget.power],expected);
      await menu();
      await click("[data-agent-id=profile-"+tier+"]");
      await wait("document.querySelector('.app').dataset.profile==='"+(eco?"eco":"high")+"'");
      await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'");
      await wait("!/Starting|Preparing|Loading/.test(document.querySelector('[data-viewport-backend]')?.innerText)");
      const remote=[150,75,25].map(radius=>budget.rungs[TERRAIN_RUNGS.indexOf(previewResolutionForDistance(radius,100))]);
      assert.deepEqual(remote,expected[5]);
      const dimensions=viewportDimensions(800,600,3,budget.maxDpr);
      assert.equal(dimensions.pixelRatio,expected[0]);
      await menu();
      const observed=await ev(`({
        requested:localStorage.getItem('studio.performance.tier'),
        effective:document.querySelector('.app').dataset.profile,
        reason:document.querySelector('.menu__profile-detail').innerText,
        selected:document.querySelector('[data-agent-id^=profile-][aria-checked=true]').dataset.agentId,
        backend:document.querySelector('[data-viewport-backend]').innerText,
        motion:getComputedStyle(document.querySelector('.props__tab')).transitionDuration,
        grid:document.querySelector('#props-panel').textContent.match(/Solid mesh[^\\n]{0,40}/i)?.[0]
      })`);
      console.log(observed);
      assert.equal(observed.requested,tier);
      assert.equal(observed.selected,"profile-"+tier);
      assert.ok(observed.reason.includes("DPR ≤ "+expected[0]+"× · drapes ≤ "+expected[1]+" px"));
      assert.ok(observed.reason.includes(tier==="auto"?"qualification is pending":"Manual preview setting"));
      for (const part of [expected[5].join(" / "), expected[7], (expected[6]/1024**2)+" MiB",
        "Overlay cache ≤ "+(eco?"1 · 32":"4 · 256")+" MiB",eco?"30 s outside Rendered mode":"Idle timer off",
        "Local grid "+(eco?64:96)+" (requested 96, max "+(eco?64:256)+")",
        eco?"180,000 / 640,000":"2,500,000 / 2,500,000","Export settings stay unchanged"])
        assert.ok(observed.reason.includes(part),part);
      assert.ok(parseFloat(observed.motion)<=0.00001);
      const grid=eco?64:96;
      assert.ok(observed.grid?.includes(grid+" × "+grid));
      assert.deepEqual(content(await state()),content(initial));
      assert.ok(observed.backend.toLowerCase().includes(renderer.split(" ")[0].toLowerCase()));
      data.profiles.push({renderer,tier,budget,observed,remote,dimensions});
      await key("Escape","Escape",27);
    }
  }
  // A preference above Eco's cap must survive switching tiers, a reload,
  // and a second menu change without altering the project.
  const baseline=await state();
  const gridSelector=JSON.stringify('[data-agent-id="terrain.'+terrain.kind.asset+'.resolution"]');
  await wait("!!document.querySelector("+gridSelector+")");
  await ev(`(()=>{
    const input=document.querySelector(${gridSelector});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"224");
    input.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  await wait("localStorage.getItem('studio.performance.grid')==='224'");
  for(const requested of ["eco","auto","high"]) {
    await command("perf "+requested);
    await wait("localStorage.getItem('studio.performance.tier')==="+JSON.stringify(requested));
    await c.send("Page.reload");
    await wait("!!document.querySelector('.viewport') && !!document.querySelector('.app')");
    await menu();
    const effective=await ev("document.querySelector('.menu__profile-detail').innerText");
    assert.ok(effective.includes("Local grid "+(requested==="eco"?64:224)+" (requested 224"));
    assert.ok(effective.includes("Effective "+(requested==="eco"?"Eco":"High")));
    assert.equal(await ev("localStorage.getItem('studio.performance.grid')"),"224");
    assert.deepEqual(content(await state()),content(baseline));
    data.observations.push({requested,effective});
    await key("Escape","Escape",27);
  }
  await writeFile(join(output,"profiles.json"),JSON.stringify(data,null,2));
}
async function checkOperations(){
  const fixtures=join(api.workspace,"protected");
  await cp(join("docs","vp18-fixtures"),fixtures,{recursive:true});
  const file=join(fixtures,"A.studio3d");
  const doc=JSON.parse(await readFile(file));
  const [protectedObject,,valid,locked]=doc.scene.objects;
  locked.locked=true;
  locked.name=valid.name;
  const [base,labels]=doc.cartography;
  labels.name=base.name;
  await writeFile(file,JSON.stringify(doc));
  const before=await sha256File(file);
  const first=await command('open "' + file.replaceAll("\\","/") + '"');
  assert.ok(first.terrainCompatibility.saveRequiresCopy);
  const ids=s=>s.project.scene.objects.map(o=>o.id);
  const layers=s=>s.project.cartography.map(o=>o.id);
  const reject=async text=>{
    const before=await state();
    assert.deepEqual(await command(text,"failed"),before);
  };
  for(const thing of [protectedObject,locked,valid]){
    const after=await command("select object "+thing.id);
    assert.deepEqual(after.project.selection,[thing.id]);
    if(thing!==valid)for(const verb of ["delete","duplicate"])await reject(verb+" "+thing.id);
  }
  for(const verb of ["select object","delete","duplicate"])await reject(verb+' "'+valid.name+'"');
  for(const verb of ["select layer","layer remove","layer visibility"])
    await reject(verb+' "'+base.name+'"'+(verb.endsWith("visibility")?" off":""));
  const initial=await state();
  const added=await command("duplicate "+valid.id+" Copy");
  const copy=added.project.scene.objects.find(o=>o.name==="Copy");
  assert.ok(copy && !ids(initial).includes(copy.id));
  const order=ids(initial);
  order.splice(order.indexOf(valid.id)+1,0,copy.id);
  assert.deepEqual(ids(added),order);
  assert.deepEqual(added.project.selection,[copy.id]);
  const cycle=async (start,end)=>{
    assert.deepEqual(content(await command("undo")),content(start));
    assert.deepEqual(content(await command("redo")),content(end));
  };
  await cycle(initial,added);
  const deleted=await command("delete "+copy.id);
  assert.deepEqual(ids(deleted),ids(initial));
  assert.ok(!deleted.project.selection.includes(copy.id));
  await cycle(added,deleted);
  await reject("delete "+copy.id);
  await click("#workspace-tab-cartography");
  await command("select layer "+labels.id);
  assert.equal(await ev("document.querySelector('.layerrow.is-selected').dataset.layerId"),labels.id);
  const changed=await command("layer visibility "+labels.id+" off");
  assert.deepEqual(layers(changed),layers(initial));
  assert.equal(changed.project.cartography[1].visible,false);
  await cycle(deleted,changed);
  const removed=await command("layer remove "+labels.id);
  assert.deepEqual(layers(removed),[base.id]);
  assert.equal(await ev("document.querySelector('.layerrow.is-selected')===null"),true);
  await cycle(changed,removed);
  await reject("select layer "+labels.id);
  assert.equal(await sha256File(file),before);
  data.operations={objects:ids(first),duplicate:copy.id,order,layers:layers(initial),protectedHash:before,passed:true};
  await writeFile(join(output,"operations.json"),JSON.stringify(data,null,2));
}
async function run(focusCase){
  if(focusCase==="operations")return checkOperations();
  if(focusCase==="groups")return checkGroups();
  if(focusCase==="profiles")return checkProfiles();
  if(focusCase==="empty"){
    await command("new empty");
    await alt(5);
    data.emptyFallback=await ev("document.querySelector('#props-panel').innerText");
    assert.match(data.emptyFallback,/no terrain/i);
    await click("#workspace-tab-cartography");
    await selected("map",false);
    await alt(4);
    await click("#workspace-tab-scene");
    await selected("atmosphere",false);
    await writeFile(join(output,"empty.json"),JSON.stringify(data,null,2));
    return;
  }
  await command("new swiss");
  await click("#workspace-tab-scene");
  await wait("!!document.querySelector('.tree-row')");
  const light=(await state()).project.scene.objects.find(o=>o.kind.type==="light"&&o.kind.kind==="directional");
  await click('[data-agent-id="object.'+light.id+'"]');
  await wait("!!document.querySelector('.tree-row.is-selected')");
  for(let i=1;i<=7;i++) await alt(i);
  for(const [keyName,vk,id] of [["ArrowRight",39,"render"],["ArrowLeft",37,"animation"],["Home",36,"render"],["End",35,"animation"]]){
    await key(keyName,keyName,vk);
    await selected(id);
  }
  await key("n","KeyN",78);
  await wait("!document.querySelector('.props__rail')");
  await alt(6);
  assert.deepEqual((await state()).project.selection,[light.id]);
  await click("#workspace-tab-cartography");
  await selected("map",false);
  data.mapFallback=await ev("document.querySelector('#props-panel').innerText.slice(0,400)");
  assert.match(data.mapFallback,/Map layers[\s\S]*Terrain relief/i);
  await command("layer add graticule");
  await click(".layerrow__main");
  const layer=await ev("document.querySelector('.layerrow.is-selected').dataset.layerId");
  await alt(2);
  await click("#workspace-tab-scene");
  await selected("scene",false);
  assert.deepEqual((await state()).project.selection,[light.id]);
  await click("#workspace-tab-cartography");
  await selected("map",false);
  assert.equal(await ev("document.querySelector('.layerrow.is-selected').dataset.layerId"),layer);
  await alt(1);
  await click("#workspace-tab-scene");
  await selected("render",false);
  assert.deepEqual((await state()).project.selection,[light.id]);
  data.workspace={layer,object:light.id,passed:true};
  await writeFile(join(output,"inspector.json"),JSON.stringify(data,null,2));
  await alt(3);
  await wait("!!document.querySelector('.solar-position input[type=datetime-local]')");
  const initial=await state();
  const iso=await ev(`(()=>{
    const input=document.querySelector('.solar-position input[type=datetime-local]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'2024-02-29T13:00');
    input.dispatchEvent(new Event('input',{bubbles:true}));
    return new Date(input.value).toISOString();
  })()`);
  await click(".solar-position button");
  await wait("document.querySelector('.solar-position').innerText.includes('Azimuth')");
  const direct=await state();
  assert.notDeepEqual(direct.project.scene,initial.project.scene);
  data.solar={iso,angles:await ev("document.querySelector('.solar-position .hint').innerText")};
  assert.deepEqual(content(await command("undo")),content(initial));
  const equivalent=await command("solar 0 0 "+iso);
  assert.deepEqual(content(equivalent),content(direct));
  await command("undo");
  const shifted=new Date(Date.parse(iso)+3600000).toISOString().replace(".000Z","+01:00");
  assert.deepEqual(content(await command("solar 0 0 "+shifted)),content(direct));
  await command("undo");
  for(const input of ["solar 0 0 2023-02-29T13:00:00Z","solar 0 0 2024-02-29T13:00:00",
    "solar 90.01 0 "+iso,"solar -90.01 0 "+iso,"solar 0 180.01 "+iso,"solar 0 -180.01 "+iso,"map-look missing-name"]){
    assert.deepEqual(content(await command(input,"failed")),content(initial));
  }
  for(const coords of ["90 180","-90 -180"]){
    await command("solar "+coords+" "+iso);
    assert.deepEqual(content(await command("undo")),content(initial));
  }
  await click("#workspace-tab-cartography");
  await click(".layerrow:last-child .layerrow__main");
  await alt(5);
  await ev("[...document.querySelectorAll('#props-panel button')].find(b=>b.innerText.trim()==='Map look').click()");
  await wait(async()=>JSON.stringify(content(await state()))!==JSON.stringify(content(initial)),5000);
  await delay(200);
  const look=await state();
  assert.notDeepEqual(content(look),content(initial));
  assert.deepEqual(content(await command("undo")),content(initial));
  const palette=await command("map-look");
  assert.deepEqual(content(palette),content(look));
  for(const old of initial.project.scene.objects.filter(o=>o.kind.type==="light")){
    const updated=palette.project.scene.objects.find(o=>o.id===old.id);
    assert.deepEqual(updated.kind,old.kind);
    if(old.id!==light.id)assert.deepEqual(updated,old);
  }
  assert.deepEqual(content(await command("undo")),content(initial));
  data.solar.passed=true;
  await writeFile(join(output,"solar.json"),JSON.stringify(data,null,2));
}
for(const focusCase of (api.cases.length?api.cases:["operations","groups","empty","workspace","profiles"])){
  if((await state()))await submit("close",{decision:(await state()).dirty?"discard":undefined});
  await run(focusCase);
  await api.screenshot("complete-"+focusCase);
}
});
