// Run from the Studio root with Node 24 and a fresh output directory.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";
import { autosaveStatusReader } from "../../src/state/sessionSnapshots.ts";

const [shell, payload, output] = process.argv.slice(2).map(p => resolve(p));
const shellSha256 = await sha256File(shell);
assert.equal(shellSha256, JSON.parse(await readFile(payload)).shellSha256);
await mkdir(output, {recursive:true});
const profile = join(output, "profile");
await mkdir(profile);
const source = "src/state/session.tsx";
const report = { shellSha256, effectSourceSha256: await sha256File(source),
  readerSha256: await sha256File("src/state/sessionSnapshots.ts"), reviewer: "Codex", events: [] };
const launch = name => launchStudio({ shell, root: dirname(shell), dir: join(output, name),
  endpoint: new URL("http://127.0.0.1:0"), blocked:true, packaged:true,
  env:{ FORGE3D_STUDIO_PROFILE_DIR:profile, FORGE3D_NO_BOOTSTRAP:"1", HTTPS_PROXY:"http://127.0.0.1:9" } });

// Exercise the actual React effect body with controlled bridge responses and real timers.
async function lifecycle() {
  const text = await readFile(source, "utf8");
  const start = text.indexOf("const reader = autosaveStatusReader(");
  const end = "}, [sessionId, state?.dirty, state?.path]);";
  assert.ok(start > 0 && text.indexOf(end, start) > start);
  const effect = new Function("useEffect", "autosaveStatusReader", "bridge", "window",
    "setAutosave", "state", "sessionId",
    text.slice(text.lastIndexOf("useEffect(", start), text.indexOf(end,start) + end.length));
  const win = Object.assign(new EventTarget(), { setInterval, clearInterval });
  let calls = 0, cleanup, response, published;
  const bridge = { autosaveStatus: async () => {
    report.events.push({time:Date.now(), call:++calls});
    return response ? response() : calls;
  }};
  const flush = () => delay(0);
  async function mount(session,dirty,path) {
    cleanup?.();
    const before = calls;
    effect(fn => { cleanup = fn(); }, autosaveStatusReader, bridge, win, v => { published = v; },
      {dirty,path},session);
    await flush();
    assert.equal(calls, before+1);
  }
  async function idle(expected) {
    const start = performance.now(), cpu = process.cpuUsage(), before = calls;
    await delay(31000);
    const result = {elapsedMs:performance.now()-start, nodeProcessCpuUs:process.cpuUsage(cpu),
      expectedStatusWakeups:expected, statusWakeups:calls-before};
    assert.equal(result.statusWakeups,expected);
    return result;
  }
  try {
    await mount(null,false,null);
    assert.equal(published,1);
    await mount(1,false,"first");
    report.clean = await idle(0);
    await mount(1,true,"first");
    report.dirty = await idle(3);
    await mount(1,false,"saved");
    report.saved = await idle(0);
    const last = published;
    response = () => { throw Error("Injected status error"); };
    win.dispatchEvent(new Event("focus"));
    await flush();
    assert.equal(published,last);
    assert.equal(calls,last+1);
    response = null;
    win.dispatchEvent(new Event("focus"));
    await flush();
    assert.equal(published,last+2);
    let resolveOld;
    response = () => new Promise(resolve => { resolveOld = resolve; });
    win.dispatchEvent(new Event("focus"));
    response = null;
    await mount(2,false,"replacement");
    resolveOld("stale");
    await flush();
    assert.equal(published,calls);
    report.refocusAfterErrorAndStaleSuppression = true;
  } finally { cleanup?.(); }
}

async function native() {
  let app = await launch("before");
  try {
    const state = await invoke(app.cdp,"new_project",{name:"Automatic recovery",preset:"empty"});
    const exposure = state.project.render.exposure === 1.25 ? 0.75 : 1.25;
    assert.equal((await invoke(app.cdp,"list_recovery")).length,0);
    const status = await invoke(app.cdp,"autosave_status");
    assert.equal(status.intervalSeconds,30);
    const edit = await invoke(app.cdp,"apply_command",{ command:{type:"setRenderSettings",
      render:{...state.project.render,exposure}},sessionId:state.sessionId,expectedSequence:state.projectSequence });
    assert.equal(edit.state.project.render.exposure,exposure);
    const start = Date.now();
    let snapshot;
    while (!snapshot && Date.now()-start < 65000) {
      await delay(1000);
      snapshot = (await invoke(app.cdp,"list_recovery")).find(row => row.projectId === state.project.id);
    }
    assert.ok(snapshot, "Background autosave missing");
    report.native = {project:state.project.id, expectedExposure:exposure, intervalSeconds:status.intervalSeconds,
      observedAfterMs:Date.now()-start,snapshot:snapshot.id, killedPid:app.pid};
    await app.close(); // launchStudio terminates the child and awaits process exit, without requesting a save.
    await delay(1500);
    app = await launch("after");
    const restored = await invoke(app.cdp,"restore_recovery",{ id:snapshot.id, withSessionId:true,expectedSession:null });
    assert.equal(restored.project.id,state.project.id);
    assert.equal(restored.project.render.exposure,exposure);
    Object.assign(report.native,{restartPid:app.pid,restoredExposure:restored.project.render.exposure});
  } finally { await app.close(); }
}

await lifecycle();
await native();
await writeFile(join(output,"autosave.json"),JSON.stringify({...report,passed:true},null,2));
