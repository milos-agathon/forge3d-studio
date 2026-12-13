// Real keyboard events, NVDA's pre_speechQueued output and installed project state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { launchInstalledStudio } from "../phase-e/e04_webdriver.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const [shell, manifest, directory, control, readerExe, edition] = process.argv.slice(2);
const dir = resolve(directory), exe = resolve(shell);
const docs = fileURLToPath(new URL("../../docs/vp18-fixtures",import.meta.url));
const packageInfo = JSON.parse(await readFile(manifest, "utf8"));
const report = {edition, passed:false, shellSha256:await sha256File(exe),
  sourceFingerprint:packageInfo.sourceFingerprint, reader:"NVDA", readerSha256:await sha256File(readerExe),
  installed:process.env.FORGE3D_E04_GUEST_INTERACTIVE==="1", started:new Date().toISOString(),
  observations:[], keys:[], requests:[]};
assert.equal(report.shellSha256,packageInfo.shellSha256);
assert.equal(report.readerSha256,"23cadc236ad260d237c3ae3e6f2f3a58fc669f8bde6d9529a680a5a921037871");
assert.ok(["Standard","Offline"].includes(edition));
const store = () => writeFile(join(dir,"receipt.json"),JSON.stringify(report,null,2));
await mkdir(dir);
const profile=join(dir,"profile"), fixtures=join(dir,"fixtures"), voiceDir=join(dir,"reader-profile");
await mkdir(profile); await mkdir(fixtures);
const originals={};
for(const name of ["A.studio3d","east.tif","west.tif","survey.geojson"]){
  const path=join(fixtures,name);
  await copyFile(join(docs,name),path);
  originals[path]=await sha256File(path);
}
const saved = join(fixtures, "Accessible copy.studio3d");
const image = join(fixtures, "Accessible still.png");
const launch = name => {
  const env = { FORGE3D_STUDIO_PROFILE_DIR:profile,FORGE3D_NO_BOOTSTRAP:"1" };
  for (const k of ["FORGE3D_STUDIO_PYTHON","FORGE3D_VERIFY_WHEEL","PYTHONPATH","PYTHONNOUSERSITE",
    "PYTHONDONTWRITEBYTECODE","VK_ICD_FILENAMES","VK_DRIVER_FILES","WGPU_BACKENDS","WGPU_BACKEND"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return launchInstalledStudio({shell:exe, root:dirname(exe), dir:join(dir,name),
    endpoint:new URL("http://127.0.0.1:0"),blocked:true,packaged:true,autoDebugPort:true,env});
};
const reader = (mode,...args) => {
  const stdout = execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
    "-File",control,"-Mode",mode,"-ReaderExe",readerExe,"-Profile",voiceDir,...args],
    {encoding:"utf8",timeout:290000,windowsHide:true}).trim();
  return stdout ? JSON.parse(stdout) : null;
};
const ready = "!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector('.menu__button')";
let voice, app;
try {
  // Seed the recovery banner before the user journey starts.
  app = await launch("seed");
  await until(app.cdp,ready);
  const scene=await invoke(app.cdp,"open_project",{path:join(fixtures,"A.studio3d")});
  const base=(await invoke(app.cdp,"apply_command",{sessionId:scene.sessionId,expectedSequence:scene.projectSequence,
    command:{type:"setRenderSettings",render:{...scene.project.render,width:160,height:144,exposure:0.73}}})).state;
  const seed=await invoke(app.cdp,"save_project",{path:join(fixtures,"Reader project.studio3d"),
    sessionId:base.sessionId,expectedSequence:base.projectSequence,exclusive:true});
  await invoke(app.cdp,"apply_command",{sessionId:seed.sessionId,expectedSequence:seed.projectSequence,
    command:{type:"setRenderSettings",render:{...seed.project.render,exposure:0.81}}});
  report.autosave=await invoke(app.cdp,"autosave_now");
  assert.ok(report.autosave.id);
  await app.close(); app=null;
  app=await launch("interactive");
  const c=app.cdp, ev=code=>c.evaluate(code), pid=String(app.pid);
  const state=()=>invoke(c,"project_state");
  await until(c,ready);
  if(report.installed){
    // Bind the guest's first probe to the exact wheel. Preserve the focus
    // observation before the driver activates the editor for reader setup.
    const probe=await invoke(c,"forge3d_probe",{force:false});
    report.startup={readiness:probe.readiness,identity:probe.identity,detail:probe.detail,
      focusedBeforeActivation:await ev("document.hasFocus()")};
    await store();
    assert.equal(probe.identity?.wheelSha256,await sha256File(process.env.FORGE3D_VERIFY_WHEEL));
  }
  await c.send("Page.bringToFront");
  await until(c,'document.querySelector(".recovery[role=status]")?.textContent.includes("Unsaved work found")');
  const screenshot=async name=>{
    const file=join(dir,name+".png");
    await writeFile(file,await c.screenshot());
    return {name:name+".png",sha256:await sha256File(file)};
  };
  report.display=await ev("({screen:[screen.width,screen.height],viewport:[innerWidth,innerHeight],scale:devicePixelRatio,language:navigator.language})");
  const focus=()=>ev("(()=>{const e=document.activeElement,r=e.getBoundingClientRect(),s=getComputedStyle(e);"+
    "return {documentFocused:document.hasFocus(),id:e.dataset.agentId,role:e.getAttribute('role')||e.tagName,name:e.getAttribute('aria-label')||e.innerText?.trim().slice(0,100),"+
    "rect:[r.x,r.y,r.width,r.height],focusVisible:e.matches(':focus-visible'),outline:s.outline,shadow:s.boxShadow}})()");
  const key=async (key,code,vk,modifiers=0,text)=>{
    const params={key,code,windowsVirtualKeyCode:vk,modifiers};
    await c.send("Input.dispatchKeyEvent",text?{...params,type:"keyDown",text}:{...params,type:"rawKeyDown"});
    await c.send("Input.dispatchKeyEvent",{...params,type:"keyUp"});
    report.keys.push({key,code,modifiers,at:new Date().toISOString()});
  };
  const speech=async(id,expected,since,action="-ReadFocus")=>{
    const focused=await focus();
    if(!report.installed || id==="launch-recovery") await c.send("Page.bringToFront");
    const actual=reader("utterance","-StudioPid",pid,"-Expected",expected,"-NotBeforeUtc",since,action);
    assert.ok([actual.foregroundPid,actual.foregroundRootPid].includes(app.pid));
    assert.match(actual.utterance,new RegExp(expected,"i"));
    assert.ok(Date.parse(actual.capturedUtc)>=Date.parse(since));
    report.observations.push({id,expected,since,focused,actual,image:await screenshot(id)});
    console.log(id,focused.id,actual.utterance.slice(0,100));
    await store();
  };
  const recoverySince=new Date().toISOString();
  voice=reader("start","-StudioPid",pid);
  assert.ok(voice.startedHere);
  report.readerVersion=voice.version;
  await speech("launch-recovery","Unsaved work found|Recovery available|Reader project",recoverySince,"-ReadRecovery");
  if(report.installed) {
    // Let NVDA establish real keyboard ownership before capturing the native desktop.
    const desktop=fileURLToPath(new URL("./f01_native.ps1",import.meta.url));
    execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File",desktop,
      "-StudioPid",pid,"-Exe",exe,"-Directory",dir],{timeout:100000,windowsHide:true});
    report.native=JSON.parse((await readFile(join(dir,"native.json"),"utf8")).replace(/^\uFEFF/,""));
    assert.equal(report.native.shellSha256.toLowerCase(),report.shellSha256);
    assert.equal(report.native.studioPid,app.pid);
    await store();
  }
  const tabStart=new Date().toISOString();
  for(let i=0;i<110;i++){
    if(await ev("document.activeElement?.matches('.recovery button') && document.activeElement.textContent.trim()==='Restore'"))break;
    await key("Tab","Tab",9);
  }
  assert.equal((await focus()).name,"Restore");
  await speech("restore","Restore",tabStart);
  await key(" ","Space",32,0," ");
  await until(c,'__TAURI_INTERNALS__.invoke("project_state").then(s => s?.project.render.exposure === 0.81)');
  assert.equal((await state()).project.id,scene.project.id);
  const command="dialog[open] [role=combobox]:focus";
  const openSince=new Date().toISOString();
  await key("k","KeyK",75,2);
  await until(c,"!!document.querySelector("+JSON.stringify(command)+")");
  await speech("palette","Command Forge|command.*(?:combo box|edit)",openSince);
  const receipt=()=>ev("JSON.parse(document.getElementById('command-result')?.dataset.receipt??'null')");
  const submit=async(label,text,status,expected,action="-ReadFocus")=>{
    assert.equal((await focus()).id,"command-forge-input");
    await key("a","KeyA",65,2);
    await c.send("Input.insertText",{text});
    assert.equal(await ev("document.activeElement.value"),text);
    assert.equal(await ev("document.activeElement.hasAttribute('aria-describedby')"),false);
    const start=new Date().toISOString();
    if(report.installed && label==="export"){
      await ev("(()=>{const l=window.__readerExport={start:document.hasFocus(),blur:[]};"+
        "l.listener=()=>l.blur.push(performance.now());window.addEventListener('blur',l.listener)})()");
    }
    await key("Enter","Enter",13,0,"\r");
    // This offline software-rendering guest can need both a cold capability
    // probe and a still render. The application bounds each operation.
    const deadline=Date.now()+(label==="export" ? 900000 : 360000);
    let result=null;
    do{
      const latest=await receipt();
      if(latest && !report.requests.some(r=>r.requestId===latest.requestId) &&
         !["running","queued","awaiting_confirmation"].includes(latest.status)) {result=latest;break;}
      await delay(80);
    }while(Date.now()<deadline);
    assert.ok(result,label+" had no terminal disposition");
    report.requests.push(result);
    if(report.installed && label==="export"){
      report.renderFocus=await ev("(()=>{const l=window.__readerExport;"+
        "window.removeEventListener('blur',l.listener);delete window.__readerExport;"+
        "return {start:l.start,blur:l.blur,end:document.hasFocus()}})()");
    }
    await store();
    assert.equal(result.status,status,JSON.stringify(result));
    assert.equal(await ev("document.querySelector('#command-result').getAttribute('aria-live')"),"polite");
    assert.equal(await ev("document.activeElement.getAttribute('aria-describedby')"),"command-result");
    await speech(label,expected,start,action);
    return result;
  };
  const initial=await state();
  await submit("command-error","reader-invalid-operation","failed","Unknown (?:or empty )?command|not recognized","-ReadFocus");
  assert.deepEqual(await state(),initial);
  await submit("edit","exposure 0.62","applied","Exposure updated");
  assert.equal((await state()).project.render.exposure,0.62);
  await submit("save",'save "' + saved + '"',"applied","Project saved");
  const savedState=await state();
  assert.equal(savedState.path,saved);
  assert.equal(savedState.dirty,false);
  report.projectSha256=await sha256File(saved);
  const render=await submit("export",'render "' + image + '"',"applied","Render complete");
  assert.ok(render.steps[0].jobId);
  assert.ok((await stat(image)).size>0);
  report.pngSha256=await sha256File(image);
  const metadata=JSON.parse(await readFile(image.replace(/png$/,"json"),"utf8"));
  assert.equal(metadata.jobId,render.steps[0].jobId);
  assert.equal(metadata.engineIdentity.wheelSha256,await sha256File(process.env.FORGE3D_VERIFY_WHEEL));
  report.wheelSha256=metadata.engineIdentity.wheelSha256;
  await submit("close","close","applied","Project closed");
  assert.equal(await state(),null);
  await submit("reopen",'open "'+saved+'"',"applied","Project opened");
  const reopened=await state();
  assert.equal(reopened.project.id,savedState.project.id);
  assert.equal(reopened.project.render.exposure,0.62);
  assert.equal(reopened.path,saved);
  assert.equal(await sha256File(saved),report.projectSha256);
  for (const [file,hash] of Object.entries(originals)) assert.equal(await sha256File(file),hash);
  await key("Escape","Escape",27);
  await until(c,"!document.querySelector('.command-forge[open]')");
  report.finalFocus=await focus();
  report.finalImage=await screenshot("finished");
  assert.equal(report.observations.length,9);
  report.passed=true;
} catch(error) {
  report.failure=String(error.stack??error);
  if(app)report.lastState=await app.cdp.evaluate("({owner:document.activeElement?.dataset.agentId,body:document.body.innerText.slice(-1200)})").catch(()=>null);
  throw error;
} finally {
  try { if(voice?.startedHere)reader("stop"); }
  finally { if(app) await app.close(); report.finished=new Date().toISOString(); await store(); }
}
