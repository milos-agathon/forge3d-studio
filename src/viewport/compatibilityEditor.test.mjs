import test from "node:test";
import assert from "node:assert/strict";
import { mountCompatibilityEditor } from "./compatibilityEditor.ts";
import { drawCompatibilityFrame } from "./compatibilityRaster.ts";
import { resolveBudget } from "../state/performanceProfile.ts";

const I = [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
const sky = {width:1,height:1,data:Float32Array.of(1,1,1,1)};
const camera = {eye:[0,0,5],aim:{orbitTarget:[0,0,0]},up:[0,1,0],fovYDegrees:45,near:.1,far:50};
const frame = (id="A",width=120,height=100) => ({
  projectId:"P",projectGeneration:1, camera,
  dimensions:{width,height,cssWidth:width,cssHeight:height,pixelRatio:1},
  objects:[{id,visible:true,kind:{type:"mesh",source:{type:"primitive",primitive:{type:"plane"}},
    material:{baseColor:[1,0,0]}}}],terrains:new Map(),
  settings:{mode:"solid",exposure:1,iblIntensity:0,sunShadows:false,terrainSunShadows:false,shadowResolution:128},
});
function host(options={}) {
  const events=[], sizes=[];
  let beforePublish,fail=0;
  const context={
    createImageData(width,height){
      sizes.push([width,height]);
      if (fail>0) { fail--; throw new RangeError("Array buffer allocation failed"); }
      return {width,height,data:new Uint8ClampedArray(width*height*4)};
    },
    putImageData(image) {
      events.push("put");
      beforePublish?.();
      events.push("pixels");
      this.last=image.data.slice();
    }
  };
  const canvas={setAttribute(){},getContext:()=>context,remove(){this.removed=true;},dataset:{}};
  const container={ownerDocument:{createElement:()=>canvas},prepend(){}};
  const model={current:frame()};
  const geometry={positions:Float64Array.of(-1,-1,0,1,-1,0,0,1,0)};
  const editor=mountCompatibilityEditor({container,model,sky,budget:resolveBudget("eco"),
    readPrimitive:()=>geometry,worldMatrix:()=>I,invalidate(){},...options});
  return {editor,sizes,canvas,context,events,model,geometry,
    intercept(callback){beforePublish=callback},refuse(count){fail=count},
    show(next,limit=640000){
      model.current=next;
      const result=editor.present({frame:next,selection:[],failedTerrains:new Map()},limit);
      events.push("published");
      return result;
    }};
}

test("terrain readiness follows the terrain surface, not the visible scene entry or a placeholder frame", async () => {
  const h = host(), f = frame();
  f.objects = [{id:"dem", visible:true, kind:{type:"terrain"}}];
  const placeholder = h.show(f);
  assert.ok(placeholder.size);
  assert.equal(placeholder.terrainId, undefined);
  const loaded = {...f, terrains:new Map([["dem", {zScale:1, preview:{
    resolution:2, heights:[0,0,1,1], minElevation:0, maxElevation:1, spanXz:[1,1],
  }}]])};
  const terrain = h.show(loaded);
  assert.equal(terrain.terrainId, "dem");
  const {terrainReadiness} = await import("./presentation.ts");
  const frames = [], hostElement = {dataset:{}};
  const signal = terrainReadiness(hostElement, callback => frames.push(callback));
  signal.present(h.canvas, placeholder.terrainId);
  assert.equal(frames.length, 0);
  signal.present(h.canvas, terrain.terrainId);
  frames.shift()();
  assert.equal(hostElement.dataset.terrainReady, undefined);
  signal.reset(); // replacement before paint, even if the same canvas and id are reused
  signal.present(h.canvas, terrain.terrainId);
  frames.shift()();
  assert.equal(hostElement.dataset.terrainReady, undefined);
  frames.shift()();
  signal.present(h.canvas, terrain.terrainId); // continuous navigation must not starve readiness
  frames.shift()();
  assert.equal(hostElement.dataset.terrainReady, "true");
  signal.present(h.canvas, undefined);
  assert.equal(hostElement.dataset.terrainReady, undefined);
  signal.present(h.canvas, terrain.terrainId);
  frames.shift()();
  h.canvas.hidden = true;
  frames.shift()();
  assert.equal(hostElement.dataset.terrainReady, undefined);
  h.editor.dispose();
});

test("same-turn display keeps the previous pick plane through putImageData and rejects an uncommitted frame", () => {
  const h=host(), a=frame("A"), b=frame("B");
  h.show(a);
  const oldHit=()=>h.editor.pick(a,[60,50],17);
  assert.equal(oldHit().id,"A");
  // Move B clear of the old winner. Fail while the new frame is in flight.
  b.objects=[];
  const observations=[];
  h.intercept(()=>{observations.push(oldHit()?.id); throw new Error("failed publication")});
  assert.throws(()=>h.show(b),/failed publication/);
  assert.deepEqual(observations,["A"]);
  assert.equal(oldHit().id,"A");
  assert.equal(h.editor.pick(b,[60,50],18),undefined);
  h.intercept(()=>observations.push(oldHit()?.id));
  h.show(b);
  assert.deepEqual(observations,["A","A"]);
  assert.equal(oldHit(),undefined);
  assert.equal(h.editor.pick(b,[60,50],18),null);
  assert.deepEqual(h.events,["put","pixels","published","put","put","pixels","published"]);
  h.editor.dispose();
});

test("injected allocation failure reduces proportionally, bounds retries and releases storage on restart", () => {
  const h=host(), f=frame();
  h.refuse(2);
  const shown=h.show(f);
  assert.equal(shown.ready,true);
  assert.equal(h.sizes.length,3);
  assert.ok(shown.size.width<120 && shown.size.height<100);
  assert.match(shown.problem,/reduc/i);
  assert.equal(h.editor.pick(f,[shown.size.width>>1,shown.size.height>>1],52).frameRevision,52);
  h.editor.dispose();
  assert.equal(h.editor.memory().retained,0);
  assert.equal(h.editor.pick(f,[60,50],53),undefined);
  const second=host();
  second.refuse(10);
  assert.throws(()=>second.show(f),/memory budget/i);
  assert.equal(second.sizes.length,4);
  assert.equal(second.editor.memory().retained,0);
  second.editor.dispose();
  const fresh=host();
  assert.deepEqual(fresh.show(f).size,{width:120,height:100});
  fresh.editor.dispose();
});

test("camera and light markers alone cannot supply geometry bounds for Fit or capture",()=>{
  const h=host(), f=frame();
  f.objects=[{id:"camera",visible:true,kind:{type:"camera",fovDeg:55}},
    {id:"light",visible:true,kind:{type:"light"}},
    {...f.objects[0],visible:false}];
  assert.ok(h.show(f).ready);
  assert.equal(h.editor.fit(),undefined);
  h.editor.dispose();
});

test("reject oversized scene scratch before transforming the geometry and keep the last valid frame",()=>{
  const good=frame("good"), bad=frame("oversize");
  let transformed=false;
  const local=Float64Array.of(-1,-1,0,1,-1,0,0,1,0);
  const huge=new Proxy(new Float64Array(120000*3),{get(a,k){
    if(k==="0"){transformed=true;throw Error("transformed an inadmissible scene")}
    return Reflect.get(a,k,a);
  }});
  const h=host({budget:{...resolveBudget("eco"),runtimeBytes:100*1024**2},
    readPrimitive:key=>({positions:key===bad.objects[0].kind.source.primitive?huge:local})});
  h.show(good);
  assert.throws(()=>h.show(bad),/memory budget/i);
  assert.equal(transformed,false);
  assert.equal(h.editor.pick(good,[60,50],5).id,"good");
  assert.equal(h.editor.pick(bad,[60,50],6),undefined);
  assert.ok(h.show(good).ready);
  h.editor.dispose();
});

test("retained storage includes cached source, transformed coordinates and only live outlines",()=>{
  const h=host(), f=frame();
  const plain=h.geometry.positions.byteLength*2 + sky.data.byteLength;
  assert.ok(h.show(f).ready);
  assert.equal(h.editor.memory().scene,plain);
  const show=selection=>h.editor.present({frame:f,selection,failedTerrains:new Map()});
  assert.ok(show(["A"]).ready);
  assert.ok(h.editor.memory().scene>plain);
  assert.ok(show([]).ready);
  assert.equal(h.editor.memory().scene,plain);
  h.editor.dispose();
  assert.equal(h.editor.memory().retained,0);
});

test("one hundred motion and settle cycles reuse independent buffers and match a fresh equal-size raster", () => {
  const h=host(), f=frame();
  const times=[];
  for(let n=0;n<100;n++) for (const limit of [3000,12000]) {
    const start=performance.now(),display=h.show(f,limit);
    const {width,height}=display.size;
    const image={width,height,data:new Uint8ClampedArray(width*height*4)};
    drawCompatibilityFrame(image,new Float64Array(width*height),camera,
      [{geometry:h.geometry,material:{colour:[1,0,0,1],doubleSided:true},objectId:"A"}],
      {...f.settings,sky,solid:true,sun:{direction:[-6/Math.sqrt(133),-9/Math.sqrt(133),-4/Math.sqrt(133)],intensity:3,color:[1,1,1]},
        ambientIntensity:0});
    assert.deepEqual(h.context.last,image.data);
    const hit=h.editor.pick(f,[width>>1,height>>1],n);
    assert.equal(hit.id,"A");
    assert.equal(hit.frameRevision,n);
    assert.ok(Math.abs(hit.worldPosition[2])<1e-12);
    assert.equal(h.editor.pick(f,[0,0],n),null);
    times.push({n,limit,ms:performance.now()-start,...h.editor.memory()});
  }
  assert.equal(h.sizes.length,2);
  assert.ok(times.every(entry=>entry.peak<=384*1024**2 && entry.retained<=entry.peak));
  assert.equal(times.at(-1).raster,32*(12000+3000));
  const large=frame("A",800,800);
  h.show(large);
  for(let i=0;i<5;i++) h.show(f);
  assert.ok(h.editor.memory().raster<=2*12000*32);
  console.log("Compatibility memory",JSON.stringify({first:times[0],last:times.at(-1),trimmed:h.editor.memory()}));
  h.editor.dispose();
  assert.ok(h.canvas.removed && h.editor.memory().retained===0);
});

test("exhausted raster admission survives unrelated paints and explicit retry restores the requested size", () => {
  const h = host(), f = frame();
  h.refuse(4);
  assert.throws(() => h.show(f), /Viewport allocation failed/);
  assert.equal(h.sizes.length, 4);
  assert.throws(() => h.show({ ...f, camera: { ...camera } }), /Viewport allocation failed/);
  assert.equal(h.sizes.length, 4);
  h.editor.retry();
  assert.deepEqual(h.show(f).size, { width: 120, height: 100 });
  h.editor.dispose();
});

test("the peak includes the lanes' shared colour buffer, so it never reads below the retained bytes", () => {
  const h = host({ lanes: 2 });
  for (const [width, height] of [[120, 100], [160, 120]]) {
    assert.ok(h.show(frame("A", width, height)));
    const { retained, peak } = h.editor.memory();
    assert.ok(retained > 0 && peak >= retained, JSON.stringify({ width, height, retained, peak }));
  }
  h.editor.dispose?.();
});

test("a refused frame's shared colour buffer and staged scene count in the peak", () => {
  // A large mesh makes the staged scene dominate, so the peak must include it.
  const triangles = 20000, positions = new Float64Array(triangles * 9);
  for (let i = 0; i < triangles; i++) positions.set([-1, -1, -i / triangles, 1, -1, -i / triangles, 0, 1, -i / triangles], i * 9);
  const options = { lanes: 2, readPrimitive: () => ({ positions }) };
  const shown = host(options);
  assert.ok(shown.show(frame()));
  const scene = shown.editor.memory().scene;
  shown.editor.dispose?.();
  assert.ok(scene > 100000, String(scene));
  const h = host(options);
  h.refuse(10);
  assert.throws(() => h.show(frame()), /memory budget/i);
  const { retained, peak } = h.editor.memory();
  assert.ok(retained > 0 && peak >= retained + scene, JSON.stringify({ retained, peak, scene }));
  h.editor.dispose?.();
});
