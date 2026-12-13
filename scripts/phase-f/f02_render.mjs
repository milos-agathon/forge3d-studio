// Render through a re-extracted desktop shell, with an isolated copy of the exact manifest wheel.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";

const { values } = parseArgs({ options: {
  manifest: { type: "string" }, python: { type: "string" }, out: { type: "string" },
} });
const out = resolve(values.out);
const manifest = JSON.parse(await readFile(values.manifest, "utf8"));
const variants = manifest.checks.reextracted.variants;
assert.ok(manifest.checks.reextracted.passed && manifest.checks.wheelTested.passed);
const wheels = Object.values(manifest.files).filter(f => f.product === "engine");
assert.equal(wheels.length, 1);
const wheel = resolve(wheels[0].path);
assert.equal(await sha256File(wheel), wheels[0].sha256);
const name = "forge3d-studio-shell.exe";
const shell = resolve(manifest.extractDir, "Standard", name);
const shellSha256 = await sha256File(shell);
for (const variant of ["Standard", "Offline"]) {
  assert.equal(variants[variant].files[name].sha256, shellSha256);
  assert.equal(await sha256File(join(manifest.extractDir, variant, name)), shellSha256);
}
await mkdir(out);
const site = join(out, "site");
const profile = join(out, "profile");
await mkdir(profile);
const python = resolve(values.python);
const nativeNames = JSON.parse(execFileSync(python, ["-I", "-c",
  "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extractall(sys.argv[2]); " +
  "print(json.dumps([n for n in z.namelist() if n.lower().endswith(('.pyd','.dll','.exe'))]))",
  wheel, site], { encoding: "utf8", windowsHide: true }));
const nativeFiles = Object.fromEntries(await Promise.all(nativeNames.map(async n =>
  [n, await sha256File(join(site, n))])));
const fixture = fileURLToPath(new URL("../../docs/vp18-fixtures/A.studio3d", import.meta.url));
const projectPath = join(out, "A.studio3d");
for (const name of ["east.tif", "west.tif", "survey.geojson"]) {
  await copyFile(join(dirname(fixture), name), join(out, name));
}
await copyFile(fixture, projectPath);
const app = await launchStudio({ shell, root: dirname(shell), dir: join(out, "desktop"),
  endpoint: new URL("http://127.0.0.1:0"), blocked: true, packaged: true, autoDebugPort: true,
  env: { FORGE3D_STUDIO_PYTHON: python, FORGE3D_VERIFY_WHEEL: wheel, PYTHONPATH: site,
    FORGE3D_NO_BOOTSTRAP: "1", PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1",
    FORGE3D_STUDIO_PROFILE_DIR: profile } });
try {
  const { cdp } = app;
  await until(cdp, '!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector(".menu__button")');
  const engine = await invoke(cdp, "forge3d_probe", { force: false });
  await writeFile(join(out, "probe.json"), JSON.stringify(engine, null, 2));
  assert.equal(engine.readiness, "verified");
  assert.equal(engine.software, false);
  const id = engine.identity;
  assert.equal(id.wheelSha256, wheels[0].sha256);
  const native = relative(site, id.nativeExtensionPath).split(sep).join("/");
  assert.ok(nativeFiles[native] && nativeFiles[native] === id.nativeExtensionSha256);
  const state = await invoke(cdp, "open_project", { path: projectPath });
  const path = join(out, "still.png");
  const still = await invoke(cdp, "render_still", { path, view: null, sessionId: state.sessionId,
    expectedSequence: state.projectSequence, expectedEngineFingerprint: id.fingerprint });
  const png = decodePng(await readFile(path));
  assert.deepEqual([png.width, png.height], [state.project.render.width, state.project.render.height]);
  assert.equal(await sha256File(projectPath), await sha256File(fixture));
  assert.equal(await sha256File(shell), shellSha256);
  assert.equal(await sha256File(wheel), id.wheelSha256);
  const receipt = { passed: true, generatedUtc: new Date().toISOString(), shellSha256,
    engineWheelSha256: id.wheelSha256, engineInstall: { wheelSha256: id.wheelSha256,
      version: id.packageVersion, nativeFiles }, adapter: id.adapter, renderPath: still.renderPath,
    fixtureSha256: await sha256File(fixture), outputs: [{ path: "still.png", bytes: (await stat(path)).size,
      width: png.width, height: png.height, sha256: await sha256File(path) }] };
  await writeFile(join(out, "render-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
  console.log(receipt);
} finally {
  await app.close();
}
