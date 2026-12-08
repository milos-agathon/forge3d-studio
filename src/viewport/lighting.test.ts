/**
 * The preview half of the lighting-rig contract.
 *
 * `tests/fixtures/lighting-rig.json` is read by this test and by
 * `src-tauri/src/render.rs`. The Rust side asserts the payload the engine
 * receives; this side asserts the lighting values carried by the viewport frame.
 * Same file, same scene — so a fudge factor, an sRGB conversion or a dropped
 * exposure in either renderer fails here instead of showing up as "the render
 * looks different from the preview".
 *
 * Runs with zero dependencies:
 *   npm test   (node --experimental-strip-types src/viewport/lighting.test.ts)
 */
import { DataUtils, Vector3 } from "three";
import { diffuseEnvironment } from "./polygonEnvironment.ts";
import { ViewportModel } from "./viewportState.ts";
import fixtureJson from "../../tests/fixtures/lighting-rig.json" with { type: "json" };
import type { Project, RenderSettings } from "../bridge/types";

interface Fixture {
  project: {
    sunRotationDeg: { x: number; y: number; z: number };
    sunColor: [number, number, number];
    sunIntensity: number;
    render: Pick<
      RenderSettings,
      "exposure" | "shadows" | "shadowTechnique" | "shadowResolution" | "environment"
    >;
  };
  expected: {
    sun: {
      azimuthDeg: number;
      elevationDeg: number;
      intensity: number;
      color: [number, number, number];
    };
    exposure: number;
    environment: string | null;
    shadows: { enabled: boolean; technique: string; resolution: number };
  };
}

const fixture = fixtureJson as unknown as Fixture;

let failures = 0;

function near(name: string, actual: number, expected: number, tolerance = 1e-4): void {
  if (!(Math.abs(actual - expected) <= tolerance)) {
    failures += 1;
    console.error(`FAIL ${name}: got ${actual}, want ${expected} ±${tolerance}`);
  }
}

/** The fixture scene: only the fields the rig reads, cast to the model. */
function projectFromFixture(): Project {
  return {
    assets: [],
    viewport: { mode: "solid", gridVisible: false },
    scene: {
      objects: [
        {
          id:"sun", visible:true, parent:null,
          transform:{translation:{x:0,y:0,z:0},rotationDeg:{...fixture.project.sunRotationDeg},scale:{x:1,y:1,z:1}},
          kind: {
            type: "light",
            kind: "directional",
            color: [...fixture.project.sunColor],
            intensity: fixture.project.sunIntensity,
          },
        },
      ],
    },
    render: fixture.project.render,
  } as unknown as Project;
}

const rig = new ViewportModel(projectFromFixture()).current.settings;

if (!rig.sun) throw new Error("FAIL sun: the fixture scene has a directional light");
const [dirX, dirY, dirZ] = rig.sun.direction;
// The same projection `studio_core::workspace::sun_angles` applies: the engine
// receives east->south azimuth and elevation from the toward-sun vector.
const toward = [-dirX, -dirY, -dirZ];
const elevation = (Math.asin(Math.max(-1, Math.min(1, toward[1]))) * 180) / Math.PI;
let azimuth = (Math.atan2(toward[2], toward[0]) * 180) / Math.PI;
if (azimuth < 0) azimuth += 360;
near("sun.azimuthDeg", azimuth, fixture.expected.sun.azimuthDeg);
near("sun.elevationDeg", elevation, fixture.expected.sun.elevationDeg);
near("sun.intensity", rig.sun.intensity, fixture.expected.sun.intensity);
near("sun.color.r", rig.sun.color[0], fixture.expected.sun.color[0]);
near("sun.color.g", rig.sun.color[1], fixture.expected.sun.color[1]);
near("sun.color.b", rig.sun.color[2], fixture.expected.sun.color[2]);
near("exposure", rig.exposure, fixture.expected.exposure);
if ((rig.environmentAssetId ?? null) !== fixture.expected.environment) {
  failures += 1;
  console.error(`FAIL environment: got ${rig.environmentAssetId}, want ${fixture.expected.environment}`);
}
if (rig.sunShadows !== fixture.expected.shadows.enabled) {
  failures += 1;
  console.error(`FAIL shadows.enabled: got ${rig.sunShadows}`);
}
if (rig.shadowTechnique !== fixture.expected.shadows.technique) {
  failures += 1;
  console.error(
    `FAIL shadows.technique: got ${rig.shadowTechnique}, want ${fixture.expected.shadows.technique}`,
  );
}
near("shadows.resolution", rig.shadowResolution, fixture.expected.shadows.resolution, 0);

// The direction is the light's travel vector: unit length, pointing down.
const [dx, dy, dz] = rig.sun.direction;
near("direction.length", Math.hypot(dx, dy, dz), 1, 1e-6);
if (!(dy < 0)) {
  failures += 1;
  console.error(`FAIL direction: the sun must travel downward, got y=${dy}`);
}

// The analytic sky is render-only: it paints the backdrop, while the
// environment map lights the scene. If someone wires sky values into the
// preview without updating the contract, this notices.
if (Object.keys(rig).includes("sky")) {
  failures += 1;
  console.error("FAIL rig: the preview rig must not carry sky settings (background-only)");
}

const parented = projectFromFixture();
const red = parented.scene.objects[0];
const parent = structuredClone(red), blue = structuredClone(red);
parent.id = "mount"; parent.kind = {type:"camera",fovDeg:45,near:.05,far:1000};
parent.transform.rotationDeg = {x:0,y:90,z:0};
red.parent = parent.id; red.transform.rotationDeg = {x:0,y:0,z:0};
blue.id = "second sun";
if (blue.kind.type === "light") blue.kind.color = [0,0,1];
parented.scene.objects = [red,blue,parent];
near("parented ray X",new ViewportModel(parented).current.settings.sun!.direction[0],-1);
parent.visible = false;
near("first effectively visible sun",new ViewportModel(parented).current.settings.sun!.color[2],1);

if (failures > 0) {
  throw new Error(`${failures} lighting-rig assertion(s) failed`);
}


// The upper and lower hemispheres have different RGB. Irradiance follows the
// normal and the HDR loader's north-first row order, including the sRGB-free scale.
const width = 32, height = 16;
const data = new Uint16Array(width * height * 4);
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const rgb = y < height / 2 ? [2, .5, .25] : [.25, .5, 2];
    data.set([...rgb, 1].map(DataUtils.toHalfFloat), 4 * (y * width + x));
  }
}
const sample = diffuseEnvironment(data, width, height);
for (const [direction, expected] of [[1, [2, .5, .25]], [-1, [.25, .5, 2]]] as const) {
  const actual = sample(new Vector3(0, direction, 0));
  if (actual.some((v, i) => Math.abs(v - expected[i]) > .02)) throw Error("HDRI irradiance " + actual);
}
console.log("lightingRig: all assertions passed");
