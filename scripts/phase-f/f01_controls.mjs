import assert from "node:assert/strict";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {runDesktop, query, stamp} from "./desktop_probe.mjs";

const interactive = "a[href],input,select,button,textarea,summary,[role=treeitem],[role=button],[role=option],[role=tab],[role=menuitem],[role=menuitemradio],[tabindex]";
const ids = items=>items.map(item=>item.id).sort();
await runDesktop("semantic IDs, focus and keyboard routing",async api=>{
  const {c,ev,wait,click,focus,escape,enter,submit,key,state,data,output,screenshot,closePalette}=api;
  const active = ()=>ev("document.activeElement?.dataset.agentId");
  const isModal = "!!document.querySelector('dialog[open]')";
  const menus = "!!document.querySelector('[role=menu]')";
  const tab = ()=>key("Tab","Tab",9);
  const slash = ()=>key("/","Slash",191);
  const k = ()=>key("k","KeyK",75,2);
  const alt = index=>key(String(index),"Digit"+index,48+index,1);
  const names=[];
  await c.send("Accessibility.enable");
  await c.send("DOM.enable");
  async function inventory(label) {
    await delay(110);
    const rows = await ev("(()=>{ const modal=document.activeElement?.closest('dialog[open]')??document.querySelector('dialog[open]');"+
      "const root=modal??document;return [...root.querySelectorAll("+JSON.stringify(interactive)+")].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility==='visible'&&!e.closest('[inert]')).map(e=>({"+
      "id:e.dataset.agentId,tag:e.localName,label:e.getAttribute('aria-label')||e.title||e.innerText?.trim()?.slice(0,80),"+
      "focusable:e.tabIndex>=0,disabled:!!e.disabled,objectId:e.closest('[data-object-id]')?.dataset.objectId,"+
      "layerId:e.closest('[data-layer-id]')?.dataset.layerId}))})()");
    const descriptors=new Map();
    function visit(node) {
      const props=node.attributes??[];
      for(let i=0;i<props.length;i+=2)if(props[i]==="data-agent-id")descriptors.set(props[i+1],node.backendNodeId);
      for(const child of node.children??[])visit(child);
    }
    visit((await c.send("DOM.getDocument",{depth:-1})).root);
    const tree=(await c.send("Accessibility.getFullAXTree")).nodes;
    const ax=new Map(tree.filter(n=>!n.ignored).map(n=>[n.backendDOMNodeId,n]));
    for(const row of rows){
      const entry=ax.get(descriptors.get(row.id));
      row.role=entry?.role?.value;
      row.name=entry?.name?.value?.trim();
    }
    const issues=rows.filter(r=>!r.id||!r.role||!r.name||rows.filter(v=>v.id===r.id).length>1);
    data.observations.push({label,rows,issues});
    await writeFile(join(output,"controls.json"),JSON.stringify(data.observations,null,2));
    console.log("controls",label,rows.length,"issues",issues.map(i=>[i.id,i.tag,i.label?.slice(0,20)]));
    assert.ok(rows.length>0,label);
    names.push(...issues.map(r=>({label,...r})));
    return rows;
  }
  async function palette(route,opener) {
    await focus("open-command-forge");
    await opener();
    await wait("document.activeElement?.dataset.agentId==='command-forge-input'");
    await inventory(route);
    await key("ArrowDown","ArrowDown",40);
    await wait(query("command-forge-input")+".hasAttribute('aria-activedescendant')");
    await enter();
    await wait(query("command-forge-input")+".value.length>0");
    assert.equal(await api.readReceipt(),null);
    await escape();
    await wait("!"+isModal);
    assert.equal(await active(),"open-command-forge");
  }
  async function menu(item) {
    await click("menu.file");
    await click("file."+item);
    await wait(isModal);
  }
  const checkPrompt = async (label,length=14)=>{
    await inventory(label);
    for(let i=0;i<length;i++){
      await tab();
      const ok=await ev("!!document.activeElement?.closest('dialog[open]')");
      assert.ok(ok,"Tab escaped "+label);
    }
    for(let i=0;i<length;i++){
      await key("Tab","Tab",9,8);
      assert.ok(await ev("!!document.activeElement?.closest('dialog[open]')"),"Shift+Tab escaped "+label);
    }
    const before=stamp(await state());
    for(const opener of [k,slash,()=>key("6","Digit6",54)])await opener();
    assert.equal(await ev("!!document.querySelector('.command-forge[open]')"),false);
    assert.deepEqual(stamp(await state()),before);
  };
  await wait("!!"+query("preset-empty"));
  const launch = await inventory("start");
  assert.equal(launch.filter(r=>r.id?.startsWith("preset-")).length,6);
  await palette("launch Ctrl+K",k);
  await palette("launch slash",slash);
  await menu("about");
  await checkPrompt("about",4);
  data.about=await screenshot("about");
  await escape();
  await wait("!"+isModal);
  await click("start.new");
  await wait(isModal);
  await checkPrompt("new");
  await click("remote.open");
  await wait("document.querySelectorAll('dialog[open]').length===2");
  await checkPrompt("remote",5);
  await focus("remote.url");
  await slash();
  await k();
  assert.equal(await active(),"remote.url");
  await escape();
  await wait("document.querySelectorAll('dialog[open]').length===1",2500);
  await escape();await wait("!"+isModal);
  await click("menu.view"); await inventory("view");
  await click("view.hints"); await wait("!!document.querySelector('.app--quiet')");
  await c.send("Page.reload");
  await wait("!!document.querySelector('.app--quiet') && !!"+query("preset-empty"));
  assert.equal(await ev("localStorage.getItem('studio.ui.hints')"),"off");
  await focus("open-command-forge");
  await key("F1","F1",112);
  await wait("document.querySelector('.keyboard-help')?.textContent.includes('Command Forge')");
  await escape();
  assert.equal(await ev("!!document.querySelector('.keyboard-help')"),false);
  await key("6","Digit6",54);
  await wait("!!document.querySelector('.viewport')");
  const initial=await state();
  await palette("project Ctrl+K",k);
  await palette("project slash",slash);
  await k();
  await wait("!!document.querySelector('.command-forge[open]')");
  await c.send("Input.imeSetComposition",{text:"test",selectionStart:4,selectionEnd:4});
  await c.send("Input.dispatchKeyEvent",{type:"rawKeyDown",key:"Enter",code:"Enter",windowsVirtualKeyCode:229});
  await c.send("Input.dispatchKeyEvent",{type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:229});
  assert.equal(await api.readReceipt(),null);
  await c.send("Input.imeSetComposition",{text:"",selectionStart:0,selectionEnd:0});
  await closePalette();
  const invalid=await submit("exposure NaN",{status:"failed",keep:true,byKey:true});
  assert.ok(invalid.view.length>0);
  assert.equal(await ev("document.querySelector('#command-result').getAttribute('aria-live')"),"polite");
  assert.equal(await ev(query("command-forge-input")+".getAttribute('aria-describedby')"),"command-result");
  data.validation=await screenshot("validation");
  await closePalette();
  assert.deepEqual(stamp(await state()),stamp(initial));
  for (const [i,name] of ["render","scene","light","atmosphere","map","object","animation"].entries()){
    await alt(i+1);
    await wait("document.getElementById('props-tab-"+name+"')?.getAttribute('aria-selected')==='true'");
    await inventory("tab-"+name);
  }
  const tree=initial.project.scene.objects;
  const mesh=tree.find(o=>o.kind.type==="mesh");
  for (const obj of tree) {
    await focus("object."+obj.id); await enter();
    await wait(async()=> (await state()).project.selection.includes(obj.id));
    await alt(6);
    await wait(query("object."+obj.id+".identity.name"));
    await inventory("object-"+obj.kind.type);
  }
  await click("object."+mesh.id);
  await wait(query("object."+mesh.id+".identity.name"));
  const nameInput="object."+mesh.id+".identity.name";
  const beforeEscape=await state();
  await focus(nameInput); await slash();
  assert.equal(await active(),nameInput);
  assert.ok((await ev(query(nameInput)+".value")).includes("/"));
  await escape();
  await delay(110);
  const afterEscape=await state();
  assert.equal(afterEscape.historyLen,beforeEscape.historyLen,"Escape must discard the draft");
  assert.equal(afterEscape.project.scene.objects.find(o=>o.id===mesh.id).name,mesh.name);
  await focus(nameInput);
  await k();
  await wait("!!document.querySelector('.command-forge[open]')");
  await closePalette();
  assert.equal(await active(),nameInput);
  await escape();
  await click("menu.file"); await inventory("file"); await escape(); await wait("!"+menus);
  await click("viewport.add"); await inventory("objects"); await escape(); await wait("!"+menus);
  await click("menu.view"); await click("view.hints"); await wait("!document.querySelector('.app--quiet')");
  await click("workspace.cartography");
  await wait("!!"+query("layers.add"));
  await click("layers.add"); await inventory("layer menu");
  for (const kind of ["overlay","vector"]) {
    await click("datasets."+kind+".open");
    await wait(isModal);
    await wait("!document.querySelector('.dataset-picker')?.innerText.includes('Reading the engine')");
    await checkPrompt("datasets "+kind,2);
    await escape();await wait("!"+isModal,3000);
  }
  await click("workspace.scene");
  await submit("new bryce",{decision:(await state()).dirty?"discard":undefined});
  await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'",90000);
  await click("workspace.cartography");
  await wait("!!"+query("layers.add"));
  await submit('layer add graticule; layer add plate "Study"');
  const current=await state();
  const layers=current.project.cartography;
  assert.equal(layers.at(-1).title,"Study");
  assert.equal(layers.at(-1).caption,"");
  const order=async()=>ev("[...document.querySelectorAll('.layerrow__main')].map(e=>e.dataset.agentId)");
  const before=await order();
  assert.equal(before.length,layers.length);
  for (const layer of layers) {
    await click("layer."+layer.id+".select");
    await inventory("layer "+layer.type);
  }
  const selected=layers.at(-1);
  // The terrain-ready flag can precede the first submitted map-grid frame.
  // Compare complete controls only after Bryce's ruler is available in both views.
  const gridReady = "document.querySelector('.viewport')?.dataset.terrainReady==='true' && "+
    query("map.grid")+"?.getClientRects().length>0 && !"+query("map.grid")+".disabled";
  await wait(gridReady);
  const top=await inventory("before reorder");
  await click("layer."+selected.id+".down");
  await wait(async()=> (await order()).join()!==before.join());
  await wait(gridReady);
  const after=await inventory("after reorder");
  assert.ok([top,after].every(rows=>rows.some(r=>r.id==="map.grid" && r.role==="button" && !r.disabled)));
  assert.deepEqual(ids(after),ids(top));
  assert.deepEqual((await order()).sort(),before.sort());
  data.reordered={selected:selected.id,before:layers.map(l=>l.id),after:(await state()).project.cartography.map(l=>l.id)};
  data.totalSites=new Set(data.observations.flatMap(o=>ids(o.rows))).size;
  assert.deepEqual(names,[]);
});
