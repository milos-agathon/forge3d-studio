// Check the cache policy in the Python child that actually renders for the packaged shell.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { sha256File } from "../package-windows-inputs.mjs";
import { watchAllocation } from "../phase-e/e05_host.mjs";
import { applicationMemory } from "../phase-e/stats.mjs";
import { runDesktop, stamp } from "./desktop_probe.mjs";
import { visible } from "./f01_camera.mjs";

function header(status) {
  const match = status.diagnostics.findLast(line => line.startsWith("overlay cache generation="))
    ?.match(/^overlay cache generation=(\d+) low_ram=(true|false) entries=(\d+) bytes=(\d+)$/);
  if (!match) return null;
  return { generation: Number(match[1]), lowRam: match[2] === "true",
    maxEntries: Number(match[3]), maxBytes: Number(match[4]) };
}

await runDesktop("3.9 render cache transport and reuse", async api => {
  const { native, data, app, output, workspace, state, submit, wait } = api;
  const engine = await native("forge3d_probe", { force:false });
  assert.equal(engine.readiness, "verified");
  assert.equal(engine.identity.wheelSha256, data.wheelSha256);
  assert.equal(engine.software, false);
  data.adapter = engine.identity.adapter;
  const allocations = watchAllocation(app.pid);
  const status = () => native("render_status");
  const policy = lowRam => native("render_policy", { lowRam, reserved:false });
  try {
    await submit("new bryce");
    await visible(api);
    await submit("size 1024 768");
    const scene = await state();
    data.scene = stamp(scene);
    data.highEpoch = await policy(false);
    await wait(() => allocations.samples.length >= 2, 30000);
    const begin = Date.now();

    async function render(label, lowRam, switchWhileRendering = false) {
      const path = join(workspace, label + ".png");
      const record = { label, start:Date.now(), before:await status() };
      data.observations.push(record);
      let finished = false;
      const task = native("render_still", { path, view:null, sessionId:scene.sessionId,
        expectedSequence:scene.projectSequence, expectedEngineFingerprint:engine.identity.fingerprint,
        exclusive:true, jobId:"cache-" + label, requestId:"request-" + label })
        .then(result => ({ result }), error => ({ error }))
        .finally(() => { finished = true; });
      if (switchWhileRendering) {
        const ready = await wait(async () => {
          assert.equal(finished, false, "The render must still be outstanding when policy changes");
          const current = await status();
          return current.running && current.pid && header(current) ? current : null;
        }, 100000);
        record.beforeSwitch = ready;
        assert.equal(header(ready).lowRam, false);
        record.newEpoch = await policy(true);
        assert.equal(finished, false, "The policy acknowledgement must arrive before the first still");
        assert.ok(record.newEpoch > data.highEpoch);
        record.afterSwitch = await status();
        assert.equal(record.afterSwitch.pid, ready.pid);
        assert.deepEqual(header(record.afterSwitch), header(ready));
      }
      const { result, error } = await task;
      record.end = Date.now();
      if (error) throw Error(JSON.stringify(error) + " " + String(error));
      record.latencyMs = record.end - record.start;
      record.status = await status();
      const worker = record.status;
      record.pid = worker.pid;
      record.header = header(worker);
      assert.ok(worker.running && worker.pid && record.header, JSON.stringify(worker));
      if (switchWhileRendering) assert.equal(record.afterSwitch.pid, worker.pid);
      assert.equal(record.header.lowRam, lowRam);
      assert.equal(record.header.maxEntries, lowRam ? 1 : 4);
      assert.equal(record.header.maxBytes, (lowRam ? 32 : 256) * 1024 ** 2);
      const spawned = worker.lifecycleEvents.findLast(event => event.event === "session_spawned");
      assert.equal(spawned.pid, worker.pid);
      assert.equal(spawned.generation, record.header.generation);
      assert.ok(spawned.detail.includes("low_ram=" + lowRam));
      const metadata = JSON.parse(await readFile(path.replace(/png$/, "json"), "utf8"));
      assert.equal(metadata.engineIdentity.wheelSha256, data.wheelSha256);
      assert.equal(metadata.jobId, "cache-" + label);
      const image = decodePng(await readFile(path));
      assert.deepEqual([image.width,image.height], [1024,768]);
      record.file = { path, sha256:await sha256File(path), bytes:result.bytes, ms:result.ms };
      assert.deepEqual(stamp(await state()), data.scene);
      console.log(label, worker.pid, record.header, record.latencyMs);
      return record;
    }
    const high = await render("high-cold", false, true);
    const eco = await render("eco-cold", true);
    const reused = await render("eco-warm", true);
    assert.notEqual(eco.pid, high.pid);
    assert.ok(eco.header.generation > high.header.generation);
    assert.equal(eco.pid, reused.pid);
    assert.deepEqual(eco.header, reused.header);
    assert.ok(reused.status.lifecycleEvents.some(e => e.event === "session_reused" && e.pid === eco.pid));
    await policy(false);
    const back = await render("restored-high", false);
    assert.notEqual(back.pid, eco.pid);
    assert.ok(back.header.generation > eco.header.generation);
    await delay(2150);
    const end = Date.now();
    const {samples, ...memory} = applicationMemory(allocations.samples, begin, end);
    data.memory = {begin, end, ...memory};
    assert.ok(memory.privateCoverage && memory.gpuCoverage, JSON.stringify(memory));
    assert.ok(memory.gpuCommittedPeakBytes > 0 && memory.privatePeakBytes > 0);
    for (const pid of [high.pid, eco.pid, back.pid]) {
      assert.ok(samples.some(s => s.processes.some(p => p.pid === pid)), "missing renderer memory for " + pid);
    }
    assert.deepEqual(allocations.errors, []);
  } finally {
    await allocations.close();
    await writeFile(join(output, "cache-allocation.json"),
      JSON.stringify({samples:allocations.samples, errors:allocations.errors}, null, 2));
  }
});
