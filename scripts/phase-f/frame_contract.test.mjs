import assert from "node:assert/strict";
import test from "node:test";
import {performance} from "node:perf_hooks";
import {drawCompatibilityFrame, rasterScratch} from "../../src/viewport/compatibilityRaster.ts";
import {ecoFrameBudget, ecoFrameBytes, ecoMaxPixels} from "../../src/state/performanceProfile.ts";

const camera = {eye:[0,0,5],aim:{orbitTarget:[0,0,0]},up:[0,1,0],fovYDegrees:45,near:.1,far:50};
const lighting = {solid:false,exposure:1,sky:{width:1,height:1,data:Float32Array.of(1,1,1,1)},
  backdropIntensity:0,ambientIntensity:1,sun:null,sunShadows:false,terrainShadows:false,shadowResolution:128};
function surface(z,id,color,alpha = "opaque",elevation = 0) {
  return {objectId:id, geometry:{positions:Float64Array.of(-1,-1,z,1,-1,z,0,1,z),
    elevations:[elevation,elevation,elevation]},material:{colour:color,alpha,unlit:true,doubleSided:true}};
}
const image = (width,height) => ({width,height,data:new Uint8ClampedArray(width*height*4)});
test("6.4 playback preserves stationary elevation unless the camera, mapping or ground changes",async()=>{
  const {displayMapping, sameHoverProjection}=await import("../../src/viewport/presentation.ts");
  const owner={};
  const dimensions={cssWidth:800,cssHeight:600,width:1600,height:1200,pixelRatio:2};
  const display=(frame,revision,renderer=owner,left=32,top=24)=>{
    const d=frame.dimensions;
    return {frame,mapping:d ? displayMapping({left,top,width:d.cssWidth,height:d.cssHeight},
      {width:d.width,height:d.height},d.pixelRatio,renderer,revision) : undefined};
  };
  const makeFrame=()=>({camera:structuredClone(camera),projectId:"scope",projectGeneration:1,
    terrains:new Map(),objects:[],dimensions:{...dimensions}});
  const before=makeFrame(), next=makeFrame();
  const first=display(before,1);
  assert.ok(sameHoverProjection(first,display(next,2)));
  for(const key of ["fovYDegrees","near","far"]) {
    assert.ok(!sameHoverProjection(first,display({...next,camera:{...camera,[key]:camera[key]+.001}},2)),key);
  }
  for(const aim of [{orbitTarget:[0,1,0]},{forward:[0,0,-1]}]) {
    assert.ok(!sameHoverProjection(first,display({...next,camera:{...camera,aim}},2)));
  }
  for(const key of ["eye","up"]) {
    assert.ok(!sameHoverProjection(first,display({...next,camera:{...camera,[key]:[1,2,3]}},2)),key);
  }
  for(const key of Object.keys(dimensions)) {
    assert.ok(!sameHoverProjection(first,display({...next,dimensions:{...dimensions,[key]:dimensions[key]+.01}},2)),key);
  }
  for(const change of [{camera:null},{dimensions:null},{projectId:"another"},{projectGeneration:2},{terrains:new Map([["dem",{}]])}]) {
    assert.ok(!sameHoverProjection(first,display({...next,...change},2)));
  }
  assert.ok(!sameHoverProjection(display({...before,dimensions:null},1),display(next,2)));
  assert.ok(!sameHoverProjection(first,display(next,2,{})));
  assert.ok(!sameHoverProjection(first,display(next,2,owner,32.125,24)));
  assert.ok(!sameHoverProjection(first,display(next,2,owner,32,24.125)));

  const fly={...camera,aim:{forward:[0,0,-1]}};
  const airborne=display({...before,camera:fly},1);
  assert.ok(sameHoverProjection(airborne,display({...next,camera:structuredClone(fly)},2)));
  assert.ok(!sameHoverProjection(airborne,display({...next,camera:{...fly,aim:{forward:[0,.01,-1]}}},2)));
  assert.ok(!sameHoverProjection(airborne,display(next,2)));

  const ground={visible:true,kind:{type:"terrain"},translation:[0,0,0],rotationDeg:[0,0,0],scale:[1,1,1]};
  const a={...ground,id:"a"}, b={...ground,id:"b"};
  const terrains=new Map([["a",{}],["b",{}]]);
  const withTerrain={...before,terrains,objects:[a,b]};
  const firstGround=display(withTerrain,1);
  assert.ok(sameHoverProjection(firstGround,display({...next,terrains,objects:[{...a},{...b}]},2)));
  // A new draw order changes the first visible terrain with unchanged DEMs and transforms.
  assert.ok(!sameHoverProjection(firstGround,display({...withTerrain,objects:[b,a]},2)));
});
function reference(width,height) {
  const count = width*height;
  return {image:image(width,height),depth:new Float64Array(count),picks:{owners:new Uint32Array(count),
    inverseDepth:new Float64Array(count),elevation:new Float64Array(count)}};
}
function draw(frame,surfaces,scratch) {
  return drawCompatibilityFrame(frame.image,frame.depth,camera,surfaces,lighting,undefined,frame.picks,scratch);
}
const near = surface(1e-8,"near",[1,0,0,1],"opaque",100.00000001);
const far = surface(0,"far",[0,0,1,1],"opaque",300);
const glass = [surface(.4,"film-a",[.2,.7,1,.65],"blend",230),surface(1.2,"film-b",[1,.7,.2,.3],"blend",240)];

test("3.5 recovery resumes at a smaller allocation and cannot reset the three-attempt bound",async()=>{
  const {withFrameLimit}=await import("../../src/viewport/frameMemory.ts");
  const reserve={limit:ecoFrameBudget.limit};
  const calls=[];
  const allocate=(size,attempt)=>{calls.push([size,attempt]);throw new RangeError("allocation refusal");};
  const request={width:720,height:662};
  assert.throws(()=>withFrameLimit(request,720*662,8192,reserve,allocate,1),/allocation failed/);
  assert.deepEqual(calls,[[{width:360,height:331},1],[{width:180,height:165},2]]);
  calls.length=0;
  assert.throws(()=>withFrameLimit(request,720*662,8192,reserve,allocate,3),/memory budget/);
  assert.deepEqual(calls,[]);
});

test("3.5 repeated paints cannot bypass exhausted raster retries until resize or explicit retry",async()=>{
  const {RasterFrames}=await import("../../src/viewport/frameMemory.ts");
  const pool=new RasterFrames(), limit=ecoFrameBudget.limit;
  const first=pool.stage(100,50,5000,image,limit);
  pool.publish(first);
  let calls=0;
  function fail(){++calls;throw new RangeError("Out of memory");}
  const again=()=>pool.stage(200,100,20000,fail,limit);
  for(let i=0;i<5;i++)assert.throws(again,/allocation failed/);
  assert.equal(calls,3);
  assert.equal(pool.active,first);
  const restored=pool.stage(180,90,20000,image,limit);
  pool.publish(restored);
  assert.throws(again,/allocation failed/);
  assert.equal(calls,6);
  pool.retry();
  pool.publish(pool.stage(200,100,20000,image,limit));
  assert.equal(pool.active.image.width,200);
});

test("3.5 a fault during runtime disposal cannot strand another renderer or skip cleanup", async()=>{
  const {disposeViewportResources}=await import("../../src/viewport/presentation.ts");
  const calls=[];
  const counted=(name,broken=false)=>({dispose(){
    calls.push(name);
    if(broken) throw new Error("allocator unavailable: "+name);
  }});
  const failures=disposeViewportResources([
    counted("helpers",true), undefined, counted("grid"), counted("runtime",true)
  ]);
  assert.deepEqual(calls,["helpers","grid","runtime"]);
  assert.deepEqual(failures.map(e=>e.message),["allocator unavailable: helpers","allocator unavailable: runtime"]);
  assert.deepEqual(disposeViewportResources([undefined,counted("replacement")]),[]);
  assert.equal(calls.at(-1),"replacement");
});

test("4.2 diagnostic raster timings retain the same RGBA and independent depth winners",()=>{
  const surfaces=[...glass,near,far];
  const observed=reference(96,72),expected=reference(96,72),costs={};
  draw(expected,surfaces);
  drawCompatibilityFrame(observed.image,observed.depth,camera,surfaces,lighting,undefined,observed.picks,rasterScratch(),costs);
  assert.deepEqual(observed,expected);
  assert.equal(costs.blendedTriangles,2);
  for(const name of ["clearMs","backdropMs","verticesMs","rasterMs","sortMs","blendMs"]){
    assert.ok(Number.isFinite(costs[name])&&costs[name]>=0,name);
  }
});

test("3.7 motion settles exactly once after the last Eco compatibility change", async () => {
  const { MotionSettle } = await import("../../src/viewport/presentation.ts");
  let now=0;
  const queue=new Map(), rendered=[];
  let next=0;
  const clock={
    setTimeout(task, delay) { queue.set(++next, {at:now+delay, task}); return next; },
    clearTimeout(id) { queue.delete(id); },
  };
  const advance=ms=>{
    now+=ms;
    for (const [id,event] of queue) if(event.at<=now) { queue.delete(id); event.task(); }
  };
  const settle=new MotionSettle(clock,()=>rendered.push(now));
  for(const [backend,eco] of [["forge3d-web",true],["forge3d-web",false],["compatibility",false]]){
    settle.moved(backend,eco);
    assert.equal(settle.moving,false);
    assert.equal(queue.size,0);
  }
  for(const gesture of ["drag","wheel","inertia","fly","blur","cancel","lost capture"]){
    const calls=rendered.length;
    settle.moved("compatibility",true);
    const retired=queue.get(next).task;
    advance(119);
    settle.moved("compatibility",true);
    retired();
    assert.equal(settle.moving,true,gesture);
    advance(119);
    assert.equal(rendered.length,calls);
    advance(1);
    assert.equal(rendered.at(-1),now);
    assert.equal(settle.moving,false);
    advance(500);
    assert.equal(rendered.length,calls+1,gesture);
  }
  for(const interrupt of [()=>settle.cancel(),()=>settle.moved("compatibility",false),
    ()=>settle.moved("forge3d-web",true)]) {
    settle.moved("compatibility",true);
    const retired=queue.get(next).task;
    interrupt(); retired(); advance(500);
    assert.equal(settle.moving,false);
    assert.equal(rendered.length,7);
    assert.equal(queue.size,0);
  }
});

test("4.1 CPU picking samples the submitted pixels before the next microtask, GPU rechecks ownership",async()=>{
  const { presentedPick }=await import("../../src/viewport/presentation.ts");
  let live=true, drawn="frame 1";
  const samples=[];
  const sample = () => { samples.push(drawn); return {id:drawn}; };
  const commit = hit => hit?.id;
  const cpu = presentedPick(undefined, sample, ()=>live, commit);
  drawn="frame 2";
  assert.deepEqual(samples,["frame 1"]);
  assert.equal(await cpu,"frame 1");
  const gpu=presentedPick(Promise.resolve({hit:{id:drawn}}),sample,()=>live,commit);
  live=false;
  assert.equal(await gpu,undefined);
  assert.equal(await presentedPick(undefined,sample,()=>live,commit),undefined);
  assert.deepEqual(samples,["frame 1"]);
});
test("4.2 almost coincident faces resolve in Float64 independent of order and empty pixels expire", () => {
  const f=reference(64,64), p=32*64+32;
  for (const list of [[far,near],[near,far]]) {
    draw(f,list);
    assert.equal(list[f.picks.owners[p]-1].objectId,"near");
    assert.ok(Math.abs(f.depth[p]-1/(5-1e-8))<1e-15);
    assert.ok(Math.abs(f.picks.elevation[p]-100.00000001)<1e-12);
  }
  draw(f,[]);
  for (const plane of [f.depth,...Object.values(f.picks)]) assert.ok(plane.every(value=>value===0));
});

test("3.5 refuse before allocating, reduce proportionally, keep the active pick buffer and dispose both",async()=>{
  const {RasterFrames,admitFrame,frameSize}=await import("../../src/viewport/frameMemory.ts");
  const limit=ecoFrameBudget.limit;
  assert.equal(ecoFrameBytes(0),64*1024**2+Math.ceil(4*1024**2*4*4/3));
  assert.equal(ecoFrameBytes(1)-ecoFrameBytes(0),248);
  for (const p of [ecoMaxPixels-1,ecoMaxPixels,ecoMaxPixels+1]) assert.equal(admitFrame(p,{limit}).ok,p<=ecoMaxPixels);
  const bytes=ecoFrameBytes(400000);
  for(const delta of [-1,0,1]) assert.equal(admitFrame(400000,{limit:bytes+delta}).ok,delta>=0);
  assert.equal(admitFrame(400000,{limit:bytes,liveBytes:bytes}).ok,false);
  for (const p of [0,-1,NaN,Infinity,1.5]) assert.equal(admitFrame(p,{limit}).ok,false);
  assert.deepEqual(frameSize(1920,1080,1e8,512),{width:512,height:288});
  assert.deepEqual(frameSize(0,100,200,512),{width:0,height:0});
  assert.deepEqual(frameSize(100,0,200,512),{width:0,height:0});
  const pool = new RasterFrames();
  let calls=0;
  assert.throws(()=>pool.stage(100,50,5000,()=>{calls++;return image(100,50)},1),/budget/);
  assert.equal(calls,0);
  const first=pool.stage(100,50,5000,image,limit);
  draw(first,[near,far]);pool.publish(first);
  const prior=structuredClone(first.picks);
  const second=pool.stage(100,50,5000,(w,h)=>{calls++; if(calls===1)throw new RangeError("Out of memory");return image(w,h)},limit);
  assert.equal(calls,2);assert.equal(second.image.width/second.image.height,2);
  assert.ok(second.image.width<100);
  draw(second,[far]);assert.deepEqual(pool.active.picks,prior);
  pool.publish(second);
  assert.throws(()=>pool.publish(first),/retired/);
  assert.throws(()=>pool.stage(200,100,20000,()=>{calls++;throw new RangeError("Out of memory")},limit),/allocation/);
  assert.equal(calls,5);assert.equal(pool.active,second);
  pool.dispose();assert.equal(pool.active,undefined);assert.equal(pool.retainedBytes,0);
});

test("4.1 and 4.2 one hundred motion and settle cycles match fresh buffers, including translucent ownership", async()=>{
  const {RasterFrames}=await import("../../src/viewport/frameMemory.ts");
  const pool = new RasterFrames(), scratch=rasterScratch();
  let allocations=0,peakBytes=0,renderMs=0,referenceMs=0;
  const allocate = (w,h) => { allocations++;return image(w,h); };
  for (let i=0;i<100;i++) for (const [w,h] of [[48,36],[96,72]]) {
    const list=i%2 ? [far,...glass,near] : [near,glass[1],far,glass[0]];
    const old = pool.active, previous=old && structuredClone(old.picks);
    const next=pool.stage(w,h,w*h,allocate,ecoFrameBudget.limit);
    const start=performance.now(); draw(next,list,scratch);renderMs+=performance.now()-start;
    if(old)assert.deepEqual(old.picks,previous);
    const ref=reference(w,h);
    const startRef=performance.now();draw(ref,list);referenceMs+=performance.now()-startRef;
    assert.deepEqual(next.image.data,ref.image.data);assert.deepEqual(next.picks,ref.picks);assert.deepEqual(next.depth,ref.depth);
    pool.publish(next);
    const center=w*h/2+w/2;
    assert.equal(list[pool.active.picks.owners[center]-1].objectId,"film-b");
    assert.ok(Math.abs(pool.active.picks.elevation[center]-240)<1e-10);
    peakBytes=Math.max(peakBytes,pool.retainedBytes);
  }
  assert.equal(allocations,2);
  assert.equal(peakBytes,(48*36+96*72)*32);
  pool.trim();assert.equal(pool.retainedBytes,96*72*32);pool.dispose();
  assert.equal(pool.retainedBytes,0);
  console.log(JSON.stringify({cycles:100,allocations,peakBytes,renderMs,referenceMs,disposedBytes:pool.retainedBytes}));
});
