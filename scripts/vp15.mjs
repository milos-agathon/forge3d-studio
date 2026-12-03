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
import { observeContexts } from "./vp01/startup.mjs";
import { instrument } from "./vp07-page.mjs";
import { observePage, pixel } from "./vp14/page.mjs";
import { sha256 } from "./vp03/identity.mjs";
import { loadedRuntime } from "./vp14/loaded-runtime.mjs";
import { rgbAt } from "./vp14/pixels.mjs";
import { makePolygonFixture, witnesses } from "./vp15/fixture.mjs";
import { readAcrossHide, replyAcrossRemoval } from "./vp15/lifetime.mjs";
import { makeLightingFixture, checkLighting } from "./vp15/lighting.mjs";
import { fieldOrder, observePolygons } from "./vp15/page.mjs";
import { materialPicking, mixedPicking } from "./vp15/picking.mjs";
import { checkBasin, makeBasinFixture } from "./vp15/mixed-depth.mjs";
import { assertStackedDepth, checkStackedDepth, compareStackedDepth, makeStackedDepthFixture } from "./vp15/stacked-depth.mjs";
import { assertDistantPolygon, assertStrokeOverFill, checkDistantPolygon, checkStrokeOverFill, makeStrokeFixture } from "./vp15/stroke-over-fill.mjs";
import { checkPolygonDisplay } from "./vp15/display-lifecycle.mjs";

const selected=process.argv[2];
const stackedOnly=selected==="stacked-depth";
const root=fileURLToPath(new URL("../",import.meta.url)), field=fieldCheckout(root);
const out=await mkdtemp(join(tmpdir(),"studio-vp15-"));
console.log("VP-15 evidence",out);
process.env.FORGE3D_STUDIO_PYTHON ??= execFileSync("python",["-c","import sys;print(sys.executable)"],{encoding:"utf8"}).trim();
const f=await makePolygonFixture(root,out);
const lightingFixture = await makeLightingFixture(f,out);
const basinFixture = await makeBasinFixture(f,out);
const stackedFixture = await makeStackedDepthFixture(basinFixture,out);
const strokeFixture = await makeStrokeFixture(stackedFixture,f.line,out);
const revision=cwd=>execFileSync("git",["rev-parse","HEAD"],{cwd,encoding:"utf8"}).trim();
const report={studio:revision(root),field:revision(field),runtime:await verifyProvenance(),fixture:f,basinFixture,stackedFixture,strokeFixture,contexts:[],frames:[]};
const changed = execFileSync("git",["ls-files","--modified","--others","--exclude-standard","--","src","scripts"],
  {cwd:root,encoding:"utf8"}).trim().split(/\r?\n/).filter(Boolean);
report.sourceSha256=Object.fromEntries(await Promise.all(changed.map(async path=>[path,sha256(await readFile(join(root,path)))])));
const save=()=>writeFile(join(out,"results.json"),JSON.stringify(report,null,2));
const J=JSON.stringify, D="forge3dViewportDiagnostics()", F="__vp01FieldDiagnostics().runtime";
const raf="new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))";
const ids={red:f.red,blue:f.blue,line:f.line},names={red:"Carmine",blue:"Cobalt",line:"Survey"};
const keys=["red","blue","line"];
const delta=(a,b)=>Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
function close(a,b,t,label) { assert.ok(delta(a,b)<=t, label+": "+a+" vs "+b+" (tolerance "+t+")"); }
const blend=(top,bottom,ground)=>top.map((c,i)=>c+.5*(bottom[i]-ground[i]));

async function session(cdp,role) {
  const studio=role==="candidate", forced=role==="editor", reference=role==="field";
  const ev=s=>cdp.evaluate(s), wait=s=>until(cdp,s);
  const canvas=studio?'document.querySelector(".viewport-canvas--terrain")':reference?F+".renderer.domElement":D+".runtime.renderer.domElement";
  const row=key=>`[...document.querySelectorAll(".layerrow")].find(r=>r.querySelector(".layerrow__name").textContent===${J(names[key])})`;
  const button=async(label,selector="button")=>{
    const el=`[...document.querySelectorAll(${J(selector)})].find(e=>e.textContent.trim()===${J(label)})`;
    await wait("!!("+el+") && !("+el+").disabled");await ev(el+".click()");
  };
  await ev(`__TAURI_INTERNALS__.invoke("open_project",{path:${J(f.path)}}).then(()=>null)`);
  await ev(`localStorage.setItem("studio.viewport.mapGrid","0");localStorage.setItem("studio.viewport.renderer",${J(forced?"three":"auto")});window.vp15Leaving=true`);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`(${instrument})();window.vp15Ready=(${observePage})(${!reference},${studio});(${observePolygons})(${reference});`});
  await cdp.send("Page.reload",{ignoreCache:true});
  await wait("!window.vp15Leaving && !!window."+ (reference?"__vp01FieldDiagnostics":"forge3dViewportDiagnostics"));
  await ev("vp15Ready");
  if (selected?.endsWith("-lighting")) return;
  await button("Cartography",'[role="tab"]');
  await ev('document.querySelector(\'.recovery button[aria-label="Dismiss"]\')?.click();Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"});document.querySelector(".viewport-instruments")?.style.setProperty("visibility","hidden")');
  const current={red:true,blue:true,line:true};
  let alpha=.5, mode="solid",eye,aim;
  async function ready() {
    const visible=keys.filter(k=>current[k] && (k!=="red" || alpha>0));
    if(studio) {
      const expected=visible.map(k=>ids[k]).sort();
      await wait(`JSON.stringify((window.vp14Layers??[]).map(l=>l.name).filter(n=>n!=="Studio helpers").sort())===${J(J(expected))} && !!${D}.terrainViewport.diagnosticSubmission`);
    } else {
      const runtime=reference?F:D+".runtime";
      await wait(`${runtime}?.overlay.children.filter(o=>o.renderOrder===3 && o.visible && o.material.opacity>0).length===${visible.filter(k=>k!=="line").length} &&
        (${runtime}.overlay.children.some(o=>o.type==="LineSegments2" && o.visible)===${current.line})`);
    }
    await ev(raf);
  }
  async function select(k) {
    await ev(row(k)+'.querySelector(".layerrow__main").click()');
    await wait(row(k)+'.classList.contains("is-selected")');
    if(studio) assert.equal(await ev(row(k)+".dataset.layerId"),ids[k]);
  }
  async function selection() {
    return ev('document.querySelector(".layerrow.is-selected")?.dataset.layerId??null');
  }
  async function transition(action,selected) {
    if(!studio) return;
    const uuid=await selection();
    assert.equal(uuid,selected,action+" retains selected UUID");
    (report.transitions??=[]).push({action,mode,uuid,
      visible:await ev('vp14Layers.filter(l=>l.name!=="Studio helpers").map(l=>l.name)'),
      stack:await ev('[...document.querySelectorAll(".layerrow")].map(r=>r.dataset.layerId)')});
  }
  async function toggle(k) {
    const selected=studio?await selection():null;
    await ev(row(k)+'.querySelector(".layerrow__eye").click()');
    current[k]=!current[k];
    await wait(row(k)+'.classList.contains("is-hidden")==='+!current[k]);
    await ready();
    await transition(names[k]+(current[k]?" shown":" hidden"),selected);
  }
  async function visible(...wanted) {
    for(const k of keys) if(current[k]!==wanted.includes(k)) await toggle(k);
  }
  async function pose(position,target=[0,0,0]) {
    eye=position;aim=target;
    if(!reference) await ev(`${D}.setOrbitPose(${J(eye)},${J(aim)})`);
    else await ev(`{const r=${F};r.camera.position.fromArray(${J(eye)});r.orbit.target.fromArray(${J(aim)});r.orbit.update();r.needsRender=true}`);
    await ev(raf);
  }
  const samplePoint=uv=>[(uv[0]-.5)*12,.02,(uv[1]-.5)*6];
  const project=p=>ev(`(${pixel})(${studio},${J(p)})`);
  async function capture(tag) {
    await ready();
    const rect=await ev(canvas+".getBoundingClientRect().toJSON()");
    const png=await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
    const frame=decodePng(png),points={},rgb={};
    for(const [k,uv] of Object.entries(witnesses)) {
      const world=samplePoint(uv);
      if(k==="slope") {
        // The small western part spans the ridge crest to the flat. Field
        // interpolates between those lifted endpoints, above the toe of the ridge.
        const crest=24*(1-.5/96/.12)*12/120;
        world[1]+=(.64-uv[1])/(.64-.50)*crest;
      }
      points[k]=(await project(world)).map(Math.floor);
      rgb[k]=rgbAt(frame,points[k]);
    }
    const filename=role+"-"+mode+"-"+tag+".png";
    await writeFile(join(out,filename),png);
    const packet=studio?await ev('vp14Layers.filter(l=>l.name!=="Studio helpers")'):null;
    const record={filename,mode,eye,aim,size:[frame.width,frame.height],dpr:await ev("devicePixelRatio"),points,rgb,
      stack:await ev('[...document.querySelectorAll(".layerrow__name")].map(e=>e.textContent)'),packet};
    if(studio) {
      record.helpers=await ev('vp14Layers.find(l=>l.name==="Studio helpers")?.features??[]');
      const all=[...packet.flatMap(l=>l.features.map(f=>f.id)),...record.helpers.map(f=>f.id)];
      assert.ok(all.every(id=>id>0) && all.length===new Set(all).size);
      record.path=await ev(`${D}.terrainViewport.diagnosticRuntime.map ? (${D}.frame.settings.mode==="material"?"post-FX resolve":"Solid resolve") : (${D}.frame.settings.mode==="material"?"native post-FX":"direct")`);
      record.trace=await ev("vp15Trace");
      report.lastTrace={filename,path:record.path,...record.trace};
      assert.equal(record.trace.passes.includes("Studio map display resolve"),record.path.endsWith("resolve"),JSON.stringify(report.lastTrace));
      assert.equal(record.trace.passes.includes("postfx:output"),mode==="material",JSON.stringify(report.lastTrace));
      record.depths=await ev(`(() => {
        const s=${D}.terrainViewport.diagnosticSubmission, cam=new vp14Camera(s.camera);
        return vp14Layers.filter(l=>l.features[0]?.kind==="polygon").map(l=>{
          const p=l.features.flatMap(f=>f.rings.flat());
          const center=[0,1,2].map(i=>(Math.min(...p.map(v=>v[i]))+Math.max(...p.map(v=>v[i])))/2);
          return {uuid:l.name,center,depth:cam.worldToScreen(center,s).depth};
        });
      })()`);
      record.order=packet.filter(l=>l.features[0]?.kind==="polygon").sort((a,b)=>a.zOrder-b.zOrder).map(l=>l.name===ids.red?"red":"blue");
    } else record.draws=await ev(`(${fieldOrder})()`);
    report.frames.push(record);await save();return record;
  }
  async function opacity(value) {
    const el='[...document.querySelectorAll("label.field")].find(e=>e.textContent.trim()==="Opacity").querySelector("input")';
    await ev(`{const el=${el};el.focus();el.select()}`);
    await cdp.send("Input.insertText",{text:String(value)});await ev("document.activeElement.blur()");
    alpha=value;await wait(`(async()=>(await __TAURI_INTERNALS__.invoke("project_state")).project.cartography.find(l=>l.id===${J(f.red)}).colour[3]===${value})()`);
    await ready();
    await transition("opacity "+value,f.red);
  }
  await ready();await select("red");
  if (selected === "lifecycle") {
    report.displayLifecycle = await checkPolygonDisplay(cdp,f,out);
    return;
  }
  if(forced) {
    assert.equal(await ev(D+'.runtime.renderer.getContext().constructor.name'),"WebGL2RenderingContext");
    assert.ok(await ev("!"+D+".terrainViewport.diagnosticSubmission"));
    await pose([0,15,.01]);
    await visible("red");
    const editorSample=async name=>{
      const r=D+".runtime";
      const rect=await ev(canvas+".getBoundingClientRect().toJSON()");
      const bytes=await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
      await writeFile(join(out,"three-"+name+".png"),bytes);
      const frame=decodePng(bytes),rgb={};
      for(const key of ["red","hole"]) {
        const xy=await ev(`(() => {const r=${r},p=r.camera.position.clone().fromArray(${J(samplePoint(witnesses[key]))}).project(r.camera);
          return [(1+p.x)*${frame.width}/2,(1-p.y)*${frame.height}/2]})()`);
        rgb[key]=rgbAt(frame,xy);
      }
      return rgb;
    };
    const on=await editorSample("on");await toggle("red");const off=await editorSample("off");
    close(on.hole,off.hole,1,"Forced three.js hole");assert.ok(delta(on.red,off.red)>20);
    report.three={on,off};
    await visible(...keys);
    const nativeFrame=async state=>{
      await ev("window.vp15Native={}");
      await button("Rendered");
      await wait('!!vp15Native["/render_frame"]');
      const response = await ev('vp15Native["/render_frame"]');
      assert.ok(response.ok, response.error);
      await wait('document.querySelector(".viewport-rendered img")?.src.startsWith("data:image/png;base64,")');
      const preview=Buffer.from(await ev('document.querySelector(".viewport-rendered img").src.split(",")[1]'),"base64");
      await writeFile(join(out,"native-"+state+"-preview.png"),preview);
      const path=join(out,"native-"+state+"-still.png");
      await ev("probe.path="+J(path));
      await button("Render",".topbar__actions button");await wait("!!vp15Native['/render_still']");
      const responses=await ev("vp15Native");
      for(const result of Object.values(responses)) { assert.ok(result.ok,result.error);assert.equal(result.path,"mapscene"); }
      const still=decodePng(await readFile(path));assert.deepEqual([still.width,still.height],[480,360]);
      (report.native??={})[state]={responses,sidecar:JSON.parse(await readFile(path.replace(/\.png$/,".json")))};
      return {preview:decodePng(preview),still};
    };
    const withFill=await nativeFrame("on");
    await button("Solid");await ready();await toggle("red");
    const withoutFill=await nativeFrame("off");
    for(const key of ["preview","still"]) {
      const a=withFill[key],b=withoutFill[key];assert.deepEqual([a.width,a.height],[b.width,b.height]);
      let changed=0;
      for(let i=0;i<a.data.length;i+=4) if([0,1,2].some(c=>Math.abs(a.data[i+c]-b.data[i+c])>5)) changed++;
      assert.ok(changed>40,"Native polygon affects "+key);report.native[key+"ChangedPixels"]=changed;
    }
    return;
  }
  if(studio) report.loadedRuntime=await loadedRuntime(cdp,report);
  const pick=async(frame,key)=>await ev(`${D}.terrainViewport.pickMapLayer(${J(frame.points[key])}).then(v=>v??null)`);
  for(mode of ["solid","material"]) {
    await button(mode==="solid"?"Solid":"Material");
    await wait(`(async()=>(await __TAURI_INTERNALS__.invoke("project_state")).project.viewport.mode===${J(mode)})()`);
    await pose([0,15,.01]);
    if(reference && mode==="solid") {
      const original=await capture("closed-original");
      await visible();const off=await capture("closed-off");
      report.closedField={hole:original.rgb.hole,off:off.rgb.hole,raw:await ev("vp15Raw")};
      await ev("window.vp15FieldControl=true");await visible(...keys);
    }
    for(const control of ["tie","unequal"]) {
      await pose(control==="tie"?[0,15,.01]:[4,14,2]);
      await visible();const off=await capture(control+"-off");
      await visible("red");const red=await capture(control+"-red");
      close(red.rgb.hole,off.rgb.hole,1,"Hole");close(red.rgb.cube,off.rgb.cube,1,"Foreground cube");
      assert.ok(delta(red.rgb.red,off.rgb.red)>25,"Isolated red fill");
      assert.ok(delta(red.rgb.slope,off.rgb.slope)>16,"Ridge slope fill at its lifted chord");
      if(studio) {
        const [layer]=red.packet;assert.deepEqual(layer.features.map(p=>p.rings.length),[1,2]);
        assert.equal(layer.style.drape,false);assert.equal(layer.style.extrusion,0);
        const results={};
        for(const k of ["red","hole","cube"]) results[k]=await pick(red,k);
        assert.equal(results.red?.uuid,f.red);assert.equal(results.hole,null);assert.equal(results.cube,null);
        red.picks=results;
      }
      await visible("blue");const blue=await capture(control+"-blue");
      assert.ok(delta(blue.rgb.blue,off.rgb.blue)>25,"Isolated blue fill");
      if(studio) assert.equal(await pick(blue,"red"),null);
      await visible("line");const line=await capture(control+"-line");
      await visible(...keys);const both=await capture(control+"-both");
      close(both.rgb.hole,off.rgb.hole,1,"Empty hole");close(both.rgb.holeLine,line.rgb.holeLine,2,"Line in hole");
      assert.ok(delta(line.rgb.holeLine,off.rgb.holeLine)>20);
      for(const k of ["shaft","cap"]) close(both.rgb[k],blend(line.rgb[k],red.rgb[k],off.rgb[k]),4,"Half-alpha line over fill "+k);
      async function reorder(direction) {
        await ev(row("red")+` .querySelector('[title="Move ${direction}"]').click()`);
        const higher=direction==="up"?"Carmine":"Cobalt";
        await wait(`document.querySelector(".layerrow__name").textContent===${J(higher)}`);
        await ready();assert.ok(await ev(row("red")+'.classList.contains("is-selected")'));
      }
      const calls=studio?await ev("vp15Raw.length"):0;
      await reorder("up");const moved=await capture(control+"-reordered");
      for(const frame of [both,moved]) {
        const order=frame.order??frame.draws.map(d=>d.layer);
        const top=order.at(-1)==="red"?red:blue,bottom=top===red?blue:red;
        close(frame.rgb.overlap,blend(top.rgb.overlap,bottom.rgb.overlap,off.rgb.overlap),3,"Overlap order");
        const depths=frame.depths??frame.draws;
        const difference=Math.abs(depths[0].depth-depths[1].depth);
        assert.ok(control==="tie"?difference<1e-12:difference>1e-8,"Measured depth control "+difference);
      }
      assert.equal(delta(both.rgb.overlap,moved.rgb.overlap)>12,control==="tie","Stack reorder "+control);
      await reorder("down");
      if(studio) assert.equal(await ev("vp15Raw.length"),calls,"Reorder reuses bridge UVs");
    }
    await visible("red");await opacity(1);
    const opaque=await capture("opaque");
    if(studio) assert.equal(opaque.path,mode==="solid"?"direct":"post-FX resolve");
    const styleCalls=studio?await ev("vp15Raw.length"):0;
    await opacity(.5);const partial=await capture("partial");
    await opacity(1/128);const faint=await capture("faint");
    if(studio) {
      faint.pick=await pick(faint,"red");assert.equal(faint.pick?.uuid,f.red,"Positive polygon opacity retains its native pick");
    }
    await opacity(0);const zero=await capture("zero");
    close(faint.rgb.red,zero.rgb.red.map((v,i)=>v+(opaque.rgb.red[i]-v)/128),1,"Faint fill preserves a single application of the authored alpha");
    close(partial.rgb.red,opaque.rgb.red.map((v,i)=>(v+zero.rgb.red[i])/2),3,"Single alpha application");
    await opacity(.5);
    if(studio) assert.equal(await ev("vp15Raw.length"),styleCalls,"Opacity edits reuse UVs");
    await visible(...keys);
    for(const side of [-1,1]) {
      await pose([0,4,side*15],[0,.55,0]);const on=await capture("ridge-"+side);
      await toggle("line");const off=await capture("ridge-off-"+side);
      const change=delta(on.rgb.north,off.rgb.north);
      assert.ok(side<0?change>15:change<=1,"Ridge segment contrast "+change);await toggle("line");
    }
  }
  if(studio) {
    mode="solid";await button("Solid");
    await wait(D+'.frame.settings.mode==="solid"');await ready();
    await pose([0,15,.01]);const before=await capture("before-remove");
    await ev('document.querySelector(\'button[title="Select (V)"]\').click()');
    for(const [key,owner] of [["cube",f.cube],["red",f.terrain]]) {
      const rect=await ev(canvas+".getBoundingClientRect().toJSON()");
      const [x,y]=before.points[key];
      await cdp.click([rect.x+x+.5,rect.y+y+.5]);
      await wait(D+".lastPick?.hit?.id==="+J(owner));
      await wait(D+".terrainViewport.diagnosticSubmission.selectionBoxes.includes("+J(owner)+")");
      await ready();
      const restored=await capture("pick-"+key);
      const geometry=packet=>packet.map(l=>[l.name,l.features.map(({id,...shape})=>shape)]);
      assert.deepEqual(geometry(restored.packet),geometry(before.packet));
      assert.deepEqual(restored.helpers.slice(0,before.helpers.length),before.helpers);
      assert.equal(restored.helpers.length,before.helpers.length+12,"Restored icons and selected bounding box");
      close(restored.rgb.overlap,before.rgb.overlap,1,"Restored map after scene pick");
      restored.sceneHit=await ev(D+".lastPick");
    }
    await select("red");
    report.staleRead=await readAcrossHide(cdp,f.red,before.points.red);
    assert.ok(report.staleRead.id>0);
    current.red=false;await ready();
    report.staleGeometry=await replyAcrossRemoval(cdp,f.red);
    await ready();const after=await capture("removed");
    after.removedHit=await pick(after,"red");
    assert.equal(after.removedHit,null);assert.ok(delta(before.rgb.red,after.rgb.red)>20);
    assert.equal(await ev('document.querySelector(".layerrow.is-selected")?.dataset.layerId??null'),null);
    report.bridge=await ev("geometryCalls");
    report.displayLifecycle = await checkPolygonDisplay(cdp,f,out);
  }
}
const lanes=["field","candidate","editor"];
if(selected && ![...lanes,"lifecycle","field-lighting","candidate-lighting","stacked-depth"].includes(selected)) throw Error("Expected field, candidate, editor, lifecycle, field-lighting, candidate-lighting or stacked-depth");
const roles=stackedOnly?["field","editor"]:selected?[selected==="lifecycle"?"candidate":selected.replace("-lighting","")]:lanes;
try {
  for(const role of roles) {
    console.log("Running",role);
    await desktop({root,field,out,values:{},role,report,observeCandidate:async cdp=>{
      if(role!=="candidate")return;
      await cdp.send("Runtime.enable");await cdp.send("Runtime.addBinding",{name:"__vp01RecordContext"});
      cdp.on("Runtime.bindingCalled",({name,payload})=>{if(name==="__vp01RecordContext")report.contexts.push(JSON.parse(payload));});
      await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`(${observeContexts})(false,"document")`,runImmediately:true});
    }},async cdp=>{
      const checkMixedMaterial = async () => {
        (report.stackedDepth ??= {})[role] = await checkStackedDepth(cdp,role,stackedFixture,out);
        (report.strokeOverFill ??= {})[role] = await checkStrokeOverFill(cdp,role,strokeFixture,out);
        (report.distantPolygon ??= {})[role] = await checkDistantPolygon(cdp,role,strokeFixture,out);
      };
      if (stackedOnly) {
        await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`window.vp15Ready=(${observePage})(${role==="editor"})`});
        return checkMixedMaterial();
      }
      await session(cdp,role);
      if (!selected || selected === role) {
        if (role === "candidate") report.materialPicking = await materialPicking(cdp,f,out);
        if (role === "field" || role === "editor") {
          (report.basin ??= {})[role] = await checkBasin(cdp,role,basinFixture,out);
          await checkMixedMaterial();
        }
        if (role === "editor") report.mixedPicking = await mixedPicking(cdp,out,f.cube);
      }
      if (role !== "editor" && selected !== "lifecycle") {
        (report.lighting ??= {})[role] = await checkLighting(cdp,role,lightingFixture,out);
      }
    });
  }
  for (const result of Object.values(report.stackedDepth ?? {})) assertStackedDepth(result);
  for (const [role,result] of Object.entries(report.strokeOverFill ?? {})) assertStrokeOverFill(result,role);
  for (const [role,result] of Object.entries(report.distantPolygon ?? {})) assertDistantPolygon(result,role);
  if (report.stackedDepth?.field && report.stackedDepth.editor) {
    report.stackedPatchMaxDifference = await compareStackedDepth(report.stackedDepth.field, report.stackedDepth.editor, out);
  }
  if (!selected || selected==="candidate") assert.ok(report.contexts.some(c=>c.requested==="webgpu" && c.result));
  assert.equal(report.contexts.filter(c=>/webgl/i.test(c.requested) && c.result).length,0);
  if (!selected) for(const frame of report.frames.filter(f=>f.filename.startsWith("candidate") && /-(both|reordered)\.png$/.test(f.filename))) {
    const ref=report.frames.find(f=>f.filename===frame.filename.replace("candidate","field"));
    assert.deepEqual(frame.order,ref.draws.map(d=>d.layer));
    const key=frame.filename.includes("-tie-")?"tie":"unequal";
    for(const [name,pixel] of [["red","red"],["blue","blue"]]) {
      const by=(role,state)=>report.frames.find(v=>v.filename===role+"-"+frame.mode+"-"+key+"-"+state+".png").rgb[pixel];
      const contribution=role=>by(role,name).map((v,i)=>2*v-by(role,"off")[i]);
      close(contribution("candidate"),contribution("field"),7,name+" background-adjusted display RGB");
    }
  }
  if (!selected) {
    for (const [mode, states] of Object.entries(report.basin.field)) {
      for (const [state, frame] of Object.entries(states)) for (const [point, sample] of Object.entries(frame.samples)) {
        const actual = report.basin.editor[mode][state].samples[point];
        assert.deepEqual(actual.point, sample.point, "Basin framebuffer registration");
        close(actual.rgb, sample.rgb, 7, mode+" basin "+state+" "+point);
      }
    }
    for (const [key, frame] of Object.entries(report.lighting.field)) {
      const candidate = report.lighting.candidate[key];
      assert.deepEqual(candidate.points,frame.points);
      frame.rgb.forEach((value,i)=>close(candidate.rgb[i],value,7,key+" non-planar fill "+i));
    }
  }
  report.passed=selected ? {lane:selected} : true;
} catch(e) { report.error=e.stack;throw e; } finally { await save(); }
