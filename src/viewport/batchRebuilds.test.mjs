import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { frustumCrossings, frustumMembers, frustumOnlyRebuild } from "./batchRebuilds.ts";
import { orderedObjectDraws } from "./viewportObjects.ts";

// forge3d-web cameras project into WebGPU clip space (depth 0..1).
const camera = (target, near = 0.1) => {
  const lens = new THREE.PerspectiveCamera(50, 16 / 9, near, 1000);
  lens.coordinateSystem = THREE.WebGPUCoordinateSystem;
  lens.updateProjectionMatrix();
  lens.position.set(0, 0, 0);
  lens.lookAt(...target);
  lens.updateMatrixWorld();
  return new THREE.Matrix4().multiplyMatrices(lens.projectionMatrix, lens.matrixWorldInverse).toArray();
};
const box = (x, y, z) => new THREE.Box3(new THREE.Vector3(x - 1, y - 1, z - 1), new THREE.Vector3(x + 1, y + 1, z + 1));
const bounds = [["ahead", box(0, 0, -20)], ["behind", box(0, 0, 20)], ["right", box(40, 0, 0)]];

test("frustum membership follows the view direction", () => {
  assert.deepEqual([...frustumMembers(bounds, camera([0, 0, -1]))], ["ahead"]);
  assert.deepEqual([...frustumMembers(bounds, camera([1, 0, 0]))], ["right"]);
  assert.deepEqual([...frustumMembers([["empty", new THREE.Box3()]], camera([0, 0, -1]))], []);
});

test("crossings count entries and exits, and none on the first frame", () => {
  const ahead = frustumMembers(bounds, camera([0, 0, -1])), right = frustumMembers(bounds, camera([1, 0, 0]));
  assert.equal(frustumCrossings(undefined, ahead), 0);
  assert.equal(frustumCrossings(ahead, ahead), 0);
  assert.equal(frustumCrossings(ahead, right), 2);
});

test("only a rebuild without content, face, raster or sun changes during a crossing is frustum-only", () => {
  const none = { content: false, faces: false, raster: false, order: false, sun: false };
  assert.equal(frustumOnlyRebuild({ ...none, order: true }, 1), true);
  assert.equal(frustumOnlyRebuild(none, 2), true);
  assert.equal(frustumOnlyRebuild({ ...none, order: true }, 0), false);
  for (const cause of ["content", "faces", "raster", "sun"]) assert.equal(frustumOnlyRebuild({ ...none, order: true, [cause]: true }, 3), false);
});

test("authored draws stay resident and in order when objects leave the frustum", () => {
  const draw = (id, alphaMode = "opaque") => ({ object: { id }, bounds: bounds.find(([name]) => name === id)?.[1] ?? box(0, 0, -20),
    scatter: { material: { alphaMode } }, surface: { geometry: { index: { count: 3 } } } });
  const draws = [draw("ahead"), draw("behind"), draw("right")];
  const scene = { records: new Map(draws.map(d => [d.object.id, { draws: [d] }])) };
  const facing = orderedObjectDraws(scene, [0, 0, -1]), turned = orderedObjectDraws(scene, [1, 0, 0]);
  assert.deepEqual(facing.map(d => d.object.id), ["ahead", "behind", "right"]);
  // Turning the camera moves two objects across the frustum. The opaque draw list is identical.
  assert.equal(frustumCrossings(frustumMembers(bounds, camera([0, 0, -1])), frustumMembers(bounds, camera([1, 0, 0]))), 2);
  assert.equal(turned.length, facing.length);
  assert.ok(turned.every((d, i) => d === facing[i]));
});

test("the near plane is the WebGPU one, not three's WebGL default", () => {
  // Read as WebGL clip space, a WebGPU projection puts the near plane at about half its distance.
  const near = 1, between = new THREE.Box3(new THREE.Vector3(-.05, -.05, -.8), new THREE.Vector3(.05, .05, -.7));
  assert.deepEqual([...frustumMembers([["between", between]], camera([0, 0, -1], near))], []);
  const past = between.clone().translate(new THREE.Vector3(0, 0, -.5));
  assert.deepEqual([...frustumMembers([["past", past]], camera([0, 0, -1], near))], ["past"]);
});
