// Production desktop checks use a child process with a disposable profile.
// CDP stays on a fresh loopback port and exits with the owned child.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {appendFile,mkdir,writeFile} from "node:fs/promises";
import {dirname,join,resolve} from "node:path";
import {parseArgs} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import {sha256File} from "../package-windows-inputs.mjs";
import {provisionCache} from "./provision.mjs";
import {launchInstalledStudio} from "../phase-e/e04_webdriver.mjs";
import {invoke} from "../vp01/cdp.mjs";

export function options(extra={}) {
  const {values}=parseArgs({options:{
    exe:{type:"string"},out:{type:"string"},dev:{type:"boolean"},edition:{type:"string"},
    resources:{type:"string"},seed:{type:"boolean"},
    profile:{type:"string"},cases:{type:"string",multiple:true},...extra,
  }});
  assert.ok(values.exe && values.out && values.edition);
  return {...values,exe:resolve(values.exe),out:resolve(values.out)};
}
export const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const summary = s => !s ? null : ({
  session:s.sessionId, sequence:s.projectSequence, snapshot:s.snapshotSequence, revision:s.revision,
  project:s.project.id, dirty:s.dirty,path:s.path,canUndo:s.canUndo,canRedo:s.canRedo,
  selection:s.project.selection,hash:hash(s.project),
});
export const selector = id => '[data-agent-id='+JSON.stringify(id)+']';
export const dom = id => "document.querySelector("+JSON.stringify(selector(id))+")";
export const q = JSON.stringify;
export async function desktop(config, body) {
  const {exe,out,edition,dev}=config;
  await mkdir(out,{recursive:true});
  const profile=resolve(config.profile ?? join(out,"profile"));
  if(config.seed){
    assert.ok(!config.profile && config.resources && edition.endsWith("-Standard"));
    await mkdir(profile);
  }else await mkdir(profile,{recursive:true});
  const record=async(kind,data) => appendFile(join(out,"events.jsonl"),JSON.stringify({
    utc:new Date().toISOString(),kind,data,
  })+"\n");
  const write=async(name,data)=>writeFile(join(out,name+".json"),JSON.stringify(data,null,2)+"\n");
  const identity={exe,exeSha256:await sha256File(exe),edition,dev:!!dev,profile,
    wheelSha256:process.env.FORGE3D_VERIFY_WHEEL && await sha256File(process.env.FORGE3D_VERIFY_WHEEL)};
  await write("identity",identity);
  if(config.seed)await write("provisioned",await provisionCache(config.resources,profile));
  let server, app, count=0;
  try {
    if(dev) {
      const {createServer}=await import("vite");
      // Only index.html launches Studio. Keep archived runs out of both
      // dependency discovery and the file watcher merged from vite.config.
      server=await createServer({optimizeDeps:{entries:["index.html"]},
        server:{host:"localhost",port:1420,strictPort:true,hmr:false,watch:{ignored:[()=>true]}}});
      await server.listen();
    }
    const launch=async(label,settings={})=>{
      if(app) await app.close();
      const session=join(out,String(++count).padStart(2,"0")+"-"+label);
      const guest=process.env.FORGE3D_E04_GUEST_INTERACTIVE==="1";
      const engine={};
      if(guest){
        assert.ok(!dev && edition.startsWith("installed-"));
        for(const name of ["FORGE3D_STUDIO_PYTHON","FORGE3D_VERIFY_WHEEL","FORGE3D_NO_BOOTSTRAP",
            "PYTHONNOUSERSITE","PYTHONDONTWRITEBYTECODE","VK_DRIVER_FILES","VK_ICD_FILENAMES","WGPU_BACKENDS","WGPU_BACKEND"]){
          if(process.env[name])engine[name]=process.env[name];
        }
      }
      app=await launchInstalledStudio({shell:exe,dir:session,root:dev ? process.cwd() : dirname(exe),
        origin:new URL("http://localhost:1420"),endpoint:new URL("http://127.0.0.1:0"),
        blocked:false,packaged:!dev,webviewProfile:join(process.env.FORGE3D_EVIDENCE_SCRATCH||out,"webview"),
        autoDebugPort:guest,env:{...engine,FORGE3D_STUDIO_PROFILE_DIR:profile, ...settings.env}},null);
      const c=app.cdp, ev=expr=>c.evaluate(expr);
      const state=()=>invoke(c,"project_state");
      async function wait(expr,ms=60_000) {
        const deadline=performance.now()+ms;
        let result;
        do {
          result=await ev(expr);
          if(result) return result;
          await delay(50);
        }while(performance.now()<deadline);
        throw Error("Timeout waiting for "+expr+"\n"+await ev("document.body.innerText.slice(-1300)"));
      }
      const shot=async(name)=>{
        const file=join(session,name+".png");
        await writeFile(file,await c.screenshot());
        await record("screenshot",{file,sha256:await sha256File(file)});
      };
      const focus=()=>ev("document.activeElement?.dataset.agentId || document.activeElement?.tagName");
      const click=async(id)=>{
        const target=dom(id);
        await wait("!!"+target+" && !"+target+".disabled && !!"+target+".getClientRects().length");
        await ev(target+".click()");
      };
      const key=async(name,modifiers=0,extra={})=>{
        const keys={Enter:13,Tab:9,Escape:27,ArrowUp:38,ArrowDown:40,ArrowLeft:37,ArrowRight:39,
          End:35,Home:36,Backspace:8,Delete:46,"/":191," ":32};
        const code = name==="/" ? "Slash" : name===" " ? "Space" : /^[a-z]$/i.test(name) ? "Key"+name.toUpperCase()
          : /^\d$/.test(name) ? "Digit"+name : name;
        const windowsVirtualKeyCode=keys[name] ?? name.toUpperCase().charCodeAt(0);
        const args={key:name,code,windowsVirtualKeyCode,modifiers,...extra};
        const text = name==="Enter" ? "\r" : name===" " ? " " : "";
        await c.send("Input.dispatchKeyEvent",text ? {...args,type:"keyDown",text} : {...args,type:"rawKeyDown"});
        await c.send("Input.dispatchKeyEvent",{...args,type:"keyUp"});
      };
      const palette=async(via="ctrl")=>{
        if(via==="button") await click("open-command-forge");
        else if(via==="slash") await key("/");
        else await key("k",2);
        await wait("document.activeElement==="+dom("command-forge-input"));
      };
      const closePalette=async()=>{
        await key("Escape");
        await wait("!"+dom("dialog.command"));
      };
      const receipt=()=>ev("JSON.parse(document.querySelector('#command-result')?.dataset.receipt||'null')");
      const submit=async(text,atomic=false,byKey=true)=>{
        await c.send("Input.insertText",{text});
        await wait(dom("command-forge-input")+".value==="+q(text),4000);
        if(atomic) await click("command.atomic");
        if(byKey) await key("Enter"); else await click("command.run");
      };
      const command=async(text,{expected="applied",answer,atomic=false,keep=false,via="ctrl",byKey=true,timeout=75_000}={})=>{
        const before=await state();
        const started=performance.now();
        await palette(via);
        await submit(text,atomic,byKey);
        const confirmations=[];
        for(const choice of answer?[answer].flat():[]) {
          await wait("!!"+dom("dialog.dirty")+"?.open && "+dom("command-result")+"?.dataset.status==='awaiting_confirmation'");
          const pending=await receipt();
          confirmations.push(pending);
          await record("decision",{text,answer:typeof choice==="function"?"callback":choice,pending,focus:await focus()});
          assert.equal(pending.code,"confirmation_required");
          assert.ok(pending.steps.some(s=>s.status==="awaiting_confirmation"),JSON.stringify(pending));
          if(typeof choice==="function") await choice(pending);
          else await click("dirty."+choice);
        }
        await wait("!!document.querySelector('#command-result[data-receipt]') && !"+dom("command-forge-input")+".readOnly",timeout);
        const finished=performance.now();
        const result=await receipt();
        const message=await ev(dom("command-result")+".innerText");
        const after=await state();
        const obs={text,before:summary(before),after:summary(after),expected,result,message,elapsedMs:finished-started};
        await record("command",obs);
        assert.equal(result.version,1);
        assert.match(result.requestId,/^[\da-f-]{36}$/);
        for(const pending of confirmations)assert.equal(pending.requestId,result.requestId);
        assert.equal(result.completedGroups,result.groups.length);
        assert.equal(result.sessionId,after?.sessionId??null);
        assert.equal(result.projectSequence,after?.projectSequence??null);
        assert.equal(result.revision,after?.revision??null);
        if(result.failedIndex!==null){
          assert.ok(message.includes("Step "+(result.failedIndex+1)+" ·"),message);
          assert.equal(result.steps[result.failedIndex]?.status,result.status);
        }
        assert.ok([expected].flat().includes(result.status),JSON.stringify(obs));
        if(!keep) {
          await closePalette();
          assert.equal(await ev("document.querySelectorAll('dialog[open]').length"),0,"Unexpected dialog after "+text);
        }
        return {...obs,state:after,confirmations,previous:before};
      };
      await wait("!!window.__TAURI_INTERNALS__ && !!"+dom("preset-empty"),120_000);
      // On a restarted WebView the DOM and key handlers may be present while
      // Chromium still drops the first input before presenting content.
      // Wait for that presentation, then send each input exactly once.
      const firstPaint = await wait("document.visibilityState==='visible' && " +
        "performance.getEntriesByName('first-contentful-paint')[0]?.startTime");
      const browser = await ev("({dpr:devicePixelRatio,width:innerWidth,height:innerHeight,userAgent:navigator.userAgent})");
      browser.firstContentfulPaint = firstPaint;
      await record("launch",{label,browser,pid:app.pid,flags:app.flags});
      return {c,ev,wait,key,click,focus,shot,command,submit,palette,closePalette,receipt,state,record,write,session,profile,
        pid:app.pid,close:async()=>{await app.close();app=null}};
    };
    await body({launch,write,record,identity,profile});
    await record("completed",{sessions:count});
  } catch(error) {
    await record("failure",{message:String(error.stack ?? error)});
    if(app) {
      try {
        await write("last-state",await app.cdp.evaluate("({focus:document.activeElement?.outerHTML?.slice(0,350),body:document.body.innerText.slice(0,3600)})"));
        await write("last-display",await app.cdp.evaluate("performance.getEntriesByType('mark').filter(e=>e.name.startsWith('forge3d:display:')).slice(-60).map(e=>({at:e.startTime,kind:e.name,...e.detail}))"));
        await writeFile(join(out,"failure.png"),await app.cdp.screenshot());
      } catch(secondary) { await record("capture-error",String(secondary)) }
    }
    throw error;
  } finally {
    if(app) await app.close();
    if(server) await server.close();
  }
}
