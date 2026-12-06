import type { Handle, TransformRig } from "./transformRig";

const svg = "http://www.w3.org/2000/svg";
const colour: Record<Handle, string> = {
  X: "#f06a60", Y: "#95c64a", Z: "#6e9df9", XY: "#6e9df9", XZ: "#95c64a", YZ: "#f06a60",
  XYZ: "#f4f4f4", E: "#e3ce60", XYZE: "#b3b7be",
};

export function transformOverlay(doc: Document) {
  const overlay = doc.createElementNS(svg, "svg");
  overlay.classList.add("transform-handles");
  overlay.setAttribute("aria-hidden", "true");
  return overlay;
}

export function renderTransformGuides(overlay: SVGSVGElement, rig: TransformRig, active?: Handle, dragging = false) {
  const doc = overlay.ownerDocument;
  const shapes = doc.createDocumentFragment();
  if (dragging && active?.length === 1 && active !== "E") {
    const shaft = rig.glyphs.find(glyph => glyph.handle === active && glyph.points.length === 2);
    if (shaft) {
      const [[x, y], [endX, endY]] = shaft.points;
      const length = Math.hypot(endX - x, endY - y);
      const reach = 2 * Math.hypot(overlay.clientWidth, overlay.clientHeight) / length;
      const dx = (endX - x) * reach, dy = (endY - y) * reach;
      const line = doc.createElementNS(svg, "line");
      for (const [key, value] of Object.entries({ x1: x - dx, y1: y - dy, x2: x + dx, y2: y + dy })) {
        line.setAttribute(key, value.toFixed(2));
      }
      line.setAttribute("stroke", colour[active]);
      line.setAttribute("stroke-opacity", ".55");
      line.setAttribute("stroke-dasharray", "5 5");
      shapes.append(line);
    }
  }
  for (const glyph of rig.glyphs) {
    const { handle, points, ringRadius, closed, fill } = glyph;
    const ink = handle === active ? "#fff383" : colour[handle];
    const shape = doc.createElementNS(svg, ringRadius ? "circle" : closed ? "polygon" : "polyline");
    if (ringRadius) {
      shape.setAttribute("cx", points[0][0].toFixed(2));
      shape.setAttribute("cy", points[0][1].toFixed(2));
      shape.setAttribute("r", String(ringRadius));
    } else {
      shape.setAttribute("points", points.map(point => point.map(value => value.toFixed(2)).join(",")).join(" "));
    }
    shape.setAttribute("stroke", ink);
    shape.setAttribute("stroke-width", active === handle ? "2.5" : "1.8");
    shape.setAttribute("stroke-linejoin", "round");
    shape.setAttribute("fill", fill ? ink : "none");
    if (fill && handle.length === 2) shape.setAttribute("fill-opacity", ".24");
    shapes.append(shape);
  }
  overlay.replaceChildren(shapes);
}
