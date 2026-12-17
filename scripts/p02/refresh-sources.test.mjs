import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshSources, refreshTerrainResolve } from "./refresh-sources.mjs";

const record = (...codes) => ({ modules: codes.map((code, index) => ({ code, label: String(index) })) });
for (const codes of [["a", "b", "c"], ["a"], ["a", "c"], ["a", "a"]]) {
  test("refresh rejects changed module inventory " + codes, () => {
    const original = record("a", "b");
    assert.throws(() => refreshSources(original, record(...codes)), /module/i);
    assert.deepEqual(original, record("a", "b"));
  });
}
test("a captured module cannot satisfy two recorded slots", () => {
  assert.throws(() => refreshSources(record("a", "a"), record("a", "b")), /module/i);
});
test("refresh accepts reordered LF-equivalent sources and preserves slots", () => {
  const previous = record("a\r\n", "b");
  assert.deepEqual(refreshSources(previous, record("b", "a\n")), [[0, "0"]]);
  assert.deepEqual(previous, record("a\n", "b"));
});

test("preview resolve requires a captured, non-pick pipeline and remaps its dependencies once", () => {
  const prefix = "wgpu::util::TextureBlitter::";
  const shader = { label: "blit.wgsl", code: "blit" };
  const module = { $ref: "modules:0" };
  const pipeline = { label: prefix + "pipeline", layout: { $ref: "layouts:0" }, vertex: { module },
    fragment: { module, targets: [{ format: "rgba16float" }] } };
  const found = { modules: [shader], groups: [{ label: prefix + "bind_group_layout" }],
    layouts: [{ label: prefix + "pipeline_layout", bindGroupLayouts: [{ $ref: "groups:0" }] }],
    render: [pipeline], picks: [] };
  const record = { modules: [{}, shader], groups: [{}], layouts: [{}], render: [{}], picks: [] };
  for (const change of [{ render: [] }, { picks: ["render:0"] }, { render: [pipeline, pipeline] },
    { render: [{ ...pipeline, layout: { $ref: "layouts:1" } }] }]) {
    assert.throws(() => refreshTerrainResolve(record, { ...found, ...change }));
  }
  refreshTerrainResolve(record, found);
  refreshTerrainResolve(record, found);
  assert.equal(record.render.length, 2);
  assert.equal(record.render[1].vertex.module.$ref, "modules:1");
  assert.equal(record.render[1].fragment.module.$ref, "modules:1");
  assert.equal(record.render[1].layout.$ref, "layouts:1");
  assert.equal(record.layouts[1].bindGroupLayouts[0].$ref, "groups:1");
  assert.deepEqual(record.picks, []);
});
