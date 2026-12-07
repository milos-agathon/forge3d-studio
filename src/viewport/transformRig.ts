import { Matrix4, Quaternion, Vector2, Vector3 } from "three";
import type { Camera } from "@forge3d/web";
import type { Tool, ToolSpace, Transform } from "../bridge/types";
import type { Triple, worldXAxis } from "./forge3dWebMapping";
import type { ViewportObject } from "./viewportState";
import { moveLocal, nativeVector, orientation, rotationDegrees } from "./transformPrecision";

export interface DisplayedPose {
  object: Pick<ViewportObject, "rotationDeg" | "scale">;
  parent: Matrix4;
  axis: ReturnType<typeof worldXAxis>;
  center: Triple;
  camera: Pick<Camera, "position" | "forward" | "up" | "far" | "fovYDegrees" | "worldToScreen" | "screenRay">;
  width: number;
  height: number;
  scale: number;
}
export type TransformTool = Exclude<Tool, "select">;
type Axis = "X" | "Y" | "Z";
export type Handle = Axis | "XY" | "XZ" | "YZ" | "XYZ" | "E" | "XYZE";
type Point = [number, number];

export interface TransformGlyph {
  handle: Handle;
  points: Point[];
  fill?: boolean;
  closed?: boolean;
  ringRadius?: number;
}

const axes = ["X", "Y", "Z"] as const;
const planes = ["XY", "XZ", "YZ"] as const;
const handleLength = 76;
const hitRadius = 7;

function segmentDistance(x: number, y: number, a: Point, b: Point) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / lengthSquared)) : 0;
  return Math.hypot(x - a[0] - dx * t, y - a[1] - dy * t);
}

function contains(x: number, y: number, points: Point[]) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [ax, ay] = points[i], [bx, by] = points[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

function planeComponents(point: Vector3, first: Vector3, second?: Vector3): number[] {
  const u = point.dot(first);
  if (!second) return [u];
  const v = point.dot(second), basis = first.dot(second);
  const divisor = 1 - basis * basis;
  return [(u - v * basis) / divisor, (v - u * basis) / divisor];
}

export interface TransformGesture {
  handle: Handle;
  sample(x: number, y: number): Transform | undefined;
}

/** Use the submitted camera, pivot and parent transform for both paint and input. */
export class TransformRig {
  readonly glyphs: TransformGlyph[] = [];
  readonly eye: Vector3;
  readonly cameraRotation: Quaternion;
  readonly pivot?: Point;
  private readonly center: Vector3;
  private readonly forward: Vector3;
  private readonly right: Vector3;
  private readonly up: Vector3;
  private readonly length: number;
  private readonly directions: Record<Axis, Vector3>;

  constructor(private readonly pose: DisplayedPose, private readonly width: number, private readonly height: number,
    private readonly tool: TransformTool, private readonly space: ToolSpace) {
    this.center = new Vector3().fromArray(pose.center);
    this.eye = new Vector3().fromArray(pose.camera.position).sub(this.center).multiplyScalar(pose.scale);
    this.forward = new Vector3().fromArray(pose.camera.forward);
    this.right = this.forward.clone().cross(new Vector3().fromArray(pose.camera.up)).normalize();
    this.up = this.right.clone().cross(this.forward).normalize();
    this.cameraRotation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(this.right, this.up, this.forward.clone().negate()));
    this.length = 2 * this.eye.length() * Math.tan(pose.camera.fovYDegrees * Math.PI / 360) * handleLength / height;
    const worldRotation = new Quaternion();
    if (space === "local" || tool === "scale") {
      // A zero object scale still has an authored orientation and valid grips.
      const { rotationDeg: [x, y, z], scale } = pose.object;
      const signedScale = new Vector3().fromArray(scale.map(value => Math.sign(value) || 1));
      const world = new Matrix4().compose(new Vector3(), orientation({ x, y, z }), signedScale).premultiply(pose.parent);
      world.decompose(new Vector3(), worldRotation, new Vector3());
      worldRotation.normalize();
    }
    this.directions = {
      X: new Vector3(1, 0, 0).applyQuaternion(worldRotation),
      Y: new Vector3(0, 1, 0).applyQuaternion(worldRotation),
      Z: new Vector3(0, 0, 1).applyQuaternion(worldRotation),
    };
    this.pivot = this.project(new Vector3());
    if (!this.pivot || !width || !height || !Number.isFinite(this.length)) return;
    if (tool === "rotate") this.rotationGlyphs();
    else this.linearGlyphs();
  }

  private project(relative: Vector3): Point | undefined {
    const moved = relative.clone().multiplyScalar(1 / this.pose.scale).add(this.center);
    const p = this.pose.camera.worldToScreen(moved.toArray(), this.pose);
    if (p && p.depth >= 0 && p.depth <= 1) return [p.x * this.width / this.pose.width, p.y * this.height / this.pose.height];
  }

  private linearGlyphs() {
    const pivot = this.pivot!;
    for (const handle of planes) {
      const [a, b] = Array.from(handle, axis => this.directions[axis as Axis]);
      const normal = a.clone().cross(b).normalize();
      if (Math.abs(normal.dot(this.eye.clone().normalize())) < .16) continue;
      const points = [[.24, .24], [.43, .24], [.43, .43], [.24, .43]].map(([u, v]) =>
        this.project(a.clone().multiplyScalar(u * this.length).addScaledVector(b, v * this.length)));
      if (points.every(point => point !== undefined)) this.glyphs.push({ handle, points, fill: true, closed: true });
    }
    for (const handle of axes) {
      const tip = this.project(this.directions[handle].clone().multiplyScalar(this.length));
      if (!tip) continue;
      const along = new Vector2(tip[0] - pivot[0], tip[1] - pivot[1]);
      if (along.length() < 12) continue;
      this.glyphs.push({ handle, points: [pivot, tip] });
      if (this.tool === "scale") {
        const [x, y] = tip;
        this.glyphs.push({ handle, points: [[x-4,y-4],[x+4,y-4],[x+4,y+4],[x-4,y+4]], fill: true, closed: true });
      } else {
        along.normalize();
        const x = tip[0] - 11 * along.x, y = tip[1] - 11 * along.y;
        this.glyphs.push({ handle, points: [tip, [x+4*along.y,y-4*along.x], [x-4*along.y,y+4*along.x]], fill: true, closed: true });
      }
    }
    const [x, y] = pivot;
    this.glyphs.push({ handle: "XYZ", points: [[x-6,y],[x,y-6],[x+6,y],[x,y+6]], fill: true, closed: true });
  }

  private rotationGlyphs() {
    const pivot = this.pivot!;
    for (const handle of axes) {
      const normal = this.directions[handle];
      const a = normal.clone().cross(Math.abs(normal.y) > .9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).normalize();
      const b = normal.clone().cross(a).normalize();
      const segments = 48;
      const points = Array.from({ length: segments }, (_, index) => {
        const angle = 2 * Math.PI * index / segments;
        return this.project(a.clone().multiplyScalar(Math.cos(angle) * this.length).addScaledVector(b, Math.sin(angle) * this.length));
      });
      if (points.every(point => point !== undefined)) this.glyphs.push({ handle, points, closed: true });
    }
    this.glyphs.push({ handle: "E", points: [pivot], ringRadius: handleLength + 12 });
    this.glyphs.push({ handle: "XYZE", points: [pivot], ringRadius: handleLength * .56 });
  }

  get handles() { return [...new Set(this.glyphs.map(({ handle }) => handle))]; }

  hit(x: number, y: number) {
    let nearest: Handle | undefined;
    let distance = hitRadius;
    for (const glyph of this.glyphs) {
      const { points, handle } = glyph;
      if (glyph.fill && contains(x, y, points)) { nearest = handle; distance = 0; continue; }
      let candidate = Infinity;
      if (glyph.ringRadius) {
        const radius = Math.hypot(x - points[0][0], y - points[0][1]);
        if (handle === "XYZE" && radius <= glyph.ringRadius && !nearest) { nearest = handle; continue; }
        candidate = Math.abs(radius - glyph.ringRadius);
      } else {
        const n = points.length - (glyph.closed ? 0 : 1);
        for (let i = 0; i < n; i++) candidate = Math.min(candidate, segmentDistance(x, y, points[i], points[(i + 1) % points.length]));
      }
      if (candidate < distance) { nearest = handle; distance = candidate; }
    }
    return nearest;
  }

  private onPlane(x: number, y: number, normal?: Vector3) {
    if (!normal) return;
    const ray = this.pose.camera.screenRay(x * this.pose.width / this.width, y * this.pose.height / this.height, this.pose);
    const origin = new Vector3().fromArray(ray.origin).sub(this.center).multiplyScalar(this.pose.scale);
    const direction = new Vector3().fromArray(ray.direction);
    const cosine = normal.dot(direction);
    if (Math.abs(cosine) < 1e-8) return;
    const distance = -origin.dot(normal) / cosine;
    if (distance < 0 || !Number.isFinite(distance)) return;
    const point = origin.addScaledVector(direction, distance);
    const depth = point.clone().sub(this.eye).dot(this.forward);
    if (depth <= this.pose.camera.far * this.pose.scale) return point;
  }

  private trackball(x: number, y: number) {
    const [cx, cy] = this.pivot!;
    const point = new Vector2((x - cx) / handleLength, (cy - y) / handleLength);
    const radius = Math.min(1, point.length());
    if (point.lengthSq() > 1) point.normalize();
    return this.right.clone().multiplyScalar(point.x).addScaledVector(this.up, point.y)
      .addScaledVector(this.forward, -Math.sqrt(1 - radius * radius)).normalize();
  }

  begin(handle: Handle, downX: number, downY: number, start: Transform): TransformGesture | undefined {
    const free = handle === "XYZ" || handle === "XYZE" || handle === "E";
    const [a, b] = free ? [this.right, this.up] : Array.from(handle, axis => this.directions[axis as Axis]);
    const normal = free ? this.forward.clone().negate() : this.tool === "rotate" ? a
      : b ? a.clone().cross(b).normalize() : this.eye.clone().addScaledVector(a, -this.eye.dot(a)).normalize();
    const trackball = this.tool === "rotate" && handle === "XYZE";
    const pointAt = (x: number, y: number) => trackball ? this.trackball(x, y) : this.onPlane(x, y, normal);
    const initial = pointAt(downX, downY);
    if (!initial) return;
    const startRotation = orientation(start.rotationDeg);
    const parentRotation = new Quaternion();
    this.pose.parent.decompose(new Vector3(), parentRotation, new Vector3());
    parentRotation.normalize();
    const parentInverse = parentRotation.clone().invert();
    return { handle, sample: (x, y) => {
      const point = pointAt(x, y);
      if (!point) return;
      if (x === downX && y === downY) return start;
      if (this.tool === "move") {
        const delta = point.sub(initial);
        if (!b) {
          const travel = delta.dot(a);
          delta.copy(a).multiplyScalar(travel);
        }
        const length = delta.length();
        return { ...start, translation: moveLocal(start.translation, this.pose.axis, length, delta.normalize(), b ? normal : undefined) };
      }
      if (this.tool === "scale") {
        const scale = new Vector3().copy(start.scale);
        if (handle === "XYZ") scale.multiplyScalar(1 + (x - downX + downY - y) / handleLength);
        else {
          const before = planeComponents(initial, a, b), after = planeComponents(point, a, b);
          for (const [i, axis] of Array.from(handle as string).entries()) {
            const component = axes.indexOf(axis as Axis);
            const factor = Math.abs(before[i]) > 1e-9 ? after[i] / before[i] : 1 + (after[i] - before[i]) / this.length;
            scale.setComponent(component, scale.getComponent(component) * factor);
          }
        }
        return { ...start, scale: nativeVector(scale, start.scale) };
      }
      const delta = new Quaternion();
      if (trackball) delta.setFromUnitVectors(initial, point);
      else if (initial.lengthSq() > 1e-18 && point.lengthSq() > 1e-18) {
        const radians = Math.atan2(normal.dot(initial.clone().cross(point)), initial.dot(point));
        if (!free && this.space === "local") {
          const axis = new Vector3().setComponent(axes.indexOf(handle as Axis), 1);
          const rotation = startRotation.clone().multiply(delta.setFromAxisAngle(axis, radians));
          return { ...start, rotationDeg: rotationDegrees(rotation, start.rotationDeg) };
        }
        delta.setFromAxisAngle(normal, radians);
      }
      const rotation = parentInverse.clone().multiply(delta).multiply(parentRotation).multiply(startRotation);
      return { ...start, rotationDeg: rotationDegrees(rotation, start.rotationDeg) };
    } };
  }
}
