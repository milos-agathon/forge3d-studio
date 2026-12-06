import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { launchStudio } from "../vp03/desktop.mjs";
import { nativeSourceHash, sha256 } from "../vp03/identity.mjs";
import { until } from "../viewport-desktop.mjs";
import { attachTrace, invoke } from "./page.mjs";

export const releaseProbe = "window.vpReleaseViewport";

export async function desktopRelease({ root, field, out, report, values, role, blockWebgl = role === "candidate", rejectWebGpu = false,
  beforeReload }, run) {
  const option = role === "field" ? "field-shell" : "shell";
  assert.ok(values[option], `Pass the packaged release executable with --${option}`);
  const shell = resolve(values[option]);
  const app = await launchStudio({ shell, root: dirname(shell), endpoint: new URL("http://127.0.0.1:0"),
    dir: join(out, role), blocked: blockWebgl, packaged: true });
  const { cdp } = app;
  let trace;
  try {
    trace = await attachTrace(cdp, { blockWebgl, rejectWebGpu, packaged: true });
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
    const buildRoot = role === "field" ? field : root;
    const builtEntry = await readFile(join(buildRoot, "dist", "assets", basename(new URL(url).pathname)));
    assert.equal(evidence.entry.sha256, sha256(builtEntry), "The packaged entry must match the checkout's production output");
    if (role !== "field") {
      evidence.nativeSourceSha256 = (await invoke(cdp, "shell_info")).nativeSourceSha256;
      assert.equal(evidence.nativeSourceSha256, await nativeSourceHash(root), "Rebuild the candidate release executable for this source");
    }
    await run(cdp, { trace, entry: { url, text } });
  } finally {
    try { if (trace) report[`${role}Trace`] = await trace(); }
    finally { await app.close(); }
  }
}

// Set a conditional breakpoint in the packaged entry. Its expression retains
// references to the live viewport, then returns false so the renderer can run.
// Disable the debugger before timing. The served entry bytes stay unchanged.
export async function observeReleaseViewport(cdp, entry, field) {
  const { text } = entry;
  const draw = field
    ? /(?<runtime>[\w$]+)\.needsRender=!1,(?<draw>[\w$]+)\.render\([\w$]+,[\w$]+\),\k<runtime>\.glProbed/.exec(text)
    : /(?<model>[\w$]+)\.setCamera\([\w$]+\(\)\),.{10,550}?(?<terrain>[\w$]+)\.prepare\([\w$]+\),[\w$]+=[\w$]+&&!\w+\.runtimePending/.exec(text);
  assert.ok(draw, `Could not find the packaged ${field ? "Field" : "candidate"} viewport draw`);
  let bindings;
  if (field) {
    const target = /class ([\w$]+) extends [\w$]+\{constructor\([^)]*\)\{[^{}]{0,160}?this\.isWebGLRenderTarget=!0/.exec(text)?.[1];
    const white = /class ([\w$]+) extends [\w$]+\{constructor\([^)]*\)\{super\(\),this\.isMeshBasicMaterial=!0/.exec(text)?.[1];
    assert.ok(target && white, "Could not locate Field's bundled mask constructors");
    bindings = `{ runtime: ${draw.groups.runtime}, RenderTarget: ${target}, MeshBasicMaterial: ${white} }`;
  } else {
    const navigation = /&&([\w$]+)\.damping\|\|[\w$]+==="fly"/.exec(text)?.[1];
    const beforeDraw = text.slice(draw.index - 850, draw.index);
    const runtime = /(?<local>[\w$]+)=(?<ref>[\w$]+)\.current;if\(\k<local>&&\k<local>\.syncedObjects/.exec(beforeDraw)?.groups.ref;
    const grips = /!([\w$]+)\.active&&[\w$]+\?\.update\(\)/.exec(beforeDraw)?.[1];
    assert.ok(navigation && runtime && grips, "Could not locate the candidate navigation, controls and editor owners");
    const { model, terrain } = draw.groups;
    bindings = `{ terrain: ${terrain}, get runtime() { return ${runtime}.current; },
      get frame() { return ${model}.current; }, get transformRig() { return ${grips}.diagnosticRig; }, setPose(eye, aim) {
        ${navigation}.setPose(eye, aim);
        const editor = ${runtime}.current;
        if (editor) { editor.orbit.target.fromArray(aim); editor.orbit.update(); }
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
