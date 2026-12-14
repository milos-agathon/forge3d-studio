// Standalone Chromium checks on the actual E02 frontend. Only the Tauri IPC
// boundary is simulated here. Native workflow and installation tests run
// independently and do not consume the assertions from this fixture.
import assert from "node:assert/strict";
import {appendFile, mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {join, resolve} from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import {CdpClient, findBrowser, launchChrome, makeSessionState, startStaticServer} from "../phase-b/capture_ui_states.mjs";
import {contrastRatio} from "../phase-e/stats.mjs";
import {sample} from "./contrast-sample.mjs";
import {sha256File} from "../package-windows-inputs.mjs";

const [frontend, output] = process.argv.slice(2).map(p=>resolve(p));
assert.ok(frontend && output);
await mkdir(output);
const json = JSON.stringify;
const save=(file,data)=>writeFile(join(output,file+".json"),json(data,null,2)+"\n");
const report={environment:"headless Chromium", ipc:"controlled Studio session fixture", frontend,
  started:new Date().toISOString(), cases:{}, passed:false};
const source=await readFile(join(frontend,"index.html"),"utf8");
const entry=/type="module"[^>]+src="([^"]+\.js)"/.exec(source)[1];
report.entry={url:entry,sha256:await sha256File(join(frontend,entry))};

function setup(template,preset) {
  const history=window.testLog={calls:[],errors:[],dialogAttempts:[]};
  window.onerror=(message)=>history.errors.push(String(message));
  window.onunhandledrejection=e=>history.errors.push(String(e.reason));
  localStorage.setItem("studio.viewport.renderer","compatibility");
  let session=null, sequence=0;
  const ready=new Promise(resolve=>{window.releaseStarterList=resolve;});
  const presets=["bryce","swiss","swiss-landcover","luxembourg-rail","fuji-labels"].map(id=>({
    id,name:id,available:true,grid:[64,64],description:"Browser test scene",elevationRange:[0,100]}));
  window.__TAURI_INTERNALS__={
    transformCallback:()=>1,unregisterCallback(){},
    async invoke(cmd,args={}){
      history.calls.push(cmd);
      switch(cmd){
        case "shell_info":return {version:"0.1.0",name:"Forge3D Studio"};
        case "project_state":return structuredClone(session??(args.withSessionId?{sessionId:sequence}:null));
        case "scene_presets":await ready;return presets;
        case "forge3d_probe":return {available:false,readiness:"missing"};
        case "render_policy":return 1;
        case "render_hibernate":return true;
        case "list_recovery":case "check_assets":case "dataset_list":return [];
        case "autosave_status":return {intervalSeconds:30};
        case "terrain_preview":{
          const n=args.resolution;
          return {ok:true,width:n,height:n,resolution:n,minElevation:0,maxElevation:100,extentMeters:[400,400],
            heights:Array.from({length:n*n},(_,i)=>50+40*Math.sin(i/n)*Math.cos(i%n/5)),
            spanMetresPerUnit:1,spanXz:[400,400],originXz:[0,0]};
        }
        case "new_project":{
          if(args.preset!==preset)throw Error("Unexpected starter");
          session=structuredClone(template);
          session.path=null;
          session.sessionId=++sequence;
          session.project.name=preset;
          session.project.scene.objects=session.project.scene.objects.filter(o=>o.kind.type!=="mesh");
          const terrain=session.project.scene.objects.find(o=>o.kind.type==="terrain");
          terrain.name=preset+" DEM";
          Object.assign(terrain.kind,{worldSpanXz:[400,400],spanMetresPerUnit:1});
          session.project.assets=session.project.assets.filter(a=>a.kind==="dem");
          if(preset==="swiss")session.project.assets[0].name="switzerland_dem.tif";
          return structuredClone(session);
        }
        case "apply_command":{
          if(args.sessionId!==session.sessionId||args.expectedSequence!==session.projectSequence)
            throw Error("Unexpected session or sequence");
          if(history.rejectNext){history.rejectNext=false;return null;}
          const next=structuredClone(session);
          for(const change of args.command.commands??[args.command]){
            if(change.type==="setViewport")next.project.viewport=change.viewport;
            else if(change.type==="setRenderSettings")next.project.render=change.render;
            else if(change.type==="setTerrainZScale")
              next.project.scene.objects.find(o=>o.id===change.id).kind.zScale=change.zScale;
            else throw Error("Unhandled simulated change "+change.type);
          }
          next.projectSequence++;next.snapshotSequence++;next.revision++;next.historyLen++;next.dirty=true;
          session=next;
          return {state:structuredClone(session),applied:{label:"Batch",revision:session.revision,affected:[]}};
        }
        default:
          if(cmd.startsWith("plugin:dialog|")||/^(save|close|render_still|open_project)/.test(cmd))
            history.dialogAttempts.push(cmd);
          return null;
      }
    },
  };
}

const browser=findBrowser();
const profile=await mkdtemp(join(process.env.FORGE3D_EVIDENCE_SCRATCH??tmpdir(),"studio-chromium-"));
const {server,url}=await startStaticServer(frontend);
let chrome,cdp;
async function lane(scene){
  const {targetId}=await cdp.send("Target.createTarget",{url:"about:blank"});
  const {sessionId}=await cdp.send("Target.attachToTarget",{targetId,flatten:true});
  const send=(name,params={})=>cdp.send(name,params,sessionId);
  const evaluate=async expression=>{
    const {result,exceptionDetails}=await send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
    if(exceptionDetails)throw Error(exceptionDetails.exception?.description??exceptionDetails.text);
    return result.value;
  };
  const wait=async expression=>{
    const deadline=performance.now()+20000;
    do{
      if(await evaluate(expression))return;
      await delay(30);
    }while(performance.now()<deadline);
    throw Error("Timeout waiting for "+expression+"\n"+await evaluate("document.body.innerText.slice(-1200)"));
  };
  const select=id=>"document.querySelector("+json('[data-agent-id="'+id+'"]')+")";
  const click=async id=>{await wait("!!"+select(id)+"&&!"+select(id)+".disabled");await evaluate(select(id)+".click()");};
  const key=async (key,modifiers=0)=>{
    const code=key==="k"?"KeyK":key==="/"?"Slash":key;
    const windowsVirtualKeyCode=({Escape:27,Enter:13,k:75,"/":191,ArrowDown:40,ArrowUp:38})[key];
    const args={key,code,modifiers,windowsVirtualKeyCode};
    const text=key==="Enter"?"\r":key==="/"?"/":"";
    await send("Input.dispatchKeyEvent",text?{...args,text,type:"keyDown"}:{...args,type:"rawKeyDown"});
    await send("Input.dispatchKeyEvent",{...args,type:"keyUp"});
  };
  const layout=(width,height,deviceScaleFactor=1)=>send("Emulation.setDeviceMetricsOverride",
    {width,height,deviceScaleFactor,mobile:false});
  const log=report.cases[scene]={layouts:[],actions:[],captures:[]};
  const shot=async label=>{
    const {data}=await send("Page.captureScreenshot",{format:"png"});
    await writeFile(join(output,scene+"-"+label+".png"),Buffer.from(data,"base64"));
  };
  const capture=async label=>{
    await evaluate("document.fonts.ready.then(()=>true)");
    await delay(250);
    const snapshot=await evaluate("("+function(){
      const all=[...document.querySelectorAll("[data-agent-id]")].map(e=>e.dataset.agentId);
      const focus=document.activeElement?.dataset.agentId;
      return {ids:all,focus,unique:new Set(all).size,
        missing:[...document.querySelectorAll("button,input,select,dialog,summary,[role=tab],[role=treeitem]")]
          .filter(e=>!e.dataset.agentId).map(e=>e.outerHTML.slice(0,200))};
    }+")()");
    const colors=await evaluate("("+sample+")()");
    for(const row of colors) {
      row.ratio=contrastRatio(row.foreground,row.background);
      row.minimum=["text","placeholder"].includes(row.kind)?4.5:3;
    }
    const bad=colors.filter(row=>row.ratio<row.minimum);
    const tree=await send("Accessibility.getFullAXTree");
    const roles=tree.nodes.filter(n=>!n.ignored).map(n=>({role:n.role?.value,name:n.name?.value}));
    await save(scene+"-"+label,{snapshot,colors,bad,roles});
    await shot(label);
    log.captures.push({label,controls:snapshot.ids.length,samples:colors.length,lowContrast:bad.length});
    assert.ok(colors.length>0&&snapshot.ids.length>0);
    assert.deepEqual(bad,[]);
    assert.equal(snapshot.unique,snapshot.ids.length);
    assert.deepEqual(snapshot.missing,[]);
    assert.ok(roles.some(r=>r.role==="button"&&r.name));
  };
  try{
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setFocusEmulationEnabled",{enabled:true});
    await layout(1440,900);
    await send("Page.addScriptToEvaluateOnNewDocument",
      {source:"("+setup+")("+json(makeSessionState())+","+json(scene)+")"});
    await send("Page.navigate",{url});
    await wait("!!"+select("preset-empty")+" && testLog.calls.includes('scene_presets')");
    await capture("launch");
    const input=select("command-forge-input"),receipt=select("command-result");
    const focused="document.activeElement==="+input;
    const palette=async()=>{
      await key("k",2);
      await wait(focused);
    };
    const fill=async text=>{
      await evaluate(input+".focus();"+input+".select()");
      await send("Input.insertText",{text});
      await wait(input+".value==="+json(text));
    };
    const read=()=>evaluate("JSON.parse("+receipt+".dataset.receipt||'null')");
    const session=()=>evaluate("__TAURI_INTERNALS__.invoke('project_state')");
    const edits=()=>evaluate("testLog.calls.filter(c=>c==='apply_command').length");
    const run=async(text,status,route="keyboard")=>{
      const before=await edits();
      await fill(text);
      if(route==="keyboard")await key("Enter");else await click("command.run");
      await wait("!!"+receipt+".dataset.receipt && !"+input+".readOnly");
      const r=await read();
      const after=await edits();
      const row={scene,route,text,status,r,before,after};
      await appendFile(join(output,"results.jsonl"),json(row)+"\n");
      log.actions.push({route,text,id:r.requestId,status:r.status});
      assert.equal(r.status,status,json(row));
      assert.ok(await evaluate(focused));
      assert.equal(await evaluate(receipt+".getAttribute('aria-live')"),"polite");
      return {before,after,r};
    };
    await evaluate(select("start.command")+".focus()");
    await key("/");
    await wait(focused);
    await key("ArrowDown");
    await wait(input+".hasAttribute('aria-activedescendant')");
    await key("ArrowUp");
    await key("Escape");
    assert.ok(await evaluate("document.activeElement==="+select("start.command")));
    await palette();
    await run("new "+scene+"; bogus","failed");
    assert.equal(await session(),null);
    // Keep availability unresolved across an actual submitted command.
    // No transfer or project change is allowed until it can be checked.
    await fill("new "+scene);
    await key("Enter");
    await wait("!!"+receipt+".dataset.receipt");
    await delay(120);
    const pending=await read();
    assert.equal(pending.status,"running",json(pending));
    assert.equal(await session(),null);
    assert.equal(await evaluate("testLog.calls.filter(c=>c==='scene_presets').length"),1);
    await evaluate("releaseStarterList();true");
    await wait("!"+input+".readOnly");
    const ready=await read();
    assert.equal(ready.status,"applied",json(ready));
    assert.equal(ready.requestId,pending.requestId);
    assert.equal(await evaluate("testLog.calls.filter(c=>c==='new_project').length"),1);
    assert.equal(await evaluate("testLog.calls.includes('download_starter')"),false);
    log.actions.push({route:"keyboard",text:"new "+scene,id:ready.requestId,status:ready.status});
    await appendFile(join(output,"results.jsonl"),json({scene,route:"keyboard",text:"new "+scene,pending,r:ready})+"\n");
    assert.ok(await evaluate(focused));
    assert.equal(await evaluate(receipt+".getAttribute('aria-live')"),"polite");
    assert.equal((await session()).project.name,scene);
    await capture("palette");
    await key("Escape");
    await wait("!!"+select("render.output.exposure"));
    await evaluate(select("render.output.exposure")+".focus()");
    await key("/");
    assert.ok(await evaluate("document.activeElement==="+select("render.output.exposure")));
    await palette();
    await send("Input.imeSetComposition",{text:"exposure 2",selectionStart:10,selectionEnd:10});
    await key("Enter");await key("Escape");
    assert.ok(await evaluate(focused));
    assert.equal(await edits(),0);
    await send("Input.imeSetComposition",{text:"",selectionStart:0,selectionEnd:0});
    await key("Escape");
    assert.ok(await evaluate("document.activeElement==="+select("render.output.exposure")));
    await evaluate("document.activeElement.blur()");
    await capture("project");
    for(const [width,height] of [[1440,900],[1024,640],[512,640],[1920,1080]]){
      await layout(width,height);
      await delay(250);
      const observation=await evaluate("("+function(){
        const box=s=>{
          const el=document.querySelector(s);
          return [el.clientWidth,el.clientHeight,el.scrollWidth,el.scrollHeight];
        };
        return {viewport:box(".viewport"),top:box(".topbar"),status:box(".statusbar"),
          body:box("body"),width:innerWidth,height:innerHeight};
      }+")()");
      log.layouts.push(observation);
      await shot("layout-"+width);
      for(const field of ["top","status","body"]){
        const [w,h,sw,sh]=observation[field];
        assert.ok(sw<=w&&sh<=h,json(observation));
      }
      if([1440,1024].includes(width))
        assert.deepEqual(observation.viewport.slice(0,2),width===1440?[794,794]:[378,534]);
    }
    await layout(1440,900);
    await palette();
    for(const route of ["keyboard","button"]){
      const initial=await edits();
      for(let i=0;i<100;i++){
        const value=(i+1+(route==="button"?110:0))/40+.1;
        const invalid=i%5===0;
        const stale=i%20===1;
        if(stale)await evaluate("testLog.rejectNext=true");
        const prefix="exposure "+value;
        const text=invalid?prefix+"; size 1 1":prefix+"; mode "+(i%2?"material":"solid");
        const {before,after,r}=await run(text,invalid||stale?"failed":"applied",route);
        assert.equal(after-before,invalid?0:1);
        if(invalid)assert.equal(r.failedIndex,1);
        if(stale){
          assert.equal(r.code,"stale");
          await run(text,"applied",route);
        }
        if(!invalid){
          const s=await session();
          assert.equal(s.project.render.exposure,value);
          assert.equal(s.project.viewport.mode,i%2?"material":"solid");
        }
      }
      assert.equal(await edits()-initial,85);
    }
    await fill("close");await key("Enter");
    await wait("!!"+select("dialog.dirty")+"?.open");
    await capture("confirmation");
    await click("dirty.cancel");
    await wait(receipt+".dataset.status==='cancelled'");
    assert.equal((await read()).status,"cancelled");
    assert.equal((await session()).historyLen,160);
    log.trace=await evaluate("testLog");
    assert.deepEqual(log.trace.dialogAttempts,[]);
    assert.deepEqual(log.trace.errors,[]);
    assert.equal(new Set(log.actions.map(x=>x.id)).size,log.actions.length);
    log.passed=true;
  }catch(error){
    log.failure=String(error.stack);
    log.trace=await evaluate("window.testLog").catch(()=>null);
    await shot("failure").catch(()=>{});
    console.error(log.failure.slice(0,1200));
  }finally{
    await cdp.send("Target.closeTarget",{targetId});
    await save("browser",report);
  }
}
try {
  chrome=await launchChrome(browser,profile);
  cdp=await CdpClient.connect(chrome.wsUrl);
  report.chrome=await cdp.send("Browser.getVersion");
  report.executableSha256=await sha256File(browser);
  for(const name of ["swiss","bryce"]) await lane(name);
  report.passed=Object.values(report.cases).every(c=>c.passed);
  assert.ok(report.passed,"Standalone browser fixture failed");
  console.log(json(Object.fromEntries(Object.entries(report.cases).map(([k,v])=>[k,v.actions.length]))));
} finally {
  report.finished=new Date().toISOString();
  await save("browser",report);
  if(cdp){await cdp.send("Browser.close").catch(()=>{});cdp.close();}
  if(chrome&&chrome.proc.exitCode===null)chrome.proc.kill();
  server.closeAllConnections();server.close();
}
