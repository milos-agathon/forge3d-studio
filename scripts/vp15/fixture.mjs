import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeFixtures } from "../vp14/fixture.mjs";

export async function makePolygonFixture(root, out) {
  const { ridge, terrain, cube } = await makeFixtures(root, out);
  const project = JSON.parse(await readFile(ridge));
  project.assets = project.assets.filter(a => a.kind === "dem");
  const rect = (w,n,e,s) => [[w,n],[w,s],[e,s],[e,n],[w,n]];
  const red = [[rect(.06,.50,.16,.64)], [rect(.08,.62,.65,.94),rect(.29,.70,.43,.83).reverse()]];
  const blue = [[rect(.84,.50,.94,.64)], [rect(.50,.62,.90,.94)]];
  const metric = value => typeof value[0] === "number"
    ? [400000 + value[0]*120,4100060 - value[1]*60] : value.map(metric);
  async function layer(name, type, coordinates, colour) {
    const path = join(out,name+".geojson");
    await writeFile(path, JSON.stringify({type:"FeatureCollection",crs:{type:"name",properties:{name:"EPSG:32612"}},
      features:[{type:"Feature",properties:{},geometry:{type,coordinates:metric(coordinates)}}]}));
    const asset = {name,path,kind:"vector",id:randomUUID(),byteSize:(await stat(path)).size};
    project.assets.push(asset);
    return {name,id:randomUUID(),visible:true,asset:asset.id,colour,
      type:type==="MultiPolygon"?"polygon":"vector",widthPx:10};
  }
  const line = await layer("Survey","MultiLineString",[[[.20,.76],[.46,.76]],[[.26,.28],[.26,.50],[.26,.67]]],[.05,1,.05,.5]);
  const a = await layer("Carmine","MultiPolygon",red,[1,.015,.02,.5]);
  const b = await layer("Cobalt","MultiPolygon",blue,[.01,.04,1,.5]);
  project.cartography=[line,a,b];
  Object.assign(project.render,{width:480,height:360});
  const path = join(out,"polygons.studio3d");
  await writeFile(path,JSON.stringify(project));
  return {path,red:a.id,blue:b.id,line:line.id,terrain,cube,rawUV:{red,blue}};
}

export const witnesses = {
  slope:[.11,.60], red:[.22,.87], blue:[.81,.87], overlap:[.57,.82], hole:[.36,.80],
  holeLine:[.36,.76], shaft:[.235,.76], cap:[.46,.76], cube:[.146,.68], north:[.26,.31],
};
