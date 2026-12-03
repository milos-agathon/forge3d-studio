import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { until } from "../viewport-desktop.mjs";
import { pixel } from "../vp14/page.mjs";
import { rgbAt } from "../vp14/pixels.mjs";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";

async function openAuto(cdp, path) {
  await cdp.evaluate(`__TAURI_INTERNALS__.invoke("open_project",{path:${JSON.stringify(path)}}).then(()=>null)`);
  await cdp.evaluate('localStorage.setItem("studio.viewport.mapGrid","0");localStorage.setItem("studio.viewport.renderer","auto");window.leaving=true');
  await cdp.send("Page.reload",{ignoreCache:true});
  await until(cdp,"!window.leaving && !!window.vp15Ready && !!window.forge3dViewportDiagnostics");
  await cdp.evaluate("vp15Ready");
  await cdp.evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"});
    document.querySelector(".viewport-instruments")?.style.setProperty("visibility","hidden")`);
}

export async function mixedPicking(cdp, out, cubeId) {
  const project = JSON.parse(await readFile(join(out,"mixed-grid.studio3d")));
  const polygonId = project.cartography.find(l=>l.type==="polygon").id;
  project.scene.objects.find(o=>o.id===cubeId).transform.translation = {x:0,y:.45,z:0};
  const path = join(out,"mixed-pick.studio3d");
  await writeFile(path,JSON.stringify(project));
  const report = {polygon:polygonId,cube:cubeId,frames:[]};
  const D="forge3dViewportDiagnostics()", ev=s=>cdp.evaluate(s), wait=s=>until(cdp,s);
  await openAuto(cdp,path);
  const button = async (label, selector = "button") => {
    const b = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
    await wait("!!(" + b + ")");
    await ev(b + ".click()");
  };
  await button("Scene", '[role="tab"]');
  const ready = `window.vp14Layers?.some(l=>l.name===${JSON.stringify(polygonId)}) && !!${D}.terrainViewport.diagnosticSubmission && !!${D}.runtime`;
  for (const mode of ["Solid", "Material"]) {
    await button(mode);
    await wait(`${ready} && ${D}.frame.settings.mode==="${mode.toLowerCase()}"`);
    await ev(`${D}.setOrbitPose([0,15,.01],[0,0,0])`);
    for (const visible of [true, false]) {
      const current = `${D}.frame.objects.find(o=>o.id===${JSON.stringify(cubeId)}).visible`;
      if (await ev(current) !== visible) {
        const action = `document.querySelector('[data-object-id="${cubeId}"] [title="${visible ? "Show" : "Hide"} object"]')`;
        await wait("!!(" + action + ")");
        await ev(action + ".click()");
      }
      await wait(`${ready} && ${current}===${visible}`);
      await ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
      // Interior of the cube and fill, five pixels clear of the world-origin marker.
      const point = await ev(`(${pixel})(true,[0,.02,0]).map(v=>Math.floor(v)+5)`);
      const rect = await ev('document.querySelector(".viewport-canvas--terrain").getBoundingClientRect().toJSON()');
      const bytes = await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
      const rgb = rgbAt(decodePng(bytes), point);
      const hit = await ev(`${D}.terrainViewport.pickMapLayer(${JSON.stringify(point)}).then(v=>v??null)`);
      const gpuObjects = await ev(`${D}.terrainViewport.diagnosticSubmission.objects.map(o=>o.id)`);
      const filename = `${mode}-cube-${visible ? "on" : "off"}.png`;
      await writeFile(join(out, filename), bytes);
      report.frames.push({ mode, cubeVisible: visible, point, rgb, hit, gpuObjects, filename });
    }
  }
  for (const mode of ["Solid","Material"]) {
    const [covered,visible] = report.frames.filter(f=>f.mode===mode);
    assert.ok(!covered.gpuObjects.includes(cubeId),"Foreground cube is editor-owned");
    assert.ok(visible.rgb[1] > visible.rgb[0]+45 && covered.rgb.some((v,i)=>Math.abs(v-visible.rgb[i])>30));
    assert.equal(covered.hit,null,mode+" mixed occluder blocks vector picking");
    assert.equal(visible.hit?.uuid,polygonId,mode+" uncovered polygon can be picked");
  }
  return report;
}

export async function materialPicking(cdp, f, out) {
  const project=JSON.parse(await readFile(f.path));
  const camera=project.scene.objects.find(o=>o.kind.type==="camera");
  camera.transform.translation={x:1,y:3,z:-1};
  camera.transform.rotationDeg={x:0,y:0,z:0};
  project.viewport.mode="material";
  const path=join(out,"helper-pick.studio3d");
  await writeFile(path,JSON.stringify(project));
  const report={camera:camera.id,frames:[]};
  const ev=s=>cdp.evaluate(s), wait=s=>until(cdp,s), D="forge3dViewportDiagnostics()";
  await openAuto(cdp,path);
  await ev(`document.querySelector('button[title="Select (V)"]').click()`);
  await wait(`window.vp14Layers?.some(l=>l.name===${JSON.stringify(f.red)}) && ${D}.frame.settings.mode==="material"`);
  const pose=()=>ev(D+".setOrbitPose([0,15,.01],[0,0,0])");
  await pose();
  const settle=()=>ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))))");
  await settle();
  const sample=await ev(`(${pixel})(true,[-3.36,.02,2.22]).map(Math.floor)`);
  const rect=await ev('document.querySelector(".viewport-canvas--terrain").getBoundingClientRect().toJSON()');
  const snap=async label=>{
    await settle();
    const bytes=await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
    const rgb=rgbAt(decodePng(bytes),sample);
    await writeFile(join(out,"material-pick-"+label+".png"),bytes);
    report.frames.push({label,sample,rgb,hit:await ev(D+".lastPick?.hit?.id??null")});
  };
  await snap("before");
  const helpers=await ev(`(() => {
    const v=${D}.terrainViewport, s=v.diagnosticSubmission, cam=new vp14Camera(s.camera);
    return v.icons.features.filter(f=>v.icons.owners.get(f.id)===${JSON.stringify(camera.id)}).map(f=>{
      const [a,b]=f.positions, p=cam.worldToScreen(a.map((x,i)=>(x+b[i])/2),s);
      return [Math.floor(p.x),Math.floor(p.y)];
    });
  })()`);
  const click=p=>cdp.click([rect.x+p[0]+.5,rect.y+p[1]+.5]);
  let point;
  for(const probe of helpers){
    await click(probe); await settle();
    if(await ev(D+".lastPick?.hit?.id")===camera.id){point=probe;break;}
  }
  if(!point) throw Error("No camera stroke hit");
  report.helperPixel=point;
  await snap("selected");
  await pose();await snap("redrawn");
  await click(point);await snap("repeated-click");
  const directHit=await ev(`${D}.terrainViewport.pick(${D}.frame,${JSON.stringify(point)}).then(v=>v?.hit?.id)`);
  report.directHit=directHit;
  await snap("after-read");
  await pose();await snap("redrawn-again");
  assert.equal(report.directHit,camera.id);
  for (const frame of report.frames.slice(1)) {
    assert.equal(frame.hit,camera.id);
    assert.deepEqual(frame.rgb,report.frames[0].rgb,"Fill remains displayed after "+frame.label);
  }
  return report;
}
