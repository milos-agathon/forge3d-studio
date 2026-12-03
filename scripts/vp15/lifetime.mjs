import assert from "node:assert/strict";
import { until } from "../viewport-desktop.mjs";

export async function readAcrossHide(cdp, red, pixel) {
  const host="forge3dViewportDiagnostics().terrainViewport";
  await cdp.evaluate(`(async()=>{
    const proto=(await import("/forge3d-web/index.js")).Forge3DRuntime.prototype;
    const original=proto.readVectorPickMap;
    proto.readVectorPickMap=async function(region){
      proto.readVectorPickMap=original;
      const result=await original.call(this,region);
      window.heldFeature=result.ids[0];
      await new Promise(resolve=>window.releaseMapRead=resolve);
      return result;
    };
    window.oldMapHit=${host}.pickMapLayer(${JSON.stringify(pixel)}).then(hit=>hit??null);
  })()`);
  await until(cdp,"!!window.releaseMapRead");
  await cdp.evaluate(`document.querySelector('[data-layer-id="${red}"] .layerrow__eye').click()`);
  await until(cdp,`document.querySelector('[data-layer-id="${red}"]').classList.contains("is-hidden")`);
  const old=await cdp.evaluate("releaseMapRead();oldMapHit");
  assert.equal(old,null,"Obsolete mapped hit after the owning layer was hidden");
  return {id:await cdp.evaluate("heldFeature"),resolved:old};
}

export async function replyAcrossRemoval(cdp,red) {
  await cdp.evaluate(`(async()=>{
    const {bridge}=await import("/src/bridge/env.ts");
    const original=bridge.polygonGeometry;
    bridge.polygonGeometry=async function(...args) {
      if(!args[1].includes("Carmine"))return original.apply(this,args);
      bridge.polygonGeometry=original;
      const rings=await original.apply(this,args);
      await new Promise(resolve=>window.releasePolygons=resolve);
      window.oldRings=rings;
      return rings;
    };
    document.querySelector('[data-layer-id="${red}"] .layerrow__eye').click();
  })()`);
  await until(cdp,"!!window.releasePolygons");
  await cdp.evaluate(`[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Remove this layer").click()`);
  await until(cdp,`!document.querySelector('[data-layer-id="${red}"]')`);
  await until(cdp,"vp14Layers.some(l=>l.features.some(f=>f.kind==='polygon'))");
  await cdp.evaluate("window.vp14Audit=[];releasePolygons()");
  await until(cdp,"!!window.oldRings");
  await cdp.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
  const frames=await cdp.evaluate("vp14Audit.concat([vp14Layers])");
  assert.ok(frames.every(layers=>layers.every(l=>l.name!==red)));
  return {obsoleteParts:await cdp.evaluate("oldRings.exteriors.length"),frames:frames.map(layers=>layers.map(l=>l.name))};
}
