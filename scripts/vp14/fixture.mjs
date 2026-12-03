import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const probes = {
  trail: [.3,.68], water: [.3,.32], fallback: [.56,.84], west: [-.06,.84],
  east: [1.06,.72], gap: [1,.81], crossing: [.625,.75],
  northWest: [-.15,.84], northEast: [1.15,.72], northGap: [1.2,.81],
  exitArm: [.91,.72], returnArm: [.91,.9]
};
export async function makeFixtures(root, out) {
  const python = process.env.FORGE3D_STUDIO_PYTHON ?? "python";
  execFileSync(python, ["-c", `
import numpy as np, rasterio, sys
from pathlib import Path
from rasterio.transform import from_bounds
for name, crs, bounds in [('ridge',32612,(400000,4100000,400120,4100060)),('flat',32612,(400000,4100000,400120,4100060)),('geographic',4326,(7.1,45.1,10.9,47.9))]:
    v=(np.arange(96)+.5)/96
    height=np.maximum(0,1-abs(v-.5)/.12)*24 if name=='ridge' else np.zeros(96)
    a=np.repeat(height[:,None],192,axis=1).astype('float32')
    with rasterio.open(Path(sys.argv[1])/(name+'.tif'),'w',driver='GTiff',width=192,height=96,count=1,dtype=a.dtype,crs='EPSG:'+str(crs),transform=from_bounds(*bounds,192,96)) as ds:
        ds.write(a,1)
`,out]);
  const base = JSON.parse(await readFile(join(root,"samples/bryce-terrain.studio3d")));
  const cube = JSON.parse(await readFile(join(root,"samples/cube-animation.studio3d"))).scene.objects.find(o=>o.kind.type==="mesh");
  cube.transform.translation = {x:-4.25,y:.22,z:1.08};
  cube.transform.scale = {x:.4,y:.4,z:.4};
  base.scene.objects.push(cube);
  const ground = base.scene.objects.find(o=>o.kind.type==="terrain");
  const dem = base.assets.find(a=>a.id===ground.kind.asset);
  base.assets=[dem];
  base.selection=[];
  base.viewport={mode:"solid",gridVisible:false,hillshade:false};
  Object.assign(base.render,{environment:null,shadows:false,sunVisibility:false,iblIntensity:0});
  Object.assign(ground.kind,{overlay:null,dimensions:[192,96],worldSpanXz:[120,60],worldOriginXz:[400000,-4100060],elevationRange:[0,24]});
  async function asset(name,kind) {
    const path=join(out,name);
    return {name,path,kind,id:randomUUID(),byteSize:(await stat(path)).size};
  }
  Object.assign(dem,await asset("ridge.tif","dem"),{id:ground.kind.asset});
  async function lines(name, paths, colour, widthPx) {
    const features=paths.map(([category,...uv])=>({type:"Feature",properties:category?{class:category}:{},
      geometry:{type:"LineString",coordinates:uv.map(([u,v])=>[400000+120*u,4100060-60*v])}}));
    await writeFile(join(out,name+".geojson"),JSON.stringify({type:"FeatureCollection",
      crs:{type:"name",properties:{name:"EPSG:32612"}}, features}));
    const file=await asset(name+".geojson","vector");
    base.assets.push(file);
    return {id:randomUUID(),name,type:"vector",visible:true,asset:file.id,colour,widthPx};
  }
  const survey=await lines("Survey",[
    ["Trail",[.12,.68],[.52,.68]], ["Water",[.12,.32],[.52,.32]],
    ["",[-.25,.84],[.67,.84]], ["Trail",[.78,.72],[1.2,.72],[1.2,.9],[.78,.9]]],[.92,.04,.72,1],2);
  survey.legendField=" class ";
  const red=await lines("Red",[["",[.5,.75],[.75,.75]]],[1,0,0,.5],10);
  const blue=await lines("Blue",[["",[.625,.625],[.625,.875]]],[0,0,1,.5],10);
  base.cartography=[survey,red,blue];
  const save=async(name,p)=>{const path=join(out,name+".studio3d");await writeFile(path,JSON.stringify(p));return path;};
  const ridge=await save("ridge",base);
  const flat=structuredClone(base);
  flat.assets[0]={...await asset("flat.tif","dem"),id:dem.id};
  flat.scene.objects.find(o=>o.id===ground.id).kind.elevationRange=[0,0];
  const flatRed=flat.assets.find(a=>a.id===red.asset);
  const redPaths=JSON.parse(await readFile(flatRed.path));
  redPaths.features[0].geometry.coordinates.splice(1,0,[400000+120*.70,4100060-60*.75]);
  await writeFile(join(out,"FlatRed.geojson"),JSON.stringify(redPaths));
  Object.assign(flatRed,await asset("FlatRed.geojson","vector"),{id:red.asset});
  const flatHalf=await save("flat-half",flat);
  flat.cartography.find(l=>l.id===red.id).colour[3]=1;
  const flatOpaque=await save("flat-opaque",flat);
  const geo=structuredClone(base);
  geo.cartography=[];
  geo.scene.objects=geo.scene.objects.filter(o=>o.id!==cube.id);
  const geoDem={...await asset("geographic.tif","dem"),id:dem.id};
  geo.assets=[geoDem];
  Object.assign(geo.scene.objects[0].kind,{worldSpanXz:[3.8,2.8],worldOriginXz:[7.1,-47.9],elevationRange:[0,0]});
  const geographic=await save("geographic",geo);
  // A meridian crosses the interior of the fill, away from any labels.
  const ring=[[8.7,46.2],[9.3,46.2],[9.3,46.8],[8.7,46.8],[8.7,46.2]];
  await writeFile(join(out,"GridPatch.geojson"), JSON.stringify({type:"FeatureCollection",features:[
    {type:"Feature",properties:{},geometry:{type:"Polygon",coordinates:[ring]}}
  ]}));
  const polygonAsset=await asset("GridPatch.geojson","vector");
  geo.assets.push(polygonAsset);
  const polygonId=randomUUID();
  geo.cartography.push({id:polygonId,name:"Green",type:"polygon",asset:polygonAsset.id,visible:true,colour:[0,1,0,1]});
  // An independently editor-owned layer keeps the mixed mesh depth test
  // active when polygon fills and graticules both belong to WebGPU.
  const labelSource=randomUUID();
  geo.cartography.push({id:labelSource,name:"Label source",type:"vector",visible:false,
    asset:polygonAsset.id,widthPx:2,colour:[1,1,1,1]});
  geo.cartography.push({id:randomUUID(),name:"Labels",type:"labels",visible:true,
    source:labelSource,field:"name",colour:[1,1,1,1],sizePx:12});
  const foreground = structuredClone(cube);
  foreground.transform.translation = {x:0,y:.45,z:1.9};
  geo.scene.objects.push(foreground);
  const mixedGrid=await save("mixed-grid",geo);
  // Deliberately reuse all UUIDs and replace the path behind the same asset.
  const replacement=structuredClone(base);
  const file=replacement.assets.find(a=>a.id===survey.asset);
  Object.assign(file, replacement.assets.find(a=>a.id===blue.asset), {id:survey.asset});
  replacement.cartography=[{...survey,name:"Replacement"}];
  return {ridge, geographic, mixedGrid, polygonId, flatHalf, flatOpaque, replacement:await save("replacement",replacement),
    survey,red,blue,cube:cube.id,terrain:ground.id};
}
