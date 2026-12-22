// An idle, interactive Windows desktop is required. Only the owned Studio
// window receives input. Test setup uses CDP, the mouse and screen probe do not.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sha256File } from "../package-windows-inputs.mjs";
import { launchStudio } from "../vp03/desktop.mjs";
import { until } from "../vp01/cdp.mjs";

const { values } = parseArgs({ options: {
  exe: { type: "string" }, out: { type: "string" }, python: { type: "string" }, only: { type: "string" },
} });
assert.ok(process.platform === "win32" && values.exe && values.out && values.python);
const shell = resolve(values.exe), out = resolve(values.out);
const probe = fileURLToPath(new URL("./native_mouse.py", import.meta.url));
const python = (args, input) => JSON.parse(execFileSync(resolve(values.python), ["-I", "-B", probe, ...args], {
  encoding: "utf8", windowsHide: true, input, stdio: ["pipe", "pipe", "pipe"],
}));
const summary = { sha256: await sha256File(shell), started: new Date().toISOString(), lanes: [] };
await mkdir(out);
const write = () => writeFile(join(out, "native.json"), JSON.stringify(summary, null, 2) + "\n");
let stamp;
async function idle() {
  const end = Date.now() + 30 * 60_000;
  do {
    const current = python(["--idle"]);
    if (current.idleMs >= 300_000 || (stamp === current.stamp && current.idleMs >= 3000)) return current;
    await delay(5000);
  } while (Date.now() < end);
  throw Error("Interactive desktop is in use");
}

for (const renderer of ["forge3d-web", "compatibility"]) {
  for (const scene of ["swiss", "bryce"]) {
    for (const tier of ["eco", "high"]) {
      const id = `${scene}-${tier}-${renderer}`;
      if (values.only && values.only !== id) continue;
      const dir = join(out, id), profile = join(dir, "profile");
      await mkdir(profile, { recursive: true });
      const row = { id, passed: false };
      summary.lanes.push(row);
      let app;
      try {
        row.idle = await idle();
        app = await launchStudio({ shell, root: dirname(shell), dir: join(dir, "run"),
          endpoint: new URL("http://127.0.0.1:0"), blocked: true, packaged: true, deviceScaleFactor: null,
          env: { FORGE3D_STUDIO_PROFILE_DIR: profile } });
        const { cdp } = app;
        await cdp.send("Page.enable");
        await until(cdp, `!!document.querySelector('[data-agent-id="menu.file"]')`);
        await cdp.evaluate(`localStorage.setItem("studio.performance.tier", "${tier}");
          localStorage.setItem("studio.viewport.renderer","${renderer}");
          localStorage.setItem("studio.viewport.mapGrid","0")`);
        await cdp.send("Page.reload");
        await delay(400);
        const preset = `document.querySelector('[data-agent-id="preset-${scene}"]:enabled')`;
        await until(cdp, "!!" + preset);
        await cdp.evaluate(preset + ".click()");
        await cdp.send("Page.bringToFront");
        const region = `(() => {
          const label = document.querySelector("[data-viewport-backend]")?.textContent?.trim() ?? "";
          const c = document.querySelector(".viewport canvas.viewport-canvas:not([hidden])");
          if (!c || !label.startsWith("Viewport ${renderer}") || /Loading|Preparing|Starting|Waiting|unavailable/i.test(label)
              || !document.querySelector('.viewport[data-terrain-ready="true"]')) return null;
          const r = c.getBoundingClientRect();
          return { w: r.width, h: r.height, x: r.left + r.width / 2, y: r.top + r.height / 2, width: innerWidth,
            height: innerHeight, hidden: document.hidden, backend: label, tier: document.querySelector(".app")?.dataset.profile,
            hooks: !!(window.e05GpuTrace || window.forge3dTraceViewportFrames ||
              performance.getEntriesByName("forge3d:trace:display").length ||
              performance.getEntriesByType("mark").some(e => e.name.startsWith("forge3d:viewport:"))) };
        })()`;
        await until(cdp, region);
        row.viewport = await cdp.evaluate(region);
        assert.ok(!row.viewport.hidden && !row.viewport.hooks && row.viewport.tier === tier);
        const report = join(dir, "screen.json");
        const result = python([String(app.pid), report, String(row.idle.stamp)], JSON.stringify(row.viewport));
        stamp = result.lastInput.stamp;
        Object.assign(row, result, { screenSha256: await sha256File(report) });
        row.passed = row.pid === app.pid && row.moves === 12 && row.firstMs !== null && row.finalChange > .02;
      } catch (error) {
        row.error = String(error.stderr || error.stack || error).slice(-2000);
        stamp = undefined;
      } finally {
        await app?.close();
      }
      console.log(JSON.stringify(row));
      await write();
    }
  }
}
summary.passed = summary.lanes.length === (values.only ? 1 : 8) && summary.lanes.every(row => row.passed);
summary.finished = new Date().toISOString();
await write();
process.exitCode = summary.passed ? 0 : 1;
