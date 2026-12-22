import { checkDenseRenderer } from "./renderer-evidence.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
const dir = process.argv[2];
const rows = JSON.parse(await readFile(join(dir, "dense.json")));
assert.ok(rows.length);
for (const row of rows) {
  checkDenseRenderer(row);
  const initial = row.picks.filter(p => p.pose === "initial").map(p => p.target).sort();
  for (const pose of ["initial", "after-orbit", "after-zoom"]) {
    const picks = row.picks.filter(p => p.pose === pose);
    assert.equal(new Set(picks.map(p => p.target)).size, 5, row.id + " " + pose);
    assert.deepEqual(picks.map(p => p.target).sort(), initial);
    assert.deepEqual(picks.map(p => p.material).sort(), ["alpha-blended", "opaque", "opaque", "opaque", "transmissive"]);
    for (const pick of picks) {
      assert.ok(pick.ok && pick.pixels >= 30 && pick.answeredMs != null && pick.answeredMs <= 10000);
      assert.equal(pick.fresh, pick.target);
      assert.deepEqual(pick.selection, [pick.target]);
      assert.ok((await readFile(join(dir, row.id, "pick-" + (row.picks.indexOf(pick) + 1) + ".png"))).length);
    }
  }
  // Verify the exported assets too. A mixed-material selection would not
  // prove that either transparent pick hit the intended material.
  const fixture = join(dir, "fixture");
  const project = JSON.parse(await readFile(join(fixture, "dense.studio3d")));
  for (const kind of ["alpha-blended", "transmissive"]) {
    const ids = new Set(row.picks.filter(p => p.material === kind).map(p => p.target));
    assert.equal(ids.size, 1);
    const object = project.scene.objects.find(o => ids.has(o.id));
    const asset = project.assets.find(a => a.id === object.kind.source.asset);
    const bytes = await readFile(join(fixture, asset.path));
    const gltf = JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12)));
    assert.equal(gltf.materials.length, 1);
    assert.equal(gltf.meshes[0].primitives[0].material, 0);
    const material = gltf.materials[0];
    if (kind === "alpha-blended") {
      assert.equal(material.alphaMode, "BLEND");
      const alpha = material.pbrMetallicRoughness.baseColorFactor[3];
      assert.ok(alpha > 0 && alpha < 1);
    } else assert.ok(material.extensions.KHR_materials_transmission.transmissionFactor > 0);
  }
  console.log(row.id, row.summary.picks);
}
