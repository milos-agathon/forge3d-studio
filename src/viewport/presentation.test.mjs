import test from "node:test";
import assert from "node:assert/strict";
import {PerspectiveCamera, Vector3} from "three";
import {viewportDimensions} from "./viewportState.ts";
import {canvasPixel} from "./viewportPicking.ts";
import {resolveBudget} from "../state/performanceProfile.ts";

const presentation = () => import("./presentation.ts");
test("wheel zoom preserves an existing fractional hover and follows a newly positioned wheel", async () => {
  const {wheelHoverPosition} = await presentation();
  const pen = [683.5,414.5];
  // VP-11 delivered this wheel between the last pen move and the 60 ms sample.
  assert.deepEqual(wheelHoverPosition(pen,683,414),pen);
  assert.deepEqual(wheelHoverPosition([683.875,414.125],683,414),[683.875,414.125]);
  assert.deepEqual(wheelHoverPosition(undefined,683,414),[683,414]);
  assert.deepEqual(wheelHoverPosition(pen,684,414),[684,414]);
  assert.deepEqual(wheelHoverPosition(pen,683,413),[683,413]);
  assert.deepEqual(wheelHoverPosition(pen,683.25,414.75),[683.25,414.75]);
  assert.deepEqual(wheelHoverPosition(pen,683,414.25),[683,414.25]);
  assert.deepEqual(wheelHoverPosition([0.75,0.5],0,0),[0.75,0.5]);
  assert.deepEqual(pen,[683.5,414.5]);
});
test("stationary terrain hover survives playback only while the submitted ray and grid are unchanged", async () => {
  const {displayMapping, sameHoverProjection} = await presentation();
  const rect = {left:32, top:24, width:793.375, height:728.125};
  const size = {width:991, height:910}, owner = {};
  const camera = {eye:[0,5,0], aim:{orbitTarget:[0,0,0]}, up:[0,0,-1], fovYDegrees:45, near:.1, far:100};
  const dem = {visible:true, kind:{type:"terrain"}, id:"a", translation:[0,0,0], rotationDeg:[0,0,0], scale:[1,1,1]};
  const terrain = {preview:{}};
  function display(revision) {
    return {mapping:displayMapping(rect,size,1.25,owner,revision), frame:{
      projectId:"p", projectGeneration:1, terrains:new Map([["a",terrain]]),
      objects:[structuredClone(dem)], camera:structuredClone(camera),
    }};
  }
  const previous = display(1);
  assert.ok(sameHoverProjection(previous,display(2)));
  for (const change of [
    d=>d.frame.projectGeneration++, d=>d.frame.terrains.set("a",{preview:{}}),
    d=>d.frame.objects[0].visible=false, d=>d.frame.objects[0].translation[1]++,
    d=>d.frame.camera.eye[0]++, d=>d.frame.camera.aim.orbitTarget[0]++,
    d=>d.frame.camera.aim={forward:[0,-1,0]}, d=>d.frame.camera.up[0]++,
    d=>d.frame.camera.fovYDegrees++, d=>d.frame.camera.near+=.01, d=>d.frame.camera.far++,
    d=>d.mapping.width+=.125, d=>d.mapping.left++, d=>d.mapping.rasterHeight--,
    d=>d.mapping.owner={}, d=>d.mapping.dpr=1.5, d=>d.mapping=undefined,
  ]) {
    const next = display(3);
    change(next);
    assert.equal(sameHoverProjection(previous,next),false,String(change));
  }
  const a=display(4), b=display(5);
  for (const d of [a,b]) d.frame.camera.aim={forward:[0,-1,0]};
  assert.ok(sameHoverProjection(a,b));
  b.frame.camera.aim.forward[0]=1e-8;
  assert.equal(sameHoverProjection(a,b),false);
});
test("presentation tracing requires explicit opt-in, keeps owner identity private and bounds retained marks",async()=>{
  const {displayTrace}=await presentation();
  const marks=new Map();
  const clock={getEntriesByName:name=>marks.get(name)??[],
    mark:(name,{detail})=>marks.set(name,[...(marks.get(name)??[]),structuredClone(detail)]),
    clearMarks:name=>marks.delete(name)};
  assert.equal(displayTrace(clock),undefined);
  marks.set("forge3d:trace:display",[true]);
  const trace=displayTrace(clock);
  const a={notSerializable:()=>{}},b={};
  trace("present",a,{revision:1});
  trace("pick",a,{revision:1});
  trace("present",b,{revision:2});
  const get=kind=>marks.get("forge3d:display:"+kind);
  assert.equal(get("present")[0].generation,get("pick")[0].generation);
  assert.notEqual(get("present")[0].generation,get("present")[1].generation);
  for(let revision=3;revision<5000;revision++)trace("present",b,{revision});
  assert.ok(get("present").length<=1024);
  assert.equal(get("present").at(-1).revision,4999);
});
test("display mapping retains the observed rectangle, owner, per-axis scale and DPR across fractional changes",async () => {
  const {displayMapping,mappingCurrent}=await presentation();
  const owner={}, rect={left:31.25,top:11.5,width:801.5,height:599.75};
  for (const dpr of [1,1.25,1.5,2]) for (const tier of ["high","eco"]) {
    const budget = resolveBudget(tier), dim=viewportDimensions(802,600,dpr,budget.maxDpr);
    for(const size of [dim,{width:477,height:357}]) {
      const shown=displayMapping(rect,size,dpr,owner,13);
      assert.equal(shown.scaleX,size.width/rect.width);
      assert.equal(shown.scaleY,size.height/rect.height);
      assert.deepEqual(canvasPixel(31.25,11.5,rect,size),[0,0]);
      assert.deepEqual(canvasPixel(31.25+rect.width-.001,11.5+rect.height-.001,rect,size),[size.width-1,size.height-1]);
      assert.equal(canvasPixel(31.25+rect.width,11.5,rect,size),undefined);
      assert.ok(mappingCurrent(shown,rect,size,dpr,owner,13));
      for (const args of [[rect,size,dpr,{},13],[rect,size,dpr,owner,14],[rect,size,dpr+.01,owner,13],
        [{...rect,left:32},size,dpr,owner,13],[rect,{...size,width:size.width-1},dpr,owner,13]]) {
        assert.equal(mappingCurrent(shown,...args),false);
      }
    }
    assert.equal(displayMapping({...rect,width:0},dim,dpr,owner,13),undefined);
    assert.equal(displayMapping(rect,{...dim,height:0},dpr,owner,13),undefined);
  }
});

test("Eco compatibility settles once at 120 ms across all motion and cancellation paths",async () => {
  const {motionQuality}=await presentation();
  const callbacks=[],presented=[];
  let now=0;
  const timer={
    schedule(fn,ms){const task={fn,at:now+ms,live:true}; callbacks.push(task); return task;},
    cancel(task){task.live=false},
  };
  const advance=ms=>{
    now+=ms;
    for(const task of callbacks) if(task.at<=now && task.live){task.live=false;task.fn()}
  };
  const quality=motionQuality(()=>presented.push(now),timer);
  quality.configure("compatibility",true);
  for(const kind of ["drag","wheel","inertia","fly","blur","pointercancel","lostpointercapture"]) {
    const count=presented.length;
    quality.activity(kind,true);
    assert.equal(quality.moving(),true);
    advance(119);
    assert.equal(presented.length,count);
    quality.activity(kind,false);
    callbacks.at(-2)?.fn();
    advance(119);
    assert.equal(presented.length,count);
    assert.ok(quality.moving());
    advance(1);
    assert.equal(presented.length,count+1);
    assert.equal(quality.moving(),false);
    advance(500);
    assert.equal(presented.length,count+1);
  }
  for(const budget of [resolveBudget("high"),resolveBudget("eco")]) for(const backend of ["compatibility","forge3d-web"]) {
    const count=presented.length;
    quality.configure(backend,budget.eco);
    quality.activity("wheel",false);
    assert.equal(quality.moving(),backend==="compatibility" && budget.eco);
    quality.reset();
    callbacks.at(-1)?.fn();
    advance(120);
    assert.equal(presented.length,count);
  }
});

test("compass and orbit directions round trip, zoom preserves the pivot and top has north screen up",async () => {
  const {headingAndTilt, cameraOffset} = await import("./cameraNavigation.ts");
  const target=new Vector3(12,-7,44), camera=new PerspectiveCamera(55,1,.05,500);
  const old = new Vector3(2,5,7).setLength(8);
  const read=(offset,up=[0,1,0])=>{
    camera.position.copy(offset).add(target);
    camera.up.fromArray(up);
    camera.lookAt(target);
    return headingAndTilt(camera.quaternion.toArray());
  };
  const close=(a,b,tol=1e-8)=>assert.ok(Math.abs(a-b)<tol, a+" vs "+b);
  for (const bearing of [0,45,90,135,180,225,270,315,359.999,360,-.001,720.001]) {
    const d = cameraOffset({kind:"orbit",bearing,tilt:22,distance:36},old,.05,500);
    close(d.length(),36);
    const value=read(d);
    close((value.bearing-bearing+900)%360,180);
    close(value.tilt,22);
  }
  for (const [i,direction] of ["n","ne","e","se","s","sw","w","nw"].entries()) {
    const offset=cameraOffset({kind:"snap",direction},old,.05,500);
    close(offset.length(),8);
    close(read(offset).tilt,read(old).tilt);
    close((read(offset).bearing-45*i+540)%360,180);
  }
  close(cameraOffset({kind:"zoom",factor:2},old,.05,500).length(),4);
  const top=cameraOffset({kind:"snap",direction:"top"},old,.05,500);
  close(read(top,[0,0,-1]).tilt,90);
  assert.ok(new Vector3(0,1,0).applyQuaternion(camera.quaternion).distanceTo(new Vector3(0,0,-1))<1e-8);
  const iso=cameraOffset({kind:"snap",direction:"iso"},old,.05,500);
  close(iso.x,iso.y);
  close(iso.y,iso.z);
  for(const distance of [0,-1,.0001,500,Infinity,NaN]) {
    assert.throws(()=>cameraOffset({kind:"orbit",bearing:45,tilt:30,distance},old,.05,500),/distance/i);
  }
  assert.deepEqual(target.toArray(),[12,-7,44]);
  close(old.length(),8);
});

test("WebGPU readiness waits for the current queue completion before both paint callbacks", async () => {
  const {terrainReadiness} = await presentation();
  const host = {dataset:{}}, canvas = {}, frames = [];
  const signal = terrainReadiness(host, cb => frames.push(cb));
  const old = Promise.withResolvers(), live = Promise.withResolvers();
  signal.present(canvas, "ground", () => old.promise);
  assert.equal(frames.length, 0);
  signal.reset();
  signal.present(canvas, "ground", () => live.promise);
  signal.present(canvas, "ground", () => assert.fail("navigation requested another fence"));
  old.resolve();
  await old.promise;
  assert.equal(frames.length, 0);
  live.resolve();
  await live.promise;
  frames.shift()();
  assert.equal(host.dataset.terrainReady, undefined);
  frames.shift()();
  assert.equal(host.dataset.terrainReady, "true");
  signal.reset();
  signal.present(canvas, "ground", () => Promise.reject(Error("lost")));
  await Promise.resolve();
  assert.equal(frames.length, 0);
  assert.equal(host.dataset.terrainReady, undefined);
});

test("Rendered waits for the matching image load and paint and retires stale loads", async () => {
  const {terrainReadiness} = await presentation();
  const host = {dataset:{}}, frames = [];
  const signal = terrainReadiness(host, cb => frames.push(cb));
  const image = new EventTarget();
  const stop = signal.watchRendered(image, "ground");
  assert.equal(frames.length, 0);
  image.complete = true;
  image.naturalWidth = 100;
  image.dispatchEvent(new Event("load"));
  frames.shift()();
  assert.equal(host.dataset.terrainReady, undefined);
  stop();
  image.dispatchEvent(new Event("load"));
  frames.shift()();
  assert.equal(host.dataset.terrainReady, undefined);
  const retire = signal.watchRendered(image, "ground"); // cached
  signal.present(undefined, undefined); // native draw has no canvas
  frames.shift()();
  frames.shift()();
  assert.equal(host.dataset.terrainReady, "true");
  retire();
  assert.equal(host.dataset.terrainReady, undefined);
});
