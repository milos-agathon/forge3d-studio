import assert from "node:assert/strict";
import test from "node:test";
import { registry } from "../../src/state/agentCommands.ts";

const createHarness = async () => (await import("./command-harness.mjs")).createCommandHarness;

const object = index => ({ id: String(index).padStart(3, "0"), name: '"🗻;'.repeat(500), kind: { type: "mesh" } });
const makeState = () => ({
  session: {
    sessionId: 7, revision: 3, projectSequence: 4, snapshotSequence: 5, dirty: true,
    project: {
      name: "🗻".repeat(900), scene: { objects: Array.from({ length: 10 }, (_, index) => object(9 - index)) },
      cartography: [{ id: "layer", name: "Map", type: "plate" }], viewport: { mode: "solid" },
      selection: Array.from({ length: 10 }, (_, index) => object(index).id),
    },
  },
  jobs: [{ id: "job", status: "running" }],
  tool: "rotate", tab: "map", backend: "compatibility", requestedTier: "auto", effectiveTier: "high",
  camera: { owner: "free", eye: [1, 2, 3], target: [0, 0, 0] },
});

test("the harness reports truncation and keeps UTF-8 state and pages within 2 KiB", async () => {
  const create = await createHarness();
  const state = makeState();
  const harness = create({ read: () => state, execute: () => assert.fail() }, ["mode"]);
  const summary = await harness.getState();
  assert.equal(summary.version, 1);
  assert.equal(summary.sessionId, 7);
  assert.equal(summary.projectSequence, 4);
  assert.equal(summary.counts.objects, 10);
  assert.equal(summary.jobs.running, 1);
  assert.deepEqual(summary.camera.eye, [1, 2, 3]);
  assert.equal(summary.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 2048);
  assert.ok(summary.continuation.selection);
  const first = await harness.list("objects", { limit: 3 });
  assert.deepEqual(first.items.map(item => item.id), ["000", "001", "002"]);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 2048);
  const second = await harness.list("objects", { cursor: first.next, limit: 3 });
  assert.deepEqual(second.items.map(item => item.id), ["003", "004", "005"]);
  state.session.projectSequence++;
  await assert.rejects(harness.list("objects", { cursor: first.next }), error => error.code === "stale");
});

test("the harness preflights every command and never dispatches unscoped or raw entries", async () => {
  const create = await createHarness();
  const calls = [];
  const harness = create({
    read: makeState,
    execute: input => { calls.push(input); return { version: 1, status: "applied" }; },
  }, ["mode", "zscale"]);
  assert.deepEqual(harness.help().commands.map(entry => entry.id).sort(), ["mode", "zscale"]);
  await assert.rejects(harness.exec({ version: 1, text: "mode material; render" }), error => error.code === "permission_denied");
  await assert.rejects(harness.exec({ version: 1, text: [{ type: "deleteObject" }] }), error => error.code === "invalid");
  await assert.rejects(harness.exec({ version: 1, text: "mode material; zscale NaN" }), error => error.code === "invalid");
  assert.equal(calls.length, 0);
  const receipt = await harness.exec({ version: 1, text: "mode material; zscale 2", atomic: true });
  assert.equal(receipt.status, "applied");
  assert.deepEqual(calls, [{ text: "mode material; zscale 2", atomic: true }]);
});

test("layer and job pages have independent cursors and reject a changed snapshot", async () => {
  const create = await createHarness();
  const state = makeState();
  state.session.project.cartography.push({ id: "another", name: "Contours", type: "vector" });
  state.jobs.push({ id: "other", label: "Still", status: "queued" });
  const harness = create({ read: () => state, execute: () => assert.fail() }, []);
  const layers = await harness.list("layers", { limit: 1 });
  const jobs = await harness.list("jobs", { limit: 1 });
  assert.deepEqual(layers.items, [{ id: "another", name: "Contours", kind: "vector" }]);
  assert.equal(jobs.items[0].kind, "running");
  assert.ok([layers, jobs].every(page => page.next && Buffer.byteLength(JSON.stringify(page)) <= 2048));
  assert.deepEqual((await harness.list("jobs", { cursor: jobs.next })).items.map(item => item.id), ["other"]);
  await assert.rejects(harness.list("layers", { cursor: jobs.next }), { code: "invalid" });
  state.jobs[1].status = "done";
  await assert.rejects(harness.list("jobs", { cursor: jobs.next }), { code: "stale" });
  assert.deepEqual((await harness.list("layers", { cursor: layers.next })).items.map(item => item.id), ["layer"]);
});

test("operation grants apply to current paths, implicit outputs and registry names before any effect", async () => {
  const create = await createHarness();
  const state = makeState(), calls = [], roots = new Set(["save:C:/granted/current.studio3d"]);
  state.session.path = "C:/outside/old.studio3d";
  const runtime = {
    read: () => state,
    authorizePath: (op, file) => roots.has(op + ":" + file),
    execute: input => { calls.push(input); },
  };
  const harness = create(runtime, ["mode", "render", "save", "dataset", "open", "layer"]);
  for (const tail of ["save","render","dataset dem swiss_dem","open C:/granted/current.studio3d","layer add vector C:/outside/line.gpkg"]) {
    await assert.rejects(harness.exec({version:1,text:"mode solid; "+tail}), {code:"permission_denied", index:1});
  }
  assert.deepEqual(calls, []);
  state.session.path = "C:/granted/current.studio3d";
  await harness.exec({version:1,text:"mode solid; save"});
  roots.clear();
  await assert.rejects(harness.exec({version:1,text:"mode solid; save"}), {code:"permission_denied", index:1});
  assert.equal(calls.length, 1);
});

test("unattended replacement is refused before any effects on existing or newly dirty work", async () => {
  const create = await createHarness();
  const state = makeState();
  const harness = create({ read: () => state, execute: () => assert.fail() }, ["new", "close", "mode"]);
  await assert.rejects(harness.exec({ version: 1, text: "close" }), { code: "confirmation_required", index: 0 });
  state.session.dirty = false;
  await assert.rejects(harness.exec({ version: 1, text: "mode material; new empty" }),
    { code: "confirmation_required", index: 1 });
});

test("full help and multibyte list pagination stay bounded without duplicates", async () => {
  const create = await createHarness();
  const state = makeState();
  state.session.project.scene.objects = Array.from({length: 100}, (_, i) =>
    ({...object(i), name: "\u0001🗻;遠".repeat(900)}));
  const harness = create({ read: () => state, execute: () => assert.fail() }, registry.map(r => r.id));
  for (const kind of ["objects", "help"]) {
    let cursor;
    const seen = new Set();
    do {
      const page = kind === "objects" ? await harness.list(kind, { cursor }) : harness.help({ cursor });
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 2048);
      for (const { id } of page.items ?? page.commands) {
        assert.ok(!seen.has(id));
        seen.add(id);
      }
      if (page.next) assert.equal(page.truncated, true);
      cursor = page.next;
    } while (cursor);
    assert.equal(seen.size, kind === "objects" ? 100 : registry.length);
  }
});

test("an execution in flight is separate from queue state and rejects raw payloads and ungranted paths", async () => {
  const create = await createHarness();
  const state = makeState(), calls = [], pending = Promise.withResolvers();
  const harness = create({ read: () => state, authorizePath: () => false,
    execute: input => { calls.push(input); return input.text === "mode material" ? pending.promise : {}; } },
    ["mode","save","render","open"]);
  await assert.rejects(harness.exec({ version: 1, text: "mode solid", commands: [] }), {code: "invalid"});
  await assert.rejects(harness.exec({ version: 1, text: "mode solid; save" }), {code: "path_required"});
  await assert.rejects(harness.exec({ version: 1, text: "mode solid; render C:/outside.png" }),
    {code: "permission_denied", index: 1});
  assert.equal(calls.length, 0);
  const executing = harness.exec({version: 1, text: "mode material"});
  await Promise.resolve();
  const busy = await harness.getState();
  assert.equal(busy.executing, 1);
  assert.equal(busy.jobs.running, 1);
  pending.resolve({version: 1, status: "applied"});
  await executing;
  assert.equal((await harness.getState()).executing, 0);
  assert.equal(calls.length, 1);
});

test("the adapter dispatches only the immutable request it validated before awaiting state", async () => {
  const create = await createHarness();
  const gate = Promise.withResolvers(), calls = [];
  const harness = create({ read: () => gate.promise, execute: input => calls.push(input) }, ["mode"]);
  const request = { version: 1, text: "mode material" };
  const execution = harness.exec(request);
  request.text = [{ id: "save" }];
  request.atomic = true;
  gate.resolve(makeState());
  await execution;
  assert.deepEqual(calls, [{ text: "mode material", atomic: false }]);
  const invalid = [
    { version: 1, get text() { return "mode material"; } },
    Object.create({ version: 1, text: "mode material" }),
    Object.defineProperty({ version: 1, text: "mode material" }, "steps", { value: [] }),
    { version: 1, text: "mode material", [Symbol("steps")]: [] },
    Object.assign([], { version: 1, text: "mode material" }),
  ];
  for (const payload of invalid) await assert.rejects(harness.exec(payload), { code: "invalid" });
  assert.equal(calls.length, 1);
});

test("all collection cursors expire with the revision and duplicate identities are refused", async () => {
  const create = await createHarness();
  const state = makeState(), harness = create({ read: () => state }, []);
  const { next } = await harness.list("objects", { limit: 1 });
  state.session.revision++;
  await assert.rejects(harness.list("objects", { cursor: next }), { code: "stale" });
  state.jobs.push({ ...state.jobs[0] });
  await assert.rejects(harness.list("jobs", { limit: 1 }), { code: "invalid" });
});

test("clipping a single long value advertises truncation and preserves a selection continuation", async () => {
  const create = await createHarness();
  const state = makeState(), harness = create({ read: () => state }, []);
  const project = state.session.project;
  project.name = "Map";
  project.scene.objects[0].id = "水".repeat(90);
  project.selection = [project.scene.objects[0].id];
  const summary = await harness.getState();
  assert.equal(summary.truncated, true);
  assert.equal(summary.continuation.selection, true);
  assert.equal((await harness.list("selection")).items[0].id, project.selection[0]);
  project.selection = [];
  state.camera.owner = "水".repeat(100);
  assert.equal((await harness.getState()).truncated, true);
  state.jobs[0].status = state.camera.owner;
  assert.equal((await harness.list("jobs")).truncated, true);
});

test("every serialized multibyte page has a stable continuation and an exact inventory", async t => {
  const create = await createHarness();
  const state = makeState(), label = '"\\🗻\n\u0001地'.repeat(250);
  const project = state.session.project;
  const entries = Array.from({ length: 103 }, (_, n) => ({
    id: String(n).padStart(3, "0"), name: label, type: label,
  }));
  project.scene.objects = project.cartography = state.jobs = entries;
  project.selection = entries.map(({ id }) => id);
  project.name = project.viewport.mode = state.backend = state.requestedTier = state.effectiveTier = label;
  state.camera.owner = state.tab = state.tool = label;
  const harness = create({ read: () => state }, registry.map(r => r.capability));
  const summary = await harness.getState();
  const bytes = value => Buffer.byteLength(JSON.stringify(value), "utf8");
  assert.ok(bytes(summary) <= 2048);
  const sizes = { state: [bytes(summary)] };
  for (const kind of ["objects", "layers", "selection", "jobs", "help"]) {
    const read = cursor => kind === "help" ? harness.help({ cursor }) : harness.list(kind, { cursor, limit: 32 });
    const ids = [], expected = (kind === "help" ? registry : entries).map(entry => entry.id);
    sizes[kind] = [];
    let cursor;
    do {
      const page = await read(cursor);
      assert.deepEqual(page, await read(cursor));
      sizes[kind].push(bytes(page));
      assert.ok(bytes(page) <= 2048);
      assert.equal(page.version, 1);
      if (page.next) assert.equal(page.truncated, true);
      for (const item of page.items ?? page.commands) ids.push(item.id);
      assert.ok(ids.length <= expected.length && sizes[kind].length <= expected.length);
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(ids, expected);
    assert.equal(new Set(ids).size, ids.length);
  }
  t.diagnostic("UTF-8 bytes " + JSON.stringify(sizes));
});
