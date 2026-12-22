import assert from "node:assert/strict";
import { test } from "node:test";
import { ReplacedTextures } from "./deviceCalls.ts";

function fakeDevice() {
  const made = [];
  return { made, createTexture({ label }) {
    const texture = { label, destroyed: 0, destroy() { this.destroyed++; } };
    made.push(texture);
    return texture;
  } };
}

test("a replaced texture is destroyed once its replacement is committed", () => {
  const device = fakeDevice(), native = device.createTexture, textures = new ReplacedTextures();
  const replace = () => textures.track(device, "shadow-", () => {
    device.createTexture({ label: "shadow-depth" });
    device.createTexture({ label: "shadow-moments" });
    device.createTexture({ label: "height-map" });
    return "set";
  });
  assert.equal(replace(), "set");
  assert.deepEqual(device.made.map(t => t.destroyed), [0, 0, 0]);
  replace(); replace();
  assert.deepEqual(device.made.map(t => t.destroyed), [1, 1, 0, 1, 1, 0, 0, 0, 0]);
  assert.equal(device.createTexture, native, "the device is only observed during the call");
});

test("the old texture lives until the call that replaces it has finished", () => {
  const device = fakeDevice(), textures = new ReplacedTextures();
  const make = () => device.createTexture({ label: "capture-color" });
  textures.track(device, "capture-", make);
  textures.track(device, "capture-", () => { make(); assert.equal(device.made[0].destroyed, 0); });
  assert.equal(device.made[0].destroyed, 1);
});

test("textures stay live when nothing replaced them or the call failed", () => {
  const device = fakeDevice(), native = device.createTexture, textures = new ReplacedTextures();
  const make = () => device.createTexture({ label: "shadow-depth" });
  textures.track(device, "shadow-", make);
  // The runtime queues the change while a readback is in progress.
  textures.track(device, "shadow-", () => {});
  // A readback owns textures with the same labels and is not tracked.
  make();
  const refused = new Error("refused");
  assert.throws(() => textures.track(device, "shadow-", () => { make(); throw refused; }), error => error === refused);
  assert.deepEqual(device.made.map(t => t.destroyed), [0, 0, 0]);
  assert.equal(device.createTexture, native);
  textures.track(device, "shadow-", make);
  assert.deepEqual(device.made.map(t => t.destroyed), [1, 0, 0, 0]);
});

test("a new runtime starts without the previous one's textures", () => {
  const device = fakeDevice(), textures = new ReplacedTextures();
  const make = () => device.createTexture({ label: "shadow-depth" });
  textures.track(device, "shadow-", make);
  textures.reset();
  textures.track(device, "shadow-", make);
  assert.deepEqual(device.made.map(t => t.destroyed), [0, 0]);
  assert.equal(textures.track(undefined, "shadow-", () => 7), 7);
});
