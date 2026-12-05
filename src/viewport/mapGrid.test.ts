/**
 * Tests for the viewport map grid (mapGrid.ts).
 *
 * Runs with zero dependencies:
 *   npm test   (node --experimental-strip-types)
 *
 * The golden frame is the Bryce sample DEM: NAD83 / UTM 12N, north-west
 * corner at 395 998.5 E / 4 165 574.5 N, 4000 × 3800 m.
 */
import {
  EDGE_MARGIN,
  formatDistance,
  formatGridValue,
  gridLines,
  mapFrame,
  mapGridLayout,
  mapGridRulers,
  nearMapEdges,
  niceInterval,
  terrainMapFrame,
} from "./mapGrid.ts";
import { MapGridLabels } from "./mapGridLabels.ts";

let failures = 0;

function equal(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failures += 1;
    console.error(`FAIL ${name}: got ${a}, want ${e}`);
  }
}

function truthy(name: string, value: boolean): void {
  if (!value) {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

// --- frame -------------------------------------------------------------
const bryce = mapFrame([395_998.5, -4_165_574.5], [4000, 3800]);
equal("bryce west", bryce.west, 395_998.5);
equal("bryce north", bryce.north, 4_165_574.5);
equal("bryce projected", bryce.projected, true);

const local = mapFrame([0, 0], [12_000, 9_000]);
equal("relative frame starts at the south-west corner", [local.west, local.north], [0, 9_000]);
equal("relative frame is not projected", local.projected, false);

const survey = { originXz: [984_000, -201_000] as [number, number], spanXz: [4000, 3800] as [number, number] };
const feet = terrainMapFrame({ ...survey, spanMetresPerUnit: 1200 / 3937 })!;
equal("US survey feet use relative metres", feet, mapFrame([0, 0], [4000 * (1200 / 3937), 3800 * (1200 / 3937)]));
equal("unknown scale has no map frame", terrainMapFrame({ ...survey, spanMetresPerUnit: null }), undefined);
equal("camera on the terrain origin uses south and east", nearMapEdges(0, 0), ["south", "east"]);
equal("northwest camera uses north and west", nearMapEdges(-1, -1), ["north", "west"]);

// --- interval ----------------------------------------------------------
equal("4 km tile → 1 km grid", niceInterval(4000), 1000);
equal("350 km region → 50 km grid", niceInterval(350_000), 50_000);
equal("12 km → 2 km", niceInterval(12_000), 2000);
equal("900 m → 200 m", niceInterval(900), 200);
equal("degenerate span", niceInterval(0), 1);

// --- lines ---------------------------------------------------------------
const lines = gridLines(bryce, 1000);
// 396 000 E sits 1.5 m inside the west edge: inside the margin, left out.
equal(
  "bryce eastings",
  lines.eastings.map((line) => line.value),
  [397_000, 398_000, 399_000],
);
equal(
  "bryce northings, north first",
  lines.northings.map((line) => line.value),
  [4_165_000, 4_164_000, 4_163_000, 4_162_000],
);
truthy(
  "every line clears the edge margin",
  [...lines.eastings, ...lines.northings].every(
    (line) => line.t >= EDGE_MARGIN && line.t <= 1 - EDGE_MARGIN,
  ),
);
const first = lines.eastings[0];
truthy("easting fraction measured from the west edge", Math.abs(first.t - (397_000 - 395_998.5) / 4000) < 1e-12);
const top = lines.northings[0];
truthy("northing fraction measured from the north edge", Math.abs(top.t - (4_165_574.5 - 4_165_000) / 3800) < 1e-12);
const rulers = mapGridRulers(mapGridLayout(bryce), [3, 5], [12, 11.4], (row, column) => row * 10 + column);
truthy("south edge samples its own row for the tick and ruler", Math.abs(rulers.south[0].tip[1] - (40 + 2 * first.t)) < 1e-12);
truthy("west edge interpolates along its column", Math.abs(rulers.west[0].anchor[1] - 40 * top.t) < 1e-12);
const surveyUnit = 1200 / 3937;
const surveyRuler = mapGridRulers(mapGridLayout(feet), [3, 5], [feet.spanX, feet.spanZ],
  (row, column) => row * 10 + column, surveyUnit).south[0];
const surveyEdgeHeight = 40 + 2 * 200 / feet.spanX;
truthy("survey-foot ticks and label anchors share Field's vertical normalization",
  [surveyRuler.base, surveyRuler.tip, surveyRuler.anchor].every(point => Math.abs(point[1] - surveyEdgeHeight * surveyUnit) < 1e-12));
equal("survey-foot tick and label keep their horizontal offsets from the edge",
  [surveyRuler.base, surveyRuler.tip, surveyRuler.anchor].map(([x, , z]) => [x, z]),
  [0, 0.022, 0.05].map(offset => [(200 / feet.spanX - 0.5) * feet.spanX, (0.5 + offset) * feet.spanZ]));

const relative = gridLines(local, niceInterval(12_000));
equal("relative eastings", relative.eastings.map((line) => line.value), [2000, 4000, 6000, 8000, 10_000]);
equal("relative northings", relative.northings.map((line) => line.value), [8000, 6000, 4000, 2000]);

// --- labels --------------------------------------------------------------
equal("projected easting", formatGridValue(397_000, 1000, "E", true), "397 000 mE");
equal("projected northing", formatGridValue(4_165_000, 1000, "N", true), "4 165 000 mN");
equal("relative km", formatGridValue(4000, 2000, "E", false), "4 km");
equal("relative half km", formatDistance(2500, 500), "2 500 m");
equal("relative fractional km", formatDistance(2500, 2500), "2.5 km");

// Reproduce a northing that briefly enters the conservative margin during
// an orbit, then returns near the right edge after its side has faced away.
class LabelElement {
  style = { display: "", transform: "" };
  children: LabelElement[] = [];
  appendChild(child: LabelElement) { this.children.push(child); }
  setAttribute() {}
  get offsetWidth() { return this.style.display === "none" ? 0 : 50; }
}
const root = new LabelElement();
Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => new LabelElement() } });
try {
  const label = mapGridRulers(mapGridLayout(feet), [3, 5], [feet.spanX, feet.spanZ], () => 0).east[0];
  const labels = new MapGridLabels(root as unknown as HTMLElement, { north: [], south: [], east: [label], west: [] });
  const element = root.children[0].children[0];
  const project = (x: number) => (): [number, number] => [x, 373];
  labels.update(["west"], 800, 640, project(764));
  labels.update(["east"], 800, 640, project(747));
  equal("the northing appears inside the initial margin", element.style.display, "");
  labels.update(["west"], 800, 640, project(747));
  labels.update(["east"], 800, 640, project(764));
  equal("a northing that left before a second visible update still uses the initial margin", element.style.display, "none");
  labels.update(["east"], 800, 640, project(747));
  labels.update(["east"], 800, 640, project(764));
  equal("a northing that stays visible can use its measured width", element.style.display, "");
} finally {
  Reflect.deleteProperty(globalThis, "document");
}

if (failures > 0) {
  throw new Error(`${failures} mapGrid assertion(s) failed`);
}
console.log("mapGrid: all assertions passed");
