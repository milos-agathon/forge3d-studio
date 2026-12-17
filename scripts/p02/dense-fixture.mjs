import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { binaryGltf } from "../vp13/fixture.mjs";

// The four imported sets each have a single selection ID for nine boxes.
// Give two existing pick cubes exclusive materials so a hit on an opaque
// sibling cannot satisfy the transparent checks. Keep the 41 IDs and grid.
export async function denseFixture(source, dir) {
  const project = JSON.parse(await readFile(source, "utf8"));
  const targets = JSON.parse(await readFile(join(dirname(source), "picks.json"), "utf8"));
  const objects = project.scene.objects;
  const byName = name => objects.find(o => o.name === name);
  await mkdir(dir, { recursive: true });
  const asset = project.assets.find(a => a.path === "transparent.glb");
  const path = join(dirname(source), asset.path);
  await copyFile(path, join(dir, asset.path));
  const glb = await readFile(path);
  const end = 20 + glb.readUInt32LE(12);
  const model = JSON.parse(glb.toString("utf8", 20, end));
  const data = glb.subarray(end + 8);

  // Exchange like shapes to bring the three off-screen targets into view
  // at all three original camera poses. Use widely separated saturated hues.
  const layout = [
    ["Pick 8", null, [1,0,0], "opaque"],
    ["Pick 11", "Block 21", [0,1,0], "alpha-blended"],
    ["Pick 22", null, [0,1,1], "opaque"],
    ["Pick 26", "Block 14", [1,0,1], "opaque"],
    ["Pick 29", "Block 15", [0,0,1], "transmissive"],
  ];
  for (const [name, swap, baseColor, material] of layout) {
    const object = byName(name);
    if (swap) {
      const other = byName(swap);
      [other.transform, object.transform] = [object.transform, other.transform];
    }
    const target = targets.find(t => t.id === object.id);
    Object.assign(target, { baseColor, material });
    if (material === "opaque") {
      object.kind.material.baseColor = baseColor;
      continue;
    }
    const blend = material === "alpha-blended";
    const surface = structuredClone(model.materials.find(m => blend ? m.alphaMode === "BLEND"
      : m.extensions?.KHR_materials_transmission?.transmissionFactor > 0));
    surface.pbrMetallicRoughness.baseColorFactor = [...baseColor, blend ? .65 : 1];
    if (!blend) surface.extensions.KHR_materials_transmission.transmissionFactor = .55;
    const bytes = binaryGltf({ ...model, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, scale: [2,2,2] }],
      meshes: [model.meshes[0]], materials: [surface] }, data);
    const file = material + ".glb";
    const id = blend ? "be4387cd-4371-4ad7-8715-dc842ee29b98" : "423fbfc0-3d75-4af8-b6a4-60d90abb9db5";
    project.assets.push({ id, name: file, path: file, kind: "glb", byteSize: bytes.length });
    await writeFile(join(dir, file), bytes);
    object.kind.source = { type: "gltf", asset: id, node: null };
    object.kind.material.baseColor = [1,1,1];
  }
  const scene = join(dir, "dense.studio3d");
  await writeFile(scene, JSON.stringify(project, null, 1));
  await writeFile(join(dir, "picks.json"), JSON.stringify(targets, null, 1));
  return { scene, targets };
}
