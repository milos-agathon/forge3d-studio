import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { compileVectorPacket } from "../../node_modules/@forge3d/web/dist/vector-geometry.js";
import { VectorLayers } from "../../node_modules/@forge3d/web/dist/vector-layers.js";

const snapshot = layer => {
  const layers = new VectorLayers();
  layers.add({ name: "layer", ...layer });
  return layers.snapshot();
};
let dir, parent;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "p04-vector-rows-"));
  const tar = gunzipSync(await readFile(new URL("../../vendor/forge3d-web/forge3d-web-d0569a15-vp26-studio.tgz", import.meta.url)));
  for (let at = 0; tar[at];) {
    const field = (start, length) => tar.subarray(at + start, at + start + length).toString().split("\0")[0];
    const name = field(0, 100), size = parseInt(field(124, 12), 8), data = tar.subarray(at + 512, at + 512 + size);
    if (/^package\/(package\.json|dist\/.*\.js)$/.test(name)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), data);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  parent = await import(pathToFileURL(join(dir, "package/dist/vector-geometry.js")).href);
});
after(() => rm(dir, { recursive: true, force: true }));

test("vertex rows equal the parent runtime's arrays for every feature kind", () => {
  let seed = 7, rows = 0;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const point = () => [random() * 20 - 10, random() * 4, random() * 20 - 10];
  const terrain = { width: 24, height: 24, heights: Float32Array.from({ length: 576 }, random), spacing: [1, 1], domain: [0, 1], exaggeration: 3 };
  for (let n = 0; n < 240; n++) {
    const kind = n % 4, features = Array.from({ length: 6 }, (_, i) => {
      const id = i ? i + 1 : 0xfffffffe;
      if (kind === 0) return { id, kind: "point", position: point() };
      if (kind === 1) return { id, kind: "line", positions: Array.from({ length: 2 + Math.floor(random() * 6) }, point) };
      const [x, y, z] = point(), ring = [[x, y, z], [x + 2, y, z], [x + 2, y, z + 2], [x, y, z + 2]];
      return { id, kind: "polygon", rings: [ring], ...(kind === 3 ? { shadedVertices: Float32Array.from({ length: 36 }, random) } : {}) };
    });
    const style = { color: [random(), random(), random(), .2 + random() * .8], opacity: .3 + random() * .7, lineWidth: .5 + random() * 6,
      pointSize: 1 + random() * 20, cap: ["butt", "square", "round"][n % 3], join: ["bevel", "miter", "round"][n % 5 % 3],
      shape: n % 3 ? "circle" : "sphere", drape: kind !== 3 && n % 8 < 4, depthBias: .01 + random(), extrusion: kind === 2 && n % 3 === 0 ? 2 : 0 };
    const input = snapshot({ style, features });
    const { vertices: expected, ...header } = parent.compileVectorPacket(input, terrain);
    const { vertices, ...rest } = compileVectorPacket(input, terrain);
    assert.equal(vertices.length, expected.length);
    assert.deepStrictEqual([...vertices], expected);
    assert.deepStrictEqual(rest, header);
    rows += expected.length;
  }
  assert.ok(rows > 100_000, `${rows} rows`);
});

test("rows can be read twice, and release empties them", () => {
  const { vertices } = compileVectorPacket(snapshot({ features: [{ id: 1, kind: "point", position: [1, 2, 3] }] }));
  const first = [...vertices];
  assert.deepEqual([first.length, vertices.length, first[0].length], [6, 6, 32]);
  first[0][0] = 99;
  assert.equal([...vertices][0][0], 1);
  vertices.release();
  vertices.release();
  assert.deepEqual([vertices.length, [...vertices]], [0, []]);
});
