import assert from "node:assert/strict";
import { decodePng } from "@forge3d/web";
import { physicalKinds, reliefKinds } from "./physical-cases.mjs";

export async function physicalControls({ candidate, openFaces, single, pose, awaitSky, capture, click, crop }) {
  const center = [0,0,0];
  for (const shape of ["left","middle"]) {
    const names = {};
    for (const order of [["minor","major"],["major","minor"]]) {
      const label = "coplanar-" + shape + "-" + order.join("-");
      const ids = await openFaces(label,order.map(owner=>({file:"control-tie-"+shape+"-"+owner+".glb", serial:owner==="minor"?1:2})));
      await pose([0,0,5],center);
      await awaitSky();
      await capture(label,{edge:[417,393],left:[414,393],right:[420,393]});
      names[order[0]] = await crop(label);
      if (candidate) await click(label,[417,393],ids[order.indexOf("major")]);
    }
    assert.deepEqual(names.minor,names.major,"The two coplanar orderings have identical framebuffer coverage");
  }
  const images = {};
  for (const format of ["png-uri","webp-uri","webp-view"]) {
    const label = "opaque-" + format;
    await single(label);
    await awaitSky();
    images[format] = await capture(label,{zero:[-.35,-.25,0],full:[.35,-.25,0]});
    assert.deepEqual(images[format].zero, images[format].full,label + " preserves straight RGB");
    assert.ok(images[format].zero[0] > images[format].zero[2] + 100,label + " must render orange");
  }

  const effects = {};
  for (const kind of physicalKinds) {
    effects[kind] = {};
    for (const mode of ["off","on","map-off","map-on"]) {
      const label = "optics-" + kind + "-" + mode;
      const faces = [{file:label + ".glb",serial:1}];
      if (kind==="volume") faces.push({file:"blue-card.glb",serial:2});
      await openFaces(label,faces);
      await awaitSky();
      const samples = {};
      for (const [angle,eye] of Object.entries({front:[0,0,5],oblique:[3,1,2]})) {
        await pose(eye,center);
        const z = kind === "volume" ? .25 : 0;
        // Field draws an axis through the origin. Measure the material inside the face.
        samples[angle] = (await capture(label + "-" + angle,{interior:[-.1,-.1,z],right:[.1,-.1,z]})).interior;
      }
      effects[kind][mode] = samples;
    }
  }
  for (const [kind,result] of Object.entries(effects)) {
    for (const angle of ["front","oblique"]) {
      for (const mode of ["off","on"]) {
        const expected = result[mode][angle], actual = result["map-"+mode][angle];
        // The 8-bit anisotropy map's closest representable direction is (1,1/255).
        const tolerance = kind === "anisotropy" ? 4 : 1;
        assert.ok(expected.slice(0,3).every((v,i)=>Math.abs(v-actual[i])<=tolerance),
          kind+" "+mode+" "+angle+" map "+actual+" differs from matching factors "+expected);
      }
    }
    const angle = kind==="anisotropy" ? "oblique" : "front";
    const before=result.off[angle], after=result.on[angle];
    assert.ok(Math.max(...before.slice(0,3).map((v,i)=>Math.abs(v-after[i])))>=12,
      kind+" has no visible response: "+before+" -> "+after);
  }
  const relief = {};
  for (const kind of Object.keys(reliefKinds)) {
    const pixels = [];
    for (const factor of [0,1]) {
      const label = `relief-${kind}-${factor}`;
      await single(label,[.8,.25,2.6]);
      await awaitSky();
      await capture(label,{interior:[-.3,-.25,0]});
      pixels.push(decodePng(await crop(label)).data);
    }
    const delta = [];
    let changedPixels = 0;
    for (let i = 0; i < pixels[0].length; i += 4) {
      const rgb = [0, 1, 2].map(channel => pixels[1][i + channel] - pixels[0][i + channel]);
      delta.push(...rgb);
      if (rgb.some(value => value !== 0)) changedPixels++;
    }
    assert.ok(changedPixels > 100, kind + " must affect the face's interior");
    relief[kind] = delta;
  }
  return {images,effects,relief};
}
