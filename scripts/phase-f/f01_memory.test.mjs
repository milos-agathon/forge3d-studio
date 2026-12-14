import assert from "node:assert/strict";
import test from "node:test";
import { boundaries, consumeOffer, verifyMeasuredAdmission } from "./f01_memory.mjs";
import { frameLedger, measuredFramePeak } from "../../src/viewport/frameMemory.ts";
import { resolveBudget } from "../../src/state/performanceProfile.ts";

const offer = (startTime, width, height, attempt=0) => ({startTime,detail:{width,height,attempt,requestedWidth:800,requestedHeight:600}});

test("resize injection follows the fresh offered backing and consumes each offer only once", () => {
  const arm={remaining:3,viewport:[1366,768],at:3,offerCount:1};
  const entries=[offer(2,700,600)];
  assert.equal(consumeOffer(arm,entries,700,600,1366,768),undefined);
  entries.push(offer(4,620,550));
  assert.equal(consumeOffer(arm,entries,620,550,1365,768),undefined);
  assert.equal(consumeOffer(arm,entries,700,600,1366,768),undefined);
  assert.equal(consumeOffer(arm,entries,619,550,1366,768),undefined);
  assert.equal(arm.remaining,3);
  assert.deepEqual(consumeOffer(arm,entries,620,550,1366,768),{...entries[1].detail,offeredAt:4});
  assert.equal(consumeOffer(arm,entries,620,550,1366,768),undefined);
  entries.push(offer(5,438,388,1));
  assert.equal(consumeOffer(arm,entries,438,388,1366,768).attempt,1);
  // A fresh offer with a reset attempt is observable as an extra allocation.
  entries.push(offer(6,620,550,0));
  assert.equal(consumeOffer(arm,entries,620,550,1366,768).attempt,0);
  assert.equal(arm.remaining,0);
});

test("reported memory must agree with the exact ledger, both padded planes and measured old targets", () => {
  const eco=resolveBudget("eco");
  const size={width:414,height:359};
  const limits={webGpu:true,shadowResolution:1024,previousGeneration:92000000,
    retained:{attachments:165000000,cpu:1200000,staging:900000,readback:700000}};
  const ledger=frameLedger(size,eco,limits);
  const actual={attachments:140000000,cpu:3400000,staging:2000000,readback:4000000};
  const peak=measuredFramePeak(ledger,actual,limits.previousGeneration,eco);
  // 414 four-byte pixels pad to 1792 bytes per row. Each of the two planes has 359 rows.
  assert.equal(ledger.staging,643_328);
  assert.equal(ledger.readback,643_328);
  const twoPaddedPlanes=1_286_656;
  const trace={...size,limits,ledger,actual,peak,previousGeneration:limits.previousGeneration,reserved:ledger.total,
    limit:eco.runtimeBytes,readbackBytes:twoPaddedPlanes,report:{peakBytes:200000000,currentBytes:150000000}};
  assert.deepEqual(verifyMeasuredAdmission("webgpu",trace),ledger);
  assert.throws(()=>verifyMeasuredAdmission("webgpu",{...trace,reserved:trace.reserved-1}));
  assert.throws(()=>verifyMeasuredAdmission("webgpu",{...trace,readbackBytes:twoPaddedPlanes-1}),
    /Both padded readback planes need a reservation/);
  assert.throws(()=>verifyMeasuredAdmission("webgpu",{...trace,peak:trace.peak-1}));
  assert.throws(()=>verifyMeasuredAdmission("webgpu",{...trace,report:{...trace.report,peakBytes:eco.runtimeBytes+1}}));
  assert.equal(boundaries().ledgerChecks.length,3);
});

