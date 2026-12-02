import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "../node_modules/@forge3d/web/dist/png-decode.js";
import "./prepare-viewport-runtime.mjs";
import { desktop, fieldCheckout, until } from "./viewport-desktop.mjs";
import { verifyProvenance } from "./vp01/fixture.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { observeContexts } from "./vp01/startup.mjs";
import { instrument } from "./vp07-page.mjs";
import { makeFixtures, probes } from "./vp14/fixture.mjs";
import { observePage, pixel, saddleControl, holdNextVector, extendFieldLines } from "./vp14/page.mjs";
import { checkClippedAllocation, checkSelectionAdmission } from "./vp14/selection.mjs";
import { checkMixedGrid } from "./vp14/mixed.mjs";
import { annotate, assertCrossing, assertOblique, gridBands, profile, registeredFrames, rgbAt, strokeWidth } from "./vp14/pixels.mjs";

const root=fileURLToPath(new URL("../",import.meta.url)), field=fieldCheckout(root);
const out=await mkdtemp(join(tmpdir(),"studio-vp14-"));
console.log("VP-14 evidence",out);
process.env.PYTHONDONTWRITEBYTECODE="1";
process.env.FORGE3D_STUDIO_PYTHON??=execFileSync("python",["-c","import sys;print(sys.executable)"],{encoding:"utf8"}).trim();
const fixture=await makeFixtures(root,out);
const revision=cwd=>execFileSync("git",["rev-parse","HEAD"],{cwd,encoding:"utf8"}).trim();
const report={studio:revision(root),field:revision(field),runtime:await verifyProvenance(),fixture,frames:[],widths:[],contexts:[]};
report.sourceSha256={};
for(const file of ["src/viewport/Viewport3D.tsx","src/viewport/polygonMesh.ts","src/viewport/forge3dWebViewport.ts",
  "src/viewport/mapStrokes.ts","src/viewport/mapPresentation.ts","src/viewport/mapPresentation.wgsl",
  "src/viewport/Viewport3D.tsx","src/viewport/forge3dWebViewport.ts","src/styles.css",
  "src/viewport/viewportState.ts","src/viewport/viewportObjects.ts","scripts/vp14.mjs","scripts/vp14/page.mjs",
  "scripts/vp14/fixture.mjs","scripts/vp14/pixels.mjs","scripts/vp14/selection.mjs","scripts/vp14/mixed.mjs","src-tauri/src/studio_render.py",
  "vendor/forge3d-web/provenance.json"]) report.sourceSha256[file]=sha256(await readFile(join(root,file)));
assert.equal(report.runtime.sha256,"dbd09a86356ee93b86542ba30ccf2bfbc37e15d2c1752f2ed97085b91ae2b4d2");
const J=JSON.stringify, raf="new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))";
const D="forge3dViewportDiagnostics()", S=D+".terrainViewport.diagnosticSubmission";
const native='__TAURI_INTERNALS__.invoke("project_state")';
const {survey,red,blue}=fixture;
const metrics={width:1440,height:900,mobile:false};
const world=([u,v])=>[(u-.5)*12,.02,(v-.5)*6];

async function session(cdp,role) {
  const studio=role==="candidate", ev=s=>cdp.evaluate(s), wait=s=>until(cdp,s);
  const canv=studio?'document.querySelector(".viewport-canvas--terrain")':'__vp01FieldDiagnostics().runtime.renderer.domElement';
  const textButton=(label,selector="button")=>`[...document.querySelectorAll(${J(selector)})].find(el=>el.textContent.trim()===${J(label)})`;
  const button=async(label,selector)=>{const expr=textButton(label,selector);await wait("!!("+expr+")");await ev(expr+".click()");};
  const row=name=>`[...document.querySelectorAll(".layerrow")].find(el=>el.querySelector(".layerrow__name").textContent===${J(name)})`;
  const eye=async name=>{await ev(row(name)+'.querySelector(".layerrow__eye").click()');};
  const select=async name=>{await ev(row(name)+'.querySelector(".layerrow__main").click()');await wait(row(name)+'.classList.contains("is-selected")');};
  const selected=()=>ev('document.querySelector(".layerrow.is-selected")?.dataset.layerId');
  const map='(window.vp14Layers??[]).filter(l=>l.name!=="Studio helpers")';
  const surveyExpr=map+`.find(l=>l.name===${J(survey.id)})`;
  const fdiag="__vp01FieldDiagnostics().runtime";
  const ready=async(on=true)=>{
    if(studio) await wait(on?`${map}.length===3`:`${map}.length===2 && !${surveyExpr}`);
    else await wait(fdiag+".lineMaterials.length==="+(on?5:2));
    await ev(raf);
  };
  const open=async(path)=>{
    await ev("window.vp14Open=null;probe.path="+J(path));
    await wait(`(() => {
      const item=[...document.querySelectorAll("[role=menuitem]")].find(e=>e.textContent.includes("Open…"));
      if (item && !item.disabled) { item.click(); return true; }
      const file=${textButton("File",".menu__button")};
      if (file?.getAttribute("aria-expanded")==="false") file.click();
      return false;
    })()`);
    await wait("window.vp14Open!==null");
    const error=await ev("vp14Open?.project ? null : vp14Open");
    assert.equal(error,null,"Open project "+J(error));
    await ev(raf);
  };
  const pose=async(eye,aim)=>{
    if(studio) await ev(`${D}.setOrbitPose(${J(eye)},${J(aim)})`);
    else await ev(`{const r=${fdiag};r.camera.position.fromArray(${J(eye)});r.orbit.target.fromArray(${J(aim)});r.orbit.update();r.needsRender=true}`);
    await ev(raf);
  };
  const project=point=>ev(`(${pixel})(${studio},${J(point)})`);
  const input=async(label,value)=>{
    const expr=`[...document.querySelectorAll("label.field")].find(e=>e.textContent.trim()===${J(label)}).querySelector("input")`;
    await ev(`{const el=${expr};el.focus();el.select()}`);await cdp.send("Input.insertText",{text:String(value)});
    await ev("document.activeElement.blur()");await ev(raf);
  };
  const snap=async()=>{
    const rect=await ev(canv+".getBoundingClientRect().toJSON()");
    return cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
  };
  const at=(png,point)=>rgbAt(decodePng(png),point);
  async function pair(tag,points) {
    await ready();const on=await snap();await eye("Survey");await ready(false);
    if(studio) {
      const uuid=await selected();assert.equal(uuid,survey.id);
      (report.layerSelection??=[]).push({tag,visible:false,uuid});
    }
    const off=await snap();await eye("Survey");await ready();
    const a=join(out,tag+"-on.png"),b=join(out,tag+"-off.png");
    await writeFile(a,on);await writeFile(b,off);
    annotate(a,b,join(out,tag+"-crops.png"),tag,points);
    return {on,off};
  }
  async function clippingPair(tag, points, exterior, clearPanel = false) {
    if (studio) return pair(tag, points);
    // Field's instrument panel covers (612,203) in the high-north view.
    // Keep the camera and probe fixed across all three desktop captures.
    const panel = 'document.querySelector(".viewport-instruments")';
    const visibility = clearPanel ? await ev(panel + ".style.visibility") : null;
    try {
      if (clearPanel) await ev(panel + '.style.visibility="hidden"');
      const frames = await pair(tag, points);
      await ev(`(${extendFieldLines})()`);
      try {
        await ev(raf);
        const broken = await snap();
        await writeFile(join(out, tag + "-extended.png"), broken);
        const columns = {};
        for (const key of exterior) {
          const sample = profile(broken, frames.on, points[key], 3);
          assert.ok(sample.peak > 30, tag + " extended geometry must reach " + key);
          columns[key] = {point: points[key], rows: sample.rows, peak: sample.peak};
        }
        (report.fieldClipping ??= []).push({tag, columns});
      } finally {
        await ev("vp14RestoreFieldLines(); delete window.vp14RestoreFieldLines");
        await ev(raf);
      }
      return frames;
    } finally {
      if (clearPanel) await ev(panel + ".style.visibility=" + J(visibility));
    }
  }
  // Open the initial project in the native session before mounting its viewport.
  // Both historical and current shells hydrate from project_state at startup.
  await ev(`__TAURI_INTERNALS__.invoke("open_project",{path:${J(fixture.ridge)}}).then(()=>null,e=>{throw Error(String(e))})`);
  await ev('localStorage.setItem("studio.viewport.mapGrid","0");window.vp14Leaving=true');
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`(${instrument})();window.vp14Observe=(${observePage})(${studio});`});
  await cdp.send("Page.reload",{ignoreCache:true});
  await wait("!window.vp14Leaving && "+(studio?"!!window.forge3dViewportDiagnostics":"!!window.__vp01FieldDiagnostics"));
  await ev("vp14Observe");
  await button("Cartography",'[role="tab"]');
  await wait("!!("+row("Survey")+")");
  await select("Survey");
  await ev('document.querySelector(\'.recovery button[aria-label="Dismiss"]\')?.click();Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"})');
  await ready();
  if(studio) {
    report.loadedRuntime = await loadedRuntime(cdp);
    report.saddle=await ev(`(${saddleControl})()`);
    assert.equal(report.saddle.automatic,4);
    assert.equal(report.saddle.groundVertices[4],8);
    assert.deepEqual([report.saddle.groundVertices[0],report.saddle.groundVertices[9]],[-.5,.5]);
  }
  if (!studio) assert.equal(await ev(fdiag+".renderer.getContext().constructor.name"),"WebGL2RenderingContext");
  const pointSet=async names=>Object.fromEntries(await Promise.all(names.map(async name=>[name,await project(world(probes[name]))])));
  for(const mode of ["solid","material"]) {
    await ev(`document.querySelector('button[title^="${mode==="solid"?"Solid mode":"Material preview"}"]').click()`);
    await wait(`(async()=>(await ${native}).project.viewport.mode===${J(mode)})()`); await ready();
    for(const side of [1,-1]) {
      const eyePose=[0,4,side*15],aim=[0,.55,0];await pose(eyePose,aim);
      const bridgeCount=await ev("geometryCalls.length");
      await pose([0,4,side*15.1],aim);await pose(eyePose,aim);
      if(studio)assert.equal(await ev("geometryCalls.length"),bridgeCount);
      const name=role+"-"+mode+"-"+(side>0?"south":"north");
      const exterior=side>0?["west","east","gap"]:["northWest","northEast","northGap"];
      const points=await pointSet(["trail","water","fallback",...exterior]);
      const {on,off}=await clippingPair(name,points,exterior);
      const result={role,mode,name,eye:eyePose,aim,dpr:await ev("devicePixelRatio"),size:await ev(`[${canv}.width,${canv}.height]`),
        backend:studio?await ev('document.querySelector("[data-viewport-backend]").textContent'):"Field WebGL2",points,pixels:{}};
      for(const key of Object.keys(points)) {
        const p=profile(on,off,points[key],3);
        result.pixels[key]={peak:p.peak,colour:p.colour,rows:p.rows};
      }
      report.frames.push(result);
      if (studio) assert.equal(result.backend, "Viewport forge3d-web · WebGPU available");
      assertOblique(result.pixels, side>0, exterior, name);
    }
    // From low in the north, the ridge hides the in-bounds endpoint chord.
    // Raise the camera on that same side until both retained arms are visible.
    await pose([0,16,-5],[0,.55,0]);
    const tag=role+"-"+mode+"-north-clip-control";
    const points=await pointSet(["exitArm","returnArm","west","east","gap"]);
    const {on,off}=await clippingPair(tag,points,["west","east","gap"],true);
    const peaks=Object.fromEntries(Object.entries(points).map(([name,xy])=>[name,profile(on,off,xy,3).peak]));
    for(const name of ["exitArm","returnArm"])assert.ok(peaks[name]>30,tag+" visible "+name);
    for(const name of ["west","east","gap"])assert.equal(peaks[name],0,tag+" clipped "+name);
    (report.clipControls??=[]).push({role,mode,tag,points,peaks});
  }
  // Horizontal ground stroke, camera level in roll. The profile is vertical in framebuffer pixels.
  await ev('document.querySelector(\'button[title^="Solid mode"]\').click()');await ev(raf);
  for(const dpr of [1,1.25]) {
    await cdp.send("Emulation.setDeviceMetricsOverride",{...metrics,deviceScaleFactor:dpr});
    if(!studio && dpr!==1) {
      // Field reads the display DPR when constructing its renderer.
      await button("File",".menu__button");
      await ev('[...document.querySelectorAll("[role=menuitem]")].find(b=>b.textContent.includes("Close project")).click()');
      await wait('!document.querySelector(".viewport")');
      await open(fixture.ridge);await wait("!!("+row("Survey")+")");await select("Survey");
      await ev('Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"})');
      await ready();
    }
    await ev('window.dispatchEvent(new Event("resize"))');
    await wait(`${canv}.width===${720*dpr} && devicePixelRatio===${dpr}`);
    await pose([0,14,.05],[0,0,0]);
    for(const width of [2,4]) {
      await input("Width (px)",width);
      await wait(studio?`${surveyExpr}?.style.lineWidth===${width*dpr}`:fdiag+`.lineMaterials.some(m=>m.linewidth===${width})`);
      const points=await pointSet(["fallback","trail","water","gap"]);
      const name=role+"-width-"+width+"-dpr-"+dpr;
      const {on,off}=await pair(name,points);
      const stroke=strokeWidth(on,off,points.fallback);
      const colors=Object.fromEntries(["trail","water","fallback"].map(k=>[k,profile(on,off,points[k],5).colour]));
      report.widths.push({role,dpr,width,stroke,colors,points});
      if(studio) {
        const uuid=await selected();assert.equal(uuid,survey.id);
        report.layerSelection.push({dpr,width,visible:true,uuid});
        const layers=await ev(map);
        const actual=layers.find(l=>l.name===survey.id);
        const bridge=await ev('geometryCalls.find(c=>c.args.legendField==="class").body');
        assert.equal(actual.style.drape,false);
        assert.equal(bridge.lines.length,4);
        assert.deepEqual(Object.keys(bridge.palette).sort(),["Trail","Water"]);
        assert.equal(bridge.categories[2],"");
        assert.equal(actual.features.find(f=>f.properties.line===2).positions[0][0],-60);
        const reentry=actual.features.filter(f=>f.properties.line===3);
        assert.equal(reentry.length,2);
        assert.equal(reentry[0].positions[1][0],60);
        assert.equal(reentry[1].positions[0][0],60);
        assert.notEqual(reentry[0].positions[1][2],reentry[1].positions[0][2]);
        report.submitted=layers;
      }
    }
  }
  await button("Material");
  await wait(`(async()=>(await ${native}).project.viewport.mode==="material")()`);await ready();
  const samples=await pointSet(["trail","water","fallback"]);
  const material=await pair(role+"-material-swatches",samples);
  (report.materialColours??={})[role]=Object.fromEntries(Object.entries(samples).map(([name,p])=>[name,profile(material.on,material.off,p).colour]));
  await button("Solid");await wait(`(async()=>(await ${native}).project.viewport.mode==="solid")()`);await ready();
  const cross=await project(world(probes.crossing));
  const upperBlue=at(await snap(),cross);
  await select("Red");
  await ev(row("Red")+'.querySelector(\'[title="Move up"]\').click()');
  await wait(`(async()=>(await ${native}).project.cartography.at(-1).id===${J(red.id)})()`);
  if(studio)await wait(map+`.at(-1)?.name===${J(red.id)}`);else { await wait(fdiag+".lineMaterials.at(-1)?.color.r===1 && "+fdiag+".lineMaterials.at(-1)?.color.b===0"); await ev(raf); }
  const redTopFrame=await snap();
  await writeFile(join(out,role+"-ridge-red-top.png"),redTopFrame);
  const upperRed=at(redTopFrame,cross);
  if(studio)assert.equal(await selected(),red.id,"Moved row keeps selection");
  (report.order??=[]).push({role,cross,upperBlue,upperRed,stack:studio?await ev(map+".map(l=>({uuid:l.name,layerId:l.layerId,zOrder:l.zOrder}))"):undefined});
  if(studio)assert.ok(upperBlue[2]>upperBlue[0] && upperRed[0]>upperRed[2],role+" translucent overlap "+J({upperBlue,upperRed}));
  if(studio)await editorCases();
  await crossingCases();

  if (studio) {
    report.budgetCaps = [];
    for (const [mode,budget] of [["solid",35_000_000],["material",77_900_000]]) {
      const scene = JSON.parse(await readFile(fixture.flatHalf));
      scene.viewport.mode = mode;
      for (const layer of scene.cartography) layer.visible = false;
      const path = join(out,`constrained-${mode}.studio3d`);
      await writeFile(path,J(scene));
      await ev(`(async()=>{
        const {Forge3DRuntime:R}=await import("/forge3d-web/index.js");
        const create=R.create;
        window.restoreMapBudget=()=>{R.create=create;};
        R.create=function(canvas,opts){return create.call(this,canvas,{...opts,memoryBudgetBytes:${budget}});};
      })()`);
      try {
        await open(path);
        await ev('Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"});window.dispatchEvent(new Event("resize"))');
        await wait(S+"?.width===720 && "+S+".height===540");
        await eye("Survey"); await wait(map+".length===1");
        await eye("Red"); await wait(map+".length===2");
        await pose([0,14,.05],[0,0,0]);
        const start = await project(world([.50,.75]));
        const points = [-3,3,15].map(dx=>[start[0]+dx,start[1]]);
        const grab = async tag => {
          const png=await snap();
          await writeFile(join(out,`constrained-${mode}-${tag}.png`),png);
          return points.map(pt=>at(png,pt));
        };
        const on=await grab("on");
        const state=await ev(`(()=>{const h=${D}.terrainViewport;return {memory:h.diagnosticRuntime.getMemoryReport(),
          extra:h.presentedAppearance.mapDisplayBytes,editor:h.diagnosticSubmission.editorMapStrokes};})()`);
        assert.equal(state.memory.budgetBytes,budget);
        assert.ok(state.memory.currentBytes+state.extra<=budget);
        await eye("Red"); await wait(map+".length===1"); await ev(raf);
        const off=await grab("off");
        for (let n=0;n<points.length;n++) {
          const source=[255,54,30];
          assert.ok(on[n].every((v,i)=>Math.abs(v-(source[i]+off[n][i])/2)<=3),
            mode+" terminal cap or shaft "+J({on,off}));
        }
        report.budgetCaps.push({mode,budget,points,on,off,state});
      } finally { await ev("restoreMapBudget()"); }
    }
  }

  async function crossingCases() {
    // A flat surface gives both centre lines identical depth. The isolated
    // red and ground controls supply display-space source and destination RGB.
    await cdp.send("Emulation.setDeviceMetricsOverride",{...metrics,deviceScaleFactor:1});
    if(!studio){
      await button("File",".menu__button");
      await ev('[...document.querySelectorAll("[role=menuitem]")].find(b=>b.textContent.includes("Close project")).click()');
      await wait('!document.querySelector(".viewport")');
    }
    for(const [opacity,path] of [[0.5,fixture.flatHalf],[1,fixture.flatOpaque]]) {
      await open(path);await select("Red");
      await ev('Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"});window.dispatchEvent(new Event("resize"))');
      await wait(canv+".width===720 && "+canv+".height===540");
      for(const mode of ["Solid","Material"]) {
        await button(mode);
        await wait(`(async()=>(await ${native}).project.viewport.mode===${J(mode.toLowerCase())})()`);
        await pose([0,14,.05],[0,0,0]);await ready();
        const dpr=await ev("devicePixelRatio"), p=await project(world(probes.crossing));
        const start=await project(world([.5,.75]));
        const points={cross:p,blueShaft:[p[0],p[1]-16*dpr],outer:[start[0]-2*dpr,start[1]],inner:[start[0]+2*dpr,start[1]],
          shaft:[start[0]+15*dpr,start[1]],joint:await project(world([.70,.75]))};
        const capture=async(name)=>{
          await ev(raf);
          const png=await snap(), frame=decodePng(png);
          await writeFile(join(out,`${role}-flat-${opacity}-${mode}-${name}.png`),png);
          return Object.fromEntries(Object.entries(points).map(([k,xy])=>[k,rgbAt(frame,xy)]));
        };
        const reorder=async(up)=>{
          const top=up?red:blue, channel=up?"r":"b";
          await ev(row("Red")+`.querySelector('[title="Move ${up?"up":"down"}"]').click()`);
          await wait(`(async()=>(await ${native}).project.cartography.at(-1).id===${J(top.id)})()`);
          await wait(studio?map+`.at(-1)?.name===${J(top.id)}`:fdiag+`.lineMaterials.at(-1)?.color.${channel}===1`);
          if(studio)assert.equal(await selected(),red.id);
        };
        const inventory=async(n)=>wait(studio?map+".length==="+n:fdiag+".lineMaterials.length==="+(n+2));
        const blueTop=await capture("blue-top");await reorder(true);
        const redTop=await capture("red-top");await eye("Blue");await inventory(2);
        const redOnly=await capture("red-only");await eye("Red");await inventory(1);
        const ground=await capture("ground");
        await eye("Blue");await inventory(2);
        const blueOnly=await capture("blue-only");
        await eye("Red");await inventory(3);await reorder(false);
        const rowResult={role,mode,opacity,points,blueTop,redTop,redOnly,blueOnly,ground};
        (report.flatCrossings??=[]).push(rowResult);
        assertCrossing(rowResult);
        for(const key of ["inner","outer"])assert.ok(redOnly[key].every((v,i)=>Math.abs(v-redOnly.shaft[i])<=2),
          `${role} ${mode} red ${opacity} ${key} cap ${redOnly[key]} vs shaft ${redOnly.shaft}`);
        if(opacity===1)assert.deepEqual(redTop.cross,redOnly.cross,role+" opaque red covers lower blue in "+mode);
        else assert.ok(redTop.cross[0]>blueTop.cross[0]+25 && blueTop.cross[2]>redTop.cross[2]+25,
          role+" half-alpha stack order in "+mode);
      }
    }
    for(const mode of ["Solid","Material"]){
      const find=opacity=>report.flatCrossings.find(r=>r.role===role && r.mode===mode && r.opacity===opacity);
      const half=find(.5), opaque=find(1);
      const expected=opaque.redOnly.shaft.map((v,i)=>(v+half.ground.shaft[i])/2);
      assert.ok(expected.every((v,i)=>Math.abs(v-half.redOnly.shaft[i])<=2),
        `${role} ${mode} 50% red shaft ${half.redOnly.shaft}, expected ${expected}`);
    }
  }
  async function editorCases() {
    await ev('document.querySelector(\'button[title="Select (V)"]\').click()');
    const click=async point=>{
      const rect=await ev(canv+".getBoundingClientRect().toJSON()");
      const ratio=await ev("devicePixelRatio");
      const before=await ev('probe.calls.filter(c=>c.cmd==="set_selection").length');
      await cdp.click([rect.x+point[0]/ratio,rect.y+point[1]/ratio]);await wait('probe.calls.filter(c=>c.cmd==="set_selection").length>'+before);await ev(raf);
    };
    await click(await project(world(probes.fallback)));
    await wait(D+`.lastPick?.hit?.id===${J(fixture.terrain)}`);
    report.selection=[];
    for(const mode of ["Solid","Material"]) {
      await button(mode);await wait(`(async()=>(await ${native}).project.viewport.mode===${J(mode.toLowerCase())})()`);
      await pose([0,14,.05],[0,0,0]);await ready();
      const cube=await project([-4.25,.3,1.08]);
      const digest=()=>ev(`(async()=>{const data=await ${D}.terrainViewport.diagnosticRuntime.readRgba();
        return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data))).join(",")})()`);
      let before;
      for(let i=0;i<2;i++) {
        await click(cube);await wait(D+`.lastPick?.hit?.id===${J(fixture.cube)} && ${S}.selectionBoxes.includes(${J(fixture.cube)})`);
        await pose([0,14,.06],[0,0,0]);await pose([0,14,.05],[0,0,0]);await ready();
        const layers=await ev("vp14Layers");
        const ids=layers.flatMap(l=>l.features.map(f=>f.id));
        assert.equal(new Set(ids).size,ids.length);
        if(mode==="Solid")assert.ok(layers.some(l=>l.name==="Studio helpers" && l.features.length>12));
        else assert.ok(await ev("!!"+D+".terrainViewport.diagnosticRuntime.overlay"));
        assert.equal(layers.filter(l=>l.name===survey.id).length,1);
        const after=await digest();
        if(before)assert.equal(after,before,mode+" frame after repeated pick and redraw");
        before=after;
      }
      report.selection.push(await ev(`({mode:${J(mode)},box:${S}.selectionBoxes,hit:${D}.lastPick,vectorReport:vp14VectorReport})`));
      if(mode==="Solid")report.selectionAdmission=await checkSelectionAdmission(cdp,fixture.cube,fixture.terrain);
      await writeFile(join(out,mode.toLowerCase()+"-selected.png"),await snap());
    }
    await open(fixture.geographic);await wait(map+".length===0 && !!document.querySelector('.layerstack__add')");
    await button("+ Add layer");await button("Graticule");
    const gridLayer=async(count)=>{
      await wait(`${map}.length===1 && new Set(${map}[0].features.map(f=>f.properties.line)).size===${count}`);
      const layer=await ev(map+"[0]");
      const lines=await ev('geometryCalls.filter(c=>c.cmd==="graticule_geometry").at(-1).body.lines');
      assert.equal(lines.length,count);
      return {uuid:layer.name,lineCount:count,lines,segments:layer.features.length,annotations:await ev('document.querySelectorAll(".cartography-label--graticule").length')};
    };
    await gridLayer(5);
    const gridName=await ev(`(async()=>(await ${native}).project.cartography.at(-1).name)()`);
    await select(gridName);await pose([0,15,.01],[0,0,0]);
    async function gridFrame(count) {
      const grid=await gridLayer(count);
      const points={};
      const span=await ev(`${D}.frame.terrains.get(${J(fixture.terrain)}).preview.spanXz`);
      for(const line of grid.lines) {
        const [u,v]=line[0],end=line.at(-1);
        const meridian=Math.abs(u-end[0])<1e-7;
        const degree=meridian?7.1+u*3.8:47.9-v*2.8;
        const name=Math.round(degree)+(meridian?"E":"N");
        assert.ok(Math.abs(degree-Math.round(degree))<1e-6);
        const x=meridian?u:.37,z=meridian?.37:v;
        points[name]=await project([(x-.5)*12*span[0]/Math.max(...span),.02,(z-.5)*12*span[1]/Math.max(...span)]);
      }
      assert.deepEqual(Object.keys(points).sort(),(count===5?["8E","9E","10E","46N","47N"]:["8E","10E","46N"]).sort());
      const tag="grid-"+count,a=join(out,tag+"-on.png"),b=join(out,tag+"-off.png");
      const on=await snap();await eye(gridName);await wait(map+".length===0");await ev(raf);const off=await snap();
      const frames=registeredFrames(on,off);
      const bands={meridians:gridBands(frames,true),parallels:gridBands(frames,false)};
      assert.equal(bands.meridians.length,count===5?3:2,tag+" meridian bands");
      assert.equal(bands.parallels.length,count===5?2:1,tag+" parallel bands");
      const previous=count===3?report.grid[0].points:{};
      for(const [name,[x,y]] of Object.entries({...previous,...points})) {
        let contrast=0;
        for(let dx=-2;dx<=2;dx++)for(let dy=-2;dy<=2;dy++) {
          const [a,b]=frames.map(f=>rgbAt(f,[x+dx,y+dy]));
          for(let c=0;c<3;c++)contrast=Math.max(contrast,Math.abs(a[c]-b[c]));
        }
        if(name in points)assert.ok(contrast>10,tag+" "+name+" visible");
        else assert.equal(contrast,0,tag+" "+name+" removed");
      }
      await writeFile(a,on);await writeFile(b,off);annotate(a,b,join(out,tag+"-crops.png"),tag,points);
      await eye(gridName);await gridLayer(count);return {...grid,points,bands};
    }
    report.grid=[await gridFrame(5)];
    assert.ok(report.grid[0].annotations>0);
    await input("Interval (degrees)",2);report.grid.push(await gridFrame(3));
    const membership=await ev(map+"[0].features.map(f=>[f.properties.line,f.positions])");
    await ev('[...document.querySelectorAll("label.toggle")].find(el=>el.textContent.includes("Coordinate annotations")).querySelector("input").click()');
    await wait('document.querySelectorAll(".cartography-label--graticule").length===0 && geometryCalls.at(-1).args.labels===false');
    await gridLayer(3);assert.deepEqual(await ev(map+"[0].features.map(f=>[f.properties.line,f.positions])"),membership);
    await ev(raf);await writeFile(join(out,"grid-3-without-labels.png"),await snap());
    await ev(`(${holdNextVector})()`);await open(fixture.ridge);await wait("!!window.releaseGeometry");
    await open(fixture.replacement);await wait("!!("+row("Replacement")+") && "+map+".length===1 && "+surveyExpr+"?.features.length===1");
    const clean=await ev(map);
    await ev("window.vp14Audit=[];releaseGeometry()");await wait("window.vp14Released");await ev(raf);
    await pose([0,14,.06],[0,0,0]);
    const frames=await ev("vp14Audit");
    assert.ok(frames.length);
    for(const layers of frames)assert.deepEqual(layers,clean);
    assert.deepEqual(await ev(map),clean);
    report.replacement={uuid:clean[0].name,features:clean[0].features};
    report.bridge=await ev("geometryCalls");
    report.clippedAllocation=await checkClippedAllocation({out,fixture,ev,wait,open,eye,raf});
  }
}
async function loadedRuntime(cdp) {
  const expected = new Map([
    ["index.js", report.candidateRuntime.js],
    ["vector-layers.js", report.candidateRuntime.vectorLayers],
    ["vector-geometry.js", report.candidateRuntime.vectorGeometry],
    ["forge3d_web_bg.wasm", report.runtime.wasmSha256],
  ]);
  const scripts = new Map();
  cdp.on("Debugger.scriptParsed", ({url,scriptId}) => {
    const name = url?.split("/forge3d-web/")[1]?.split("?")[0];
    if (expected.has(name)) scripts.set(name,scriptId);
  });
  await cdp.send("Debugger.enable");
  try {
    const parsed = {};
    for (const [name,checksum] of expected) {
      assert.ok(scripts.has(name), "Desktop did not parse " + name);
      const source = await cdp.send("Debugger.getScriptSource",{scriptId:scripts.get(name)});
      const bytes = name.endsWith(".wasm") ? Buffer.from(source.bytecode,"base64") : Buffer.from(source.scriptSource);
      parsed[name] = sha256(bytes);
      assert.equal(parsed[name],checksum,"Desktop-loaded " + name);
    }
    return parsed;
  } finally {
    await cdp.send("Debugger.disable");
  }
}
try {
  for(const role of ["candidate","field"]) {
    console.log("Running",role);
    await desktop({root,field,out,role,values:{},metrics,report,observeCandidate:async cdp=>{
      await cdp.send("Runtime.enable");
      await cdp.send("Runtime.addBinding",{name:"__vp01RecordContext"});
      cdp.on("Runtime.bindingCalled",({name,payload})=>{if(name==="__vp01RecordContext")report.contexts.push(JSON.parse(payload));});
      await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`(${observeContexts})(false,"document")`,runImmediately:true});
    }},cdp=>session(cdp,role));
  }
  await desktop({root,field,out,role:"editor",values:{},metrics,report},async cdp=>{
    report.mixedGrid=await checkMixedGrid(cdp,fixture,out);
  });
  assert.ok(report.contexts.some(c=>c.requested==="webgpu" && c.result));
  assert.equal(report.contexts.filter(c=>/webgl/i.test(c.requested) && c.result).length,0);
  for(const dpr of [1,1.25]) {
    const widths=role=>report.widths.filter(w=>w.dpr===dpr && w.role===role);
    const fieldWidths=widths("field"), studioWidths=widths("candidate");
    for(const rows of [fieldWidths,studioWidths])assert.ok(rows[1].stroke.width>rows[0].stroke.width);
    for(const name of ["trail","water","fallback"]) {
      const rgb=studioWidths[1].colors[name], reference=fieldWidths[1].colors[name];
      assert.ok(rgb.every((v,j)=>Math.abs(v-reference[j])<=5),name+" Field RGB "+reference+" vs Studio "+rgb);
    }
    for(const [i,w] of studioWidths.entries())assert.ok(Math.abs(w.stroke.width-fieldWidths[i].stroke.width)<=1,"Physical width at DPR "+dpr);
  }
  for(const [name,rgb] of Object.entries(report.materialColours.candidate)) {
    const reference=report.materialColours.field[name];
    assert.ok(rgb.every((v,j)=>Math.abs(v-reference[j])<=5),name+" Material RGB "+rgb+" vs Field "+reference);
  }
  for(const mode of ["Solid","Material"]) {
    // Adjacent segments each cover their shared vertex in Field. Compare
    // their observed coverage after subtracting each renderer's own ground.
    const coverage=role=>{
      const cases=report.flatCrossings.filter(r=>r.mode===mode && r.role===role);
      const half=cases.find(r=>r.opacity===.5), opaque=cases.find(r=>r.opacity===1);
      const ground=half.ground.joint[0], source=opaque.redOnly.joint[0];
      assert.ok(source-ground>40,role+" joint positive control");
      return (half.redOnly.joint[0]-ground)/(source-ground);
    };
    assert.ok(Math.abs(coverage("candidate")-coverage("field"))<.03,mode+" joint coverage vs Field");
  }
  report.successfulWebGL=report.contexts.filter(c=>/webgl/i.test(c.requested) && c.result).length;
  report.passed=true;
  console.log("VP-14 passed",out);
} catch(error) { report.error=error.stack;throw error; } finally {
  await writeFile(join(out,"results.json"),JSON.stringify(report,null,2));
}
