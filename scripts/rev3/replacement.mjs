// Real native IPC. The shell's own recovery store is compared byte-for-byte
// for every rejection and intentionally left in its disposable profile.
import assert from "node:assert/strict";
import {mkdir,readFile,readdir,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {invoke} from "../vp01/cdp.mjs";
import {sha256File} from "../package-windows-inputs.mjs";
import {desktop,options,summary} from "./desktop.mjs";

const config=options();
const out=join(config.out,"cases");
const empty={action:"new",preset:"empty"};
const guard=(s,target,kind="discard",path)=>({expectedSession:s.sessionId,expectedSequence:s.projectSequence,
  ...(kind && {decision:{kind,target,...(kind==="save"?{path:path??null}:{})}})});
await desktop(config,async ({launch,record,write})=>{
  await mkdir(out);
  const {c,state}=await launch("replacement");
  const call=(name,args)=>invoke(c,name,args);
  const status=await call("autosave_status");
  const snapshots=async()=>{
    const names=await readdir(status.directory,{recursive:true,withFileTypes:true}).catch(e=>{if(e.code==="ENOENT")return [];throw e});
    return Object.fromEntries(await Promise.all(names.filter(n=>n.isFile()).map(async n=>{
      const path=join(n.parentPath,n.name);
      return [path,await sha256File(path)];
    })));
  };
  const presets=await call("scene_presets",{availabilityOnly:true});
  await write("catalog",presets);
  const supported=presets.find(p=>p.available);
  const replace=(target,args)=>{
    const {action,...values}=target;
    return call({new:"new_project",restore:"restore_recovery",open:"open_project",close:"close_project"}[action],
      {...values,...args,...(action==="close" && {withSessionId:true})});
  };
  const edit=async(s,exposure)=>(await call("apply_command",{sessionId:s.sessionId,expectedSequence:s.projectSequence,
    command:{type:"setRenderSettings",render:{...s.project.render,exposure}}})).state;
  const seed=async label=>{
    const current=await state();
    let s=await replace(empty,current?guard(current,empty):{});
    const path=join(out,label+".studio3d");
    s=await call("save_project",{sessionId:s.sessionId,expectedSequence:s.projectSequence,path,exclusive:true});
    const dirty=await edit(s,1.71);
    const recovery=await call("autosave_now");
    assert.ok(recovery?.id && dirty.dirty);
    return {dirty,path,recovery};
  };
  const failed=[];
  async function check(name,run){
    try {await run();await record("passed",name);}
    catch(error) {failed.push({name,error:String(error.stack??error)});await record("failed",failed.at(-1));}
  }
  const sample=join(out,"open-target.studio3d");
  await writeFile(sample,await readFile(new URL("../../samples/cube-animation.studio3d",import.meta.url)));
  const broken=join(out,"broken.studio3d");
  await writeFile(broken,'{"project": null');
  const targetHash=await sha256File(sample);
  const labels=["new","open","restore","close",...(supported ? ["starter"] : [])];
  for (const route of labels) {
    await check(route+" rejected",async()=>{
      const {dirty,recovery,path}=await seed(route+"-guard");
      const target=route==="new"?empty:route==="starter"?{action:"new",preset:supported.id}
        :route==="open"?{action:"open",path:sample}:route==="restore"?{action:"restore",id:recovery.id}:{action:"close"};
      const expectRejected=async(label,requested,args)=>{
        const before=await state(), beforeFiles=await snapshots(), file=await sha256File(path);
        const reason=await replace(requested,args).then(()=>null,e=>String(e.message));
        const after=await state(), afterFiles=await snapshots(), actual=await sha256File(path);
        await record("rejection",{route,label,target:requested,reason,before:summary(before),after:summary(after),
          beforeFiles,afterFiles,file,actual});
        assert.ok(reason,route+" unexpectedly accepted "+label);
        assert.deepEqual(after,before);
        assert.deepEqual(afterFiles,beforeFiles);
        assert.equal(actual,file);
        assert.equal(await sha256File(sample),targetHash);
      };
      await expectRejected("no confirmation",target,guard(dirty,target,null));
      await expectRejected("wrong action",target,guard(dirty,route==="close"?empty:{action:"close"}));
      await expectRejected("save collision",target,guard(dirty,target,"save",sample));
      if(route!=="close"){
        const invalid=route==="open"?{action:"open",path:broken}:route==="restore"?{action:"restore",id:"missing.autosave"}:
          {action:"new",preset:"not-in-the-catalog"};
        await expectRejected("invalid candidate",invalid,guard(dirty,invalid,"save"));
      }
      const updated=await edit(dirty,1.72);
      await expectRejected("edited during confirmation",target,guard(dirty,target,"save"));
      await expectRejected("stale session",target,{...guard(updated,target),expectedSession:updated.sessionId-1});
      if(route==="restore"){
        await call("discard_recovery",{id:recovery.id});
        await expectRejected("pruned recovery",target,guard(updated,target,"save"));
      }
    });
    for(const choice of ["discard","save"]) await check(route+" "+choice,async()=>{
      const {dirty,path,recovery}=await seed(route+"-"+choice);
      const target=route==="new"?empty:route==="starter"?{action:"new",preset:supported.id}
        :route==="open"?{action:"open",path:sample}:route==="restore"?{action:"restore",id:recovery.id}:{action:"close"};
      const file=await sha256File(path),beforeFiles=await snapshots();
      const reply=await replace(target,guard(dirty,target,choice));
      const after=await state(),afterFiles=await snapshots();
      const saved=JSON.parse(await readFile(path,"utf8"));
      const actual=await sha256File(path);
      await record("replacement",{route,choice,before:summary(dirty),after:summary(after),file,actual,beforeFiles,afterFiles});
      assert.equal((reply?.sessionId??reply),dirty.sessionId+1);
      if (route==="close") assert.equal(after,null);
      else {
        assert.deepEqual(after,reply);
        if(route==="restore") assert.ok(after.dirty && after.project.render.exposure===1.71);
        if(route==="open") assert.equal(after.project.id,JSON.parse(await readFile(sample,"utf8")).id);
        if(route==="starter") assert.ok(after.project.scene.objects.some(o=>o.kind.type==="terrain"));
      }
      if(choice==="save") { assert.notEqual(actual,file); assert.equal(saved.render.exposure,1.71); }
      else { assert.equal(actual,file); assert.deepEqual(afterFiles,beforeFiles); }
      assert.equal(await sha256File(sample),targetHash);
    });
  }
  await check("clean session has no recovery write",async()=>{
    const current=await state();
    const opened=await replace({action:"open",path:sample},current?guard(current,{action:"open",path:sample}):{});
    assert.equal(opened.dirty,false);
    const files=await snapshots();
    assert.equal(await call("autosave_now"),null);
    assert.deepEqual(await snapshots(),files);
  });
  await write("matrix",{routes:labels,failed});
  assert.deepEqual(failed,[]);
});
