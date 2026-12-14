// Compare the continuation raster algorithm byte-for-byte, with the same
// Float64 storage on both sides. Also record the old Float32 cost and deltas.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {writeFile,readFile,appendFile} from "node:fs/promises";
import {join} from "node:path";
import ts from "typescript";
import {drawCompatibilityFrame,rasterScratch} from "../../src/viewport/compatibilityRaster.ts";

const source="src/viewport/compatibilityRaster.ts";
const base="ea88bc95a0c7dbf6333363670a5f16010fddecb7";
const out=process.argv[2];
assert.ok(out);
const original=execFileSync("git",["cat-file","blob",base+":"+source]);
const reference=ts.transpileModule(original.toString(),{
  compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022},
}).outputText;
const load=async code=>(await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"))).drawCompatibilityFrame;
const legacyControl=await load(reference);
// The historical renderer rounds before the depth comparison AND before
// perspective interpolation. A Float64 plane alone cannot undo that rounding.
const legacyDepth="Math.fround(aWeight + bWeight + cWeight)";
const fullDepth="aWeight + bWeight + cWeight";
assert.equal(reference.split(legacyDepth).length,2);
const float64Reference=reference.replace(legacyDepth,fullDepth);
const control=await load(float64Reference);
const candidate=ts.transpileModule((await readFile(source,"utf8")),{
  compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022},
}).outputText;
assert.equal(candidate.split(fullDepth).length,2);
const roundedCandidate=await load(candidate.replace(fullDepth,legacyDepth));
const digest=value=>createHash("sha256").update(value).digest("hex");
const buffer=view=>Buffer.from(view.buffer,view.byteOffset,view.byteLength);
const lighting={solid:false,exposure:1,sky:{width:1,height:1,data:Float32Array.of(1,1,1,1)},
  backdropIntensity:0,ambientIntensity:0,sun:null,sunShadows:false,terrainShadows:false,shadowResolution:128};
function planes(width,height,Precision=Float64Array){
  const n=width*height;
  const image={width,height,data:new Uint8ClampedArray(n*4)};
  const depth=new Precision(n);
  const picks={owners:new Uint32Array(n),inverseDepth:new Precision(n),elevation:new Precision(n)};
  const fields={rgba:image.data,depth,...picks};
  return {image,depth,picks,fields,bytes:Object.values(fields).reduce((a,v)=>a+v.byteLength,0)};
}
const compare=(a,b)=>Object.fromEntries(Object.keys(a.fields).map(k=>[k,buffer(a.fields[k]).equals(buffer(b.fields[k]))]));
const paint=(render,output,camera,surfaces,scratch,timing)=>{
  const t=performance.now();
  render(output.image,output.depth,camera,surfaces,lighting,undefined,output.picks,scratch,timing);
  return performance.now()-t;
};
const controls={
  camera:{eye:[0,0,5],aim:{orbitTarget:[0,0,0]},up:[0,1,0],fovYDegrees:50,near:.1,far:25},
  base,referenceSha256:digest(original),currentSha256:digest(await readFile(source)),
  precisionControl:{from:legacyDepth,to:fullDepth,sha256:digest(float64Reference)},
};
const sizes=[[600,300],[800,800]];
const front=sizes.map(size=>planes(...size));
const scratch=rasterScratch();
const colours=[[.1,.4,.7,1],[.3,.1,.2,1],[.1,.8,.2,.24],[1,.08,.04,.64]];
const rows=[];
for(let cycle=0;cycle<100;cycle++)for(const [kind,[width,height]] of sizes.entries()){
  const build=performance.now();
  const camera={...controls.camera,eye:[.02*Math.sin(cycle*.2),.03*Math.cos(cycle*.1),5+cycle/400]};
  // True depth overlap, a rear opaque occluder, two deferred surfaces
  // with independent attributes, a discarded mask and a selection outline.
  const surfaces=colours.map((colour,i)=>{
    const z=[-.13,0,.03,.13][i],s=[.95,.76,.53,.45][i];
    return {objectId:"surface-"+i,terrain:i===0,material:{unlit:true,colour,doubleSided:true,alpha:i<2?"opaque":"blend"},
      geometry:{positions:Float64Array.of(-s,-s,z,s,-s,z,0,s,z),elevations:[1690.000003+i,1714.322+i,1721.77+i]}};
  });
  const expectedId=[2,4,3][cycle%3];
  if(cycle%3===0)surfaces.splice(2);
  if(cycle%3===2)surfaces.splice(2,2,surfaces[3],surfaces[2]);
  surfaces.push({...surfaces[0],objectId:"mask",material:{...surfaces[0].material,alpha:"mask",colour:[1,1,1,.2]}});
  surfaces.push({geometry:{topology:"lines",positions:Float64Array.of(-.55,-.86,.2,.55,-.86,.2)},
    material:{unlit:true,colour:[1,.62,.08,1]}});
  const sceneMs=performance.now()-build;
  const current=front[kind], next=planes(width,height);
  const timings={clip:0,callbacks:0,sort:0,transparent:0,records:0};
  const drawMs=paint(drawCompatibilityFrame,current,camera,surfaces,scratch,timings);
  const controlMs=paint(control,next,camera,surfaces);
  const equal=compare(current,next);
  const centre=Math.floor(height/2)*width+Math.floor(width/2);
  const winner=current.picks.owners[centre];
  assert.equal(winner,expectedId);
  assert.ok(current.picks.elevation[centre]>1690);
  assert.ok(current.picks.inverseDepth[centre]>0);
  assert.equal(current.picks.owners[0],0);
  assert.equal(timings.records,expectedId===2?0:2);
  const kept=front[0].bytes+front[1].bytes+scratch.bytes;
  const row={cycle,kind:kind?"settle":"motion",width,height,sceneMs,drawMs,controlMs,timings,
    equal,winner,selected:surfaces[winner-1].objectId,elevation:current.picks.elevation[centre],
    rgba:digest(buffer(current.fields.rgba)),kept,memory:process.memoryUsage()};
  assert.equal(row.selected,cycle%3?"surface-3":"surface-1");
  if(cycle===0||cycle===99){
    const legacy=planes(width,height,Float32Array);
    const ms=paint(legacyControl,legacy,camera,surfaces);
    const rounded=planes(width,height,Float32Array);
    paint(roundedCandidate,rounded,camera,surfaces);
    const maxDiff=key=>{
      const a=current.fields[key],b=legacy.fields[key];
      let max=0,changed=0;
      for(let i=0;i<a.length;i++)if(a[i]!==b[i]){changed++;max=Math.max(max,Math.abs(a[i]-b[i]));}
      return {max,changed};
    };
    row.legacy={bytes:legacy.bytes,ms,deltas:Object.fromEntries(Object.keys(legacy.fields).map(k=>[k,maxDiff(k)]))};
    assert.equal(row.legacy.bytes,width*height*20);
    assert.equal(row.legacy.deltas.owners.max,0);
    row.legacy.samePrecision=compare(rounded,legacy);
    assert.ok(Object.values(row.legacy.samePrecision).every(Boolean),JSON.stringify(row.legacy));
  }
  rows.push(row);
  await appendFile(join(out,"cycles.ndjson"),JSON.stringify(row)+"\n");
  assert.ok(Object.values(equal).every(Boolean),JSON.stringify(row));
}
const stats=Object.fromEntries(["motion","settle"].map(kind=>{
  const subset=rows.filter(row=>row.kind===kind);
  return [kind,Object.fromEntries(["drawMs","controlMs","sceneMs","clip","callbacks","sort","transparent","records",
    "kept","rss","heapUsed","arrayBuffers"].map(field=>{
    const v=subset.map(row=>row[field]??row.timings[field]??row.memory[field]).sort((a,b)=>a-b);
    return [field,{min:v[0],p50:v[49],p95:v[94],max:v.at(-1)}];
  }))];
}));
scratch.trim(0);
front.length=0;
assert.equal(scratch.bytes,0);
const summary={...controls,stats,frames:rows.length,pixels:rows.reduce((n,r)=>n+r.width*r.height,0),
  retainedScratch:scratch.bytes,translucentRecords:rows.reduce((n,r)=>n+r.timings.records,0),
  passed:rows.length===200 && rows.every(r=>Object.values(r.equal).every(Boolean))};
await writeFile(join(out,"raster.json"),JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary));
