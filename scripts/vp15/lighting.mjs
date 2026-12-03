import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { until } from "../viewport-desktop.mjs";
import { pixel } from "../vp14/page.mjs";
import { rgbAt } from "../vp14/pixels.mjs";

export async function makeLightingFixture(f, out) {
  const project = JSON.parse(await readFile(f.path));
  const layer = project.cartography.find(l => l.id === f.red);
  project.cartography = [layer];
  project.scene.objects = project.scene.objects.filter(o => o.id !== f.cube);
  project.viewport.mode = "solid";
  layer.colour = [.22,.27,.32,1];
  const sun = project.scene.objects.find(o => o.kind.type === "light");
  sun.transform.rotationDeg = { x: -18, y: 0, z: 0 };
  const path = join(out,"twisted.geojson");
  const asset = project.assets.find(a => a.id === layer.asset);
  // One corner lies on the crest, the other three lie on the valley floor.
  const uv = [[.22,.50],[.76,.67],[.76,.92],[.22,.92],[.22,.50]];
  const geometry = { type: "FeatureCollection", crs: {type:"name",properties:{name:"EPSG:32612"}},
    features: [{ type: "Feature", properties: {}, geometry: { type: "Polygon",
      coordinates: [uv.map(([u,v]) => [400000 + 120*u, 4100060 - 60*v])] } }] };
  const vector = JSON.stringify(geometry);
  await writeFile(path,vector);
  Object.assign(asset,{path,byteSize:Buffer.byteLength(vector)});
  const hdr = join(out,"copper.hdr");
  const radiance = Buffer.concat([Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 16 +X 32\n"),
    Buffer.from(Array.from({length:32*16}, () => [240,120,40,128]).flat())]);
  await writeFile(hdr,radiance);
  const environment = {id:randomUUID(), name:"Copper",kind:"hdr",path:hdr,byteSize:radiance.length};
  project.assets.push(environment);
  const paths = {};
  for (const [label, mode, intensity] of [["sun","solid",0],["material","material",0],["hdri","solid",1]]) {
    project.id = randomUUID();
    project.render.environment = intensity ? environment.id : null;
    project.render.iblIntensity = intensity;
    project.viewport.mode = mode;
    paths[label] = join(out,label+"-twisted.studio3d");
    await writeFile(paths[label],JSON.stringify(project));
  }
  return {paths, layer:layer.id, uv};
}

export async function checkLighting(cdp, role, fixture, out) {
  const studio = role === "candidate";
  const runtime = "__vp01FieldDiagnostics().runtime";
  const host = "forge3dViewportDiagnostics()";
  const samples = {};
  for (const [label,path] of Object.entries(fixture.paths)) {
    await cdp.evaluate(`__TAURI_INTERNALS__.invoke("open_project",{path:${JSON.stringify(path)}}).then(()=>{window.leavingLight=true})`);
    await cdp.send("Page.reload",{ignoreCache:true});
    await until(cdp, "(!window.leavingLight && !!window.vp15Ready && !!window." + (studio?"forge3dViewportDiagnostics":"__vp01FieldDiagnostics") + ")");
    await cdp.evaluate("vp15Ready");
    await cdp.evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
      Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"});
      document.querySelector(".viewport-instruments")?.style.setProperty("visibility","hidden")`);
    await until(cdp,studio
      ? `window.vp14Layers?.some(l=>l.name===${JSON.stringify(fixture.layer)}) && ${host}.terrainViewport.diagnosticSubmission?.width===720`
      : `${runtime}?.renderer.domElement.width===720 && ${runtime}.overlay.children.some(m=>m.renderOrder===3)`);
    if (label === "hdri") await until(cdp,studio
      ? `!!${host}.terrainViewport.fillLight?.irradiance && ${host}.terrainViewport.fillLight.irradiance !== ${host}.terrainViewport.diffuseSky` : `!!${runtime}.environmentBackground`);
    await cdp.evaluate(studio ? `${host}.setOrbitPose([0,15,.01],[0,0,0])` :
      `{const r=${runtime};r.camera.position.set(0,15,.01);r.orbit.target.set(0,0,0);r.orbit.update();r.needsRender=true}`);
    await cdp.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
    const canvas = studio ? 'document.querySelector(".viewport-canvas--terrain")' : runtime + ".renderer.domElement";
    const rect = await cdp.evaluate(canvas + ".getBoundingClientRect().toJSON()");
    const png = await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
    const frame = decodePng(png);
    const points = [], rgb = [];
    for (const x of [-2.4,-1.2,.1,1.3,2.4]) {
      const xy = await cdp.evaluate(`(${pixel})(${studio},[${x},0,1.85]).map(Math.floor)`);
      points.push(xy);
      rgb.push(rgbAt(frame,xy));
      if (studio) {
        const owner = await cdp.evaluate(`${host}.terrainViewport.pickMapLayer(${JSON.stringify(xy)}).then(hit=>hit?.uuid)`);
        assert.equal(owner,fixture.layer,"Twisted surface covers the registered lighting sample");
      }
    }
    const filename = role + "-light-" + label + ".png";
    await writeFile(join(out,filename),png);
    samples[label] = {filename,points,rgb};
    console.log("Twisted surface",role,label,JSON.stringify(rgb));
  }
  for (const key of ["sun","material"]) {
    const red = samples[key].rgb.map(c=>c[0]);
    assert.ok(Math.max(...red)-Math.min(...red)>12,"Non-planar fill must have a visible lighting gradient");
  }
  assert.ok(samples.hdri.rgb.every((c,i)=>c[0]>samples.sun.rgb[i][0]+10),"Project HDRI contributes to Solid fills");
  return samples;
}
