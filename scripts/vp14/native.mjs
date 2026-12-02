// Run with node scripts/vp14/native.mjs. FORGE3D_STUDIO_PYTHON selects the engine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import "../prepare-viewport-runtime.mjs";
import { desktop, until } from "../viewport-desktop.mjs";
import { instrument } from "../vp07-page.mjs";
import { makeFixtures } from "./fixture.mjs";

function observeNative() {
  const original = window.fetch;
  window.nativeReplies = {};
  window.fetch = async function (resource) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    const response = await original.apply(this, arguments);
    if (url.hostname === "ipc.localhost" && ["/open_project", "/render_frame", "/render_still"].includes(url.pathname)) {
      const data = await response.clone().json();
      nativeReplies[url.pathname] = {
        ok: response.headers.get("Tauri-Response") === "ok",
        error: typeof data === "string" ? data : null,
        width: data?.width, height: data?.height, renderPath: data?.renderPath,
      };
    }
    return response;
  };
}

function changedPixels(on, off, expected) {
  assert.deepEqual([on.width, on.height], [off.width, off.height]);
  let count = 0;
  for (let i = 0; i < on.data.length; i += 4) {
    if ([0, 1, 2].some(c => Math.abs(on.data[i+c] - off.data[i+c]) >= 8)) {
      count++;
      if (expected) {
        assert.deepEqual(expected.data.slice(i, i + 3), on.data.slice(i, i + 3),
          `Uncategorised stroke changed colour or disappeared with the legend at pixel ${i / 4}`);
      }
    }
  }
  return count;
}

async function nativeCases(fixtures, out) {
  const ridge = JSON.parse(await readFile(fixtures.ridge));
  const geo = JSON.parse(await readFile(fixtures.geographic));
  const vector = structuredClone(ridge);
  vector.scene.objects = vector.scene.objects.filter(o => o.kind.type !== "mesh");
  vector.cartography = [fixtures.survey];
  const graticule = structuredClone(geo);
  graticule.cartography = [{ id: randomUUID(), type: "graticule", name: "Grid", labels: true,
    intervalDeg: 1, widthPx: 2, colour: [.2, .2, .2, 1] }];

  async function withFeatures(project, name, layer, collection) {
    const path = join(out, name + ".geojson");
    await writeFile(path, JSON.stringify(collection));
    const result = structuredClone(project);
    const asset = { id: randomUUID(), name: name + ".geojson", kind: "vector", path, byteSize: (await stat(path)).size };
    result.assets.push(asset);
    result.cartography = [{ ...layer, id: randomUUID(), type: "vector", name, asset: asset.id }];
    return result;
  }
  const surveyAsset = vector.assets.find(a => a.id === fixtures.survey.asset);
  const collection = JSON.parse(await readFile(surveyAsset.path));
  collection.features = collection.features.filter(f => !f.properties.class);
  const fallback = await withFeatures(vector, "fallback",
    { colour: fixtures.survey.colour, widthPx: fixtures.survey.widthPx }, collection);

  // The geographic DEM spans 7.1 to 10.9 east and 45.1 to 47.9 north.
  const line = v => ({ type: "Feature", properties: {}, geometry: { type: "LineString",
    coordinates: [.35, .80].map(u => [7.1 + 3.8 * u, 47.9 - 2.8 * v]) } });
  const cases = { vector, fallback, graticule, ridge };
  for (const [name, features] of [["near", [line(.35)]], ["far", [line(.05)]], ["empty", []]]) {
    cases[name] = await withFeatures(geo, name, { colour: [1, .15, .5, 1], widthPx: 3 },
      { type: "FeatureCollection", crs: { type: "name", properties: { name: "EPSG:4326" } }, features });
    Object.assign(cases[name].render, { width: 360, height: 260, sky: false, shadows: false });
  }
  return cases;
}

// Match the native camera used to reproduce the valid far-ground depth sample.
function geographicPose(span) {
  const d = window.forge3dViewportDiagnostics();
  const preview = [...d.frame.terrains.values()][0].preview;
  const metresPerUnit = Math.max(...preview.spanXz) * (preview.spanMetresPerUnit ?? 1) / 12;
  const aim = [span[0] / (2 * metresPerUnit), 0, -span[1] / (2 * metresPerUnit)];
  const radius = 1.5 * Math.max(...span) / metresPerUnit;
  const theta = 52 * Math.PI / 180;
  d.setOrbitPose([aim[0], radius * Math.cos(theta), aim[2] + radius * Math.sin(theta)], aim);
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = await mkdtemp(join(tmpdir(), "studio-vp14-native-"));
console.log("Native cartography evidence", out);
process.env.FORGE3D_STUDIO_PYTHON ??= execFileSync("python", ["-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim();
const engine = JSON.parse(execFileSync(process.env.FORGE3D_STUDIO_PYTHON, ["-c",
  "import forge3d,json,sys; print(json.dumps(dict(version=forge3d.__version__,module=forge3d.__file__,python=sys.executable)))"]));
const fixtures = await makeFixtures(root, out);
const cases = await nativeCases(fixtures, out);
const geoSpan = JSON.parse(execFileSync(engine.python, ["-c",
  "import sys,json; sys.path.insert(0,sys.argv[1]); from studio_render import load_dem; print(json.dumps(load_dem(sys.argv[2])[1:3]))",
  join(root, "src-tauri", "src"), join(out, "geographic.tif")]));
const report = { engine, cases: {} };
const save = () => writeFile(join(out, "results.json"), JSON.stringify(report, null, 2));
try {
  await desktop({ root, out, report, values: {}, role: "editor" }, async cdp => {
    const evaluate = expr => cdp.evaluate(expr);
    const device = await evaluate('__TAURI_INTERNALS__.invoke("forge3d_probe",{force:false})');
    assert.equal(device.packageVersion, engine.version);
    assert.equal(realpathSync(device.python), realpathSync(engine.python));
    report.device = { python: device.python, backend: device.backend, adapter: device.adapter };
    const button = async (name, selector = "button") => {
      const expr = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.textContent.trim()===${JSON.stringify(name)})`;
      await until(cdp, `!!(${expr}) && !(${expr}).disabled`);
      await evaluate(expr + ".click()");
    };
    await evaluate(`(${instrument})();(${observeNative})();`);
    const reply = async command => {
      const expression = `nativeReplies[${JSON.stringify("/"+command)}]`;
      await until(cdp, expression);
      const result = await evaluate(expression);
      assert.ok(result.ok, command + " failed: " + result.error);
      return result;
    };
    let surveyImages;
    for (const [type, project] of Object.entries(cases)) {
      const geographicEdge = ["near", "far", "empty"].includes(type);
      if (!geographicEdge) Object.assign(project.render, { width: 480, height: 360 });
      const { width, height } = project.render;
      const images = {};
      const record = report.cases[type] = {};
      for (const state of ["on", "off"]) {
        project.cartography[0].visible = state === "on";
        const prefix = join(out, type + "-" + state);
        const path = prefix + ".studio3d";
        await writeFile(path, JSON.stringify(project));
        await evaluate(`probe.path=${JSON.stringify(path)};window.nativeReplies={}`);
        await button("File", ".menu__button");
        await evaluate('[...document.querySelectorAll("[role=menuitem]")].find(e=>e.textContent.includes("Open…")).click()');
        await reply("open_project");
        await until(cdp, '!!document.querySelector(".viewport") && !!window.forge3dViewportDiagnostics');
        await evaluate(`document.querySelector('.recovery button[aria-label="Dismiss"]')?.click();
          Object.assign(document.querySelector(".viewport").style,{boxSizing:"content-box",flex:"none",width:"${width}px",height:"${height}px"})`);
        if (geographicEdge) {
          await until(cdp, "forge3dViewportDiagnostics().frame.terrains.size > 0");
          await evaluate(`(${geographicPose})(${JSON.stringify(geoSpan)})`);
          await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        }
        await button("Rendered");
        const preview = await reply("render_frame");
        assert.equal(preview.renderPath, "mapscene");
        await until(cdp, 'document.querySelector(".viewport-rendered img")?.src.startsWith("data:image/png;base64,")');
        const bytes = Buffer.from(await evaluate('document.querySelector(".viewport-rendered img").src.split(",")[1]'), "base64");
        await writeFile(prefix + "-preview.png", bytes);
        const output = prefix + "-export.png";
        await evaluate(`probe.path=${JSON.stringify(output)}`);
        await button("Render", ".topbar__actions button");
        const still = await reply("render_still");
        assert.equal(still.renderPath, "mapscene");
        images[state] = { preview: decodePng(bytes), still: decodePng(await readFile(output)) };
        assert.deepEqual([images[state].still.width, images[state].still.height], [width, height]);
        assert.deepEqual([images[state].preview.width, images[state].preview.height], [width, height]);
        const sidecar = JSON.parse(await readFile(prefix + "-export.json"));
        record[state] = { preview, still, camera: sidecar.camera, meshes: sidecar.meshes };
        await save();
      }
      record.changed = {};
      assert.deepEqual(record.on.camera, record.off.camera, type + " on/off camera registration");
      if (type === "vector") surveyImages = images.on;
      for (const entry of ["preview", "still"]) {
        const count = changedPixels(images.on[entry], images.off[entry], type === "fallback" ? surveyImages[entry] : undefined);
        record.changed[entry] = count;
        if (type === "empty") assert.deepEqual(images.on[entry].data, images.off[entry].data, `Empty layer changed ${entry}`);
        else assert.ok(count > 100, `${type} ${entry} only changed ${count} pixels`);
      }
      await save();
    }
  });
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  throw error;
} finally {
  await save();
}
