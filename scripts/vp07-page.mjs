import assert from "node:assert/strict";

export function instrument() {
  window.probe = { calls: [], trace: [] };
  const fetch = window.fetch;
  window.fetch = function(resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.hostname === "ipc.localhost") {
      const cmd = decodeURIComponent(url.pathname.slice(1));
      if (cmd === "plugin:dialog|save" || cmd === "plugin:dialog|open") {
        return Promise.resolve(new Response(JSON.stringify(probe.path), {
          headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
        }));
      }
      if (["apply_command", "undo", "redo", "set_selection", "save_project", "open_project", "close_project"].includes(cmd)) {
        probe.calls.push({ cmd, args: JSON.parse(init.body) });
      }
    }
    return fetch.apply(this, arguments);
  };
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "gotpointercapture", "lostpointercapture"]) {
    window.addEventListener(type, e => {
      if (type === "pointerdown") probe.pointer = e.pointerId;
      const r = document.querySelector(".viewport-canvas--terrain")?.getBoundingClientRect();
      if (r) probe.trace.push({ type, trusted: e.isTrusted, id: e.pointerId, device: e.pointerType, buttons: e.buttons,
        captured: document.querySelector(".world-x-grip")?.hasPointerCapture(e.pointerId),
        x: e.clientX - r.left, y: e.clientY - r.top, grip: e.target.matches?.(".world-x-grip") });
    }, true);
  }
  window.confirm = () => true;
}

export async function beginWorldXDrag(cdp, wait, { point, delta = 44, afterMove } = {}) {
  const evaluate = expression => cdp.evaluate(expression);
  const grip = 'document.querySelector(".world-x-grip")';
  const hasCapture = () => evaluate(`${grip}.hasPointerCapture(probe.pointer)`);
  const raf = "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))";
  const mouse = (type, x, y) => cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left",
    buttons: type === "mouseReleased" ? 0 : 1, ...(type === "mouseMoved" ? {} : { clickCount: 1 }) });
  await wait(`!!${grip}.getClientRects().length`);
  const [x, y] = point ?? await evaluate(`(() => {
    const r = ${grip}.getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 });
  await mouse("mousePressed", x, y);
  assert.equal(await hasCapture(), true);
  for (let i = 1; i <= 9; i++) {
    await mouse("mouseMoved", x + delta * i / 9, y);
    if (afterMove) {
      await evaluate(raf);
      await afterMove();
    }
  }
  await evaluate(raf);
  return async () => {
    await mouse("mouseReleased", x + delta, y);
    await evaluate(raf);
    assert.equal(await hasCapture(), false);
  };
}

// The cube mask is the difference from a real terrain-only draw at this pose.
// Its centroid and hash exclude the DOM grip, toolbars and Scene Tree.
export async function pixels(terrainOnly) {
  const runtime = forge3dViewportDiagnostics().terrainViewport.diagnosticRuntime;
  const rgba = await runtime.readRgba();
  const values = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4);
  if (terrainOnly) { probe.ground = values.slice(); return; }
  let n = 0, sumX = 0;
  for (let i = 0; i < values.length; ++i) {
    if (values[i] === probe.ground[i]) continue;
    n++;
    sumX += i % runtime.width;
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", rgba));
  return { cubePixels: n, meanX: sumX / n, sha256: Array.from(hash, v => v.toString(16).padStart(2, "0")).join("") };
}
