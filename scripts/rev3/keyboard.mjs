import assert from "node:assert/strict";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {invoke} from "../vp01/cdp.mjs";
import {desktop,dom,hash,options,summary} from "./desktop.mjs";

const config=options();
const tabs="render scene light atmosphere map object animation".split(" ");
await desktop(config,async ({launch,record,write})=>{
  const ui=await launch("keyboard");
  const {ev,state,wait,shot,focus,click,c,key,command,palette,closePalette}=ui;
  const presets=await invoke(c,"scene_presets",{availabilityOnly:true});
  await write("presets",presets);
  const controls=async label=>{
    const report=await ev('('+function(){
      const controls=[...document.querySelectorAll('button,input,select,a,textarea,summary,[role=button],[role=treeitem],[role=dialog],dialog,[role=tabpanel],[data-agent-id]')];
      const ids=controls.map(n=>n.dataset.agentId);
      return {
        missing:controls.filter(el=>!el.dataset.agentId).map(el=>el.outerHTML.slice(0,200)),
        duplicate:ids.filter((id,i)=>ids.indexOf(id)!==i),
        visible:controls.filter(el=>el.getClientRects().length).map(el=>({
          id:el.dataset.agentId,role:el.getAttribute("role")??el.localName,name:el.getAttribute("aria-label")??el.labels?.[0]?.innerText??el.innerText??el.textContent,
        })),
        active:document.activeElement?.dataset.agentId,
      };
    }.toString()+')()');
    await record("controls",{label,...report});
    assert.deepEqual(report.missing,[],label);
    assert.deepEqual(report.duplicate,[],label);
  };
  const focused=async id=>wait("document.activeElement==="+dom(id));
  await wait("document.querySelectorAll('.launch-presets button').length===6");
  await shot("launch");
  await controls("launch");
  assert.equal(await state(),null);
  if(!config.dev) assert.equal(await ev('typeof window.forge3dViewportDiagnostics'),"undefined");
  await ev(dom("start.command")+".focus()");
  await palette("slash");
  await controls("launch command palette");
  await key("ArrowDown");
  await wait(dom("command-forge-input")+".hasAttribute('aria-activedescendant')");
  await key("ArrowUp");
  await key("Enter");
  await wait(dom("command-forge-input")+".value.length>0");
  assert.equal(await state(),null);
  await closePalette();
  await focused("start.command");
  await key("n",2);
  await focused("new.close");
  await controls("new project");
  await key("k",2);
  await key("/");
  await key("6");
  assert.equal(await state(),null);
  assert.equal(await ev("!!"+dom("dialog.command")),false);
  await ev(dom("remote.open")+".focus()");
  await key("Enter");
  await wait("document.activeElement?.closest('dialog')==="+dom("dialog.remote"));
  await controls("remote DEM");
  await ev(dom("remote.url")+".focus()");
  await c.send("Input.insertText",{text:"6/terrain"});
  await key("k",2);
  assert.equal(await ev(dom("remote.url")+".value"),"6/terrain");
  await c.send("Input.imeSetComposition",{text:"地",selectionStart:1,selectionEnd:1});
  await key("Enter");
  await delay(240);
  const pendingProbe=await ev("({error:document.querySelector('.remote-dem .hint--error')?.innerText,"+
    "label:"+dom("remote.probe")+".innerText})");
  await record("composition-modal",pendingProbe);
  assert.deepEqual(pendingProbe,{label:"Probe"});
  await key("Escape");
  assert.equal(await focus(),"remote.url");
  await c.send("Input.imeSetComposition",{text:"",selectionStart:0,selectionEnd:0});
  await key("Escape");
  await wait("!"+dom("dialog.remote"));
  assert.ok(await ev("!!"+dom("dialog.new")+"?.open"));
  await focused("remote.open");
  await key("Escape");
  await wait("!"+dom("dialog.new"));
  const ime=await ev('('+function(){
    const target=document.activeElement;
    return ["6","/","k","Enter","Escape","ArrowDown"].map(key=>target.dispatchEvent(new KeyboardEvent("keydown",{
      key,isComposing:true,ctrlKey:key==="k",bubbles:true,cancelable:true})));
  }.toString()+')()');
  assert.ok(ime.every(Boolean));
  assert.equal(await state(),null);
  assert.equal(await ev("!!"+dom("dialog.command")),false);
  // Drive the Chromium composition pipeline in the real WebView as well as
  // the synthetic key boundary above. This does not install a Windows IME.
  await palette();
  await ev('('+function(){
    window.imeEvents=[];
    for(const type of ["compositionstart","compositionupdate","compositionend","keydown","input","submit"]){
      document.querySelector('[data-agent-id="dialog.command"]').addEventListener(type,e=>{
        imeEvents.push({type,trusted:e.isTrusted,key:e.key,composing:e.isComposing,data:e.data});
      },true);
    }
  }.toString()+')()');
  const compose=async text=>c.send("Input.imeSetComposition",{
    text,selectionStart:text.length,selectionEnd:text.length,
  });
  await compose("new empty");
  await wait(dom("command-forge-input")+".value==='new empty'");
  for(const name of ["ArrowDown","ArrowUp","k","/","Enter","Escape"]){
    await key(name,name==="k"?2:0);
    const observation=await ev('({events:imeEvents,focused:document.activeElement?.dataset.agentId,'+
      'value:document.activeElement?.value,active:document.activeElement?.getAttribute("aria-activedescendant"),'+
      'request:document.querySelector("#command-result")?.dataset.requestId})');
    await record("composition-key",{name,observation});
    assert.equal(observation.focused,"command-forge-input",name);
    assert.equal(observation.active,null,name);
    assert.equal(observation.request,undefined,name);
    assert.equal(await state(),null);
  }
  await compose("");
  await wait(dom("command-forge-input")+".value===''");
  await compose("地形");
  await c.send("Input.insertText",{text:"地形"});
  await wait(dom("command-forge-input")+".value==='地形'");
  const inputTrace=await ev("imeEvents");
  await record("composition-finished",inputTrace);
  assert.ok(!inputTrace.some(e=>e.type==="submit"));
  // WebView2 emits untrusted completion notifications for both CDP cancel
  // and commit. Check their exact data and all of the trusted edit events.
  assert.deepEqual(inputTrace.filter(e=>e.type==="compositionend").map(e=>e.data),["","地形"]);
  assert.equal(inputTrace.filter(e=>e.type==="compositionstart"&&e.trusted).length,2);
  assert.ok(inputTrace.filter(e=>["compositionupdate","input"].includes(e.type)).every(e=>e.trusted));
  assert.deepEqual(inputTrace.filter(e=>e.type==="keydown"&&e.composing&&e.trusted).map(e=>e.key),
    ["ArrowDown","ArrowUp","k","/","Enter","Escape"]);
  await closePalette();
  await key("6");
  await wait("!!document.querySelector('.viewport')");
  const initial=await state();
  await record("empty",summary(initial));
  const result=await command("exposure invalid; exposure 1.21",{expected:"failed"});
  assert.equal(result.result.failedIndex,0);
  assert.equal(result.result.steps[1].status,"skipped");
  assert.equal(result.after.hash,hash(initial.project));
  for (const [i,id] of tabs.entries()){
    await key(String(i+1),1);
    await focused("tab-"+id);
    await wait(dom("panel."+id)+"?.getAttribute('aria-labelledby')==='props-tab-"+id+"'");
    assert.equal(await ev('document.querySelectorAll(".props__tab[aria-selected=true]").length'),1);
    await controls(id);
    await shot("tab-"+id);
  }
  for(const [name,id] of [["Home","render"],["ArrowLeft","animation"],["ArrowRight","render"],["End","animation"]]){
    await key(name);await focused("tab-"+id);
  }
  await key("n");
  await wait("!document.querySelector('.props__rail')");
  await key("5",1);await focused("tab-map");
  await click("workspace.cartography");
  await wait("!!"+dom("panel.map"));
  await click("tab-render");
  await wait("!!"+dom("panel.render"));
  await click("workspace.scene");
  assert.equal(await ev(dom("tab-render")+".getAttribute('aria-selected')"),"true");
  await click("menu.view");
  await controls("view menu");
  await click("view.hints");
  await key("Escape");
  await wait("document.querySelector('.app').classList.contains('app--quiet')");
  assert.equal(await ev("[...document.querySelectorAll('.hint--optional')].filter(n=>n.getClientRects().length).length"),0);
  await ev(dom("help.render")+".focus()");
  await key("Enter");
  await wait("document.querySelector('#panel-help').getClientRects().length>0");
  assert.ok(await ev("[...document.querySelectorAll('.hint--optional')].some(n=>n.getClientRects().length)"));
  await key("Escape");
  await wait("document.querySelector('#panel-help').hidden");
  await ev(dom("render.output.exposure")+".focus()");
  const fieldValue=await ev(dom("render.output.exposure")+".value");
  await ev(dom("render.output.exposure")+".select()");
  await c.send("Input.insertText",{text:"1.67"});
  await wait(dom("render.output.exposure")+".value==='1.67'");
  await key("Escape");
  await delay(350);
  await record("cancelled-number",{fieldValue,after:summary(await state())});
  assert.equal((await state()).projectSequence,initial.projectSequence,"Escape committed a numeric edit");
  assert.equal(await ev(dom("render.output.exposure")+".value"),fieldValue);
  await ev(dom("render.output.exposure")+".focus()");
  await key("/");
  assert.equal(await focus(),"render.output.exposure");
  await palette();
  await closePalette();
  await focused("render.output.exposure");
  await ev(dom("render.output.exposure")+".blur()");
  assert.equal(hash((await state()).project),hash(initial.project));
  const liveResult=async(text,message)=>{
    const action=await command(text,{keep:true});
    const readout=await ev("({focused:document.activeElement?.dataset.agentId,"+
      "description:document.activeElement?.getAttribute('aria-describedby'),"+
      "live:document.getElementById('command-result')?.getAttribute('aria-live'),"+
      "message:document.getElementById('command-result')?.innerText})");
    await record("live-result",{text,readout});
    assert.deepEqual(readout,{focused:"command-forge-input",description:"command-result",live:"polite",message});
    await c.send("Input.insertText",{text:"expos"});
    await wait("!"+dom("command-forge-input")+".hasAttribute('aria-describedby') && !"+dom("command-result")+".dataset.receipt");
    await closePalette();
    return action;
  };
  const updated=await liveResult("exposure 1.23","Exposure updated");
  assert.equal(updated.state.project.render.exposure,1.23);
  assert.equal(updated.state.revision,initial.revision+1);
  const cancel=await command("close",{expected:"cancelled",answer:"cancel"});
  assert.equal(cancel.after.hash,updated.after.hash);
  assert.equal(cancel.after.session,initial.sessionId);
  const file=join(config.out,"keyboard.studio3d");
  const saved=await liveResult('save "'+file+'"',"Project saved");
  assert.equal(saved.state.dirty,false);
  await liveResult("close","Project closed");
  assert.equal(await state(),null);
  await liveResult('open "'+file+'"',"Project opened");
  const reopened=await state();
  assert.equal(reopened.project.render.exposure,1.23);
  assert.notEqual(reopened.sessionId,initial.sessionId);
  await shot("reopened");
  await record("reopened",summary(reopened));
  const cube=reopened.project.scene.objects.find(o=>o.name==="Cube");
  await click("object."+cube.id);
  await click("tab-object");
  const nameId="object."+cube.id+".identity.name";
  await wait("!!"+dom(nameId));
  await ev(dom(nameId)+".focus()");
  const nameEvidence=async (phase,current=null)=>{
    current??=await state();
    const input=await ev("({value:"+dom(nameId)+".value,focus:document.activeElement?.dataset.agentId})");
    return {phase,field:nameId,objectId:cube.id,name:current.project.scene.objects.find(o=>o.id===cube.id).name,
      snapshot:summary(current),...input};
  };
  await record("name-input",await nameEvidence("before"));
  await ev("(() => {const target="+dom(nameId)+"; target.nameInputEvents=[]; "+
    "for(const type of ['compositionstart','compositionend','keydown'])target.addEventListener(type,event=>"+
    "target.nameInputEvents.push({type,key:event.key,composing:event.isComposing,trusted:event.isTrusted}));})()");
  await ev(dom(nameId)+".select()");
  await compose("地形");
  await key("Enter");
  await delay(240);
  const composingName=await nameEvidence("composing");
  await record("composing-name",{...composingName,after:composingName.snapshot,
    events:await ev(dom(nameId)+".nameInputEvents")});
  assert.equal(await focus(),nameId);
  assert.equal((await state()).project.scene.objects.find(o=>o.id===cube.id).name,cube.name);
  await key("Escape");
  await record("name-compose-cancel",{...await nameEvidence("composition-cancel"),
    events:await ev(dom(nameId)+".nameInputEvents")});
  assert.equal(await focus(),nameId);
  await c.send("Input.insertText",{text:"Uncommitted terrain"});
  await record("name-draft",await nameEvidence("draft"));
  await key("Escape");
  await delay(240);
  const unchangedName=await state();
  await record("cancelled-name",{...summary(unchangedName),...await nameEvidence("draft-cancel",unchangedName),
    events:await ev(dom(nameId)+".nameInputEvents")});
  assert.equal(unchangedName.revision,reopened.revision);
  assert.equal(unchangedName.project.scene.objects.find(o=>o.id===cube.id).name,cube.name);
  assert.equal(await ev(dom(nameId)+".value"),cube.name);
  await click("tab-render");
  await command("close");
  await ui.close();
  const next=await launch("restart");
  await next.wait("document.querySelector('.app').classList.contains('app--quiet')");
  assert.equal(await next.ev('localStorage.getItem("studio.ui.hints")'),"off");
  await next.command('open "'+file+'"');
  await next.wait("!!"+dom("panel.render"));
  await next.shot("hints-persisted");
  assert.equal((await next.state()).project.render.exposure,1.23);
  const restartState=await next.state();
  await record("keyboard-restart",{snapshot:summary(restartState),exposure:restartState.project.render.exposure,
    quiet:await next.ev("document.querySelector('.app').classList.contains('app--quiet')"),
    hints:await next.ev('localStorage.getItem("studio.ui.hints")'),
    renderPanel:await next.ev("!!"+dom("panel.render"))});
  await delay(100);
});
