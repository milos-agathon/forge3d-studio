import test from "node:test";
import assert from "node:assert/strict";
import { viewportHealth } from "./viewportHealth.ts";

function driver() {
  const events = [];
  let now = 0, pending;
  const health = viewportHealth(event => events.push(event), {
    now: () => now,
    schedule: fn => { pending = fn; return 1; },
    cancel: () => { pending = null; },
  });
  return { events, health, advance(ms) { now += ms; }, settle() { now += 400; const fn = pending; pending = null; fn?.(); } };
}

test("a sleeping viewport never looks like a stalled navigation", () => {
  const d = driver();
  d.health.frame("webgpu");
  d.settle();
  assert.deepEqual(d.events, [{ type: "frame", backend: "webgpu", number: 1 }]);
  d.health.moving();
  d.health.frame("webgpu");
  d.health.moving();
  d.settle();
  assert.equal(d.events.at(-1).type, "active", "a pending movement still requires a frame");
  d.health.frame("webgpu");
  d.settle();
  assert.deepEqual(d.events.slice(-2), [{ type: "frame", backend: "webgpu", number: 3 }, { type: "sleeping" }]);
});

test("continuous rendering reports progress without one IPC request per frame", () => {
  const d = driver();
  for (let i = 0; i < 250; i++) {
    d.health.moving();
    d.health.frame("compatibility");
    d.advance(10);
  }
  d.settle();
  assert.equal(d.events.filter(e => e.type === "active").length, 1);
  assert.deepEqual(d.events.filter(e => e.type === "frame").map(e => e.number), [1, 101, 201, 250]);
  assert.equal(d.events.at(-1).type, "sleeping");
});

test("lost GPU flushes the last good frame, then records recovery on the next backend", () => {
  const d = driver();
  d.health.frame("webgpu");
  d.health.frame("webgpu");
  d.health.lost();
  d.health.frame("compatibility");
  d.health.dispose();
  assert.deepEqual(d.events.slice(1, 4), [
    { type: "frame", backend: "webgpu", number: 2 },
    { type: "deviceLost" },
    { type: "frame", backend: "compatibility", number: 3 },
  ]);
  assert.equal(d.events.at(-1).type, "sleeping");
});
