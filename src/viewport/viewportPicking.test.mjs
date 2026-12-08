import assert from "node:assert/strict";
import { test } from "node:test";
import { Camera, TerrainDataset } from "@forge3d/web";
import { BoxGeometry, BufferGeometry, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, Line, LineBasicMaterial, LineLoop, LineSegments, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Points, PointsMaterial, Raycaster, Vector2, Vector3 } from "three";
import * as forge from "@forge3d/web";
import { Color } from "three";
import { buildObjects, updateFaces } from "./viewportObjects.ts";
import { framebufferProjection, terrainInput } from "./forge3dWebMapping.ts";
import { strokeNearPixel, canvasPixel, measurePixelDepth, surfacePositionAtDepth, pickSurfaces, terrainOccludes, terrainRayMetres } from "./viewportPicking.ts";
import { ViewportModel } from "./viewportState.ts";
import { readFileSync } from "node:fs";

const viewport = { width: 101, height: 101 };
const center = [50, 50];
const placement = { translation: [0, 0, 0], scale: 1 };
const cube = { id: "cube", geometry: new BoxGeometry(2, 2, 2) };
const facing = new Camera({ position: [0, 0, 5], target: [0, 0, 0], near: .1, far: 30 });

test("label occlusion stops before the anchor even when the ray crosses a triangle in its final cell", () => {
  const preview = { resolution: 2, heights: [0, 0, 0, 0], minElevation: 0, maxElevation: 0, spanXz: [12, 12] };
  const grid = TerrainDataset.fromArray(terrainInput(preview, 1, [1, 1, 1]));
  const eye = new Vector3(.25, 2, .25);
  assert.equal(terrainOccludes(grid, eye, new Vector3(.25, .02, .25), .05), false);
  assert.equal(terrainOccludes(grid, eye, new Vector3(.25, -.04, .25), .05), false);
  assert.equal(terrainOccludes(grid, eye, new Vector3(.25, -.06, .25), .05), true);
});

test("a multisample depth resolves to the centre of the visible face", () => {
  const camera = new Camera({ position: [0, 8, 4], target: [0, 0, 0], near: .05, far: 2000 });
  const upper = new PlaneGeometry(4, 4).rotateX(-Math.PI / 2).translate(0, .8, 0);
  const lower = upper.clone().translate(0, -.4, 0);
  for (const height of [.8, .4]) {
    const ray = camera.screenRay(50.625, 50.875, viewport);
    const point = new Vector3(...ray.origin).addScaledVector(new Vector3(...ray.direction),
      (height - ray.origin[1]) / ray.direction[1]);
    const measured = camera.worldToScreen(point.toArray(), viewport).depth;
    const resolved = surfacePositionAtDepth(camera, viewport, center, { meshes: [upper, lower] }, measured);
    assert.ok(resolved && Math.abs(resolved[1] - height) < 1e-7);
    const projected = camera.worldToScreen(resolved, viewport);
    assert.ok(Math.abs(projected.x - 50.5) < 1e-8 && Math.abs(projected.y - 50.5) < 1e-8);
  }
});

const identityTerrain = {objectScale:1, translation:[0,0,0]};
function cursorCamera({position, target, up=[0,1,0], near=.05, far=2000, aspect=1}) {
  const camera = new PerspectiveCamera(45,aspect,near,far);
  camera.position.fromArray(position);
  camera.up.fromArray(up);
  camera.lookAt(...target);
  camera.updateMatrixWorld();
  return camera;
}

function terrainCursorMetres(camera,u,v,grid,terrain,placement) {
  const caster = new Raycaster();
  caster.setFromCamera(new Vector2(2*u-1,1-2*v),camera);
  return terrainRayMetres(caster.ray,caster.ray,grid,terrain,placement);
}

test("fractional DPR preserves both focal lengths at off-centre display points", () => {
  for (const [cssWidth,cssHeight] of [[793,727],[795,728],[792,208]]) {
    const width=Math.floor(cssWidth*1.25), height=Math.floor(cssHeight*1.25);
    const projection=framebufferProjection({width,height,cssWidth,cssHeight,pixelRatio:1.25},45);
    const camera=new Camera({position:[0,0,0],target:[0,0,-1],fovYDegrees:projection.fovYDegrees});
    const displayWidth=cssWidth*projection.stretchX, displayHeight=cssHeight*projection.stretchY;
    assert.ok(Math.abs(displayWidth/width-displayHeight/height)<1e-12);
    assert.ok(displayWidth>=cssWidth && displayHeight>=cssHeight);
    for (const [x,y] of [[-121.5,90.5],[244,-173]]) {
      const ray=camera.screenRay(width*(.5+x/displayWidth),height*(.5+y/displayHeight),{width,height});
      const focal=cssHeight/(2*Math.tan(Math.PI/8));
      assert.ok(Math.abs(-ray.direction[0]/ray.direction[2] - x/focal)<1e-12);
      assert.ok(Math.abs(ray.direction[1]/ray.direction[2] - y/focal)<1e-12);
    }
  }
});

test("a measurement inside the DEM cannot turn a submitted edge miss into a hit", () => {
  const size = {width:991, height:908};
  const preview = {resolution:2, heights:[10,10,10,10], minElevation:10, maxElevation:10, spanXz:[47,23.5]};
  const grid = TerrainDataset.fromArray(terrainInput(preview,1,[1,1,1]));
  const terrain = {preview,zScale:1};
  const cx = 4.152991081648329, scale = 12/47;
  const camera = new Camera({position:[cx/scale,5/scale,0],target:[cx/scale,0,0],up:[0,0,-1],fovYDegrees:45});
  const submitted = new Raycaster().ray;
  submitted.origin.set(cx,5,0);
  submitted.direction.fromArray(camera.screenRay(900.5,472.5,size).direction);
  const caster = new Raycaster();
  caster.setFromCamera(new Vector2(2*900.5/991-1,1-2*472.5/908),
    cursorCamera({position:[cx,5,0],target:[cx,0,0],up:[0,0,-1],aspect:793/727}));
  assert.ok(Math.abs(terrainRayMetres(caster.ray,caster.ray,grid,terrain,identityTerrain)-10)<1e-9);
  assert.equal(terrainRayMetres(submitted,caster.ray,grid,terrain,identityTerrain),null);
});

test("cursor intersects either side of the admitted triangles and excludes the skirt", () => {
  const heights = [100,140,140,100], preview = {resolution:2, heights, minElevation:100, maxElevation:140, spanXz:[12,12]};
  const grid = TerrainDataset.fromArray(terrainInput(preview, 1, [1,1,1]));
  const metres = (position, target, up) => terrainCursorMetres(cursorCamera({position,target,up,near:.01,far:100}),
    .5, .5, grid, {preview,zScale:1},identityTerrain);
  assert.equal(grid.query(-3,-3).elevation,115);
  for (const y of [-5,50]) assert.ok(Math.abs(metres([-3,y,-3],[-3,20,-3],[0,0,-1])-120)<1e-10);
  assert.ok(Math.abs(metres([3,50,3],[3,20,3],[0,0,-1])-120)<1e-10);
  const flat = {...preview, heights:[100,100,100,100], maxElevation:100};
  const flatGrid = TerrainDataset.fromArray(terrainInput(flat, 1, [1,1,1]));
  const skirtRay = cursorCamera({position:[0,-.1,10],target:[0,-.1,0],near:.01,far:100});
  // The ray passes horizontally through both perimeter skirts below the top face.
  assert.equal(terrainCursorMetres(skirtRay,.5,.5,flatGrid,{preview:flat,zScale:1},identityTerrain),null);
});

test("cursor includes the exact Field mesh edge and the forward ray on either side of the clip range", () => {
  const preview = {resolution:2, heights:[10,10,10,10], minElevation:10, maxElevation:10, spanXz:[25.1,12.55]};
  const grid = TerrainDataset.fromArray(terrainInput(preview, 1, [1,1,1]));
  for (const y of [.02, 5, 500]) {
    for (const [x, expected] of [[6,10], [6.000001,null], [-6,10], [-6.000001,null]]) {
      const camera = cursorCamera({position:[x,y,0],target:[x,0,0],up:[0,0,-1],near:.05,far:30});
      assert.equal(terrainCursorMetres(camera,.5,.5,grid,{preview,zScale:1},identityTerrain),expected,`x=${x}, y=${y}`);
    }
  }
});

test("the 47 m edge uses Field's inverse matrix for the original Studio eye", () => {
  const preview = {resolution:2, heights:[10,10,10,10], minElevation:10, maxElevation:10, spanXz:[47,23.5]};
  const grid = TerrainDataset.fromArray(terrainInput(preview,1,[1,1,1]));
  for (const [x,expected] of [[6-1e-6,10],[6,10],[6+1e-6,null]]) {
    const camera = cursorCamera({position:[x,5,0],target:[x,0,0],up:[0,0,-1]});
    assert.equal(terrainCursorMetres(camera,.5,.5,grid,{preview,zScale:1},identityTerrain),expected);
  }
});

test("an oblique half-metre tie follows the Field mesh hit in both rounding directions", () => {
  const heights = Array.from({length:96**2}, (_,i) => i%96 < 10 ? 0 : 1.5);
  const preview = {resolution:96, heights, minElevation:0, maxElevation:1.5, spanXz:[12,6]};
  const grid = TerrainDataset.fromArray(terrainInput(preview,1,[1,1,1]));
  const camera = cursorCamera({position:[9.5,7,11],target:[0,.8,0]});
  for (const [y,metres] of [[366,1.4999999999999991],[381,1.5]]) {
    assert.equal(terrainCursorMetres(camera,301/794,y/794,grid,{preview,zScale:1},identityTerrain),metres);
  }
});

test("placed oblique cursor hits match the editor's world-to-local elevation", () => {
  const n=12, zScale=3, h=12/31.7;
  const heights=Array.from({length:n*n},(_,i)=>i%n < 4 ? 0 : 1.5);
  const preview={resolution:n,heights,minElevation:0,maxElevation:1.5,spanXz:[31.7,15.85]};
  const grid=TerrainDataset.fromArray(terrainInput(preview,zScale,[1,1,1]));
  const transform={translation:[3.5,400000,-1],objectScale:1.7};
  const group=new Group(), geometry=new PlaneGeometry(1,1,n-1,n-1).rotateX(-Math.PI/2);
  heights.forEach((m,i)=>geometry.attributes.position.setY(i,m*zScale*h));
  const mesh=new Mesh(geometry,new MeshBasicMaterial({side:DoubleSide}));
  mesh.scale.set(31.7*h,1,15.85*h);
  group.position.fromArray(transform.translation);
  group.scale.setScalar(transform.objectScale);
  group.add(mesh);
  group.updateMatrixWorld();
  const camera=cursorCamera({position:[13,400007,10],target:[3.5,400000.8,-1],aspect:793/727});
  const caster=new Raycaster();
  let hits=0, misses=0;
  for (const u of [.1,.29,.43,.5,.67,.85]) {
    for (const v of [.38,.44,.5,.56,.62]) {
      caster.setFromCamera(new Vector2(u*2-1,1-v*2),camera);
      const hit=caster.intersectObject(mesh)[0];
      const expected=hit ? mesh.worldToLocal(hit.point).y/(zScale*h) : null;
      assert.equal(terrainCursorMetres(camera,u,v,grid,{preview,zScale},transform),expected);
      if (hit) hits++; else misses++;
    }
  }
  assert.ok(hits && misses);
});

test("cursor intersects Float32 unit-plane coordinates on a striped slope", () => {
  const heights = Array.from({length:96**2}, (_,i) => 100 + 40 * (i % 2));
  const preview = {resolution:96, heights, minElevation:100, maxElevation:140, spanXz:[12,6]};
  const grid = TerrainDataset.fromArray(terrainInput(preview, 1, [1,1,1]));
  const col = 2, u = col / 95 - .5, v = (col+1) / 95 - .5;
  const fraction = (20.5 - .00001) / 40;
  const x = 12 * (Math.fround(u) + fraction * (Math.fround(v) - Math.fround(u)));
  const camera = cursorCamera({position:[x,60,0],target:[x,0,0],up:[0,0,-1]});
  const metres = terrainCursorMetres(camera,.5,.5,grid,{preview,zScale:1},identityTerrain);
  assert.ok(Math.abs(metres - 120.49999) < 1e-8, String(metres));
  assert.equal(Math.round(metres),120);
});

test("cursor reports the near slope when its ray also intersects the back slope", () => {
  const preview = {resolution:3, heights:[0,0,0,3,3,3,0,0,0], minElevation:0, maxElevation:3, spanXz:[12,12]};
  const grid = TerrainDataset.fromArray(terrainInput(preview, 1, [1,1,1]));
  const camera = cursorCamera({position:[0,1,9],target:[0,.8,0],near:.05,far:30});
  // On the near slope Y = 3 - Z/2. Along the ray Y = .8 + Z/45.
  const z = (3-.8)/(.5+1/45);
  assert.ok(Math.abs(terrainCursorMetres(camera,.5,.5,grid,{preview,zScale:1},identityTerrain)-(3-z/2))<1e-10);
});

test("cursor uses the admitted metre sample before Float32 mesh rounding", () => {
  const datum = 4150.24;
  const preview = {resolution:2, heights:[datum,datum+1.5,datum,datum+1.5],
    minElevation:datum, maxElevation:datum+1.5, spanXz:[10,5]};
  const grid = TerrainDataset.fromArray(terrainInput(preview, 1, [1,1,1],undefined,{},datum));
  const camera = cursorCamera({position:[3,9.6,0],target:[3,0,0],up:[0,0,-1],near:.05,far:30});
  const localY = Math.fround(1.5*1.2);
  const expected = datum+.75*localY/1.2;
  assert.ok(Math.abs(terrainCursorMetres(camera,.5,.5,grid,{preview,zScale:1},identityTerrain)-expected)<1e-10);
});

test("near and far planes clip individual faces, including oblique rays", () => {
  const pick = (camera, pixel = center) => pickSurfaces(camera, viewport, pixel, placement, { mesh: cube }, 7).hit;
  assert.equal(pick(facing).worldPosition[2], 1);
  assert.ok(Math.abs(pick(facing.with({ near: 5 })).worldPosition[2] + 1) < 1e-12);
  assert.equal(pick(facing.with({ far: 3.9 })), null);
  assert.equal(pick(facing.with({ near: 6.1 })), null);
  const offAxis = pick(facing.with({ far: 4.01 }), [75, 50]);
  assert.ok(offAxis.distance > 4.01);
  assert.equal(offAxis.frameRevision, 7);
});

test("flattened indexed cube shares the submitted camera origin at four billion units", () => {
  const origin = { translation: [4_000_000_000, 0, 0], scale: 1 };
  const object = { id:"flat",rotationDeg:[0,0,0],scale:[1,1,0],translation:origin.translation,
    kind:{type:"mesh",source:{type:"primitive",primitive:{type:"cube",size:2}}} };
  const scene = buildObjects(forge,[object],new Map([[object.id,object]]),origin,new Color(),{mode:"solid",exposure:1.35});
  updateFaces(scene,facing.position);
  const surface = scene.records.get(object.id).draws[0].surface;
  const result = pickSurfaces(facing, viewport, center, origin, { mesh:surface }, 3);
  const hit = result.hit ?? result.mesh;
  assert.deepEqual(hit.worldPosition, origin.translation);
  assert.equal(hit.id, "flat");
  assert.equal(hit.distance, 5);
});

test("cube silhouette hits and misses defer to raster coverage and retain the clicked ray", () => {
  const size = { width: 794, height: 727 };
  for (const [z, x, interior] of [[9.478847292072615, 500, 499], [9.478961982570125, 293, 294]]) {
    const camera = new Camera({ position:[0,0,z], target:[0,0,0], fovYDegrees:45, near:.05, far:2000 });
    const pick = px => pickSurfaces(camera, size, [px,363], placement, {mesh: cube}, 17);
    const edge = pick(x);
    assert.equal(edge.terrain, null);
    assert.equal(edge.mesh.id, cube.id);
    assert.equal(edge.mesh.frameRevision, 17);
    assert.ok(Math.abs(edge.mesh.worldPosition[2] - 1) < 1e-7);
    const screen = camera.worldToScreen(edge.mesh.worldPosition, size);
    assert.ok(Math.hypot(screen.x - x - .5, screen.y - 363.5) < 1e-7);
    assert.equal(pick(interior).hit.id, cube.id);
    assert.equal(pick(2*x - interior).hit, null);
  }
});

test("a grazing cube face measures fragment depth even inside its projected edges", () => {
  const size = { width: 794, height: 727 };
  const pick = height => pickSurfaces(new Camera({ position:[0,height,10], target:[0,1,0],
    fovYDegrees:45, near:.05, far:2000 }), size, [397,363], placement, {mesh: cube}, 17);
  const grazing = pick(1.1);
  assert.equal(grazing.mesh.id, cube.id);
  assert.ok(grazing.meshDepths.hints.length);
  assert.ok(grazing.meshDepths.minimum < grazing.meshDepths.maximum);
  assert.equal(pick(4).hit.id, cube.id);
});

test("terrain silhouette defers both a mathematical hit and a raster-only hit to coverage", () => {
  const size = { width: 794, height: 727 };
  const grid = TerrainDataset.fromArray({width:2, height:2, spacing:[12,11.4], domain:[0,1], heights:new Float32Array(4)});
  for (const [height, x] of [[50.8730837524357,500], [50.873771895420745,293]]) {
    const camera = new Camera({position:[0,height,0.00001], target:[0,0,0], up:[0,0,-1], fovYDegrees:45, near:.05, far:2000});
    const surface = pickSurfaces(camera, size, [x,363], placement, {terrain:{id:"terrain",grid}}, 17);
    assert.equal(surface.mesh, null);
    assert.equal(surface.terrain.id, "terrain");
    assert.equal(surface.terrain.frameRevision, 17);
    assert.ok(Math.abs(surface.terrain.worldPosition[1]) < 1e-6);
    const screen = camera.worldToScreen(surface.terrain.worldPosition, size);
    assert.ok(Math.hypot(screen.x - x - .5, screen.y - 363.5) < 1e-7);
  }
});

test("a shared DEM vertex stays synchronous while a folded ridge defers to the framebuffer", () => {
  const grid = TerrainDataset.fromArray({width:3,height:3,spacing:[4,4],domain:[0,4],
    heights:new Float32Array([0,0,0,4,4,4,0,0,0])});
  const pick = camera => pickSurfaces(camera,viewport,center,placement,{terrain:{id:"DEM",grid}},19);
  const above = new Camera({position:[0,10,0],target:[0,0,0],up:[0,0,-1],near:.05,far:100});
  assert.equal(pick(above).hit.id, "DEM");
  const grazing = new Camera({position:[0,4,10],target:[0,4,0],near:.05,far:100});
  assert.equal(pick(grazing).terrain.id, "DEM");
});

test("a foreground ridge missed by the centre ray still competes with a cube ahead of the back slope", () => {
  const grid = TerrainDataset.fromArray({width:3, height:5, spacing:[2,1], domain:[0,2],
    heights:new Float32Array([0,0,0, 2,2,2, 0,0,0, 1,1,1, 0,0,0])});
  const camera = new Camera({position:[.15,1.000001,5],target:[.15,1.000001,0],near:.05,far:30});
  const geometry = new BoxGeometry(.2,.2,.2).translate(.15,1,.35);
  const result = pickSurfaces(camera,viewport,center,placement,{terrain:{id:"DEM",grid},mesh:{id:"cube",geometry}},7);
  assert.equal(result.mesh.id, "cube");
  assert.equal(result.terrain.id, "DEM");
  assert.ok(result.terrain.distance > result.mesh.distance);
  assert.ok(result.terrainDepths.hints.length >= 2);
  assert.ok(result.terrainDepths.minimum < result.terrainDepths.maximum);
});

test("depth measurement verifies the folded and back-slope hints, with a bounded fallback outside both", async () => {
  const steps = 2 ** 24;
  const depths = {minimum: .75, maximum: .96, hints:[.8, .900001, .900001]};
  async function sample(truth) {
    const probes = [];
    const measured = await measurePixelDepth(depths, async depth => {
      assert.ok(!probes.includes(depth));
      probes.push(depth);
      return depth < truth;
    });
    assert.ok(Math.abs(measured - truth) <= .5 / steps);
    return probes.length;
  }
  assert.ok(await sample(.8) <= 4);
  assert.ok(await sample(.900001) <= 4);
  assert.ok(await sample(.985) <= 29);
});

test("both admitted triangles use the NE/SW diagonal and the packed elevation datum", () => {
  const grid = TerrainDataset.fromArray({ width: 2, height: 2, spacing: [4, 2], exaggeration: 2,
    domain: [100, 104], heights: new Float32Array([100, 102, 101, 104]) });
  for (const [x,z,y] of [[-1,-.5,1.5], [1,.5,5.5], [0,0,3], [2.5,0,null]]) {
    const camera = new Camera({position:[x,20,z], target:[x,0,z], up:[0,0,-1], far:30});
    const hit = pickSurfaces(camera, viewport, center, placement, {terrain:{id:"DEM",grid}}, 9).hit;
    if (y === null) assert.equal(hit, null);
    else assert.ok(Math.abs(hit.worldPosition[1] - y) < 1e-6);
  }
});

test("a possible depth tie preserves both ray hits for the GPU ID pass", () => {
  const camera = new Camera({position:[0,145,20],target:[0,0,0],near:.05,far:2000});
  const grid = TerrainDataset.fromArray({width:2,height:2,spacing:[12,12],domain:[0,1],heights:new Float32Array(4)});
  for (const [y, expected] of [[-.002,"tie"],[-2,"DEM"],[2,"box"]]) {
    const geometry = new BoxGeometry(2,2,2).scale(1,0,1).translate(0,y,0);
    const hit = pickSurfaces(camera, {width:794,height:727}, [397,363], placement,
      {mesh:{id:"box",geometry},terrain:{id:"DEM",grid}}, 11);
    if (expected === "tie") {
      assert.equal(hit.terrain.id, "DEM");
      assert.equal(hit.mesh.id, "box");
      assert.ok(Math.abs(hit.mesh.worldPosition[1] - y) < 1e-6);
    } else assert.equal(hit.hit.id, expected);
  }
});

test("a grazing ray can select the visible terrain edge skirt", () => {
  const grid = TerrainDataset.fromArray({ width: 2, height: 2, spacing: [2,2], heights: new Float32Array(4), domain: [0,1] });
  const camera = facing.with({ position:[0,-.12,5], target:[0,-.12,0] });
  const pick = pickSurfaces(camera, viewport, center, placement, {terrain:{id:"DEM",grid}}, 10);
  const hit = "hit" in pick ? pick.hit : pick.terrain;
  assert.equal(hit.kind, "terrain");
  assert.ok(Math.abs(hit.worldPosition[2]-1) < 1e-6 && Math.abs(hit.worldPosition[1]+.12) < 1e-6);
});

test("canvas bounds are half-open and use the actual scaled canvas rectangle", () => {
  const rect = { left: 10.25, top: 5.5, width: 109.75, height: 50.25 }, size = { width: 137, height: 62 };
  assert.deepEqual(canvasPixel(10.25, 5.5, rect, size), [0, 0]);
  assert.deepEqual(canvasPixel(119.99, 55.749, rect, size), [136, 61]);
  assert.equal(canvasPixel(120, 55.75, rect, size), undefined);
  assert.equal(canvasPixel(10.24, 10, rect, size), undefined);
});

test("a snapshot resolves a reverse-ordered deep ancestry once and hides cycles", () => {
  const project = JSON.parse(readFileSync(new URL("../../samples/bryce-terrain.studio3d", import.meta.url)));
  const source = project.scene.objects[1], count = 1000;
  let reads = 0;
  project.scene.objects = Array.from({length:count}, (_, i) => ({...source, id:String(i),
    get parent() {reads++; return i === count-1 ? null : String(i+1);}}));
  project.scene.activeCamera = "500";
  const model = new ViewportModel();
  model.setProject(project,1,true);
  assert.equal(model.current.objects.filter(o=>o.visible).length, count-1);
  assert.ok(reads <= 3 * count, `Read ${reads} parent links`);
  project.scene.objects[count-1] = {...project.scene.objects[count-1],parent:"500"};
  model.setProject(project,1,false);
  assert.ok(model.current.objects.every(o=>!o.visible));
});

test("a hidden Studio ancestor suppresses a visible grandchild regardless of scene order", () => {
  const project = JSON.parse(readFileSync(new URL("../../samples/bryce-terrain.studio3d", import.meta.url)));
  const [terrain, camera, light] = project.scene.objects;
  terrain.parent = camera.id;
  camera.parent = light.id;
  light.visible = false;
  const model = new ViewportModel(project, 1);
  assert.deepEqual(model.current.objects.map(o => o.visible), [false,false,false]);
  light.visible = true;
  model.setProject(project, 1, false);
  assert.deepEqual(model.current.objects.map(o => o.visible), [true,true,true]);
});

test("a clipped directional ray retains both ends of its visible stroke", () => {
  const camera = new Camera({ position:[0,0,0], target:[0,0,-1], fovYDegrees:45, near:.05, far:2000 });
  const ray = [[0,0,-.03],[.20000000477477248,0,-1.7900000400732097]];
  for (const segment of [ray, [...ray].reverse()]) {
    for (const x of [438,477]) assert.ok(strokeNearPixel(camera,{width:794,height:727},segment,[x,362]));
    assert.equal(strokeNearPixel(camera,{width:794,height:727},segment,[477,350]),false);
  }
});
