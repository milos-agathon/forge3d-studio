import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {join,resolve} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {invoke} from "../vp01/cdp.mjs";
import {desktop,dom,hash,options,q} from "./desktop.mjs";
import {inspect,ring,unchanged} from "./mounted.mjs";

const config=options();
await desktop(config,async ({launch,profile,record,write})=>{
  const ui=await launch("semantics");
  const {c,click,key,wait,ev,command,state,shot}=ui;
  const errors=[];
  let mounted=0;
  const audit=async (name,...rings)=>{
    await ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    const result=await inspect(ui,name);
    mounted+=result.controls.length;
    errors.push(...result.errors.map(e=>name+": "+e));
    for(const id of rings) if(!await ring(ui,id))errors.push(name+": focus "+id);
    await write("audit",{mounted,errors});
    return result.controls;
  };
  const dialog=async (trigger,id)=>{
    await ev(dom(trigger)+".focus()");
    await key("Enter");await wait("!!"+dom(id)+"?.open");
    await audit(id);
    await shot(id);
    if(id==="dialog.about"){
      const credits=await ev(`[...document.querySelectorAll('.about__credits[data-about-data-credits] td:nth-child(2)')].map(e=>{
        const panel=e.closest('.modal');
        e.scrollIntoView({block:"center",behavior:"instant"});
        const r=e.getBoundingClientRect(),p=panel.getBoundingClientRect();
        return {text:e.innerText,visible:e.checkVisibility({opacityProperty:true,visibilityProperty:true})&&
          r.left>=p.left&&r.right<=p.right&&r.top>=p.top&&r.bottom<=p.bottom&&r.height>0&&
          panel.scrollWidth<=panel.clientWidth};
      })`);
      await record("credits",credits);
      assert.equal(credits.length,5);
      assert.ok(credits.every(row=>row.visible));
      const text=credits.map(row=>row.text).join("\n");
      for(const token of ["© OpenStreetMap contributors","opendatacommons.org/licenses/odbl/1-0/",
        "European Union - EU-DEM layers","Impact Observatory, Microsoft and Esri",
        "Cropped and rendered in color.","creativecommons.org/licenses/by/4.0/","SRTM","3DEP","USDA Farm Service Agency"])assert.ok(text.includes(token),token);
      await shot("about-credits");
    }
    await key("Escape");
    await wait("!"+dom(id)+"?.open");
  };
  await wait("document.querySelectorAll('.launch-presets button').length===6");
  await audit("launch","start.new","start.command","preset-empty");
  await click("start.new");
  await wait(dom("dialog.new")+"?.open");
  await audit("new","new.close","new.empty");
  await dialog("remote.open","dialog.remote");
  if(await ev("!!"+dom("datasets.dem.open")+" && !"+dom("datasets.dem.open")+".disabled"))await dialog("datasets.dem.open","dialog.datasets.dem");
  await key("Escape");await wait("!"+dom("dialog.new"));
  await ui.palette();
  await audit("palette","command-forge-input","command.atomic");
  await ui.closePalette();
  const created=await command("new empty");
  await wait("!!"+dom("tab-render"));
  await click("menu.file");
  await audit("File");
  await dialog("file.about","dialog.about");
  await click("menu.view");
  await audit("View");
  await click("view.hints");
  await key("Escape");
  await wait("document.querySelector('.app').classList.contains('app--quiet')");
  const objects=created.state.project.scene.objects;
  const cube=objects.find(o=>o.name==="Cube");
  await command("select object "+cube.id);
  for(const name of ["render","scene","light","atmosphere","map","object","animation"]){
    await click("tab-"+name);
    await wait("!!"+dom("panel."+name));
    await audit("panel-"+name,"tab-"+name,"help."+name);
    await click("help."+name);
    await wait("!document.querySelector('#panel-help').hidden");
    await shot("help-"+name);
    await click("help."+name);
    const expansion=await ev("(" + async function(panelId) {
      const panel=document.querySelector('[data-agent-id='+JSON.stringify(panelId)+']');
      const query=".inspector-section > .inspector-section__header > button.inspector-section__toggle[aria-expanded]";
      const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
      const toggles=()=>[...panel.querySelectorAll(query)].filter(button=>button.getClientRects().length);
      const id=button=>button.dataset.agentId;
      const expanded=button=>button.getAttribute("aria-expanded")==="true";
      const controls=button=>{
        const body=button.closest(".inspector-section").querySelector(":scope > .inspector-section__body");
        return body ? [...body.querySelectorAll(
          "button,input,textarea,select,summary,a[href],[role=button],[role=tab],[role=option],[role=treeitem],[role=tabpanel],[role=combobox]"
        )].filter(el=>el.getClientRects().length && getComputedStyle(el).visibility==="visible"
          && !el.closest('[aria-hidden=true]')).map(el=>el.dataset.agentId) : [];
      };
      const initial=toggles();
      const before=initial.map(button=>({id:id(button),expanded:expanded(button)}));
      let exercised=null;
      if(initial.length && initial.every(expanded)){
        const button=initial.find(candidate=>controls(candidate).length)??initial[0];
        button.click();
        await frame();
        if(expanded(button))throw new Error("Inspector toggle did not collapse: "+id(button));
        exercised=id(button);
      }
      const opened=[];
      for(let round=0;round<12;round++){
        const collapsed=toggles().filter(button=>!expanded(button));
        if(!collapsed.length)break;
        // A collapsed parent has no mounted children; later rounds reach any nested sections.
        for(const button of collapsed)button.click();
        await frame();
        for(const button of collapsed){
          if(!expanded(button))throw new Error("Inspector toggle did not expand: "+id(button));
          opened.push(id(button));
        }
      }
      return {panel:panelId,before,exercised,opened,sections:toggles().map(button=>({
        id:id(button),expanded:expanded(button),controls:controls(button),
      }))};
    } + ")(" + q("panel."+name) + ")");
    assert.ok(expansion.sections.every(section=>section.expanded),name+" still has collapsed inspector sections");
    assert.ok(!expansion.sections.length || expansion.opened.length,name+" did not exercise a section expansion");
    const expandedControls=await audit("expanded-"+name);
    const auditedIds=new Set(expandedControls.map(control=>control.id));
    for(const section of expansion.sections){
      assert.ok(auditedIds.has(section.id),section.id+" was not in the expanded accessibility tree");
      assert.ok(section.controls.every(id=>auditedIds.has(id)),section.id+" has an unaudited mounted control");
    }
    await record("panel-expansion",expansion);
  }
  await click("tab-object");
  const inspectObject=async o=>{
    await click("object."+o.id);
    await wait("window.__TAURI_INTERNALS__.invoke('project_state').then(s=>s.project.selection.includes("+q(o.id)+"))");
    await wait("!!"+dom("object."+o.id+".translation.x"));
    await audit("object-"+o.kind.type,"object."+o.id,"object."+o.id+".visibility","object."+o.id+".lock");
  };
  for(const o of objects)await inspectObject(o);
  await inspectObject(cube);
  const objectBefore=await audit("objects-before");
  const saved=join(config.out,"objects.studio3d");
  await command('save "'+saved+'"');
  const reordered=join(config.out,"reordered.studio3d");
  const fixture=JSON.parse(await readFile(saved,"utf8"));
  fixture.scene.objects.reverse();
  await writeFile(reordered,JSON.stringify(fixture));
  await command('open "'+reordered+'"');
  await click("tab-object");
  await inspectObject(cube);
  const after=await audit("objects-reordered");
  unchanged(after,objectBefore,"object.");
  const layered=(await command("layer add ramp viridis; layer add graticule; layer add plate Example")).state;
  await click("workspace.cartography");
  await wait("!!"+dom("panel.map"));
  for(const layer of layered.project.cartography) {
    await click("layer."+layer.id+".select");
    await audit("layer-"+layer.type,"layer."+layer.id+".select","layer."+layer.id+".visibility");
  }
  const last=layered.project.cartography.at(-1),id=last.id;
  const layers=await audit("layers-before");
  await click("layer."+id+".down");
  await wait("window.__TAURI_INTERNALS__.invoke('project_state').then(s=>s.project.cartography.at(-2).id==="+q(id)+")");
  const moved=await audit("layers-reordered");
  unchanged(moved,layers,"layer.");
  await click("layers.add");await audit("add-layer");
  for(const kind of ["overlay","vector"]){
    const button="datasets."+kind+".open";
    if(await ev("!!"+dom(button)+" && !"+dom(button)+".disabled"))await dialog(button,"dialog.datasets."+kind);
  }
  await click("tab-scene");
  await click("workspace.scene");
  assert.equal(await ev(dom("tab-scene")+".getAttribute('aria-selected')"),"true");
  assert.deepEqual((await state()).project.selection,[cube.id]);
  await click("workspace.cartography");
  await wait("!!"+dom("panel.map"));
  assert.equal(await ev("document.querySelector('.layerrow.is-selected')?.dataset.layerId"),id);
  await click("workspace.scene");
  await click("tab-render");
  await command("close",{expected:"cancelled",answer:async ()=>{
    await audit("confirmation","dirty.cancel","dirty.discard","dirty.save");
    await key("Escape");
  }});
  // A tick can already have saved this exact revision. An unchanged revision
  // deliberately produces no second report. Check the actual recovery file.
  const dirty=await state();
  assert.ok(dirty.dirty);
  const report=await invoke(c,"autosave_now");
  const status=await invoke(c,"autosave_status");
  const recovery=(await invoke(c,"list_recovery")).find(entry=>
    entry.projectId===dirty.project.id && entry.writtenUnixMs===status.lastWriteUnixMs);
  assert.ok(recovery?.id);
  if(report)assert.equal(recovery.id,report.id);
  assert.equal(recovery.id,recovery.writtenUnixMs+"-"+dirty.project.id+".autosave");
  assert.equal(recovery.sourcePath,dirty.path);
  const file=join(profile,"recovery",recovery.id);
  assert.equal(resolve(recovery.path),resolve(file));
  const savedRevision=JSON.parse(await readFile(file,"utf8"));
  assert.equal(savedRevision.kind,"studio3d.autosave");
  assert.equal(savedRevision.writtenUnixMs,recovery.writtenUnixMs);
  assert.equal(savedRevision.sourcePath,dirty.path);
  assert.equal(hash(savedRevision.project),hash(dirty.project));
  assert.equal(await invoke(c,"autosave_now"),null);
  await record("snapshot",{id:recovery.id,alreadySaved:report===null,revision:dirty.revision,
    projectHash:hash(dirty.project)});
  await ui.close();
  const next=await launch("recovery");
  await next.wait("!!"+dom("recovery."+recovery.id+".restore"));
  const recoveryReport=await inspect(next,"recovery");
  errors.push(...recoveryReport.errors);
  mounted+=recoveryReport.controls.length;
  await next.shot("recovery");
  const restoreId="recovery."+recovery.id+".restore";
  assert.ok(await ring(next,restoreId));
  await next.key("Enter");
  await next.wait("!!"+dom("panel.render"));
  await delay(80);
  const restored=await next.state();
  assert.equal(restored.project.id,layered.project.id);
  assert.equal(restored.path,dirty.path);
  assert.ok(restored.dirty);
  assert.equal(hash(restored.project),hash(dirty.project));
  await record("restored",{id:restored.project.id,recoveryId:recovery.id,focus:await next.focus()});
  await write("audit",{mounted,errors});
  assert.deepEqual(errors,[]);
});
