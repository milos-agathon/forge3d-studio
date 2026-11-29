import { rgbaPng } from "./fixture.mjs";
import { caseAssets } from "./material-cases.mjs";
import { sharedPositionAssets, variant } from "./transmission-cases.mjs";

const dielectric = caseAssets()["specular-full.glb"];
const glass = sharedPositionAssets["glass-1.glb"];
const sampler = { magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 };
const png = rgbaPng([[[250,65,18,0],[250,65,18,255]]]);
// Lossless two-texel WebP. Both texels store the PNG control's straight RGB.
const webp = Buffer.from("UklGRiAAAABXRUJQVlA4TBMAAAAvAQAAEA8wQaM/EvMfh6hARP8DAA==", "base64");

export const physicalAssets = {};
for (const [format, bytes, embeddedView] of [["png",png,false],["webp",webp,false],["webp",webp,true]]) {
  const name = "opaque-" + format + (embeddedView ? "-view" : "-uri");
  physicalAssets[name + ".glb"] = variant(dielectric, (doc, bin) => {
    doc.materials = [{ name, alphaMode:"OPAQUE", extensions:{KHR_materials_unlit:{}},
      pbrMetallicRoughness:{ metallicFactor:0, baseColorTexture:{index:0} } }];
    doc.extensionsUsed = ["KHR_materials_unlit"];
    const mimeType = "image/" + format;
    doc.images = [{uri:"data:" + mimeType + ";base64," + bytes.toString("base64")}];
    doc.samplers = [sampler];
    doc.textures = [{source:0,sampler:0}];
    if (format === "webp") {
      doc.extensionsRequired = ["EXT_texture_webp"];
      doc.extensionsUsed.push("EXT_texture_webp");
      doc.textures = [{sampler:0,extensions:{EXT_texture_webp:{source:0}}}];
    }
    if (embeddedView) {
      const offset = Math.ceil(bin.length / 4) * 4;
      doc.images = [{mimeType,bufferView:doc.bufferViews.push({buffer:0,byteOffset:offset,byteLength:bytes.length})-1}];
      return Buffer.concat([bin,Buffer.alloc(offset-bin.length),bytes]);
    }
  });
}

const controls = {
  sheen:{ extension:"KHR_materials_sheen", factors:v=>({sheenColorFactor:[v,0,0],sheenRoughnessFactor:.65}),
    maps:{sheenColorTexture:[[0,255,255,255],[255,0,0,255]],sheenRoughnessTexture:[[255,255,255,255],[0,0,0,255]]} },
  iridescence:{ extension:"KHR_materials_iridescence",
    factors:v=>({iridescenceFactor:v,iridescenceIor:1.3,iridescenceThicknessMinimum:0,iridescenceThicknessMaximum:400}),
    maps:{iridescenceTexture:[[0,255,255,255],[255,0,0,255]],iridescenceThicknessTexture:[[255,0,255,255],[0,255,0,255]]} },
  anisotropy:{ extension:"KHR_materials_anisotropy", factors:v=>({anisotropyStrength:v,anisotropyRotation:.8}),
    maps:{anisotropyTexture:[[0,255,0,255],[255,128,255,255]]} },
  volume:{ extension:"KHR_materials_volume", factors:v=>({thicknessFactor:v*.5,attenuationDistance:.15,attenuationColor:[1,.02,.02]}),
    maps:{thicknessTexture:[[255,0,255,255],[0,255,0,255]]} },
};
export const physicalKinds = Object.keys(controls);
// Both materials use a non-metallic oblique highlight and a height ramp. Its
// red channel controls either diffuse roughness or the bump height.
export const reliefKinds = { diffuse: "KHR_materials_diffuse_roughness", bump: "EXT_materials_bump" };
for (const [kind, extension] of Object.entries(reliefKinds)) {
  for (const factor of [0,1]) {
    physicalAssets[`relief-${kind}-${factor}.glb`] = variant(dielectric, doc => {
      // Several rising and falling slopes cross the interior crop at this camera distance.
      const row = Array.from({length:256}, (_, x) => [Math.round(255 * (1 - Math.abs((x % 16) - 8) / 8)),0,0,255]);
      doc.extensionsUsed = [extension];
      doc.materials = [{ name:"Relief", pbrMetallicRoughness:{baseColorFactor:[.8,.4,.1,1],roughnessFactor:.8,metallicFactor:0},
        extensions:{[extension]:kind === "bump" ? {bumpFactor:factor,bumpTexture:{index:0}}
          : {diffuseRoughnessFactor:factor,diffuseRoughnessTexture:{index:0}}} }];
      doc.images = [{uri:"data:image/png;base64," + rgbaPng([row]).toString("base64")}];
      doc.samplers = [{...sampler,magFilter:9729,minFilter:9729}];
      doc.textures = [{source:0,sampler:0}];
    });
  }
}
for (const [name, {extension,factors,maps}] of Object.entries(controls)) {
  for (const mode of ["off","on","map-off","map-on"]) {
    physicalAssets["optics-" + name + "-" + mode + ".glb"] = variant(name === "volume" ? glass : dielectric, (doc, bin) => {
      const params = factors(Number(mode !== "off"));
      doc.extensionsUsed.push(extension);
      doc.materials[0].extensions[extension] = params;
      if (!mode.startsWith("map-")) return;
      doc.images = []; doc.textures = []; doc.samplers = [sampler];
      for (const [slot, pixels] of Object.entries(maps)) {
        const source = doc.images.push({uri:"data:image/png;base64,"+rgbaPng([pixels]).toString("base64")})-1;
        params[slot] = {index:doc.textures.push({source,sampler:0})-1,texCoord:1};
      }
      const count = Math.max(...doc.meshes.flatMap(mesh=>mesh.primitives.map(p=>doc.accessors[p.attributes.POSITION].count)));
      const uv = Float32Array.from({length:count*2}, (_,i)=>i%2 ? .5 : mode === "map-on" ? .75 : .25);
      const offset = Math.ceil(bin.length/4)*4;
      const view = doc.bufferViews.push({buffer:0,byteOffset:offset,byteLength:uv.byteLength,target:34962})-1;
      const buffers = [bin,Buffer.alloc(offset-bin.length),Buffer.from(uv.buffer)];
      // Constant UV1 isolates the map samples. Supply the card's authored TBN
      // so the direction field is defined independently of those derivatives.
      if (name === "anisotropy") {
        const tangent = Float32Array.from({length:count*4},(_,i)=>i%4===0 || i%4===3 ? 1 : 0);
        const tangentView = doc.bufferViews.push({buffer:0,byteOffset:offset+uv.byteLength,byteLength:tangent.byteLength,target:34962})-1;
        doc.meshes[0].primitives[0].attributes.TANGENT = doc.accessors.push({bufferView:tangentView,componentType:5126,type:"VEC4",count})-1;
        buffers.push(Buffer.from(tangent.buffer));
      }
      for (const mesh of doc.meshes) for (const primitive of mesh.primitives) {
        primitive.attributes.TEXCOORD_1 = doc.accessors.push({bufferView:view,componentType:5126,type:"VEC2",
          count:doc.accessors[primitive.attributes.POSITION].count})-1;
      }
      return Buffer.concat(buffers);
    });
  }
}
