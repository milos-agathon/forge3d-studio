import type { Transform, ToolSpace, Vec3 } from "../bridge/types";
import { TransformRig, type TransformTool, type DisplayedPose, type Handle, type TransformGesture } from "./transformRig";
import { moveLocal, orientation, sameOrientation } from "./transformPrecision";
import type { Triple } from "./forge3dWebMapping";

import { renderTransformGuides, transformOverlay } from "./transformGuides";
import { KeyboardGrips, keyboardStep } from "./transformKeyboard";

interface Target {
  generation: number;
  sequence: number;
  id: string;
  transform: Transform;
  tool: TransformTool;
  space: ToolSpace;
}
interface Edit {
  target: Target;
  previous?: Pending;
  transform: Transform;
}
interface Pending extends Edit {
  acknowledgement: Promise<number | null>;
  sequence?: number | null;
}
interface Drag extends Edit {
  pointer: number;
  canvas: HTMLCanvasElement;
  rect: DOMRect;
  start: Transform;
  gesture: TransformGesture;
}

// Position the keyboard-accessible world X button on the visible shaft.
function projectedHandle(cube: DisplayedPose, rect: DOMRect) {
  const { camera, center } = cube;
  const origin = camera.worldToScreen(center, cube);
  if (!origin || origin.depth < 0 || origin.depth > 1 || !rect.height) return;
  const distance = Math.hypot(...camera.position.map((v, i) => v - center[i]));
  const length = 2 * distance * Math.tan(camera.fovYDegrees * Math.PI / 360) * 76 / rect.height;
  const end = camera.worldToScreen([center[0] + length, center[1], center[2]], cube);
  if (!end) return;
  const sx = rect.width / cube.width, sy = rect.height / cube.height;
  const x = origin.x * sx, y = origin.y * sy;
  const dx = (end.x - origin.x) * sx, dy = (end.y - origin.y) * sy;
  // Clip the shaft against the canvas inset by the grip radius. This also
  // handles a cube centre outside the viewport with a visible length of shaft.
  let first = 0, last = 1;
  for (const [p, delta, extent] of [[x, dx, rect.width], [y, dy, rect.height]]) {
    if (extent < 20) return;
    if (delta === 0) {
      if (p < 10 || p > extent - 10) return;
    } else {
      const a = (10 - p) / delta, b = (extent - 10 - p) / delta;
      first = Math.max(first, Math.min(a,b));
      last = Math.min(last, Math.max(a,b));
    }
  }
  const width = (last - first) * Math.hypot(dx, dy);
  if (width < 2) return; // End-on or fully clipped: no resolvable screen axis.
  return { x: x + first * dx, y: y + first * dy, angle: Math.atan2(dy, dx), width };
}

function same(a: Vec3, b: Vec3) {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function samePose(a: Transform, b: Transform) {
  return same(a.translation,b.translation) && same(a.scale,b.scale) &&
    (same(a.rotationDeg,b.rotationDeg) || sameOrientation(orientation(a.rotationDeg),orientation(b.rotationDeg)));
}

function acknowledgedPose(pending: Pending, live: Target) {
  return pending.sequence === live.sequence ||
    (pending.sequence === undefined && same(live.transform.translation,pending.transform.translation) &&
      same(live.transform.rotationDeg,pending.transform.rotationDeg) && same(live.transform.scale,pending.transform.scale));
}

export class ViewportTransform {
  private drag?: Drag;
  private settling?: Pending;
  private display?: TransformRig;
  private hoverHandle?: Handle;
  private overlay: SVGSVGElement;
  private keyboard: KeyboardGrips;

  constructor(private grip: HTMLButtonElement, private surface: () => HTMLCanvasElement | undefined,
    private target: () => Target | undefined,
    private displayed: (id: string, allowPreviousFrame: boolean) => DisplayedPose | undefined,
    private invalidate: () => void,
    private commit: (id: string, transform: Transform, sequence: number | Promise<number | null>) => Promise<number | null>) {
    this.overlay = transformOverlay(grip.ownerDocument);
    this.grip.parentElement!.before(this.overlay);
    this.keyboard = new KeyboardGrips(this.grip.parentElement!, (axis, vertical, amount) => {
      const target = this.target();
      const cube = target && this.displayedFor(target);
      if (!target || !cube?.axis || !this.display || this.active || this.keyboard.element.hidden) return;
      const edit = this.startingEdit(target);
      const transform = keyboardStep(cube,this.display,target.tool,target.space,axis,vertical,amount,edit.transform);
      if (!samePose(transform,edit.transform)) this.apply({ ...edit, transform });
    });
  }

  get diagnosticRig() { return this.display; }
  get active() { return !!this.drag; }
  get preview() {
    const edit = this.drag ?? this.settling;
    if (!edit || !this.current(edit)) return;
    const triple = (v: Vec3): Triple => [v.x,v.y,v.z];
    const { translation, rotationDeg, scale } = edit.transform;
    return { id: edit.target.id, translation: triple(translation), rotationDeg: triple(rotationDeg), scale: triple(scale) };
  }

  private current(edit: Edit, live = this.target()) {
    const { target } = edit;
    if (live?.id !== target.id || live.generation !== target.generation) return false;
    // A following gesture can span its predecessors' acknowledgements. Only
    // those poses belong to its starting state. Native CAS still checks the
    // predecessor's actual receipt before a dependent command can apply.
    for (let prior = edit.previous; prior; prior = prior.previous) {
      if (prior.sequence === null) return false;
      if (acknowledgedPose(prior, live)) return true;
    }
    return live.sequence === target.sequence;
  }

  private startingEdit(target: Target): Edit {
    const pending = this.settling;
    const previous = pending && this.current(pending, target) ? pending : undefined;
    return { target, previous, transform: previous?.transform ?? target.transform };
  }

  private displayedFor(target: Target) {
    const pending = this.settling;
    // React may publish our command before the next draw. The grip still
    // belongs to the submitted camera and surface during that interval.
    const ownEdit = pending && pending.target.id === target.id && pending.target.generation === target.generation &&
      (acknowledgedPose(pending, target) || this.current(pending, target));
    return this.displayed(target.id, !!ownEdit);
  }

  refresh(beforeDraw = false) {
    const canvas = this.surface();
    const target = this.target();
    const pending = this.settling;
    if (pending && (!target || target.id !== pending.target.id || target.generation !== pending.target.generation ||
        (!beforeDraw && pending.sequence != null && target.sequence >= pending.sequence))) this.settling = undefined;
    const cube = target && this.displayedFor(target);
    const pivot = cube?.camera.worldToScreen(cube.center, cube);
    const visible = cube?.axis && pivot && pivot.depth >= 0 && pivot.depth <= 1;
    if (this.drag && (this.drag.canvas !== canvas || !this.current(this.drag, target) || target?.tool !== this.drag.target.tool ||
        target.space !== this.drag.target.space)) this.cancel();
    if (beforeDraw && target && !cube && canvas) return;
    if (this.drag && !visible) this.cancel();
    const rect = canvas?.getBoundingClientRect();
    this.display = visible && target && cube && rect
      ? new TransformRig(cube, rect.width, rect.height, target.tool, target.space)
      : undefined;
    const host = this.grip.parentElement!.parentElement!;
    const layout = host.getBoundingClientRect();
    const offsetX = rect ? rect.left - layout.left - host.clientLeft : 0;
    const offsetY = rect ? rect.top - layout.top - host.clientTop : 0;
    const line = rect && target?.tool === "move" && target.space === "world" && cube && this.display?.handles.includes("X") &&
      projectedHandle(cube, rect);
    const handle = this.grip.parentElement!;
    handle.hidden = !line && !this.drag;
    handle.style.visibility = !line ? "hidden" : "";
    if (line) {
      handle.style.transform = "translate(" + (line.x + offsetX) + "px, " + (line.y + offsetY) + "px) rotate(" + line.angle + "rad)";
      handle.style.width = line.width + "px";
    }
    const overlay = this.overlay;
    overlay.style.display = this.display ? "" : "none";
    if (!this.display || !target || !rect) {
      overlay.removeAttribute("data-hover");
      this.hoverHandle = undefined;
      this.keyboard.element.hidden = true;
      return;
    }
    overlay.style.left = offsetX + "px";
    overlay.style.top = offsetY + "px";
    overlay.setAttribute("width", String(rect.width));
    overlay.setAttribute("height", String(rect.height));
    this.paint();
    this.keyboard.show(target.tool, target.space, this.display.handles.filter(axis => !(line && axis === "X")));
  }

  private paint() {
    if (this.display) {
      renderTransformGuides(this.overlay, this.display, this.drag?.gesture.handle ?? this.hoverHandle, !!this.drag);
    }
  }

  hover(event?: PointerEvent) {
    if (!this.display || this.active) return;
    const rect = this.surface()?.getBoundingClientRect();
    const handle = event && rect && this.display.hit(event.clientX - rect.left, event.clientY - rect.top);
    if (handle === this.hoverHandle) return;
    this.hoverHandle = handle;
    this.overlay.toggleAttribute("data-hover", !!handle);
    this.paint();
  }

  begin(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || this.drag) return false;
    const canvas = this.surface();
    const target = this.target();
    const cube = target && this.displayedFor(target);
    if (!canvas || !target || !cube?.axis) return false;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const edit = this.startingEdit(target);
    const rig = new TransformRig(cube, rect.width, rect.height, target.tool, target.space);
    if (!rig.pivot) return false;
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const axis = event.target === this.grip && target.tool === "move" && target.space === "world" ? "X" : rig.hit(x, y);
    const gesture = axis && rig.begin(axis, x, y, edit.transform);
    if (!gesture) return false;
    this.grip.setPointerCapture(event.pointerId);
    this.drag = { ...edit, start: edit.transform, canvas, rect, gesture, pointer: event.pointerId };
    this.overlay.dataset.axis = gesture.handle;
    this.invalidate();
    return true;
  }

  move(event: PointerEvent) {
    const drag = this.drag;
    if (!drag || drag.pointer !== event.pointerId) return;
    if (!this.grip.hasPointerCapture(drag.pointer)) { this.cancel(); return; }
    const next = drag.gesture.sample(event.clientX - drag.rect.left, event.clientY - drag.rect.top);
    if (next && !samePose(next, drag.transform)) {
      drag.transform = next;
      this.invalidate();
    }
  }

  finish(event: PointerEvent) {
    const drag = this.drag;
    if (!drag || drag.pointer !== event.pointerId) return;
    // Commit the last held pose. A release must still intersect the gesture plane.
    const valid = this.grip.hasPointerCapture(drag.pointer) &&
      drag.gesture.sample(event.clientX - drag.rect.left, event.clientY - drag.rect.top);
    this.cancel();
    const live = this.target();
    if (valid && live?.tool === drag.target.tool && live.space === drag.target.space &&
        this.surface() === drag.canvas && !samePose(drag.transform, drag.start)) this.apply(drag);
  }

  nudge(distance: number) {
    const target = this.target();
    const cube = target && this.displayedFor(target);
    if (target?.tool !== "move" || target.space !== "world" || !cube?.axis || this.active || this.grip.parentElement!.hidden) return;
    const edit = this.startingEdit(target);
    const translation = moveLocal(edit.transform.translation, cube.axis, distance);
    if (!same(edit.transform.translation, translation)) this.apply({ ...edit, transform: { ...edit.transform, translation } });
  }

  private apply(edit: Edit) {
    const { target, transform, previous } = edit;
    if (!this.current(edit)) return;
    const acknowledgement = this.commit(target.id, transform, previous?.acknowledgement ?? target.sequence);
    const pending: Pending = { target, transform, previous, acknowledgement };
    this.settling = pending;
    this.invalidate();
    void acknowledgement.then(sequence => {
      pending.sequence = sequence;
      if (sequence === null) {
        if (this.settling === pending) this.settling = undefined;
        if (this.drag && !this.current(this.drag)) this.cancel();
      }
      this.invalidate();
    });
  }

  dispose() {
    this.cancel();
    this.overlay.remove();
    this.keyboard.element.remove();
  }

  interrupt() {
    const settling = this.settling;
    this.settling = undefined;
    this.cancel();
    if (settling) this.invalidate();
  }

  cancel(event?: PointerEvent) {
    const drag = this.drag;
    if (!drag || (event && event.pointerId !== drag.pointer)) return;
    this.drag = undefined;
    this.hoverHandle = undefined;
    delete this.overlay.dataset.axis;
    if (this.grip.hasPointerCapture(drag.pointer)) this.grip.releasePointerCapture(drag.pointer);
    this.invalidate();
  }
}
