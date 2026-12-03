import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { join } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { until } from "../viewport-desktop.mjs";
import { pixel } from "../vp14/page.mjs";
import { rgbAt } from "../vp14/pixels.mjs";

export async function makeBasinFixture(fixture, out) {
  const project = JSON.parse(await readFile(fixture.path));
  const object = id => project.scene.objects.find(o => o.id === id);
  const asset = id => project.assets.find(a => a.id === id);
  const terrain = object(fixture.terrain), dem = asset(terrain.kind.asset);
  const basin = join(out, "basin.tif");
  const ridge = join(out, "inverted-basin.tif");
  await copyFile(dem.path, basin);
  execFileSync(process.env.FORGE3D_STUDIO_PYTHON, ["-c", `
import rasterio, numpy as np, sys
with rasterio.open(sys.argv[1], "r+") as data:
    heights = np.full((data.height, data.width), 40, dtype="float32")
    heights[data.height//4:3*data.height//4, data.width//4:3*data.width//4] = 0
    data.write(heights, 1)
    with rasterio.open(sys.argv[2], "w", **data.profile) as ridge:
        ridge.write(40 - heights, 1)
`, basin, ridge]);
  Object.assign(dem, {path: basin, byteSize: (await stat(basin)).size});
  terrain.kind.elevationRange = [0, 40];
  const fill = project.cartography.find(l => l.id === fixture.red);
  const source = project.cartography.find(l => l.id === fixture.line);
  source.visible = false;
  project.cartography = [fill, source, {id: randomUUID(), type: "labels", visible: true,
    name: "Labels", source: source.id, field: "name", colour: [1,1,1,1], sizePx: 12}];
  const lid = asset(fill.asset), vector = JSON.parse(await readFile(lid.path));
  const ring = [[.12,.12],[.88,.12],[.88,.88],[.12,.88],[.12,.12]];
  vector.features[0].geometry = {type: "Polygon", coordinates: [ring.map(([u,v]) => [400000+120*u, 4100060-60*v])]};
  lid.path = join(out, "basin-lid.geojson");
  await writeFile(lid.path, JSON.stringify(vector));
  lid.byteSize = (await stat(lid.path)).size;
  const lower = object(fixture.cube), upper = structuredClone(lower);
  lower.transform.translation = {x:-1.6,y:1,z:0};
  upper.transform.translation = {x:1.6,y:6,z:0};
  lower.transform.scale = upper.transform.scale = {x:.7,y:.5,z:.7};
  upper.id = randomUUID();
  project.scene.objects.push(upper);
  project.selection = [];
  const paths = {};
  for (const [state, opacity, cubes] of [
    ["cubes",0,true], ["opaque",1,true], ["fill",1,false], ["half",.5,true],
  ]) {
    lower.visible = upper.visible = cubes;
    fill.colour = [.01,.9,.03,opacity];
    fill.visible = opacity > 0;
    paths[state] = join(out, "basin-" + state + ".studio3d");
    await writeFile(paths[state], JSON.stringify(project));
  }
  return {paths, ridge, terrain: terrain.id, polygon: fill.id, cubes: [lower.id, upper.id]};
}

const difference = (a,b) => Math.max(...a.map((v,i) => Math.abs(v-b[i])));

export async function openDepthProject(cdp, role, path) {
  const ev = s => cdp.evaluate(s);
  const diagnostics = role === "editor" ? "forge3dViewportDiagnostics" : "__vp01FieldDiagnostics";
  await ev(`__TAURI_INTERNALS__.invoke("open_project",{path:${JSON.stringify(path)}}).then(()=>null)`);
  await ev('localStorage.setItem("studio.viewport.mapGrid","0");localStorage.setItem("studio.viewport.renderer","auto");window.leavingBasin=true');
  await cdp.send("Page.reload", {ignoreCache:true});
  await until(cdp,`!window.leavingBasin && !!window.vp15Ready && !!window.${diagnostics}`);
  await ev("vp15Ready");
  await ev(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"});
    document.querySelector(".viewport-instruments")?.style.setProperty("visibility","hidden")`);
}

export async function captureDepthFrame(cdp, role, fixture, mode, fillCount, beforeCapture) {
  const studio = role === "editor", host = "forge3dViewportDiagnostics()", field = "__vp01FieldDiagnostics().runtime";
  const ev = s => cdp.evaluate(s), wait = s => until(cdp,s);
  const modeButton = `[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===${JSON.stringify(mode)})`;
  await wait(`!!(${modeButton})`);
  await ev(`(${modeButton}).click()`);
  await wait(studio ? `${host}.terrainViewport.diagnosticSubmission?.terrain && !!${host}.runtime &&
    ${host}.frame.settings.mode==="${mode.toLowerCase()}" &&
    (window.vp14Layers ?? []).filter(l=>l.features.some(f=>f.kind==="polygon")).length===${Number(fillCount)}` :
    `${field}?.objects.get("${fixture.terrain}")?.children.some(o=>o.visible && o.userData.elevation) && ${field}.renderer.domElement.width===720 && ${field}.overlay.children.filter(o=>o.renderOrder===3 && o.visible).length===${Number(fillCount)}`);
  await beforeCapture?.();
  await ev(studio ? host+".setOrbitPose([0,16,.01],[0,0,0])" :
    `{const r=${field};r.camera.position.set(0,16,.01);r.orbit.target.set(0,0,0);r.orbit.update();r.needsRender=true}`);
  await ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))))");
  const canvas = studio ? 'document.querySelector(".viewport-canvas--terrain")' : field+".renderer.domElement";
  const {x,y,width,height} = await ev(canvas+".getBoundingClientRect().toJSON()");
  const rect = {x,y,width,height};
  const bytes = await cdp.screenshot(rect);
  const frame = decodePng(bytes);
  assert.deepEqual([frame.width,frame.height],[720,540]);
  return {rect,bytes,frame};
}

export async function checkBasin(cdp, role, fixture, out) {
  const studio = role === "editor", host = "forge3dViewportDiagnostics()";
  const ev = s => cdp.evaluate(s);
  const frames = {};
  for (const [state,path] of Object.entries(fixture.paths)) {
    await openDepthProject(cdp,role,path);
    for (const mode of ["Solid","Material"]) {
      const hasFill = state !== "cubes";
      const {rect,bytes,frame} = await captureDepthFrame(cdp,role,fixture,mode,hasFill);
      const filename = `basin-${role}-${mode}-${state}.png`;
      await writeFile(join(out,filename), bytes);
      const samples = {};
      for (const [label, xyz] of [["below",[-1.6,1,0]], ["above",[1.6,6,0]]]) {
        const point = await ev(`(${pixel})(${studio},${JSON.stringify(xyz)}).map(v=>Math.floor(v)+3)`);
        const rgb = rgbAt(frame,point);
        samples[label] = {point,rgb};
        if (studio && hasFill) {
          samples[label].hit = await ev(`${host}.terrainViewport.pickMapLayer(${JSON.stringify(point)}).then(v=>v??null)`);
          assert.equal(samples[label].hit?.uuid ?? null, state === "fill" || label === "below" ? fixture.polygon : null,
            `${mode} ${state} ${label} polygon pick`);
        }
      }
      if (studio) {
        assert.equal(await ev('!!document.querySelector(".viewport-canvas--editor-map")'), hasFill,
          "The basin's fill-only map uses the compositor while visible");
        assert.equal(await ev(host+".runtime.overlay.children.some(o=>o.isMesh && o.visible && o.renderOrder===3)"), false);
        if (hasFill) {
          const restored = decodePng(await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height}));
          for (const {point,rgb} of Object.values(samples)) {
            assert.deepEqual(rgbAt(restored,point),rgb,mode+" mixed pixel survives both depth reads");
          }
        }
        const owned = await ev(host+".terrainViewport.diagnosticSubmission.objects.map(o=>o.id)");
        assert.ok(fixture.cubes.every(id=>!owned.includes(id)), "Both cubes must remain editor-owned");
      }
      const edge = await ev(`(${pixel})(${studio},[.9,5.5,0]).map(Math.floor)`);
      const points = [-3,-2,-1,0,1,2,3].map(dx => [edge[0]+dx, edge[1]]);
      (frames[mode] ??= {})[state] = {filename,samples,edge:{points,rgb:points.map(p=>rgbAt(frame,p))}};
    }
  }
  for (const [mode,states] of Object.entries(frames)) {
    const rgb = (state,point) => states[state].samples[point].rgb;
    const bare = rgb("cubes","below"), fill = rgb("fill","below");
    assert.ok(difference(bare,fill)>40, mode+" distinct lower cube and fill controls");
    assert.ok(difference(rgb("opaque","below"),fill)<=2, mode+" opaque fill covers the lower cube");
    assert.ok(difference(rgb("half","below"),fill.map((v,i)=>(v+bare[i])/2))<=2, mode+" fill blends once over the lower cube");
    if (studio) {
      // The cube's left silhouette crosses an otherwise flat row. Measure
      // its subpixel coverage from the cube-only frame, then keep that same
      // foreground weight over both map backgrounds.
      const strip = states.cubes.edge.rgb;
      const back = strip[0], front = strip.at(-1), span = front.map((v,i)=>v-back[i]);
      assert.ok(difference(front,back)>60, mode+" distinct foreground silhouette");
      const weights = strip.map(c=>span.reduce((total,d,i)=>total+(c[i]-back[i])*d,0) / span.reduce((n,d)=>n+d*d,0));
      const i = weights.findIndex(w=>w>.1 && w<.9);
      assert.ok(i>0, mode+" partially covered editor sample");
      for (const state of ["opaque","half"]) {
        const mixed = states[state].edge.rgb, weight = weights[i];
        const expected = mixed[0].map((v,c)=>v*(1-weight)+front[c]*weight);
        assert.ok(difference(mixed[i],expected)<=3,
          mode+" "+state+" foreground edge "+JSON.stringify({point:states.cubes.edge.points[i],actual:mixed[i],expected,weight}));
      }
    }
    for (const state of ["opaque","half"]) {
      assert.ok(difference(rgb(state,"above"),rgb("cubes","above"))<=2, mode+" upper cube occludes the fill");
    }
  }
  return frames;
}
