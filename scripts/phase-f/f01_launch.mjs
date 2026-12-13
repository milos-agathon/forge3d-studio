// Launch in a fresh packaged profile. Only Standard uses the opt-in TLS
// passthrough to exercise real cancellable downloads. No response is stubbed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join,basename } from "node:path";
import { readdir,stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { throttledGitHubProxy } from "../phase-e/starter_relay.mjs";
import { runDesktop,query,stamp,provisionCache,digests } from "./desktop_probe.mjs";

const edition=process.argv[5]||"Offline", standard=edition==="Standard";
assert.ok(["Standard","Offline"].includes(edition));
assert.ok(!process.env.F01_CACHE_SOURCE,"Fresh profiles only");
const sizes={bryce:15096542,swiss:29156558,"swiss-landcover":29156558+234276875,
  "luxembourg-rail":9289472,"fuji-labels":28183852};
const ids=[...Object.keys(sizes),"empty"];
const expectedAssets=[["Bryce_Canyon_1024.tif","Bryce_Canyon_naip.tif"],["switzerland_dem.tif"],
  ["switzerland_dem.tif","switzerland_land_cover.tif"],["luxembourg_dem.tif","luxembourg_rail.gpkg"],
  ["Mount_Fuji_30m.tif","Mount_Fuji_places.gpkg"],[]];
const relay=standard?await throttledGitHubProxy():null;
const address=relay?.address??"http://127.0.0.1:1";
try {
  await runDesktop("5.4 Launch, starter keys, transfer and recovery • "+edition, async api=>{
    const {c,ev,wait,key,submit,click,data,state,native,escape,profile,screenshot,focus}=api;
    const cache=join(profile,"starter-data","v1");
    const cacheFiles=async()=>digests(cache).catch(e=>{if(e.code==="ENOENT")return {};throw e;});
    const presets=()=>native("scene_presets",{availabilityOnly:false});
    const choice=i=>query("preset-"+ids[i]);
    const digit=i=>key(String(i),"Digit"+i,48+i);
    const allDigits=async()=>{for(let i=1;i<=6;i++)await digit(i);};
    const print=async what=>{
      console.log(what);
      data.observations.push({what,state:stamp(await state()),image:await screenshot(what)});
    };
    const reload=async()=>{
      await ev("window.__previous=true");
      await c.send("Page.reload");
      await wait(async()=>ev("!window.__previous && !!document.querySelector('.app') && !!"+choice(5)).catch(()=>false));
    };
    const waitLaunch=async()=>{
      await wait("!!"+choice(5)+" && !"+choice(5)+".disabled && !document.body.innerText.includes('Checking local data')");
      assert.equal(await state(),null);
    };
    const unchanged=async()=>{
      await delay(215);
      assert.equal(await state(),null);
      assert.equal(relay?.traffic.connectRequests??0,0);
    };
    const issues=[];
    const inspect=async(fresh)=>{
      await waitLaunch();
      const catalog=await presets();
      assert.deepEqual(catalog.map(p=>p.id).sort(),ids.slice(0,5).sort());
      const ready=!standard||!fresh;
      if(ready)await wait("[...document.querySelectorAll('.launch-presets button strong')].filter(s=>s.nextElementSibling.textContent.includes('×')).length===5",85000);
      const screen=await ev("[...document.querySelectorAll('.launch-presets [data-agent-id^=preset-]')].map(b=>({id:b.dataset.agentId,key:b.querySelector('kbd').textContent,label:b.querySelector('strong').innerText,detail:b.querySelector('small').innerText,title:b.title,disabled:b.disabled}))");
      assert.deepEqual(screen.map(b=>b.id),ids.map(id=>"preset-"+id));
      assert.ok(screen.every(b=>b.label.length>3&&!b.disabled));
      assert.equal(screen[5].key,"6");
      assert.match(screen[5].detail,/without terrain/);
      await click("start.new");
      await wait("!!"+query("new.empty"));
      // Availability is rendered before dimensions are read. The dialog can
      // refresh its own five rows even after the launch page has settled.
      const readDialog=()=>ev("Object.fromEntries([...document.querySelectorAll('dialog[open] [data-agent-id^=\"new.preset.\"]')].map(b=>[b.dataset.agentId.slice(11),b.innerText]))");
      const observedAt=Date.now();
      const dialog=await wait(async()=>{
        const descriptions=await readDialog();
        return catalog.every(row=>descriptions[row.id]?.includes(ready?" × ":"Download ")) && descriptions;
      },85000);
      console.log("New project details ready after",Date.now()-observedAt,"ms");
      for(const row of catalog){
        const index=ids.indexOf(row.id), b=screen[index];
        const description=dialog[row.id];
        assert.ok(b.title.includes(row.description)&&description.includes(row.description),JSON.stringify({b,row,description}));
        assert.equal(row.available,ready);
        if(ready){
          assert.equal(row.downloadBytes,null);
          assert.equal(row.reason,null);
          assert.equal(b.key,String(index+1));
          assert.ok(row.grid.every(n=>n>0)&&row.elevationRange[1]>row.elevationRange[0]);
          assert.ok(b.detail.includes(row.grid.join(" × "))&&b.detail.includes(" m"),b.detail);
          assert.ok(description.includes(row.grid.join(" × ")));
        }else{
          assert.equal(row.downloadBytes,sizes[row.id],row.id);
          const size="Download "+(row.downloadBytes/1024**2).toFixed(1)+" MiB";
          assert.ok(b.detail.includes(size)&&description.includes(size));
          assert.ok(row.reason&&b.key==="·");
          if(!b.title.includes(row.reason)&&!b.detail.includes(row.reason))issues.push(row.id+": reason missing on launch");
          if(!description.includes(row.reason))issues.push(row.id+": reason missing from New project");
        }
      }
      data.observations.push({fresh,screen,catalog,dialog});
      await allDigits();
      await wait("!!"+query("new.empty"));
      assert.equal(await state(),null);
      await print(fresh?"new-modal":"new-cached-modal");
      await escape();await wait("!document.querySelector('dialog[open]')");
    };
    await waitLaunch();
    assert.equal(await ev("!!document.querySelector('.recovery')"),false);
    assert.deepEqual(await cacheFiles(),{});
    await print("fresh-launch");
    await inspect(true);
    await click("start.command");await focus("command-forge-input");
    await allDigits();await unchanged();
    await c.send("Input.imeSetComposition",{text:"test",selectionStart:4,selectionEnd:4});
    await allDigits();await unchanged();
    await c.send("Input.imeSetComposition",{text:"",selectionStart:0,selectionEnd:0});
    await escape();await wait("!document.querySelector('dialog[open]')");
    await click("menu.file");await allDigits();await unchanged();await escape();
    await wait("!document.querySelector('[role=menu]')");
    for(let i=1;i<=6;i++){
      const args={key:String(i),code:"Digit"+i,windowsVirtualKeyCode:48+i};
      await c.send("Input.dispatchKeyEvent",{...args,type:"rawKeyDown",autoRepeat:true});
      await c.send("Input.dispatchKeyEvent",{...args,type:"keyUp"});
    }
    await unchanged();
    let next=1;
    const opened=async i=>{
      const s=await wait(state,85000);
      assert.equal(s.sessionId,next,"Expected one new session");
      next+=2; // closing a project also advances Studio's native generation
      assert.deepEqual([...new Set(s.project.assets.map(a=>basename(a.path)))].sort(),[...expectedAssets[i]].sort());
      await wait("!document.querySelector('.launch-anvil') && !!document.querySelector('.viewport')");
      data.observations.push({choice:ids[i],state:stamp(s),assets:s.project.assets.map(a=>basename(a.path))});
      return s;
    };
    const close=async()=>{
      const s=await state();
      await submit("close",s.dirty?{decision:"discard"}:{});
      await waitLaunch();
    };
    if(standard){
      for(let i=1;i<=5;i++)await digit(i);
      await unchanged();
      await digit(6);
      await opened(5);await close();await unchanged();
      data.traffic=relay.traffic;
      const startTransfer=async source=>{
        const before=relay.traffic.connectRequests;
        const id=source==="dialog"?"new.preset.bryce":"preset-bryce";
        if(source==="dialog")await click("start.new");
        await wait("!!"+query(id)+" && !"+query(id)+".disabled");
        await ev("(()=>{const b="+query(id)+"; b.click(); b.click();})()");
        await wait("!!"+query("starter.cancel."+source));
        await wait(()=>relay.traffic.connectRequests>before&&relay.traffic.paused,65000);
        const parts=(await readdir(cache,{recursive:true})).filter(p=>p.endsWith(".part"));
        assert.equal(parts.length,1);
        const progress=(await stat(join(cache,parts[0]))).size;
        assert.ok(progress>0&&progress<3321356,progress);
        assert.equal(await native("cancel_starter_download",{requestId:randomUUID()}),false);
        assert.ok(await ev(query(id)+".disabled"));
        await allDigits();
        assert.equal(await state(),null);
        assert.equal(relay.traffic.connectRequests,before+1);
        data.observations.push({source,part:parts[0],progress,requests:relay.traffic.connectRequests});
      };
      for(const source of ["launch","dialog"]){
        await startTransfer(source);
        await print("paused-"+source);
        await click("starter.cancel."+source);
        await wait("document.body.innerText.toLowerCase().includes('cancelled') && document.body.innerText.includes('retry')");
        assert.deepEqual(await cacheFiles(),{});
        assert.equal(await state(),null);
        await print("cancelled-"+source);
        if(source==="dialog")await click("new.cancel");
        await waitLaunch();
      }
      await startTransfer("dialog");
      await click("new.empty");
      await opened(5);
      const edit=await submit("exposure 1.07");
      const saved=edit.after;
      relay.release();
      await wait(async()=> (await native("scene_presets",{availabilityOnly:true})).find(p=>p.id==="bryce")?.available,120000);
      await click("menu.file");await click("file.new");
      await wait("!!"+query("new.preset.bryce")+" && !"+query("new.preset.bryce")+".disabled && document.body.innerText.includes('is ready')");
      assert.deepEqual(stamp(await state()),stamp(saved));
      assert.equal((await state()).project.id,saved.project.id);
      const downloaded=await cacheFiles();
      assert.equal(Object.keys(downloaded).length,2);
      for(const [file,hash] of Object.entries(downloaded))assert.ok(file.startsWith(hash),file);
      data.observations.push({downloaded,dirtyProjectRetained:stamp(saved)});
      await print("transfer-completed");
      await click("new.cancel");await close();
      // W.3 covers all transfers. Avoid downloading another 301 MB for the
      // shortcut test. Audit the immutable packaged files before using them.
      data.provisionedAfterTransfer=await provisionCache(process.argv[6],profile);
      await reload();
      await inspect(false);
    }
    for(let i=0;i<ids.length;i++){
      await waitLaunch();
      console.log("Pressing",i+1,ids[i]);
      await digit(i+1);
      await digit(i+1);
      const s=await opened(i);
      await delay(260);
      assert.equal((await state()).sessionId,s.sessionId);
      assert.equal(await ev("document.querySelectorAll('dialog[open]').length"),0);
      if(i<5)await close();
    }
    const edited=(await submit("exposure 1.03")).after;
    const entry=await native("autosave_now")??(await native("list_recovery"))[0];
    assert.ok(entry?.id);
    await close();
    await reload();
    await waitLaunch();
    const restore="recovery."+entry.id+".restore";
    await wait("!!"+query(restore));
    const priority=await ev("(()=>{const r=document.querySelector('.recovery'),a=document.querySelector('.launch-anvil');return {first:!!(r.compareDocumentPosition(a)&4),bottom:r.getBoundingClientRect().bottom,top:a.getBoundingClientRect().top}})()");
    assert.ok(priority.first&&priority.bottom<=priority.top,JSON.stringify(priority));
    await print("recovery-first");
    await click(restore);
    const recovered=await wait(state);
    assert.equal(recovered.sessionId,next);
    assert.ok(recovered.dirty);
    assert.equal(recovered.project.name,edited.project.name);
    await wait("!document.querySelector('.recovery,.launch-anvil')");
    data.observations.push({priority,entry,recovered:stamp(recovered)});
    await print("restored");
    assert.deepEqual(issues,[]);
  },{env:{HTTPS_PROXY:address,ALL_PROXY:address,NO_PROXY:""}});
} finally { await relay?.close(); }
