import { execFileSync } from "node:child_process";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import assert from "node:assert/strict";

export function rgbAt(frame, [cx, cy]) {
  const x = Math.floor(cx), y = Math.floor(cy);
  assert.ok(x >= 0 && y >= 0 && x < frame.width && y < frame.height,
    `Sample (${cx}, ${cy}) outside ${frame.width} Ã— ${frame.height}`);
  const i = 4 * (y * frame.width + x);
  const rgb = Array.from(frame.data.subarray(i, i + 3));
  requireRgb(rgb, `Sample (${x}, ${y})`);
  return rgb;
}

export function registeredFrames(on, off) {
  const frames = [on, off].map(decodePng);
  assert.equal(frames[0].width, frames[1].width, "Paired frame widths");
  assert.equal(frames[0].height, frames[1].height, "Paired frame heights");
  return frames;
}

// Source-over is affine in the background. The isolated captures give the
// two source contributions at the very same pixel, including display transfer.
function requireRgb(rgb, label) {
  assert.ok(Array.isArray(rgb) && rgb.length === 3 && [0,1,2].every(i =>
    Number.isInteger(rgb[i]) && rgb[i] >= 0 && rgb[i] <= 255), label + " requires three RGB bytes");
}

export function assertOblique(pixels, south, exterior, label) {
  const visible = south ? {trail:[236,221,98],fallback:[254,99,226]} : {water:[203,225,232]};
  for (const [key,expected] of Object.entries(visible)) {
    const {peak,colour} = pixels[key];
    requireRgb(colour, label + " " + key);
    assert.ok(peak > 35 && colour.every((v,i) => Math.abs(v-expected[i]) <= 10),
      label + " " + key + " measured " + colour + ", expected " + expected);
  }
  for (const key of [...(south ? ["water"] : ["trail","fallback"]), ...exterior]) {
    assert.equal(pixels[key].peak, 0, label + " " + key + " hidden or clipped");
  }
}

export function assertCrossing({blueTop, redTop, blueOnly, redOnly, ground, opacity}) {
  for (const [name,frame] of Object.entries({blueTop,redTop,blueOnly,redOnly,ground})) {
    requireRgb(frame.cross, name + " crossing");
    requireRgb(frame.blueShaft, name + " shaft");
  }
  const check = (actual, expected, label) => assert.ok(
    actual.every((value, i) => Math.abs(value - expected[i]) <= 3),
    `${label} measured ${actual}, expected ${expected}`);
  assert.ok(redOnly.cross[0] > ground.cross[0] + 20, "Isolated red crossing");
  assert.ok(blueOnly.cross[2] > ground.cross[2] + 15 &&
    blueOnly.cross[0] < ground.cross[0] - 20, "Isolated blue crossing");
  for (const frame of [blueTop, redTop, blueOnly]) {
    assert.ok(frame.blueShaft[2] > ground.blueShaft[2] + 15 &&
      frame.blueShaft[0] < ground.blueShaft[0] - 20, "Isolated blue shaft");
    check(frame.blueShaft, blueOnly.blueShaft, "Blue shaft away from the crossing");
  }
  check(blueTop.cross, blueOnly.cross.map((b,i) => b + 0.5 * (redOnly.cross[i] - ground.cross[i])), "Blue above red");
  check(redTop.cross, redOnly.cross.map((r,i) => r + (1-opacity) * (blueOnly.cross[i] - ground.cross[i])), "Red above blue");
}

// Count continuous bands across a strip of flat terrain away from labels and crossings.
export function gridBands(frames, vertical) {
  const {width, height} = frames[0];
  const count = vertical ? width : height;
  const start = Math.round(vertical ? height * 295 / 675 : width * 330 / 900);
  const end = Math.round(vertical ? height * 400 / 675 : width * 421 / 900);
  const bands = [];
  for (let position = 0; position < count; position++) {
    let hits = 0;
    for (let along = start; along < end; along++) {
      const offset = 4 * (vertical ? along * width + position : position * width + along);
      if ([0, 1, 2].some(c => Math.abs(frames[0].data[offset+c] - frames[1].data[offset+c]) > 10)) hits++;
    }
    if (hits <= (end-start)*0.9) continue;
    const last = bands.at(-1);
    if (last && last[1] === position-1) last[1] = position;
    else bands.push([position,position]);
  }
  return bands;
}

export function profile(on, off, [cx,cy], radius=9) {
  const frames=registeredFrames(on,off);
  assert.ok(Number.isSafeInteger(radius) && radius >= 0, "Invalid profile radius");
  const rows=[];
  for (let dy=-radius;dy<=radius;dy++) {
    const y=Math.floor(cy)+dy;
    const colors=frames.map(f=>rgbAt(f,[cx,y]));
    rows.push({y,on:colors[0],off:colors[1],contrast:Math.hypot(...colors[0].map((v,i)=>v-colors[1][i]))});
  }
  const peak=Math.max(...rows.map(r=>r.contrast)), center=rows.findIndex(r=>r.contrast===peak);
  let left=center,right=center;
  while(left>0 && rows[left-1].contrast>=peak/2) left--;
  while(right<rows.length-1 && rows[right+1].contrast>=peak/2) right++;
  if (!peak) return {rows,peak,width:0};
  if (!left || right+1===rows.length) return {rows,peak,colour:rows[center].on,width:null};
  const crossing=(a,b)=>(peak/2-a.contrast)/(b.contrast-a.contrast)+a.y;
  return {rows,peak,colour:rows[center].on,width:crossing(rows[right],rows[right+1])-crossing(rows[left-1],rows[left])};
}

export function strokeWidth(on, off, point, radius=9) {
  const measured=profile(on,off,point,radius);
  assert.ok(measured.peak>55,"Expected a visible stroke in the width profile");
  assert.ok(Number.isFinite(measured.width) && measured.width>0,"Missing half-contrast crossing");
  return measured;
}

export function annotate(on,off,destination,title,points) {
  execFileSync(process.env.FORGE3D_STUDIO_PYTHON??"python",["-c",`
from PIL import Image,ImageDraw
import sys,json
images=[Image.open(p).convert('RGB') for p in sys.argv[1:3]]
points=json.loads(sys.argv[5])
out=Image.new('RGB',(max(380,len(points)*80),178),'white')
d=ImageDraw.Draw(out)
d.text((4,2),sys.argv[4],fill='black')
for i,(label,(x,y)) in enumerate(points.items()):
    for j,img in enumerate(images):
        tile=img.crop((int(x)-15,int(y)-12,int(x)+15,int(y)+12)).resize((60,48),Image.Resampling.NEAREST)
        pos=(i*80+4,38+j*66)
        out.paste(tile,pos)
        d.text((pos[0],pos[1]+48),['layer on','layer off'][j],fill='black')
    d.text((i*80+4,20),label,fill='black')
out.save(sys.argv[3])
`,on,off,destination,title,JSON.stringify(points)]);
}
