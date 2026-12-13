// Check the camera the renderer published, the spoken compass and the
// projection of a transformed box. No debug-only viewport methods are used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile,appendFile } from "node:fs/promises";
import { join } from "node:path";
import { runDesktop,stamp,query } from "./desktop_probe.mjs";
import { q } from "./f01_assets.mjs";
import { frame } from "./f01_camera.mjs";
import { makePlane,metrics,changeRenderer,settled,view } from "./f01_viewport.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const near=(x,y,tolerance=1e-4)=>assert.ok(Number.isFinite(x)&&Math.abs(x-y)<=tolerance,x+" should be "+y);
const angular=(a,b)=>near(((a-b+540)%360)-180,0);
const vector=(v,expected)=>v.forEach((value,i)=>near(value,expected[i]));
const difference=(a,b)=>a.map((v,i)=>v-b[i]);
const norm=v=>Math.hypot(...v);
const dot=(a,b)=>a.reduce((n,x,i)=>n+x*b[i],0);
const cross=(a,b)=>a.map((_,i)=>a[(i+1)%3]*b[(i+2)%3]-a[(i+2)%3]*b[(i+1)%3]);
const deg=180/Math.PI;
function pose(f) {
  const {eye,aim:{orbitTarget:target},up}=f.camera;
  assert.ok(target&&f.owner==="orbit");
  const [x,y,z]=difference(eye,target);
  const distance=norm([x,y,z]);
  const bearing=(Math.atan2(-x,z)*deg+360)%360, tilt=Math.asin(y/distance)*deg;
  near(dot(up,[x,y,z]),0);
  near(norm(up),1);
  return {x,y,z,target,distance,bearing,tilt,up};
}
async function nav(api,action,backend,compass=true) {
  const {ev,submit,click,wait,data,output}=api;
  const before=await frame(api);
  if(action.startsWith("cam "))await submit(action);
  else await click(action);
  const shown=await wait(async()=>{
    const f=await frame(api);
    return f&&f.renderer===backend&&f.generation===before.generation&&f.revision>before.revision&&!f.moving?f:null;
  },45000);
  const p=pose(shown);
  const expected=Math.round(p.bearing)%360;
  if(compass&&Math.abs(p.tilt)<89.999){
    await wait(query("viewport.north")+"?.getAttribute('aria-label')?.startsWith('Bearing "+expected+" degrees.')",5000);
    const rotation=await ev(query("viewport.north")+".querySelector('g[transform]').getAttribute('transform')");
    angular(-parseFloat(rotation.slice(7)),p.bearing);
  }
  const observation={backend,action,shown,pose:p,compass:await ev(query("viewport.north")+"?.getAttribute('aria-label')")};
  data.observations.push(observation);
  await appendFile(join(output,"navigation.ndjson"),JSON.stringify(observation)+"\n");
  console.log(backend,action,p.bearing.toFixed(2),p.tilt.toFixed(2),p.distance.toFixed(4));
  return p;
}
async function compass(api,backend) {
  const initial=await api.state();
  const go=a=>nav(api,a,backend);
  for(const angle of [0,90,180,270,315,-45,360,405,719.8]){
    const p=await go("cam orbit "+angle+" 27 9.5");
    angular(p.bearing,(angle%360+360)%360);
    near(p.tilt,27);near(p.distance,9.5);
  }
  for(const [i,direction] of ["n","ne","e","se","s","sw","w","nw"].entries()){
    const p=await go("cam snap "+direction);
    angular(p.bearing,i*45);
    near(p.tilt,27);near(p.distance,9.5);
  }
  for(const a of ["camera-north","viewport.north"]){
    await go("cam orbit 315 27 9.5");
    const p=await go(a);
    angular(p.bearing,0);near(p.tilt,27);near(p.distance,9.5);
  }
  for(const a of ["cam snap iso","camera-iso"]){
    const p=await go(a);
    near(p.x,p.y);near(p.y,p.z);near(p.distance,9.5);
    angular(p.bearing,315);
  }
  for(const a of ["cam snap top","camera-top"]){
    const p=await go(a);
    vector([p.x,p.y,p.z],[0,9.5,0]);vector(p.up,[0,0,-1]);
  }
  for(const [axis,direction] of [["x",[1,0,0]],["y",[0,1,0]],["z",[0,0,1]]]){
    const p=await go("cam snap "+axis);
    vector([p.x,p.y,p.z],direction.map(x=>x*9.5));
  }
  const reference=await go("cam orbit 45 27 12");
  for(const [step,distance] of [["camera-in",9.6],["camera-out",12],["cam zoom 2",6],["cam zoom 0.5",12]]){
    const p=await go(step);
    near(p.distance,distance);vector(p.target,reference.target);
  }
  const final=await api.state();
  assert.deepEqual(final.project,initial.project);
  assert.deepEqual(stamp(final),stamp(initial));
}
function containsBox(f) {
  const {eye,aim:{orbitTarget},up,fovYDegrees,near:front,far}=f.camera;
  const v=difference(orbitTarget,eye),forward=v.map(x=>x/norm(v)),right=cross(forward,up);
  const tan=Math.tan(fovYDegrees/(2*deg)),aspect=f.dimensions.cssWidth/f.dimensions.cssHeight;
  const projected=[];
  // Compute all eight corners independently from the authored transform.
  const cos=Math.cos(27/deg),sin=Math.sin(27/deg);
  for(const x of [-2,2])for(const y of [-.7,.7])for(const z of [-1.3,1.3]){
    const point=[7+x*cos+z*sin,-4+y,9-x*sin+z*cos];
    const relative=difference(point,eye);
    const depth=dot(relative,forward);
    const uv=[dot(relative,right)/(depth*tan*aspect),dot(relative,up)/(depth*tan)];
    assert.ok(depth>front&&depth<far&&uv.every(value=>Math.abs(value)<1),JSON.stringify({point,depth,uv}));
    projected.push({point,depth,uv});
  }
  return projected;
}
async function transformed(api){
  const {workspace,submit,data,wait,ev,state}=api;
  const empty=(await submit("new empty",{decision:(await state())?.dirty?"discard":undefined})).after;
  const project=structuredClone(empty.project);
  const mesh=project.scene.objects.find(o=>o.kind.type==="mesh");
  // The default camera and sun have visible guides with their own bounds.
  // Isolate the transformed mesh, leaving the hidden objects in the scene.
  for(const other of project.scene.objects)if(other!==mesh)other.visible=false;
  mesh.transform={translation:{x:7,y:-4,z:9},rotationDeg:{x:0,y:27,z:0},scale:{x:2,y:.7,z:1.3}};
  const hidden=structuredClone(mesh);
  hidden.id=randomUUID();hidden.visible=false;hidden.name="Excluded from Fit";
  hidden.transform.translation.x=900;
  project.scene.objects.push(hidden);
  project.selection=[];
  const path=join(workspace,"transformed-box.studio3d");
  await writeFile(path,JSON.stringify(project,null,2));
  const sha=await sha256File(path);
  const initial=(await submit("open "+q(path),empty.dirty?{decision:"discard"}:{})).after;
  for(const backend of ["webgpu","compatibility"]){
    await view(api,"view.renderer."+(backend==="webgpu"?"forge3d-web":"compatibility"));
    await wait(async()=>{
      const f=await frame(api);
      return f?.renderer===backend&&await ev("!!document.querySelector('.viewport-canvas:not([hidden])')");
    });
    for(const action of ["cam fit","camera-fit"]){
      const p=await nav(api,action,backend,false);
      vector(p.target,[7,-4,9]);
      assert.ok(p.distance>2&&p.distance<25);
      const corners=containsBox(await frame(api));
      data.observations.push({backend,action,corners,hidden: hidden.id,mesh: mesh.id});
    }
    const final=await state();
    assert.deepEqual(final.project,initial.project);
    assert.deepEqual(stamp(final),stamp(initial));
    await api.screenshot(backend+"-projection");
  }
  assert.equal(await sha256File(path),sha);
  data.transformedSource=sha;
}
async function test(api){
  await metrics(api,1440,900,1);
  const fixture=await makePlane(api);
  for (const backend of ["webgpu","compatibility"]){
    await changeRenderer(api,backend);
    await compass(api,backend);
    // One submission can retire the render owner before its next animation
    // frame. The accepted orbit must survive, even when there was no time
    // to display it at the old tier.
    for(const [tier,bearing] of [["eco",315],["high",90]]){
      const before=await api.state();
      await api.submit("cam orbit "+bearing+" 26 11; perf "+tier);
      const f=await settled(api,backend,tier);
      const p=pose(f);
      angular(p.bearing,bearing);near(p.tilt,26);near(p.distance,11);
      assert.deepEqual((await api.state()).project,before.project);
      api.data.observations.push({tier,backend,bearing,displayed:p});
    }
  }
  assert.equal(await sha256File(fixture.path),api.data.plane.sha256);
  await transformed(api);
}
if(import.meta.main)await runDesktop("1.4 and 2.4 compass, camera commands and visible transformed bounds",test);
