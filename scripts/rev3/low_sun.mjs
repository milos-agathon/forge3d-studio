// Adapted from the earlier Studio Phase F qualification procedure f01_low_sun.mjs.
// Repeat the VP-33 shadowed fixture with identical settings in the frozen main baseline and current Studio.
import assert from "node:assert/strict";
import { readFile,mkdir,writeFile } from "node:fs/promises";
import { join,resolve,dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";
import { createFixture,verifyFixture,CUBE_ID } from "../vp01/fixture.mjs";

const [old,current,history,payload,out]=process.argv.slice(2,7).map(p=>resolve(p));
const tier=process.argv[7]??"high";
assert.ok(["high","eco"].includes(tier));
await mkdir(out);
const source = JSON.parse(await readFile(payload));
const prior = JSON.parse(await readFile(history));
assert.equal(await sha256File(old),prior.shellSha256);
assert.equal(await sha256File(current),source.shellSha256);
const reference=await createFixture(join(out,"fixture"));
const project=JSON.parse(await readFile(reference.path));
project.scene.objects=project.scene.objects.filter(o=>o.id!==CUBE_ID);
project.selection=[];
project.name="shadowed";
const sun=project.scene.objects.find(o=>o.kind.type==="light");
sun.transform.translation={x:-18,y:1.575,z:0};
Object.assign(project.render,{shadows:true,sunVisibility:true,shadowResolution:1024});
const path=join(out,"fixture","shadowed.studio3d");
await writeFile(path,JSON.stringify(project,null,2));
const baseline=await sha256File(path);
const runs=[];
const plan={fixture:baseline,protected:reference.identity,tier,controlFingerprint:prior.sourceFingerprint,sun:sun.transform.translation,sourceFingerprint:source.sourceFingerprint,
  wheelSha256:await sha256File(process.env.FORGE3D_VERIFY_WHEEL),threshold:{rgbMae:2,bandingDelta:0.005},
  measure:"Central 60% of the viewport. Compare horizontal and vertical flat runs adjacent to visible luminance steps at least 8/255.",runs};
await writeFile(join(out,"plan.json"),JSON.stringify(plan,null,2));
for(const [tag,shell] of [["control",old],["candidate",current]]){
  for(const renderer of ["forge3d-web","compatibility"]){
    const name=tag+"-"+renderer;
    const profile=join(out,name+"-profile");
    await mkdir(profile);
    const app=await launchStudio({shell,dir:join(out,name),root:dirname(shell),
      endpoint:new URL("http://127.0.0.1:0"),blocked:false,packaged:true,env:{FORGE3D_STUDIO_PROFILE_DIR:profile}});
    const c=app.cdp, ev=s=>c.evaluate(s);
    try{
      await c.send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
      await until(c,"!!document.querySelector('.command-trigger')");
      const engine=await invoke(c,"forge3d_probe",{force:false});
      assert.equal(engine.identity?.wheelSha256,plan.wheelSha256,JSON.stringify(engine));
      assert.ok(engine.identity.nativeExtensionSha256);
      await ev("document.querySelector('.command-trigger').click()");
      await until(c,"!!document.querySelector('[data-agent-id=command-forge-input]')");
      await ev("document.querySelector('[data-agent-id=command-forge-input]').focus()");
      await c.send("Input.insertText",{text:'perf '+tier+'; open "' + path.replaceAll("\\","/") + '"'});
      await ev("document.querySelector('.command-forge form').requestSubmit()");
      await until(c,"!!document.querySelector('[data-agent-id=command-result][data-status=applied]')");
      await ev("document.querySelector('.command-forge header button').click()");
      await ev("[...document.querySelectorAll('.menu__button')].find(b=>b.innerText==='View').click()");
      await until(c,"!!document.querySelector('[role=menuitemradio]')");
      await ev("[...document.querySelectorAll('[role=menuitemradio]')].find(b=>b.innerText.toLowerCase().startsWith('"+renderer+"')).click()");
      await until(c,"document.querySelector('.viewport')?.dataset.terrainReady==='true'");
      await until(c,"document.querySelector('[data-viewport-backend]')?.innerText.toLowerCase().includes('"+renderer+"') && !/Starting|Loading|Preparing/.test(document.querySelector('[data-viewport-backend]').innerText)");
      await delay(4000);
      const state=await invoke(c,"project_state");
      const metric=await ev(`(()=>{
        const {x,y,width,height}=document.querySelector('.viewport').getBoundingClientRect();
        return {clip:{x,y,width,height},profile:document.querySelector('.app').dataset.profile,
          backend:document.querySelector('[data-viewport-backend]').innerText,
          labels:document.querySelector('.viewport').innerText.slice(0,320)};
      })()`);
      assert.equal(metric.profile,tier);
      const file=join(out,name+".png");
      await writeFile(file,await c.screenshot(metric.clip));
      const snapshot={scene:state.project.scene,viewport:state.project.viewport,render:state.project.render};
      assert.equal(snapshot.render.shadows,true);
      if(runs.length)assert.deepEqual(snapshot,runs[0].snapshot);
      assert.equal(await sha256File(path),baseline);
      assert.deepEqual((await verifyFixture(reference.path)).identity,reference.identity);
      runs.push({tag,renderer,snapshot,metric,engine,shellSha256:await sha256File(shell),pngSha256:await sha256File(file)});
      await writeFile(join(out,"capture.json"),JSON.stringify(plan,null,2));
      console.log(name,metric.backend,metric.clip);
    }finally{await app.close();}
  }
}
