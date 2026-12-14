// Common contract for the inherited F01 procedures and the current desktop bridge.
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdir,readdir,stat} from "node:fs/promises";
import {resolve,join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {sha256File} from "../package-windows-inputs.mjs";
import {invoke} from "../vp01/cdp.mjs";
import {desktop,dom,options,summary} from "./desktop.mjs";

export const query=dom;
export const stamp=s=>s && {...summary(s),id:s.sessionId,history:s.historyLen};
export async function digests(root,match=/./){
  const files={};
  for(const name of (await readdir(root,{recursive:true})).sort()){
    const path=join(root,name);
    if(match.test(name) && (await stat(path)).isFile())files[name]=await sha256File(path);
  }
  return files;
}

export {provisionCache} from "./provision.mjs";

export async function runDesktop(name,check,{env}={}) {
  const config=options();
  const output=config.out, workspace=join(output,"fixtures");
  await desktop(config,async({launch,identity,record,write,profile})=>{
    const ui=await launch("replay",{env});
    const {c,ev,click,key,command,state}=ui;
    const native=(op,args)=>invoke(c,op,args);
    const data={name,...identity,actions:[],observations:[],passed:false};
    await mkdir(workspace);
    const wait=async(test,timeout=60000)=>{
      if(typeof test==="string")return ui.wait("!!("+test+")",timeout);
      const end=performance.now()+timeout;
      do{
        const result=await test();
        if(result)return result;
        await delay(50);
      }while(performance.now()<end);
      throw Error("Timeout at "+String(test).slice(0,320));
    };
    const focus=async id=>{
      await wait(query(id)+"?.getClientRects().length > 0 && !"+query(id)+".disabled");
      await ev(query(id)+".focus()");
      assert.equal(await ui.focus(),id);
    };
    const fileDialog=async (op,path)=>{
      const args=["-NoProfile","-NonInteractive","-File",resolve("scripts/rev3/file_dialog.ps1"),
        "-StudioPid",String(ui.pid),"-Shell",config.exe,"-Operation",op,"-Fixtures",workspace];
      if(path)args.push("-Path",path);
      const {stdout}=await promisify(execFile)("powershell.exe",args,{timeout:35000,windowsHide:true});
      const picker=JSON.parse(stdout.trim());
      data.observations.push({picker});
      await record("file-dialog",picker);
      return picker;
    };
    const submit=async(text,{status="applied",decision,keep=false,byKey=false,hook,atomic=false,timeout=75_000}={})=>{
      const answer=decision===undefined?undefined:[decision].flat().map(action=>async pending=>{
        if(hook)await hook(pending);
        await click("dirty."+action);
      });
      const r=await command(text,{expected:status,answer,keep,byKey,via:byKey?"ctrl":"button",atomic,timeout});
      data.actions.push({text,ms:r.elapsedMs,before:r.before,after:r.after,receipt:r.result,view:r.message});
      return {receipt:r.result,before:r.previous,after:r.state,view:r.message,confirmations:r.confirmations};
    };
    try{
      await check({data,c,ev,native,state,wait,click,focus,submit,fileDialog,workspace,profile,output,
        prepare:async text=>{
          await ui.palette();
          await c.send("Input.insertText",{text});
          await wait(dom("command-forge-input")+".value==="+JSON.stringify(text));
        },
        cases:config.cases??[],key:(name,_code,_vk,modifiers=0)=>key(name,modifiers),ui,
        screenshot:ui.shot,readReceipt:ui.receipt,escape:()=>key("Escape"),enter:()=>key("Enter"),
        closePalette:ui.closePalette});
      assert.equal(new Set(data.actions.map(a=>a.receipt.requestId)).size,data.actions.length);
      assert.equal(await sha256File(config.exe),identity.exeSha256);
      data.passed=true;
    }finally{
      await write("probe",data);
      console.log(JSON.stringify({name,passed:data.passed,actions:data.actions.length,observations:data.observations.length}));
    }
  });
}
