import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, appendFile, readdir, stat, copyFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { sha256File } from "../package-windows-inputs.mjs";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke } from "../vp01/cdp.mjs";

export const selector = id => '[data-agent-id="' + id + '"]';
export const query = id => 'document.querySelector(' + JSON.stringify(selector(id)) + ')';
export const stamp = state => state ? { id: state.sessionId, sequence: state.projectSequence,
  revision: state.revision, history: state.historyLen, path: state.path, dirty: state.dirty } : null;

export async function digests(root, pattern = /./) {
  const files = {};
  for (const entry of (await readdir(root,{recursive:true})).sort()) {
    const path = join(root,entry);
    if (pattern.test(entry) && (await stat(path)).isFile()) files[relative(root,path)] = await sha256File(path);
  }
  return files;
}

// For repeated Standard interaction tests only. W.3 performs a real transfer
// separately and never enables this option.
export async function provisionCache(source,profile) {
  const cache=join(profile,"starter-data","v1");
  const entries = {};
  const sourceText=await readFile("src-tauri/src/starters.rs","utf8");
  const pins=sourceText.match(/const FILES:\s*&\[Asset\]\s*=\s*&\[([\s\S]*?)\];/)?.[1];
  assert.ok(pins,"Production asset list not found");
  const {starterData}=JSON.parse(await readFile(new URL("f02_licenses.json",import.meta.url),"utf8"));
  for(const [,file,bytes,sha] of pins.matchAll(/relative:\s*"([^"]+)",\s*bytes:\s*(\d+),\s*sha:\s*"([a-f0-9]{64})"/g)){
    const root=join(cache,sha),path=join(root,file);
    assert.ok(/^assets\/(tif|gpkg)\/[\w.-]+$/.test(file));
    assert.equal(starterData[file]?.sha256,sha,file);
    await mkdir(dirname(path),{recursive:true});
    if(!await stat(path).catch(e=>{if(e.code==="ENOENT")return null;throw e;})){
      await copyFile(join(source,file),path);
    }
    assert.equal((await stat(path)).size,Number(bytes));
    assert.equal(await sha256File(path),sha);
    entries[file]=sha;
  }
  assert.equal(Object.keys(entries).length,8);
  return entries;
}

/** Never share the normal Studio user profile or depend on a development server. */
export async function runDesktop(name, check, {shell, payload, output, profile, env = {}} = {}) {
  const input = process.argv.slice(2, 5);
  shell = resolve(shell ?? input[0]);
  payload = resolve(payload ?? input[1]);
  output = resolve(output ?? input[2]);
  const manifest = JSON.parse(await readFile(payload, "utf8"));
  const shellSha256 = await sha256File(shell);
  assert.equal(shellSha256, manifest.shellSha256);
  const started = new Date();
  const data = { name, started:started.toISOString(), reviewer:"Codex", shellSha256,
    sourceFingerprint:manifest.sourceFingerprint, wheelSha256:await sha256File(process.env.FORGE3D_VERIFY_WHEEL),
    passed:false, actions:[], observations:[] };
  assert.match(data.sourceFingerprint,/^[a-f0-9]{64}$/);
  await mkdir(dirname(output),{recursive:true});
  await mkdir(output);
  const workspace = join(output, "fixtures");
  const scratch = join(output,"scratch");
  profile = profile ?? join(scratch, "studio");
  await mkdir(workspace); await mkdir(scratch); await mkdir(profile,{recursive:true});
  if(process.env.F01_CACHE_SOURCE) data.provisionedCache=await provisionCache(process.env.F01_CACHE_SOURCE,profile);
  const app = await launchStudio({ shell, dir:join(scratch,"desktop"), root:dirname(shell),
    endpoint:new URL("http://127.0.0.1:0"),blocked:false,packaged:true,
    env:{ ...env, FORGE3D_STUDIO_PROFILE_DIR:profile, FORGE3D_EVIDENCE_SCRATCH:scratch }});
  const c = app.cdp, ev = source=>c.evaluate(source);
  const native = (op,args)=>invoke(c,op,args);
  const state = ()=>native("project_state");
  const wait = async (value,timeout=45000) => {
    const end=Date.now()+timeout;
    do {
      const result=typeof value === "function" ? await value() : await ev("!!("+value+")");
      if (result) return result;
      await delay(35);
    } while (Date.now()<end);
    throw Error("Timeout at "+String(value).slice(0,320));
  };
  const key = async (key,code,vk,modifiers=0) => {
    const args = {key,code,windowsVirtualKeyCode:vk,modifiers};
    const text = modifiers ? "" : key === "Enter" ? "\r" : key === "/" || key === " " ? key : "";
    await c.send("Input.dispatchKeyEvent",text ? {...args,type:"keyDown",text} : {...args,type:"rawKeyDown"});
    await c.send("Input.dispatchKeyEvent",{...args,type:"keyUp"});
  };
  const escape = ()=>key("Escape","Escape",27);
  const enter = ()=>key("Enter","Enter",13);
  const focus = async id=>{
    await wait(query(id)+"?.getClientRects().length > 0 && !"+query(id)+".disabled");
    await ev(query(id)+".focus()");
    assert.equal(await ev("document.activeElement?.dataset.agentId"),id);
  };
  const click = async id=>{
    await wait(query(id)+"?.getClientRects().length > 0 && !"+query(id)+".disabled");
    await ev(query(id)+".click()");
  };
  const screenshot=async id=>{
    const file=id+".png";
    await writeFile(join(output,file),await c.screenshot());
    return {file,sha256:await sha256File(join(output,file))};
  };
  const fileDialog=async (op,path)=>{
    const args = ["-NoProfile","-NonInteractive","-File",resolve("scripts/phase-f/file_dialog.ps1"),
      "-StudioPid",String(app.pid),"-Shell",shell,"-Operation",op,"-Fixtures",workspace];
    if(path) args.push("-Path",path);
    const {stdout}=await promisify(execFile)("powershell.exe",args,{timeout:35000,windowsHide:true});
    const picker=JSON.parse(stdout.trim());
    data.observations.push({picker});
    return picker;
  };
  const prepare = async text=>{
    if(!await ev("!!document.querySelector('.command-forge[open]')")) await click("open-command-forge");
    await focus("command-forge-input");
    await ev(query("command-forge-input")+".select()");
    await c.send("Input.insertText",{text});
    await wait(query("command-forge-input")+".value==="+JSON.stringify(text));
  };
  const readReceipt = () => ev("JSON.parse(document.getElementById('command-result')?.dataset.receipt??'null')");
  const closePalette = async()=>{
    await escape();
    await wait("!document.querySelector('.command-forge[open]')",4000);
  };
  const submit = async(text,{status="applied",decision,keep=false,byKey=false,hook,atomic=false,timeout=65000}={})=>{
    const before = await state();
    await prepare(text);
    if (atomic !== await ev(query("command.atomic")+".checked")) await click("command.atomic");
    const start = Date.now();
    console.log("Submitting", text.slice(0,100));
    if(byKey) await enter(); else await ev("document.querySelector('.command-forge form').requestSubmit()");
    const confirmations=[];
    for (const action of decision === undefined ? [] : Array.isArray(decision)?decision:[decision]) {
      await wait("!!document.querySelector('.confirm-project[open]') && document.querySelector('#command-result')?.dataset.status==='awaiting_confirmation'");
      const pending=await readReceipt();
      assert.equal(pending.status,"awaiting_confirmation");
      assert.equal(pending.code,"confirmation_required");
      confirmations.push({action,pending});
      if(hook) await hook(pending);
      await click("dirty."+action);
    }
    await wait("!!document.querySelector('#command-result[data-request-id]:not([data-status=running]):not([data-status=awaiting_confirmation])')",timeout);
    const receipt=await readReceipt(), after=await state();
    const view=await ev("document.getElementById('command-result').innerText");
    const record = { text, ms:Date.now()-start, before:stamp(before), after:stamp(after), confirmations, receipt, view };
    data.actions.push(record);
    await appendFile(join(output,"commands.ndjson"),JSON.stringify(record)+"\n");
    assert.equal(receipt.version,1);
    for (const {pending} of confirmations) assert.equal(pending.requestId,receipt.requestId);
    assert.equal(receipt.completedGroups,receipt.groups.length);
    if(receipt.failedIndex!==null) {
      assert.ok(view.includes("Step "+(receipt.failedIndex+1)+" ·"),view);
      assert.equal(receipt.steps[receipt.failedIndex]?.status,receipt.status);
    }
    assert.match(receipt.requestId,/^[\da-f-]{36}$/);
    if(status) assert.ok((Array.isArray(status)?status:[status]).includes(receipt.status),text+" produced "+JSON.stringify(receipt));
    if(receipt.stateVerified) {
      assert.equal(receipt.sessionId,after?.sessionId??null,text);
      assert.equal(receipt.revision,after?.revision??null,text);
      assert.equal(receipt.projectSequence,after?.projectSequence??null,text);
    }
    if(!keep) {
      await closePalette();
      assert.equal(await ev("document.querySelectorAll('dialog[open]').length"),0,"Unexpected dialog after "+text);
    }
    return { receipt, before, after, view, confirmations };
  };
  try {
    await wait("!!document.querySelector('.app') && !!window.__TAURI_INTERNALS__");
    const flags="window.forge3dTracePresentation=true;window.forge3dTraceAllocations=true;window.forge3dTraceCommands=true;";
    await c.send("Page.enable");
    await c.send("Page.addScriptToEvaluateOnNewDocument",{source:flags,runImmediately:true});
    await ev(flags);
    await check({data,c,ev,native,state,wait,key,escape,enter,click,focus,prepare,readReceipt,submit,closePalette,
      screenshot,output,workspace,profile,app,fileDialog});
    assert.equal(new Set(data.actions.map(a=>a.receipt.requestId)).size,data.actions.length);
    assert.equal(await sha256File(shell),shellSha256);
    data.passed=true;
  } catch(error) {
    data.error=String(error.stack ?? error).slice(-5500);
    data.lastSnapshot=stamp(await state().catch(()=>null));
    data.context=await ev("({active:document.activeElement?.dataset?.agentId,text:document.body.innerText.slice(-1450)})").catch(()=>null);
    data.failureImage=await screenshot("failure").catch(()=>null);
    console.error(data.context);
    throw error;
  } finally {
    const timings=await ev("performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:')).map(e=>({...e.toJSON(),detail:e.detail}))").catch(()=>[]);
    await writeFile(join(output,"timings.json"),JSON.stringify(timings));
    await app.close();
    data.finished=new Date().toISOString();
    await writeFile(join(output,"probe.json"),JSON.stringify(data,null,2)+"\n");
    console.log(JSON.stringify({name,passed:data.passed,actions:data.actions.length,timings:timings.length,elapsedMs:Date.now()-started}));
  }
}
