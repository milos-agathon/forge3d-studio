import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { sha256 } from "../vp03/identity.mjs";

export async function loadedRuntime(cdp, report) {
  const expected = new Map([
    ["index.js", report.candidateRuntime.js],
    ["vector-layers.js", report.candidateRuntime.vectorLayers],
    ["vector-geometry.js", report.candidateRuntime.vectorGeometry],
    ["forge3d_web_bg.wasm", report.runtime.wasmSha256],
  ]);
  const scripts = new Map();
  if (report.runtime.vp15) {
    for (const name of ["vector-work-plan.js","vector-triangulation.js","earcut.js"]) {
      expected.set(name, sha256(await readFile(new URL("../../node_modules/@forge3d/web/dist/" + name, import.meta.url))));
    }
  }
  cdp.on("Debugger.scriptParsed", ({url,scriptId}) => {
    const name = url?.split("/forge3d-web/")[1]?.split("?")[0];
    if (expected.has(name)) scripts.set(name,scriptId);
  });
  await cdp.send("Debugger.enable");
  try {
    const parsed = {};
    for (const [name,checksum] of expected) {
      assert.ok(scripts.has(name), "Desktop did not parse " + name);
      const source = await cdp.send("Debugger.getScriptSource",{scriptId:scripts.get(name)});
      const bytes = name.endsWith(".wasm") ? Buffer.from(source.bytecode,"base64") : Buffer.from(source.scriptSource);
      parsed[name] = sha256(bytes);
      assert.equal(parsed[name],checksum,"Desktop-loaded " + name);
    }
    return parsed;
  } finally {
    await cdp.send("Debugger.disable");
  }
}
