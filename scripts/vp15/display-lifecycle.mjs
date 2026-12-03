import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { until } from "../viewport-desktop.mjs";
import { pixel } from "../vp14/page.mjs";
import { rgbAt } from "../vp14/pixels.mjs";
import { witnesses } from "./fixture.mjs";

// Decline the provisional frame after the replacement packet has actually
// reached the runtime. Compare the next displayed pixels and mapped reads
// against the pre-selection control before allowing a successful retry.
async function declineSelection(id) {
  const host = forge3dViewportDiagnostics().terrainViewport;
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const proto = Forge3DRuntime.prototype, render = proto.render;
  const before = host.display.vectors;
  let declined = false;
  try {
    proto.render = function () {
      if (host.owns(this) && !declined) {
        declined = true;
        return false;
      }
      return render.call(this);
    };
    const accepted = host.refreshSelection([id]);
    return { declined, rolledBack: accepted === false && host.display.vectors === before,
      boxes: host.diagnosticSubmission?.selectionBoxes, warning: host.problem };
  } finally { proto.render = render; }
}

export async function checkPolygonDisplay(cdp, fixture, out) {
  const ev = source => cdp.evaluate(source), wait = source => until(cdp, source);
  const host = "forge3dViewportDiagnostics().terrainViewport";
  const submission = host + ".diagnosticSubmission";
  const raf = "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))";
  const records = {};
  const mapIds = [fixture.red, fixture.blue, fixture.line].sort();
  const members = '(window.vp14Layers ?? []).filter(l => l.name !== "Studio helpers").map(l => l.name).sort()';
  const drawReady = () => wait(`JSON.stringify(${members}) === ${JSON.stringify(JSON.stringify(mapIds))} && !!${submission}`);
  const style = await ev(`(() => {
    const style = document.head.appendChild(document.createElement("style"));
    style.id = "vp15-lifecycle-size";
    return style.id;
  })()`);
  async function size(width, height) {
    const css = `.viewport { box-sizing: content-box!important; flex: none!important; width: ${width}px!important; height: ${height}px!important }
      .viewport-instruments { visibility: hidden!important }`;
    await ev(`document.getElementById(${JSON.stringify(style)}).textContent=${JSON.stringify(css)}`);
  }
  async function open(mode, budget) {
    const project = JSON.parse(await readFile(fixture.path));
    project.id = randomUUID();
    project.viewport.mode = mode;
    for (const layer of project.cartography) layer.visible = false;
    const path = join(out, `lifecycle-${mode}-${budget}.studio3d`);
    await writeFile(path, JSON.stringify(project));
    await ev(`(async () => {
      const {Forge3DRuntime: R} = await import("/forge3d-web/index.js");
      window.vp15CreateRuntime ??= R.create;
      R.create = async function(canvas, options) {
        const runtime = await window.vp15CreateRuntime.call(this, canvas, {...options, memoryBudgetBytes: ${budget}});
        const set = runtime.setVectorLayers.bind(runtime);
        window.vp15AdmissionErrors = [];
        runtime.setVectorLayers = function(...args) {
          try { return set(...args); }
          catch (error) {
            window.vp15AdmissionErrors.push({reason:String(error),memory:this.getMemoryReport(),capture:this.getPostFxReport()});
            throw error;
          }
        };
        return runtime;
      };
      probe.path=${JSON.stringify(path)};
      window.vp14Open = null;
    })()`);
    await wait(`(() => {
      const item = [...document.querySelectorAll("[role=menuitem]")].find(e=>e.textContent.includes("Open…"));
      if (item && !item.disabled) { item.click(); return true; }
      document.querySelector('.menu__button[aria-expanded="false"]')?.click();
      return false;
    })()`);
    await wait(`window.vp14Open?.project?.id === ${JSON.stringify(project.id)} && ${submission}?.projectId === ${JSON.stringify(project.id)}
      && ${host}.diagnosticRuntime.getMemoryReport().budgetBytes === ${budget} && ${submission}.width === 720 && ${submission}.height === 540`);
    await ev('forge3dViewportDiagnostics().setOrbitPose([0,15,.01],[0,0,0])');
    await wait('!!document.querySelector("[data-layer-id] .layerrow__eye")');
    for (const id of mapIds) {
      await ev(`document.querySelector('[data-layer-id="${id}"] .layerrow__eye').click()`);
      await wait(`(${members}.includes(${JSON.stringify(id)}) || ${host}?.failure)`);
      const failure = await ev(`${host}?.failure?.reason`);
      if (failure) {
        await writeFile(join(out,"admission-errors.json"),JSON.stringify(await ev("vp15AdmissionErrors"),null,2));
        throw Error(mode + " admitting map layer " + id + ": " + failure);
      }
    }
    await drawReady();
    await ev(raf);
  }
  async function sample(mode, tag) {
    const state = await ev(`(() => {
      const h=${host}, s=h.diagnosticSubmission, m=h.diagnosticRuntime.getMemoryReport();
      const uv=${JSON.stringify(witnesses)}, points={};
      for (const k of ["red","blue","hole","overlap","cap","shaft","holeLine"]) {
        points[k]=(${pixel})(true,[(uv[k][0]-.5)*12,.02,(uv[k][1]-.5)*6]).map(Math.floor);
      }
      return { size:[s.width,s.height], points, compact:h.mapPresentation?.usesScratch,
        budget:m.budgetBytes, bytes:m.currentBytes, extra:h.mapPresentation?.allocationBytes,
        boxes:s.selectionBoxes, helperCount:h.display.features.length,
        packet:vp14Layers.map(l=>[l.name,l.features.map(f=>f.id)]),
        rect:document.querySelector(".viewport-canvas--terrain").getBoundingClientRect().toJSON() };
    })()`);
    const {x,y,width,height} = state.rect;
    const png = await cdp.screenshot({x,y,width,height});
    const frame = decodePng(png);
    assert.deepEqual([frame.width,frame.height],state.size);
    state.filename = `lifecycle-${mode}-${tag}.png`;
    await writeFile(join(out,state.filename),png);
    state.rgb = Object.fromEntries(Object.entries(state.points).map(([k,p])=>[k,rgbAt(frame,p)]));
    state.picks={};
    for (const [k,uuid] of [["red",fixture.red],["blue",fixture.blue],["hole",null],["holeLine",fixture.line]]) {
      state.picks[k] = await ev(`${host}.pickMapLayer(${JSON.stringify(state.points[k])}).then(hit=>hit??null)`);
      assert.equal(state.picks[k]?.uuid ?? null, uuid, mode + " " + tag + " " + k);
    }
    assert.deepEqual(state.packet.map(([name])=>name).filter(name=>name!=="Studio helpers").sort(),mapIds);
    assert.ok(state.bytes + state.extra <= state.budget);
    return state;
  }
  function compare(actual,reference,tolerance) {
    assert.deepEqual(actual.size,reference.size);
    for (const k of Object.keys(actual.rgb)) {
      assert.ok(actual.rgb[k].every((v,i)=>Math.abs(v-reference.rgb[k][i])<=tolerance),
        actual.filename+" "+k+" "+JSON.stringify([actual.rgb[k],reference.rgb[k]]));
    }
  }
  try {
    for (const mode of ["solid","material"]) {
      const run = records[mode] = {};
      await size(720,540);
      await open(mode,1024**3);
      run.reference = await sample(mode,"reference");
      assert.equal(run.reference.compact,false);
      await size(596,416);
      await wait(`${submission}?.width === 596 && ${submission}.height === 416`);
      run.smallReference = await sample(mode,"small-reference");
      await size(720,540);
      await wait(`${submission}?.width === 720 && ${submission}.height === 540`);
      run.largeReference = await sample(mode,"large-reference");
      compare(run.largeReference,run.reference,1);
      assert.equal(run.reference.bytes,run.largeReference.bytes,mode + " charges depth at the initial size");
      const minimum = run.reference.bytes;
      const maximum = minimum + run.reference.extra;
      assert.ok(minimum + 16384 < maximum, "Fixture needs room for a pick and selection outline");
      const budget = Math.floor((minimum + maximum) / 2);
      await open(mode,budget);
      run.compact = await sample(mode,"compact");
      assert.equal(run.compact.compact,true);
      assert.equal(run.compact.extra,0);
      compare(run.compact,run.reference,2);
      await size(596,416);
      await wait(`${submission}?.width === 596 && ${submission}.height === 416`);
      run.shrunk = await sample(mode,"shrunk");
      compare(run.shrunk,run.smallReference,2);
      await size(720,540);
      await wait(`${submission}?.width === 720 && ${submission}.height === 540`);
      run.restored = await sample(mode,"restored");
      compare(run.restored,run.compact,1);
      assert.deepEqual(run.restored.packet,run.compact.packet);
      run.rejection = await ev(`(${declineSelection})(${JSON.stringify(fixture.cube)})`);
      assert.ok(run.rejection.declined && run.rejection.rolledBack);
      assert.deepEqual(run.rejection.boxes,run.restored.boxes);
      run.rollback = await sample(mode,"rollback");
      compare(run.rollback,run.restored,1);
      assert.deepEqual(run.rollback.packet,run.restored.packet);
      assert.deepEqual(run.rollback.picks,run.restored.picks);
      // Retry through the outliner so the project's selection remains the
      // source of truth on subsequent animation frames.
      const tab = name => `[...document.querySelectorAll('[role="tab"]')].find(t=>t.textContent.trim()===${JSON.stringify(name)}).click()`;
      await ev(tab("Scene"));
      const cubeRow = `document.querySelector('[data-object-id="${fixture.cube}"]')`;
      await wait("!!"+cubeRow);
      await ev(cubeRow+".click()");
      await wait(`${submission}?.selectionBoxes.includes(${JSON.stringify(fixture.cube)})`);
      run.retry = await sample(mode,"retry");
      assert.deepEqual(run.retry.boxes,[fixture.cube]);
      assert.equal(run.retry.helperCount,run.restored.helperCount+12);
      compare(run.retry,run.restored,1);
      await ev(tab("Cartography"));
    }
  } finally {
    await ev(`(async () => {
      document.getElementById(${JSON.stringify(style)})?.remove();
      const {Forge3DRuntime:R}=await import("/forge3d-web/index.js");
      if(window.vp15CreateRuntime) R.create=window.vp15CreateRuntime;
    })()`);
    await writeFile(join(out,"polygon-display-lifecycle.json"),JSON.stringify(records,null,2));
  }
  return records;
}
