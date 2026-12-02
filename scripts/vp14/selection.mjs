import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function rejectOneSelectionUpload(terrainId) {
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const host = forge3dViewportDiagnostics().terrainViewport;
  const boxes = () => host.diagnosticSubmission.selectionBoxes;
  const previous = boxes();
  const selection = [terrainId];
  const proto = Forge3DRuntime.prototype;
  const upload = proto.setVectorLayers;
  let rejected = 0;
  let admitted = 0;
  try {
    proto.setVectorLayers = function (layers) {
      if (!host.owns(this)) return upload.call(this, layers);
      if (!rejected) {
        rejected++;
        throw Object.assign(new Error("selection upload control"), { code: "RESOURCE_LIMIT_EXCEEDED" });
      }
      const result = upload.call(this, layers);
      admitted++;
      return result;
    };
    const before = window.vp14Layers;
    host.refreshSelection(selection);
    const afterFailure = boxes();
    const displayPreserved = window.vp14Layers === before;
    host.refreshSelection(selection);
    return { previous, afterFailure, displayPreserved, afterRetry: boxes(), rejected, admitted };
  } finally {
    proto.setVectorLayers = upload;
    host.refreshSelection(previous);
  }
}

async function declineOneSelectionFrame(terrainId) {
  const host = forge3dViewportDiagnostics().terrainViewport;
  const previous = host.diagnosticSubmission.selectionBoxes;
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const proto = Forge3DRuntime.prototype, render = proto.render;
  const selection = [terrainId];
  let attempts = 0;
  try {
    proto.render = function () {
      if (host.owns(this) && ++attempts === 1) return false;
      return render.call(this);
    };
    host.refreshSelection(selection);
    const afterDecline = host.diagnosticSubmission.selectionBoxes;
    host.refreshSelection(selection);
    return { afterDecline, afterRetry: host.diagnosticSubmission.selectionBoxes, attempts };
  } finally {
    proto.render = render;
    host.refreshSelection(previous);
  }
}

async function selectionRenderException() {
  const host=forge3dViewportDiagnostics().terrainViewport;
  const mod=await import("/forge3d-web/index.js");
  const proto=mod.Forge3DRuntime.prototype, set=proto.setVectorLayers, render=proto.render;
  const previous=host.display.vectors, oldIds=[...host.diagnosticSubmission.selectionBoxes];
  const priorSelection = host.lastSelection;
  const desired=[host.submitted.ground.id], journal=[];
  let web, assigned=previous, first=true;
  const read = host.diagnosticRuntime;
  const pixels = async () => {
    // Participate in the same read fence as a UI pick. Otherwise a queued
    // animation frame can attempt a scene upload during the native mapAsync.
    const map = await read.track(()=>web.readVectorPickMap({x:0,y:0,width:web.width,height:web.height}));
    await read.idle;
    return new Uint32Array(map.ids);
  };
  const difference=(a,b)=>a.reduce((n,value,i)=>n+(value!==b[i]),0);
  try {
    proto.setVectorLayers=function(packet) {
      const result=set.call(this,packet);
      if(host.owns(this)) {web=this;assigned=packet;journal.push(packet===previous?"original":"replacement");}
      return result;
    };
    proto.render=function() {
      if(host.owns(this)&&first) {first=false;throw Error("selection render exception control");}
      return render.call(this);
    };
    const outcome=host.refreshSelection(desired);
    const boxes=[...host.diagnosticSubmission.selectionBoxes], warning=host.problem, afterException=assigned;
    const uploadsBeforeAck = journal.length;
    host.refreshSelection(priorSelection);
    const warningAfterAck = host.problem ?? null, ackUploads = journal.length - uploadsBeforeAck;
    const actual=await pixels(), then=[...journal];
    web.setVectorLayers(previous);
    const expected=await pixels();
    host.refreshSelection(desired);
    const accepted=await pixels();
    return {oldIds,desired,returnedFalse:outcome===false,boxes,warning,warningAfterAck,ackUploads,uploadsAtFailure:then,
      assignedPriorSet:afterException===previous,displayStillPrior:boxes.join()===oldIds.join(),
      changedPickIdsVsPrior:difference(actual,expected),changedPickIdsVsSuccessfulRetry:difference(actual,accepted),
      size:[web.width,web.height],afterRetry:[...host.diagnosticSubmission.selectionBoxes]};
  } finally { proto.setVectorLayers=set;proto.render=render; if (web && !web.disposed) host.refreshSelection(oldIds); }
}

async function restoreAfterMask() {
  const module = await import("/forge3d-web/index.js");
  const host = forge3dViewportDiagnostics().terrainViewport;
  const { submitted, display } = host, read = host.diagnosticRuntime, lights = host.lights.snapshot();
  const original = { setVectorLayers: display.vectors, setScatterBatches: submitted.scene.batches,
    setMaterials: submitted.scene.materials, setLighting: lights };
  const proto = module.Forge3DRuntime.prototype;
  const setters = Object.fromEntries(Object.keys(original).map(name => [name, proto[name]]));
  const restored = new Set();
  const digest = async () => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await read.readRgba())));
  const before = await digest();
  let rejected = false;
  try {
    for (const [name, set] of Object.entries(setters)) {
      proto[name] = function (input) {
        if (!host.owns(this)) return set.call(this, input);
        if (name === "setVectorLayers" && input === display.vectors && !rejected) {
          rejected = true;
          throw Object.assign(Error("transient vector restore control"), { code: "RESOURCE_LIMIT_EXCEEDED" });
        }
        const result = set.call(this, input);
        if (input === original[name]) restored.add(name);
        return result;
      };
    }
    await read.readObjectMask(module, submitted.ground.id, submitted, lights, display);
    return { before, after: await digest(), rejected, restored: [...restored].sort() };
  } finally { Object.assign(proto, setters); }
}

async function readAtDisplayBudget() {
  const module = await import("/forge3d-web/index.js");
  const host = forge3dViewportDiagnostics().terrainViewport;
  const { submitted, display } = host, lights = host.lights.snapshot(), { scene } = submitted;
  const width = 256, height = 192;
  async function probe(budget) {
    const web = await module.Forge3DRuntime.create(document.createElement("canvas"), {
      width, height, memoryBudgetBytes: budget, devicePixelRatio: 1, clearColor: [0, 0, 0, 0], alphaMode: "premultiplied",
    });
    try {
      web.setTerrain(submitted.terrain.upload.dataset.toTerrainInput());
      web.setCamera(submitted.camera.toInput());
      web.setLighting(lights);
      web.setMaterials(scene.materials);
      web.setScatterBatches(scene.batches);
      web.setVectorLayers(display.vectors);
      if (!web.render()) throw Error("Could not present the budget fixture");
      const before = web.getMemoryReport().currentBytes;
      const read = new host.diagnosticRuntime.constructor(web, module.encodePng);
      const digest = async () => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await read.readRgba())));
      // A second full-frame RGBA capture needs its own staging allocation.
      // The tight control reserves exactly the displayed scene plus one byte.
      const comparePixels = budget === 1024 ** 3;
      const beforePixels = comparePixels ? await digest() : undefined;
      await read.readPixelDepth(module, { ...submitted, width, height }, [1, 1],
        { minimum: .95, maximum: 1, hints: [1] }, display, lights);
      return { budget, before, after: web.getMemoryReport().currentBytes, presented: web.render(),
        beforePixels, afterPixels: comparePixels ? await digest() : undefined };
    } finally { web.dispose(); }
  }
  const control = await probe(1024 ** 3);
  return { control, constrained: await probe(control.before + 1) };
}

// Destroy only the probe's GPUDevice, after the native mapAsync has returned
// its pending promise. Keep the desktop's displayed runtime as a control.
async function interruptNativeRead() {
  const module = await import("/forge3d-web/index.js");
  const host = forge3dViewportDiagnostics().terrainViewport;
  const {submitted, display} = host, lights = host.lights.snapshot();
  const width = 128, height = 96;
  async function open() {
    const canvas = document.createElement("canvas");
    const web = await module.Forge3DRuntime.create(canvas,{width,height,devicePixelRatio:1});
    web.setTerrain(submitted.terrain.upload.dataset.toTerrainInput());
    web.setCamera(submitted.camera.toInput());
    web.setLighting(lights);
    web.setMaterials(submitted.scene.materials);
    web.setScatterBatches(submitted.scene.batches);
    web.setVectorLayers(display.vectors);
    if (!web.render()) throw Error("Could not present device-loss control");
    return {web, device:canvas.getContext("webgpu").getConfiguration().device};
  }
  const digest = async web => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await web.readRgba())));
  const results = [];
  for (const action of ["destroy","dispose"]) {
    const {web,device} = await open();
    const before = await digest(web), create = device.createBuffer;
    let pending = false, uploadsAfterLoss = 0, presentedAfterLoss = 0;
    try {
      device.createBuffer = function(desc) {
        const buffer = create.call(this,desc);
        if (desc.usage & GPUBufferUsage.MAP_READ) {
          const map = buffer.mapAsync;
          buffer.mapAsync = function(...args) {
            const result = map.apply(this,args);
            if (!pending) {
              pending = true;
              queueMicrotask(() => action==="destroy" ? device.destroy() : web.dispose());
            }
            return result;
          };
        }
        return buffer;
      };
      for (const name of ["setVectorLayers","setScatterBatches","setMaterials","setLighting","render"]) {
        const method = web[name];
        web[name] = function(...args) {
          if (pending) {
            if (name==="render") presentedAfterLoss++;
            else uploadsAfterLoss++;
          }
          return method.apply(this,args);
        };
      }
      const read = new host.diagnosticRuntime.constructor(web,module.encodePng,undefined,undefined,undefined,device);
      const outcome = await read.readObjectMask(module,submitted.ground.id,{...submitted,width,height},lights,display)
        .then(()=>"completed",error=>String(error));
      const lost = action==="destroy" ? (await device.lost).reason : undefined;
      await read.idle;
      const replacement = await open();
      try {
        results.push({action,pending,lost,outcome,uploadsAfterLoss,presentedAfterLoss,
          before,after:await digest(replacement.web),differentDevice:replacement.device!==device});
      } finally { replacement.web.dispose(); }
    } finally { delete device.createBuffer; if (!web.disposed) web.dispose(); }
  }
  return results;
}

async function orbitWithRejectedBox() {
  const diagnostics = forge3dViewportDiagnostics(), host = diagnostics.terrainViewport;
  const { Forge3DRuntime } = await import("/forge3d-web/index.js");
  const proto = Forge3DRuntime.prototype, upload = proto.setVectorLayers;
  const originalSelection = host.diagnosticSubmission.selectionBoxes;
  host.refreshSelection([]);
  const sceneWithoutBox = host.display.vectors.snapshot().layers;
  const maps = layers => layers.filter(layer => layer.name !== "Studio helpers").map(layer => layer.name);
  const originalMaps = maps(sceneWithoutBox), icons = host.icons.features.length;
  const before = host.diagnosticSubmission.sequence;
  let rejected = 0;
  try {
    proto.setVectorLayers = function (input) {
      const helpers = input?.snapshot().layers.find(layer => layer.name === "Studio helpers");
      if (host.owns(this) && helpers?.features.length > icons) {
        rejected++;
        throw Object.assign(Error("optional outline exceeds the display budget"), { code: "RESOURCE_LIMIT_EXCEEDED" });
      }
      return upload.call(this, input);
    };
    host.refreshSelection(originalSelection);
    diagnostics.setOrbitPose([0, 14, .06], [0, 0, 0]);
    for (let frame = 0; frame < 90; frame++) {
      await new Promise(requestAnimationFrame);
      if (host.diagnosticSubmission?.sequence > before || !host.diagnosticSubmission) break;
    }
    return { originalMaps, currentMaps: maps(window.vp14Layers), before, after: host.diagnosticSubmission?.sequence,
      rejected, boxes: host.diagnosticSubmission?.selectionBoxes, warning: host.problem };
  } finally {
    proto.setVectorLayers = upload;
    diagnostics.setOrbitPose([0, 14, .05], [0, 0, 0]);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }
}

export async function checkSelectionAdmission(cdp, cubeId, terrainId) {
  const evidence = await cdp.evaluate(`(${rejectOneSelectionUpload})(${JSON.stringify(terrainId)})`);
  assert.deepEqual(evidence.previous, [cubeId]);
  assert.equal(evidence.rejected, 1);
  assert.deepEqual(evidence.afterFailure, evidence.previous);
  assert.ok(evidence.displayPreserved);
  assert.equal(evidence.admitted, 1);
  assert.deepEqual(evidence.afterRetry, [terrainId]);
  evidence.declinedFrame = await cdp.evaluate(`(${declineOneSelectionFrame})(${JSON.stringify(terrainId)})`);
  assert.deepEqual(evidence.declinedFrame.afterDecline, [cubeId]);
  assert.deepEqual(evidence.declinedFrame.afterRetry, [terrainId]);
  assert.equal(evidence.declinedFrame.attempts, 3);
  evidence.selectionException = await cdp.evaluate(`(${selectionRenderException})()`);
  const exception = evidence.selectionException;
  assert.ok(exception.returnedFalse && exception.displayStillPrior && exception.assignedPriorSet);
  assert.match(exception.warning, /^Selection outline unavailable · /);
  assert.equal(exception.warningAfterAck, null);
  assert.equal(exception.ackUploads, 0);
  assert.equal(exception.changedPickIdsVsPrior, 0);
  assert.ok(exception.changedPickIdsVsSuccessfulRetry > 0);
  assert.deepEqual(exception.afterRetry, [terrainId]);
  evidence.maskRestore = await cdp.evaluate(`(${restoreAfterMask})()`);
  assert.equal(evidence.maskRestore.rejected, true);
  assert.deepEqual(evidence.maskRestore.restored, ["setLighting", "setMaterials", "setScatterBatches", "setVectorLayers"]);
  assert.deepEqual(evidence.maskRestore.after, evidence.maskRestore.before);
  evidence.depthBudget = await cdp.evaluate(`(${readAtDisplayBudget})()`);
  for (const probe of Object.values(evidence.depthBudget)) {
    assert.equal(probe.after, probe.before);
    assert.equal(probe.presented, true);
    assert.deepEqual(probe.afterPixels, probe.beforePixels);
  }
  evidence.interruptedReads = await cdp.evaluate(`(${interruptNativeRead})()`);
  for (const interrupted of evidence.interruptedReads) {
    assert.ok(interrupted.pending && interrupted.differentDevice);
    assert.notEqual(interrupted.outcome,"completed",interrupted.action);
    if (interrupted.action === "destroy") assert.equal(interrupted.lost,"destroyed");
    assert.equal(interrupted.uploadsAfterLoss,0,JSON.stringify(interrupted));
    assert.equal(interrupted.presentedAfterLoss,0);
    assert.deepEqual(interrupted.after,interrupted.before);
  }
  evidence.optionalOutline = await cdp.evaluate(`(${orbitWithRejectedBox})()`);
  const outline = evidence.optionalOutline;
  assert.ok(outline.rejected >= 2 && outline.after > outline.before, JSON.stringify(outline));
  assert.match(outline.warning, /Selection outline unavailable/);
  assert.deepEqual(outline.boxes, []);
  assert.ok(outline.originalMaps.length);
  assert.deepEqual(outline.currentMaps, outline.originalMaps);
  return evidence;
}

export async function checkClippedAllocation({ out, fixture, ev, wait, open, eye, raf }) {
  const project = JSON.parse(await readFile(fixture.ridge));
  for (const object of project.scene.objects) object.visible = object.kind.type === "terrain";
  const layer = project.cartography.find(layer => layer.id === fixture.survey.id);
  layer.name = "Exterior";
  layer.visible = false;
  project.cartography = [layer];
  const asset = project.assets.find(asset => asset.id === layer.asset);
  const geographic = JSON.parse(await readFile(asset.path));
  geographic.features = [geographic.features[0]];
  geographic.features[0].geometry.coordinates = [[400300, 4100010], [400310, 4100010]];
  const contents = JSON.stringify(geographic);
  Object.assign(asset, { name: "Exterior.geojson", path: join(out, "Exterior.geojson"), byteSize: Buffer.byteLength(contents) });
  await writeFile(asset.path, contents);
  const path = join(out, "clipped.studio3d");
  await writeFile(path, JSON.stringify(project));
  const budget = 16_590_718, host = "forge3dViewportDiagnostics().terrainViewport";
  await ev(`(async () => {
    const { Forge3DRuntime } = await import("/forge3d-web/index.js");
    const create = Forge3DRuntime.create;
    window.restoreClippedBudget = () => { Forge3DRuntime.create = create; };
    Forge3DRuntime.create = function (canvas, options) { return create.call(this, canvas, { ...options, memoryBudgetBytes: ${budget} }); };
  })()`);
  const sample = () => ev(`(async () => {
    const host = ${host}, read = host.diagnosticRuntime;
    const report = read.getMemoryReport();
    const pixels = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await read.readRgba())));
    return { bytes: report.currentBytes, budget: report.budgetBytes, pixels, vectors: !!host.display.vectors };
  })()`);
  try {
    await open(path);
    await wait(`${host}.diagnosticSubmission?.visibleIds.length === 1 && !${host}.display?.vectors`);
    await ev(raf);
    const off = await sample();
    assert.equal(off.budget, budget);
    await eye("Exterior");
    await wait('geometryCalls.some(c => c.args.vectorPath?.endsWith("Exterior.geojson") && c.body.lines.length === 1)');
    await ev(raf);
    await wait(`!!${host}.diagnosticSubmission`);
    const on = await sample();
    assert.deepEqual(on, off, "A fully clipped line must leave terrain pixels, vector allocations and memory unchanged");
    return { off, on };
  } finally { await ev("restoreClippedBudget()"); }
}
