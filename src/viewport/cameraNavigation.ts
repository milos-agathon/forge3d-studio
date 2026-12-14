import type { CameraMove } from "../state/agentCommands";
import * as THREE from "three";

type Quaternion = [number, number, number, number];

/** Camera heading (compass bearing, 0 = north, clockwise) and tilt below the
 *  horizon, in degrees. The viewport's terrain has north on -Z (row 0 of the
 *  DEM is the far edge) and east on +X. */
export function headingAndTilt(quaternion: Quaternion): { bearing: number; tilt: number } {
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(
    new THREE.Quaternion(quaternion[0], quaternion[1], quaternion[2], quaternion[3]),
  );
  const bearing = (THREE.MathUtils.radToDeg(Math.atan2(forward.x, -forward.z)) + 360) % 360;
  const tilt = THREE.MathUtils.radToDeg(Math.asin(Math.max(-1, Math.min(1, -forward.y))));
  return { bearing, tilt };
}

/** Return an eye offset without changing the saved camera or the pivot. */
export function cameraOffset(move: Exclude<CameraMove,{kind:"fit"}>, previous: THREE.Vector3, near: number, far: number) {
  const offset = previous.clone();
  const radius = Math.max(near*2,offset.length());
  if (move.kind === "zoom") {
    if (!Number.isFinite(move.factor) || move.factor <= 0) throw new RangeError("Invalid zoom factor");
    return offset.setLength(THREE.MathUtils.clamp(radius/move.factor,near*2,far*.95));
  }
  if (move.kind === "snap") {
    switch (move.direction) {
      case "iso": return offset.set(1,1,1).setLength(radius);
      case "top": case "y": return offset.set(0,radius,0);
      case "x": return offset.set(radius,0,0);
      case "z": return offset.set(0,0,radius);
      case "north": case "n": return offset.set(0,offset.y,Math.hypot(offset.x,offset.z));
    }
  }
  const degrees = move.kind === "orbit" ? move.bearing : 45 * ["n","ne","e","se","s","sw","w","nw"].indexOf(move.direction);
  const bearing = THREE.MathUtils.degToRad((degrees % 360 + 360) % 360);
  const tilt = move.kind === "orbit" ? THREE.MathUtils.degToRad(move.tilt) : Math.atan2(offset.y,Math.hypot(offset.x,offset.z));
  const distance = move.kind === "orbit" ? move.distance ?? radius : radius;
  if (!Number.isFinite(distance) || distance < near*2 || distance > far*.95) {
    throw new RangeError("Distance outside camera clipping range");
  }
  if (!Number.isFinite(bearing) || !Number.isFinite(tilt)) throw new RangeError("Invalid bearing or tilt");
  return offset.set(-Math.sin(bearing)*Math.cos(tilt),Math.sin(tilt),Math.cos(bearing)*Math.cos(tilt)).multiplyScalar(distance);
}
