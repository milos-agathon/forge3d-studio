import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { until } from "../viewport-desktop.mjs";
import { observePage, pixel } from "./page.mjs";
import { rgbAt } from "./pixels.mjs";

export async function checkMixedGrid(cdp, fixture, out) {
  const evaluate = expression => cdp.evaluate(expression);
  const wait = expression => until(cdp, expression);
  const button = async (label, selector = "button") => {
    const match = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.trim()===${JSON.stringify(label)})`;
    await wait("!!" + match);
    await evaluate(match + ".click()");
  };
  const toggle = id => evaluate(`document.querySelector('[data-layer-id="${id}"] .layerrow__eye').click()`);
  const capture = async name => {
    await evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
    const rect = await evaluate('document.querySelector(".viewport-canvas--terrain").getBoundingClientRect().toJSON()');
    const png = await cdp.screenshot({x:rect.x,y:rect.y,width:rect.width,height:rect.height});
    await writeFile(join(out,name + ".png"),png);
    return decodePng(png);
  };
  await evaluate(`__TAURI_INTERNALS__.invoke("open_project",{path:${JSON.stringify(fixture.mixedGrid)}}).then(()=>null)`);
  await evaluate('localStorage.setItem("studio.viewport.mapGrid","0"); window.vp14Leaving=true');
  await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`window.vp14Observe=(${observePage})(true)`});
  await cdp.send("Page.reload",{ignoreCache:true});
  await wait("!window.vp14Leaving && !!window.forge3dViewportDiagnostics && !!window.vp14Observe");
  await evaluate("vp14Observe");
  await button("Cartography",'[role="tab"]');
  await evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
    Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"720px",height:"540px"})`);
  await button("+ Add layer");
  await button("Graticule");
  const state = `(() => {
    const h=forge3dViewportDiagnostics(), children=h.runtime?.overlay.children ?? [];
    return {maps:(window.vp14Layers??[]).filter(l=>l.features.some(f=>f.kind==="line") && l.name!=="Studio helpers").map(l=>l.name),
      editorLines:children.filter(o=>o.visible && o.type==="LineSegments2").length,
      fills:(window.vp14Layers??[]).filter(l=>l.features.some(f=>f.kind==="polygon")).map(l=>l.name),
      editorFills:children.filter(o=>o.visible && o.type==="Mesh" && o.renderOrder===3).length,
      labels:document.querySelectorAll(".cartography-label--graticule").length,
      webgl:h.runtime?.renderer.getContext().constructor.name,mode:h.frame.settings.mode};
  })()`;
  const ready = (maps,fills) => wait(`((s)=>s.maps.length===${maps} && JSON.stringify(s.fills)===${JSON.stringify(JSON.stringify(fills?[fixture.polygonId]:[]))} && s.editorFills===0 &&
    s.editorLines===0 && s.labels===${maps ? 5 : 0})(${state})`);
  const results = [];
  for (const mode of ["Solid","Material"]) {
    await button(mode);
    await wait(state+".mode==="+JSON.stringify(mode.toLowerCase()));
    await ready(1,1);
    await evaluate("forge3dViewportDiagnostics().setOrbitPose([0,15,.01],[0,0,0])");
    const both = await capture("mixed-"+mode+"-both");
    const withPolygon = await evaluate(state);
    assert.equal(withPolygon.webgl,"WebGL2RenderingContext");
    const [id] = withPolygon.maps;
    const [sx,sz] = await evaluate(`forge3dViewportDiagnostics().frame.terrains.get(${JSON.stringify(fixture.terrain)}).preview.spanXz`);
    const world = [0,.02,((47.9-46.45)/2.8-.5)*12*sz/Math.max(sx,sz)];
    const point = await evaluate(`(${pixel})(true,${JSON.stringify(world)})`);
    await toggle(id);
    await ready(0,1);
    const fill = await capture("mixed-"+mode+"-fill");
    await toggle(id);
    await ready(1,1);
    await toggle(fixture.polygonId);
    await ready(1,0);
    const withoutPolygon = await evaluate(state);
    assert.deepEqual(withoutPolygon.maps,[id],"Polygon visibility preserves the GPU owner");
    // The 1 CSS-pixel meridian may straddle the two central pixel columns.
    const witnesses = [-1,0,1].map(dx => {
      const xy = [point[0]+dx,point[1]];
      return {on:rgbAt(both,xy),off:rgbAt(fill,xy)};
    });
    assert.ok(witnesses.some(({on,off}) => off[1]>off[0]+40 && on.some((v,i)=>Math.abs(v-off[i])>10)),
      mode+" meridian on the green polygon "+JSON.stringify(witnesses));
    await toggle(fixture.polygonId);
    await ready(1,1);
    // The same 9° meridian continues underneath a foreground editor mesh.
    // Use four registered frames to distinguish occlusion from an absent line.
    const cubeAt = await evaluate(`(${pixel})(true,[0,.02,1.9])`);
    const cubeEye = async visible => {
      await button("Scene",'[role="tab"]');
      const action = `document.querySelector('[data-object-id="${fixture.cube}"] [title="${visible?"Show":"Hide"} object"]')`;
      await wait("!!"+action);
      await evaluate(action+".click()");
      await wait(`forge3dViewportDiagnostics().frame.objects.find(o=>o.id===${JSON.stringify(fixture.cube)}).visible===${visible}`);
      await button("Cartography",'[role="tab"]');
    };
    await cubeEye(false);
    const lineOnly = await capture("mixed-"+mode+"-cube-hidden");
    await toggle(id); await ready(0,1);
    const ground = await capture("mixed-"+mode+"-bare-ground");
    let witnessesUnderCube = 0;
    for (let dy=-7;dy<=7;dy++) for (let dx=-2;dx<=2;dx++) {
      const probe = [cubeAt[0]+dx,cubeAt[1]+dy];
      const bare = rgbAt(ground,probe), line = rgbAt(lineOnly,probe), cube = rgbAt(fill,probe);
      if (!line.some((c,i)=>Math.abs(c-bare[i])>5)) continue;
      assert.ok(cube.some((c,i)=>Math.abs(c-bare[i])>5), mode+" positive foreground mesh control");
      assert.deepEqual(rgbAt(both,probe),cube,mode+" cube occludes the ground stroke");
      witnessesUnderCube++;
    }
    assert.ok(witnessesUnderCube>=12,mode+" positive stroke witnesses under cube: "+witnessesUnderCube);
    await toggle(id); await ready(1,1);
    await cubeEye(true);
    results.push({mode,withPolygon,withoutPolygon,point,witnesses,cubeAt,witnessesUnderCube});
  }
  return results;
}
