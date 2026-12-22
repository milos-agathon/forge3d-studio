import assert from "node:assert/strict";
import test from "node:test";
import { rasterScratch, compatibilityBounds, compatibilityFit, compatibilityProjection, drawCompatibilityFrame } from "./compatibilityRaster.ts";

const camera = { eye: [0, 0, 5], aim: { orbitTarget: [0, 0, 0] }, up: [0, 1, 0], fovYDegrees: 45, near: 0.1, far: 50 };
const size = { width: 120, height: 100, cssWidth: 120, cssHeight: 100, pixelRatio: 1 };
const amount = size.width * size.height;
const lighting = { solid: false, exposure: 1, sky: { width: 1, height: 1, data: Float32Array.of(1, 1, 1, 1) },
  backdropIntensity: 0, ambientIntensity: 1, sun: null, sunShadows: false, terrainShadows: false, shadowResolution: 128 };
const triangle = (positions, colour) => ({ geometry: { positions: Float64Array.from(positions) },
  material: { colour, unlit: true, doubleSided: true } });
const buffer = () => ({ ...size, data: new Uint8ClampedArray(amount * 4) });

test("HDRI longitude and seam match the native and WebGPU viewports", () => {
  const data = new Float32Array(8 * 4);
  data.set([4, 0, 0, 1], 0 * 4);
  data.set([0, 4, 0, 1], 2 * 4);
  data.set([0, 0, 4, 1], 4 * 4);
  data.set([4, 4, 4, 1], 6 * 4);
  const environment = { ...lighting, backdrop: { width: 8, height: 1, data }, backdropIntensity: 1 };
  const cases = [
    { forward: [-1, 0, 0], lit: [true, false, false] },
    { forward: [0, 0, -1], lit: [false, true, false] },
    { forward: [1, 0, 0], lit: [false, false, true] },
    { forward: [0, 0, 1], lit: [true, true, true] },
  ];
  for (const { forward, lit } of cases) {
    const image = { width: 2, height: 2, data: new Uint8ClampedArray(16) };
    drawCompatibilityFrame(image, new Float32Array(4), { ...camera, aim: { forward } }, [], environment);
    assert.deepEqual(Array.from(image.data.subarray(0, 3), channel => channel > 160), lit, `sky ray ${forward}`);
  }
});

test("the nearer face occludes the farther face in either submission order", () => {
  const front = triangle([-1, -1, 1, 1, -1, 1, 0, 1, 1], [1, 0, 1, 1]);
  const back = triangle([-1, -1, 0, 1, -1, 0, 0, 1, 0], [1, 1, 0, 1]);
  const a = buffer(), b = buffer();
  drawCompatibilityFrame(a, new Float32Array(amount), camera, [front, back], lighting);
  drawCompatibilityFrame(b, new Float32Array(amount), camera, [back, front], lighting);
  assert.deepEqual(a.data, b.data);
  const offset = (Math.floor(size.height / 2) * size.width + Math.floor(size.width / 2)) * 4;
  assert.ok(a.data[offset] > 170 && a.data[offset + 1] === 0 && a.data[offset + 2] > 170);
});

test("pick ownership follows the fragments that reached the presented pixel", () => {
  const positions = z => [-1, -1, z, 1, -1, z, 0, 1, z];
  const ground = { ...triangle(positions(0), [1, 1, 0, 1]), objectId: "dem" };
  ground.geometry.elevations = [320, 320, 320];
  const blend = { ...triangle(positions(1), [1, 0, 1, 0.5]), objectId: "glass" };
  blend.material.alpha = "blend";
  const cutout = { ...triangle(positions(2), [1, 0, 0, 0]), objectId: "cutout" };
  cutout.material.alpha = "mask";
  const buried = { ...triangle(positions(-1), [0, 1, 0, 1]), objectId: "buried" };
  const picks = { owners: new Uint32Array(amount), inverseDepth: new Float32Array(amount), elevation: new Float32Array(amount) };
  const depth = new Float32Array(amount);
  const index = Math.floor(size.height / 2) * size.width + Math.floor(size.width / 2);

  drawCompatibilityFrame(buffer(), depth, camera, [ground, cutout, buried, blend], lighting, undefined, picks);
  assert.equal(picks.owners[index], 4);
  assert.equal(picks.inverseDepth[index], 0.25);

  drawCompatibilityFrame(buffer(), depth, camera, [buried, ground, cutout], lighting, undefined, picks);
  assert.equal(picks.owners[index], 2);
  assert.equal(picks.elevation[index], 320);

  drawCompatibilityFrame(buffer(), depth, camera, [], lighting, undefined, picks);
  assert.equal(picks.owners[index], 0);
});

test("a face crossing the near plane keeps its clipped visible area", () => {
  const image = buffer();
  const mesh = triangle([-0.5, -0.5, 4, 0.5, -0.5, 4, 0, 0.3, 5.2], [0, 1, 0, 1]);
  drawCompatibilityFrame(image, new Float32Array(amount), camera, [mesh], lighting);
  assert.ok(image.data.some((value, offset) => offset % 4 === 1 && value > 170));
});

test("fit uses the narrow side of a portrait viewport", () => {
  const surfaces = [triangle([-4, -2, 0, 2, 4, 1, 3, 1, -3], [1, 0, 0, 1])];
  const bounds = compatibilityBounds(surfaces);
  const portrait = { ...size, width: 42, cssWidth: 42 };
  const fit = compatibilityFit(bounds, camera, portrait);
  const projection = compatibilityProjection({ ...camera, eye: fit.eye, aim: { orbitTarget: fit.target } },
    portrait.width, portrait.height);
  for (const x of [bounds.min[0], bounds.max[0]]) for (const y of [bounds.min[1], bounds.max[1]]) {
    for (const z of [bounds.min[2], bounds.max[2]]) {
      const pixel = projection.project([x, y, z]);
      assert.ok(pixel && pixel.x > 0 && pixel.x < portrait.width && pixel.y > 0 && pixel.y < portrait.height);
    }
  }
});

test("reusing opaque scratch preserves colour and depth across mixed frames", () => {
  const scratch = rasterScratch();
  const glass = triangle([-1,-1,1, 1,-1,1, 0,1,1], [1,0,0,.5]);
  glass.material.alpha = "blend";
  const mesh = triangle([-1,-1,0, 1,-1,0, 0,1,0], [0,1,0,1]);
  for (const surfaces of [[mesh], [glass,mesh], [mesh,glass], [glass], []]) {
    const a = buffer(), b = buffer(), d = new Float32Array(amount), e = new Float32Array(amount);
    drawCompatibilityFrame(a,d,camera,surfaces,lighting,undefined,undefined,scratch);
    drawCompatibilityFrame(b,e,camera,surfaces,lighting);
    assert.deepEqual(a.data,b.data);
    assert.deepEqual(d,e);
  }
  assert.equal(scratch.vertices.length,3);
});

test("Float64 winners distinguish sub-Float32 depth and elevation in either submission order", () => {
  const at = (z,id) => {
    const face = triangle([-1,-1,z, 1,-1,z, 0,1,z],id === "near" ? [0,1,0,1] : [1,0,0,1]);
    face.objectId=id;
    face.geometry.elevations=[4000+z,4000+z,4000+z];
    return face;
  };
  const near=at(1e-8,"near"), far=at(0,"far");
  assert.equal(Math.fround(1/5),Math.fround(1/(5-1e-8)));
  const pixel=50*120+60;
  for (const surfaces of [[near,far],[far,near]]) {
    const depth = new Float64Array(amount), image=buffer();
    const picks = {owners:new Uint32Array(amount),inverseDepth:new Float64Array(amount), elevation:new Float64Array(amount)};
    drawCompatibilityFrame(image,depth,camera,surfaces,lighting,undefined,picks);
    assert.equal(surfaces[picks.owners[pixel]-1].objectId,"near");
    assert.equal(image.data[pixel*4],0);
    assert.ok(Math.abs(depth[pixel]-1/(5-1e-8)) < Number.EPSILON);
    assert.equal(picks.inverseDepth[pixel],depth[pixel]);
    assert.ok(Math.abs(picks.elevation[pixel]-(4000+1e-8)) < 1e-11);
    drawCompatibilityFrame(image,depth,camera,[],lighting,undefined,picks);
    assert.deepEqual([depth[pixel],picks.owners[pixel],picks.elevation[pixel],picks.inverseDepth[pixel]],[0,0,0,0]);
  }
});

test("the backdrop fills exactly the pixels no opaque surface covers", () => {
  const data = Float32Array.from({ length: 8 * 4 * 4 }, (_, index) => 0.2 + (index % 5) / 4);
  const sky = { width: 8, height: 4, data };
  const environment = { ...lighting, backdrop: sky, backdropIntensity: 1 };
  // Odd sizes exercise the partial 2 x 2 backdrop blocks at the right and bottom edges.
  const odd = { width: 121, height: 99 };
  const frame = (surfaces, light) => {
    const image = { ...odd, data: new Uint8ClampedArray(odd.width * odd.height * 4) };
    const depth = new Float64Array(odd.width * odd.height);
    drawCompatibilityFrame(image, depth, camera, surfaces, light);
    return { image, depth };
  };
  const texture = { width: 2, height: 1, data: Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 0) };
  const masked = { geometry: { positions: Float64Array.of(-1, -1, 0, 1, -1, 0, 0, 1, 0), uv: Float32Array.of(0, 0, 1, 0, 0.5, 1) },
    material: { colour: [1, 0, 1, 1], unlit: true, doubleSided: true, alpha: "mask", texture } };
  const sky0 = frame([], environment).image.data;
  const { image, depth } = frame([masked], environment);
  const flat = frame([masked], { ...environment, backdropIntensity: 0 }).image.data;
  let covered = 0, open = 0;
  for (let pixel = 0; pixel < depth.length; pixel++) {
    const expected = depth[pixel] > 0 ? flat : sky0;
    depth[pixel] > 0 ? covered++ : open++;
    assert.deepEqual(Array.from(image.data.subarray(pixel * 4, pixel * 4 + 4)), Array.from(expected.subarray(pixel * 4, pixel * 4 + 4)), `pixel ${pixel}`);
  }
  // The mask keeps the left half of the texture: some pixels inside the triangle stay open sky.
  assert.ok(covered > 100 && open > covered);
});
