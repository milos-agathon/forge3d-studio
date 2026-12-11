import assert from "node:assert/strict";

export function terrainProjectionLandmarks(mask, width, height) {
  assert.equal(mask.length, width * height);
  const columns = new Uint8Array(width);
  const rows = new Uint8Array(height);
  for (let index = 0; index < mask.length; index++) {
    if (!mask[index]) continue;
    const x = index % width;
    const y = Math.floor(index / width);
    // Sample an edge at the center of three consecutive foreground pixels.
    // Isolated corner samples stay in the full silhouette comparison.
    if (y > 0 && y + 1 < height && mask[index - width] && mask[index + width]) columns[x] = 1;
    if (x > 0 && x + 1 < width && mask[index - 1] && mask[index + 1]) rows[y] = 1;
  }
  const left = columns.indexOf(1);
  const top = rows.indexOf(1);
  assert.ok(left >= 0 && top >= 0, "Terrain silhouette has no supported edge landmark");
  return [left, columns.lastIndexOf(1), top, rows.lastIndexOf(1)];
}
