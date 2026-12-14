import { test } from "node:test";
import assert from "node:assert/strict";
import { downloadLabel } from "./starterDownload.ts";

const preset = { id: "swiss", available: false, downloadBytes: 29156558 };
test("a starter keeps its missing-data reason and number keys cannot open a scene mid-transfer",async()=>{
  const {starterTitle,starterDigit}=await import("./starterDownload.ts");
  const row={...preset,description:"Alpine relief",reason:"Data missing"};
  assert.equal(starterTitle(row),"Alpine relief · Data missing");
  assert.equal(starterTitle({...row,available:true}),"Alpine relief");
  for(let n=1;n<=6;n++){
    assert.equal(starterDigit({key:String(n)},true),undefined);
    assert.equal(starterDigit({key:String(n),isComposing:true},false),undefined);
    assert.equal(starterDigit({key:String(n),repeat:true},false),undefined);
    assert.equal(starterDigit({key:String(n)},false),n-1);
  }
  for(const key of ["0","7","F1"," ","1.5"])assert.equal(starterDigit({key},false),undefined);
});
test("only missing, downloadable starters advertise a transfer", () => {
  assert.equal(downloadLabel(undefined, null), "");
  assert.equal(downloadLabel({ ...preset, available: true }, null), "");
  assert.equal(downloadLabel({ ...preset, downloadBytes: null }, null), "");
  assert.equal(downloadLabel(preset, null), "Download 27.8 MiB");
  assert.equal(downloadLabel({ ...preset, reason: "Elevation file missing" }, null),
    "Download 27.8 MiB · Elevation file missing");
});
test("progress belongs to the selected starter and a retry shows the remaining size", () => {
  assert.equal(downloadLabel(preset, { id: "swiss", pending: true }), "Downloading…");
  assert.equal(downloadLabel(preset, { id: "bryce", pending: true }), "Download 27.8 MiB");
  assert.equal(downloadLabel({ ...preset, downloadBytes: 524288 }, { id: "swiss", pending: false }), "Download 0.5 MiB");
});
