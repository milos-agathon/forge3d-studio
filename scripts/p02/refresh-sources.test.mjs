import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshSources } from "./refresh-sources.mjs";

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
