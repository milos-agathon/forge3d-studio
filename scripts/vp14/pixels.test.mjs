import assert from "node:assert/strict";
import { test } from "node:test";
import { rgbaPng } from "../vp13/fixture.mjs";
import { assertCrossing, assertOblique, profile, strokeWidth } from "./pixels.mjs";

function frame(values) {
  return rgbaPng(values.map(v=>[[v,0,0,255],[v,0,0,255]]));
}

const ground=frame([0,0,0,0,0]);
const line=frame([0,0,200,0,0]);

test("every sample coordinate must be inside both registered frames",()=>{
  assert.equal(profile(line,ground,[0,2],1).peak,200);
  for(const point of [[2,1],[-1,2],[0,7],[0,0],[NaN,2]]) {
    assert.throws(()=>profile(line,ground,point,1),/outside/);
  }
  assert.throws(()=>profile(line,frame([0,0,0]),[0,1],1),/height/);
});

test("stroke width requires a signal and both half-contrast crossings",()=>{
  assert.equal(strokeWidth(line,ground,[0,2],2).width,1);
  assert.throws(()=>strokeWidth(ground,ground,[0,2],2),/visible stroke/);
  assert.throws(()=>strokeWidth(frame([200,200,200,0,0]),ground,[0,2],2),/crossing/);
});

test("crossing rejects a missing or isolated stroke in either order", () => {
  const blueShaft = [81,69,190];
  const capture = cross => ({cross, blueShaft});
  const ground = {cross:[129,137,142], blueShaft:[129,137,142]};
  for (const [opacity,red,topBlue,topRed] of [
    [.5,[192,96,86],[112,47,162],[168,61,110]],
    [1,[255,53,30],[144,27,134],[255,53,30]],
  ]) {
    const row = {opacity,ground,blueOnly:capture(blueShaft),redOnly:capture(red),
      blueTop:capture(topBlue),redTop:capture(topRed)};
    assertCrossing(row);
    for (const rgb of [[],[1,2],Array(3),[9,NaN,3],[0,0,256]]) {
      assert.throws(() => assertCrossing({...row,blueTop:capture(rgb)}), /RGB bytes/);
    }
    for (const wrong of [ground.cross, red, blueShaft]) {
      assert.throws(() => assertCrossing({...row,blueTop:capture(wrong)}), /Blue above red/);
    }
    assert.throws(() => assertCrossing({...row,redTop:capture(ground.cross)}), /Red above blue/);
  }
});

test("oblique gates require both categories, the uncategorised swatch and the reverse occlusion", () => {
  const blank = {peak:0};
  const trail = {peak:110,colour:[229,216,100]}, water = {peak:75,colour:[198,220,226]};
  const fallback = {peak:130,colour:[254,99,227]};
  const south = {trail,water:blank,fallback,gap:blank};
  const north = {water,trail:blank,fallback:blank,gap:blank};
  assertOblique(south,true,["gap"],"south");
  assertOblique(north,false,["gap"],"north");
  assert.throws(()=>assertOblique({...south,trail:{peak:234,colour:[255,0,0]}},true,["gap"],"south"),/trail/);
  assert.throws(()=>assertOblique({...south,fallback:blank},true,["gap"],"south"),/fallback/);
  assert.throws(()=>assertOblique({...north,fallback},false,["gap"],"north"),/fallback/);
});
