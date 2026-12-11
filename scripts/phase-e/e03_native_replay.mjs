import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { sha256File } from "../package-windows-inputs.mjs";

const readJson = async path => JSON.parse(await readFile(path, "utf8"));

export function nativeReplays(report, evidence, identity) {
  for (const [field, expected] of Object.entries(identity)) assert.equal(report[field], expected, `Native replay ${field}`);
  const matrix = report.parityMatrix?.releases;
  assert.ok(matrix?.Offline && matrix?.Standard, "Use the completed native and viewport matrix report");
  const assetHashes = new Map();
  const fixtures = new Map();
  function fixture(path) {
    if (!fixtures.has(path)) {
      fixtures.set(path, readJson(path).then(async project => {
        for (const asset of project.assets) {
          const bytes = resolve(dirname(path), asset.path);
          if (!assetHashes.has(bytes)) assetHashes.set(bytes, sha256File(bytes));
          asset.path = await assetHashes.get(bytes);
        }
        return project;
      }));
    }
    return fixtures.get(path);
  }

  return async (edition, profile, label, path, project) => {
    const lane = matrix[edition]?.[profile];
    const original = lane?.scenes[label];
    if (!original?.native || lane.engine?.identity?.wheelSha256 !== identity.candidateWheelSha256) return null;
    assert.equal(await sha256File(original.path), original.originalSha, `${label} saved replay changed`);
    const [before, current] = await Promise.all([fixture(original.path), fixture(path)]);
    assert.deepEqual(current, before, `${label} native replay inputs changed`);
    const dir = join(dirname(evidence), "parity-matrix", edition, profile, label);
    const { native, featureControl } = original;
    const hashes = {
      "still.png": native.files.still,
      "preview.png": native.files.preview,
      ...native.files.stillImages,
      ...native.files["key-0-images"],
      ...native.files["key-1-images"],
      "key-0.png": native.files["key-0"],
      "key-1.png": native.files["key-1"],
      ...(featureControl && { "without-feature.png": featureControl.controlSha }),
      ...(native.files.plate && { "still_plate.png": native.files.plate }),
    };
    await Promise.all(Object.entries(hashes).map(async ([name, expected]) => {
      assert.equal(basename(name), name);
      assert.match(expected, /^[0-9a-f]{64}$/);
      assert.equal(await sha256File(join(dir, name)), expected, `${label} retained ${name}`);
    }));
    assert.deepEqual(native.keyed.map(frame => frame.frame), [0, 1]);
    assert.ok(native.keyed.every(frame => frame.nativeReply?.renderPath === "mapscene" &&
      basename(frame.nativeRequest.output) === `key-${frame.frame}.png` && frame.receipt.sessionId === native.sidecar.sessionId));
    assert.notEqual(native.files["key-0"], native.files["key-1"], `${label} native keys are pixel-identical`);
    if (label === "fuji" || label === "asymmetry") {
      assert.equal(featureControl?.featureSha, native.files.preview);
      assert.notEqual(featureControl.controlSha, featureControl.featureSha);
    }
    if (label === "luxembourg") assert.ok(native.legend?.length === 6 && native.legend.every(count => count >= 30));
    const lowPath = join(dir, "preview-low.png");
    const low = decodePng(await readFile(lowPath));
    assert.deepEqual([low.width, low.height], [project.render.width / 2, project.render.height / 2]);
    const previewLow = { width: low.width, height: low.height, sha256: await sha256File(lowPath) };
    if (native.previewLow.sha256) assert.equal(previewLow.sha256, native.previewLow.sha256);
    return { native: { ...native, previewLow }, featureControl, nativeReplay: { evidence, dir } };
  };
}
