import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { launchStudio } from "../vp03/desktop.mjs";
import { nativeSourceHash, sha256 } from "../vp03/identity.mjs";
import { until } from "../viewport-desktop.mjs";
import { assertRetiredEditor, attachTrace, invoke } from "./page.mjs";

export const releaseProbe = "window.vpReleaseViewport";

export function productionFrontend(root) {
  return resolve(root, process.env.FORGE3D_STUDIO_REPLAY_FRONTEND || "dist");
}

export async function releaseSource(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    "src", "src-tauri", "crates", "public", "vendor", "scripts", "samples", "docs/vp18-fixtures", "docs/vp18-results.json",
    "package.json", "package-lock.json", "Cargo.toml", "Cargo.lock", "index.html", "vite.config.ts", "tsconfig.json")
    .split("\0").filter(Boolean);
  const inputs = {};
  for (const path of [...new Set(files)].sort()) {
    try { inputs[path] = sha256(await readFile(join(root, path))); }
    catch (error) { if (error.code === "ENOENT") inputs[path] = null; else throw error; }
  }
  return { base: git("rev-parse", "HEAD").trim(), sourceSha256: sha256(JSON.stringify(inputs)), inputs };
}

export async function desktopRelease({ root, field, out, report, values, role, blockWebgl = role !== "field", rejectWebGpu = false,
  beforeReload, env, traceAssets }, run) {
  const option = role === "field" ? "field-shell" : "shell";
  assert.ok(values[option], `Pass the packaged release executable with --${option}`);
  const shell = resolve(values[option]);
  const app = await launchStudio({ shell, root: dirname(shell), endpoint: new URL("http://127.0.0.1:0"),
    dir: join(out, role), blocked: blockWebgl, packaged: true, env });
  const { cdp } = app;
  let trace;
  try {
    trace = await attachTrace(cdp, { blockWebgl, rejectWebGpu, packaged: true, traceAssets });
    await beforeReload?.(cdp);
    await cdp.send("Page.bringToFront");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.reload", { ignoreCache: true });
    await until(cdp, '!!window.releaseViewport && !!document.querySelector(".menu__button")');
    assert.equal(await cdp.evaluate("typeof window.forge3dViewportDiagnostics"), "undefined");
    const origin = new URL(cdp.page.url).origin;
    const { url, text } = await cdp.evaluate(`(async () => {
      const url = document.querySelector('script[type="module"][src]').src;
      const response = await fetch(url);
      if (!response.ok) throw Error(response.status + " " + url);
      return { url, text: await response.text() };
    })()`);
    assert.equal(new URL(url).origin, origin);
    const evidence = report[`${role}Shell`] = { path: shell, sha256: sha256(await readFile(shell)), pid: app.pid, origin,
      flags: app.flags, webView: await cdp.send("Browser.getVersion"), entry: { url, sha256: sha256(text) } };
    const frontend = role === "field" ? join(field, "dist") : productionFrontend(root);
    const builtEntry = await readFile(join(frontend, "assets", basename(new URL(url).pathname)));
    assert.equal(evidence.entry.sha256, sha256(builtEntry), "The packaged entry must match the checkout's production output");
    if (role !== "field") {
      evidence.nativeSourceSha256 = (await invoke(cdp, "shell_info")).nativeSourceSha256;
      assert.equal(evidence.nativeSourceSha256, await nativeSourceHash(root), "Rebuild the candidate release executable for this source");
    }
    await run(cdp, { trace, entry: { url, text } });
    if (role !== "field" && blockWebgl) assertRetiredEditor(await trace());
  } finally {
    try { if (trace) report[`${role}Trace`] = await trace(); }
    finally { await app.close(); }
  }
}

// Set a conditional breakpoint in the packaged entry. Its expression retains
// references to the live viewport, then returns false so the renderer can run.
// Disable the debugger before timing. The served entry bytes stay unchanged.
export async function observeReleaseViewport(cdp, entry, field, { cursor = false } = {}) {
  const { text } = entry;
  const draw = field
    ? /(?<runtime>[\w$]+)\.needsRender=!1,(?<draw>[\w$]+)\.render\([\w$]+,[\w$]+\),\k<runtime>\.glProbed/.exec(text)
    : /(?<model>[\w$]+)\.setCamera\([\w$]+\(\)\)[,;].{10,550}?(?<terrain>[\w$]+)\.prepare\([\w$]+\)[,;]/.exec(text);
  assert.ok(draw, `Could not find the packaged ${field ? "Field" : "candidate"} viewport draw`);
  let bindings;
  if (field) {
    const target = /class ([\w$]+) extends [\w$]+\{constructor\([^)]*\)\{[^{}]{0,160}?this\.isWebGLRenderTarget=!0/.exec(text)?.[1];
    const white = /class ([\w$]+) extends [\w$]+\{constructor\([^)]*\)\{super\(\),this\.isMeshBasicMaterial=!0/.exec(text)?.[1];
    assert.ok(target && white, "Could not locate Field's bundled mask constructors");
    let extra = "";
    if (cursor) {
      // VP-11 observes the real Field mesh raycasts, including misses.
      const caster = /class ([\w$]+)\{constructor\([^)]*\)\{this\.ray=new [\w$]+\([^)]*\),this\.near=[\w$]+,this\.far=[\w$]+,this\.camera=null,this\.layers=/.exec(text)?.[1];
      assert.ok(caster, "Could not locate Field's bundled raycaster");
      extra = `, Raycaster: ${caster}`;
    }
    bindings = `{ runtime: ${draw.groups.runtime}, RenderTarget: ${target}, MeshBasicMaterial: ${white}${extra} }`;
  } else {
    const navigation = /&&([\w$]+)\.damping\|\|[\w$]+==="fly"/.exec(text)?.[1];
    const grips = /if\(([\w$]+)\.active\)\{[\w$]+\.lost\(\)\|\|\1\.finish\(/.exec(text)?.[1];
    assert.ok(navigation && grips, "Could not locate the candidate navigation and transform controls");
    const { model, terrain } = draw.groups;
    bindings = `{ terrain: ${terrain},
      get frame() { return ${model}.current; }, get transformRig() { return ${grips}.diagnosticRig; }, setPose(eye, aim) {
        ${navigation}.setPose(eye, aim);
        ${terrain}.invalidate();
      } }`;
  }
  const point = draw.index + (field ? draw[0].indexOf(`${draw.groups.draw}.render`) : 0);
  const prefix = text.slice(0, point);
  const lineNumber = prefix.split("\n").length - 1;
  const columnNumber = point - prefix.lastIndexOf("\n") - 1;
  await cdp.send("Debugger.enable");
  const { breakpointId } = await cdp.send("Debugger.setBreakpointByUrl", { url: entry.url, lineNumber, columnNumber,
    condition: `(${releaseProbe} ||= ${bindings}, false)` });
  return async () => {
    try { await until(cdp, `!!${releaseProbe}`); }
    finally {
      await cdp.send("Debugger.removeBreakpoint", { breakpointId });
      await cdp.send("Debugger.disable");
    }
  };
}
