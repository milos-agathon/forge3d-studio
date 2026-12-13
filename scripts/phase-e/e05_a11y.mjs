import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cubePick, invoke } from "../vp30-33/page.mjs";
import { until } from "../viewport-desktop.mjs";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { accessibilityPassed, dpiScales, viewportSizes } from "./e05_accessibility_requirements.mjs";
import { contrastRatio } from "./stats.mjs";

const viewport = 'document.querySelector(".viewport canvas.viewport-canvas:not([hidden])")';
const appReady = '!!document.querySelector(".menu__button")';
const keyboard = {
  Tab: ["Tab", 9], Enter: ["Enter", 13, "\r"], Escape: ["Escape", 27], k: ["KeyK", 75],
  Space: ["Space", 32, " "],
};

async function key(cdp, name, modifiers = 0) {
  const [code, windowsVirtualKeyCode, text] = keyboard[name];
  const args = { key: name === "Space" ? " " : name, code, windowsVirtualKeyCode, modifiers };
  await cdp.send("Input.dispatchKeyEvent", text ? { ...args, type: "keyDown", text } : { ...args, type: "rawKeyDown" });
  await cdp.send("Input.dispatchKeyEvent", { ...args, type: "keyUp" });
}

async function tabTo(cdp, expression) {
  const focusPath = [];
  for (let i = 0; i < 80; i++) {
    if (await cdp.evaluate(expression)) return focusPath;
    await key(cdp, "Tab");
    focusPath.push(await cdp.evaluate("document.activeElement?.textContent?.trim().slice(0, 100)"));
  }
  throw Error("Keyboard traversal did not reach " + expression);
}

async function withStudio(openApp, lane, options, run) {
  const app = await openApp(lane, options);
  try {
    await until(app.cdp, appReady);
    return await run(app);
  } finally {
    await app.close();
  }
}

async function seedRecovery(cdp, evidence) {
  const project = JSON.parse(await readFile(new URL("../../samples/cube-animation.studio3d", import.meta.url), "utf8"));
  const cube = project.scene.objects.find(item => item.name === "Cube");
  assert.ok(cube);
  project.name = "Phase E keyboard recovery";
  project.scene.objects = [cube];
  project.scene.activeCamera = null;
  project.timeline.tracks = [];
  project.selection = [];
  project.viewport.mode = "material";
  cube.kind.material.baseColor = [1, 0, 1];
  const path = join(evidence, "keyboard-recovery.studio3d");
  await writeFile(path, JSON.stringify(project, null, 2));
  const state = await invoke(cdp, "open_project", { path });
  const exposure = 0.73;
  const updated = await invoke(cdp, "apply_command", {
    command: { type: "setRenderSettings", render: { ...state.project.render, exposure } },
    sessionId: state.sessionId, expectedSequence: state.projectSequence,
  });
  assert.equal(updated.state.project.render.exposure, exposure);
  const snapshot = await invoke(cdp, "autosave_now");
  assert.ok(snapshot?.id, "Dirty project must produce a recovery snapshot");
  return { id: snapshot.id, name: state.project.name, exposure, cube: cube.id };
}

async function keyboardRecovery(cdp, fixture) {
  await until(cdp, 'document.querySelector(".recovery[role=status]")?.textContent.includes("Unsaved work found")');
  const entries = await invoke(cdp, "list_recovery");
  assert.ok(entries.some(item => item.id === fixture.id));
  const focusPath = await tabTo(cdp, 'document.activeElement?.matches(".recovery button") && document.activeElement.textContent.trim() === "Restore"');
  await key(cdp, "Space");
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s?.project.name === ${JSON.stringify(fixture.name)})`);
  // The backend restores first. The banner dismisses after the recovery list
  // refreshes and React commits the updated view.
  await until(cdp, 'document.querySelector(".recovery") === null');
  const restored = await invoke(cdp, "project_state");
  assert.equal(restored.project.render.exposure, fixture.exposure);
  assert.ok(!await cdp.evaluate('document.querySelector(".recovery") !== null'), "Restore must dismiss the offer");
  return { ...fixture, focusPath, restored: true };
}

function sampledColors() {
  const rgba = color => color.match(/[\d.]+/g).map(Number);
  const over = (front, back) => front.slice(0, 3).map((value, i) => value * (front[3] ?? 1) + back[i] * (1 - (front[3] ?? 1)));
  const background = element => {
    const stack = [];
    for (let current = element; current; current = current.parentElement) {
      stack.push(rgba(getComputedStyle(current).backgroundColor));
    }
    return stack.reverse().reduce((back, front) => over(front, back), [255, 255, 255]);
  };
  return [
    [".menu__button", "text"], [".command-trigger", "text"], [".segmented button[aria-selected=true]", "text"],
    [".viewport-toolbar button[aria-pressed=true]", "indicator"], ["dialog[open] [role=combobox]", "text"],
  ].flatMap(([selector, kind]) => {
    const target = document.querySelector(selector);
    if (!target || !target.getBoundingClientRect().width) return [];
    const back = background(target);
    // The amber SVG stroke carries the transform tool's pressed state.
    // Sample that glyph against its displayed button fill.
    const glyph = target.querySelector("svg");
    const color = kind === "indicator" && glyph ? getComputedStyle(glyph).stroke : getComputedStyle(target).color;
    return [{ selector, kind, foreground: over(rgba(color), back), background: back }];
  });
}

async function checkPick(cdp, cube, evidence, name) {
  await until(cdp, `!!${viewport}?.getBoundingClientRect().width`);
  const rect = await cdp.evaluate(`${viewport}?.getBoundingClientRect().toJSON()`);
  assert.ok(rect?.width && rect.height, "No live viewport for pick");
  const clip = { x: Math.ceil(rect.x + 1), y: Math.ceil(rect.y + 1),
    width: Math.floor(rect.width - 2), height: Math.floor(rect.height - 2) };
  const before = await invoke(cdp, "project_state");
  const bytes = await cdp.screenshot(clip);
  await writeFile(join(evidence, name + ".png"), bytes);
  const pixels = decodePng(bytes);
  const pick = await cubePick(cdp, { ...pixels, origin: [clip.x, clip.y],
    pixelScale: [clip.width / pixels.width, clip.height / pixels.height] }, cube);
  await until(cdp, `__TAURI_INTERNALS__.invoke("project_state").then(s => s.selectionOrder > ${before.selectionOrder})`);
  const after = await invoke(cdp, "project_state");
  assert.deepEqual(after.project.selection, [cube]);
  assert.equal(after.historyLen, before.historyLen);
  assert.equal(after.revision, before.revision);
  assert.equal(after.selectionOrder, before.selectionOrder + 1, "The click must commit exactly one selection");
  return { ...pick, selected: cube, passed: true };
}

async function keyboardAndLayout(cdp, width, height, dpr, ceilings, cube, evidence, styleSheetId) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
  await until(cdp, `innerWidth === ${width} && innerHeight === ${height} && devicePixelRatio === ${dpr}`);
  await key(cdp, "k", 2);
  await until(cdp, '!!document.querySelector("dialog.command-forge[open] [role=combobox]:focus")');
  const beforeError = await invoke(cdp, "project_state");
  await cdp.send("Input.insertText", { text: "e05-unknown-command" });
  await key(cdp, "Enter");
  await until(cdp, '!!document.querySelector(\'[data-agent-id="command-result"][data-status="failed"][aria-live="polite"]\')');
  const feedback = await cdp.evaluate('document.querySelector(\'[data-agent-id="command-result"][data-status="failed"]\').textContent.trim()');
  assert.match(feedback, /unknown|command/i);
  const afterError = await invoke(cdp, "project_state");
  assert.equal(afterError.projectSequence, beforeError.projectSequence);
  assert.equal(afterError.historyLen, beforeError.historyLen);
  const colors = await cdp.evaluate(`(${sampledColors})()`);
  const contrast = colors.map(sample => ({
    ...sample, ratio: contrastRatio(sample.foreground, sample.background),
    ceiling: sample.kind === "text" ? ceilings.minTextContrastRatio : ceilings.minIndicatorContrastRatio,
  }));
  await key(cdp, "Escape");
  await until(cdp, '!document.querySelector("dialog.command-forge[open]")');
  await until(cdp, `!!${viewport}?.getBoundingClientRect().width`);
  const layout = await cdp.evaluate(`(() => {
    const canvas = ${viewport};
    const before = canvas?.getBoundingClientRect();
    const hotspots = [...document.querySelectorAll(".topbar button, .menu__button")].filter(button => button.offsetWidth);
    const clipped = hotspots.filter(button => {
      const bounds = button.getBoundingClientRect();
      return bounds.left < -1 || bounds.right > innerWidth + 1;
    }).map(button => button.getAttribute("aria-label") ?? button.textContent.trim());
    return { client: [innerWidth, innerHeight], backing: canvas && [canvas.width, canvas.height],
      canvas: before && [before.width, before.height], clipped };
  })()`);
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.25 });
  const zoom = await cdp.evaluate("visualViewport.scale");
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
  const baselineText = await cdp.evaluate(`(() => {
    const targets = [...document.querySelectorAll(".menu__button, .command-trigger, .segmented button")];
    return targets.map((element, index) => {
      element.dataset.e05TextIndex = index;
      return { index, label: element.textContent.trim(), beforePx: parseFloat(getComputedStyle(element).fontSize) };
    });
  })()`);
  const enlargedCss = baselineText.map(({ index, beforePx }) =>
    `[data-e05-text-index="${index}"] { font-size: ${beforePx * 1.5}px !important; }`).join("\n");
  const textTargets = JSON.stringify(baselineText);
  const sampleText = `(${textTargets}.map(row => {
    const element = document.querySelector('[data-e05-text-index="' + row.index + '"]');
    const box = element.getBoundingClientRect();
    return { ...row, afterPx: parseFloat(getComputedStyle(element).fontSize),
      reachable: box.width > 0 && box.left >= -1 && box.right <= innerWidth + 1 };
  }))`;
  let largeText;
  try {
    await cdp.send("CSS.setStyleSheetText", { styleSheetId, text: enlargedCss });
    // Buttons transition font size when the text scale changes.
    await until(cdp, `${sampleText}.every(row => Math.abs(row.afterPx - 1.5 * row.beforePx) < 0.1)`);
    largeText = await cdp.evaluate(sampleText);
    await key(cdp, "k", 2);
    await until(cdp, '!!document.querySelector("dialog.command-forge[open] [role=combobox]:focus")');
    await key(cdp, "Escape");
  } finally {
    await cdp.send("CSS.setStyleSheetText", { styleSheetId, text: "" });
    await until(cdp, `${sampleText}.every(row => Math.abs(row.afterPx - row.beforePx) < 0.1)`);
    await cdp.evaluate('document.querySelectorAll("[data-e05-text-index]").forEach(element => element.removeAttribute("data-e05-text-index"))');
  }
  await until(cdp, '!!document.querySelector("[data-viewport-backend]") && !document.querySelector("dialog.command-forge[open]")');
  const pick = await checkPick(cdp, cube, evidence, `pick-${width}x${height}-dpr${dpr}`)
    .catch(error => ({ passed: false, error: String(error.message) }));
  return { width, height, dpr, zoom, layout, contrast, largeText, pick, feedback,
    passed: Boolean(pick.passed && zoom >= 1.24 && layout.canvas?.every(value => value > 0) && !layout.clipped.length &&
      contrast.filter(item => item.kind === "text").length >= 3 && contrast.some(item => item.kind === "indicator") &&
      contrast.every(item => item.ratio >= item.ceiling) && largeText.every(item => item.reachable && item.afterPx > item.beforePx)) };
}

async function readerReceipt(path, identity) {
  if (!path) return { passed: false, blocker: "A screen-reader transcript for this exact shell is missing" };
  const receipt = JSON.parse(await readFile(path, "utf8"));
  assert.equal(receipt.exeSha256, identity, "Screen-reader receipt belongs to a different shell");
  assert.ok(receipt.reader && receipt.readerVersion && receipt.reviewer && receipt.timestampUtc);
  const required = ["open-command-forge", "read-command-error", "announce-recovery", "restore-recovery"];
  const passed = required.every(id => receipt.observations?.some(row =>
    row.id === id && row.completed === true && typeof row.utterance === "string" && row.utterance.trim().length > 0));
  return { ...receipt, passed };
}

export async function qualifyAccessibility({ openApp, evidence, ceilings, readerEvidence, exeSha256, writeJson }) {
  const profileName = "a11y-recovery";
  const fixture = await withStudio(openApp, "a11y-seed", { profileName }, ({ cdp }) => seedRecovery(cdp, evidence));
  const result = await withStudio(openApp, "a11y", { profileName, nativeDpr: true }, async app => {
    const { cdp } = app;
    const recovery = await keyboardRecovery(cdp, fixture);
    await writeJson("keyboard-recovery.json", recovery);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { styleSheetId } = await cdp.send("CSS.createStyleSheet", { frameId: frameTree.frame.id });
    const nativeDpr = await cdp.evaluate("devicePixelRatio");
    const layouts = [];
    for (const [width, height] of viewportSizes) {
      for (const dpr of dpiScales) {
        try { layouts.push(await keyboardAndLayout(cdp, width, height, dpr, ceilings, fixture.cube, evidence, styleSheetId)); }
        catch (error) { layouts.push({ width, height, dpr, passed: false, error: String(error.message) }); }
        await writeJson("layouts-progress.json", layouts);
      }
    }
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    const uiaPath = join(evidence, "uia-transcript.json");
    let uia;
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-File", fileURLToPath(new URL("e05_uia_inspect.ps1", import.meta.url)),
        "-ProcessId", String(app.pid), "-OutJson", uiaPath], { windowsHide: true, timeout: 45_000 });
      uia = JSON.parse(await readFile(uiaPath, "utf8"));
    } catch (error) { uia = { ok: false, blocker: String(error.message) }; }
    return { recovery, nativeDpr, layouts, uia };
  });
  result.reader = await readerReceipt(readerEvidence, exeSha256);
  result.passed = accessibilityPassed(result);
  await writeJson("accessibility.json", result);
  if (result.reader.passed) await writeFile(join(evidence, "screen-reader-transcript.json"), JSON.stringify(result.reader, null, 2));
  return result;
}
