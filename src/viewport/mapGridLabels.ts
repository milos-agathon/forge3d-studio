import type { MapEdge, MapGridRulers } from "./mapGrid";

export class MapGridLabels {
  private readonly layer: HTMLDivElement;
  private readonly labels: { div: HTMLDivElement; edge: MapEdge; anchor: [number, number, number]; width: number }[] = [];

  constructor(parent: HTMLElement, rulers: MapGridRulers) {
    this.layer = document.createElement("div");
    this.layer.className = "map-grid-labels";
    this.layer.setAttribute("aria-hidden", "true");
    this.layer.style.display = "none";
    for (const edge of Object.keys(rulers) as MapEdge[]) for (const { axis, text, anchor } of rulers[edge]) {
      const div = document.createElement("div");
      div.className = `map-grid-label map-grid-label--${axis === "E" ? "easting" : "northing"}`;
      div.textContent = text;
      this.layer.appendChild(div);
      this.labels.push({ div, edge, anchor, width: 0 });
    }
    parent.appendChild(this.layer);
  }

  hide() { this.layer.style.display = "none"; }

  update(edges: readonly MapEdge[], width: number, height: number,
    project: (anchor: [number, number, number]) => [number, number] | undefined) {
    this.layer.style.display = "";
    for (const label of this.labels) {
      const { div, edge, anchor } = label;
      const point = edges.includes(edge) ? project(anchor) : undefined;
      if (point) {
        const [x, y] = point;
        // Field remembers a width only if the previous update showed this
        // label and it still faces the camera. A brief edge flip stays cold.
        if (!label.width && div.style.display !== "none") label.width = div.offsetWidth;
        const fits = (pixels: number) => x >= pixels / 2 + 4 && x <= width - pixels / 2 - 4;
        if (y >= 12 && y <= height - 12 && fits(label.width || 96)) {
          div.style.display = "";
          if (fits(label.width || div.offsetWidth)) {
            div.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
            continue;
          }
        }
      }
      div.style.display = "none";
    }
  }

  dispose() { this.layer.remove(); }
}
