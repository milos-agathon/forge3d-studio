// Real NTFS, exFAT, ACL and ENOSPC checks in a newly installed, isolated guest.
import assert from "node:assert/strict";
import { mkdir, open, readFile, readdir, rename, statfs, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { launchInstalledStudio } from "../phase-e/e04_webdriver.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

const [exe, manifest, dir, ntfs, fat] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.equal(process.env.FORGE3D_PUBLICATION_GUEST, "1");
assert.equal(resolve(dir), "C:\\PhaseE\\runs\\f02-publication\\fixtures\\publication");
for (const path of [ntfs, fat]) {
  assert.match(path, /^[D-Z]:\\TestOutput$/i);
  const fs = await statfs(path);
  assert.ok(fs.bsize * fs.blocks <= 220 * 1024 ** 2);
  assert.deepEqual(await readdir(path), []);
}
assert.notEqual(ntfs, fat);
const identity = JSON.parse(await readFile(manifest, "utf8"));
const report = { passed:false, sourceFingerprint:identity.sourceFingerprint, shellSha256:await sha256File(exe),
  started:new Date().toISOString(), cases:[] };
assert.equal(report.shellSha256, identity.shellSha256);
const store = () => writeFile(join(dir,"receipt.json"), JSON.stringify(report,null,2));
const source = join(dir,"inputs","A.studio3d");
const denied = join(dir,"denied");
const profile = join(dir,"profile");
const workspace = join(dir,"saved");
const inventory = async folder => {
  const names = await readdir(folder,{recursive:true});
  return names.sort();
};
const hashes = async paths => Object.fromEntries(await Promise.all(paths.map(async p => [p,await sha256File(p)])));
const references = ["A.studio3d","west.tif","east.tif","survey.geojson"].map(name => join(dir,"inputs",name));
const protectedInputs = await hashes(references);
report.protectedInputs = protectedInputs;
const env = { FORGE3D_STUDIO_PROFILE_DIR:profile, FORGE3D_NO_BOOTSTRAP:"1" };
for(const k of ["FORGE3D_STUDIO_PYTHON","FORGE3D_VERIFY_WHEEL","PYTHONNOUSERSITE","PYTHONDONTWRITEBYTECODE",
  "VK_ICD_FILENAMES","VK_DRIVER_FILES","WGPU_BACKENDS","WGPU_BACKEND"]) {
  assert.ok(process.env[k],k);
  env[k] = process.env[k];
}
await mkdir(profile);
await mkdir(workspace);
const app = await launchInstalledStudio({shell:exe, root:dirname(exe), dir:join(dir,"desktop"),
  endpoint:new URL("http://127.0.0.1:0"),blocked:true,packaged:true,autoDebugPort:true,env});
try {
  const {cdp} = app;
  const call = (name,args) => invoke(cdp,name,args);
  const state = () => call("project_state");
  await until(cdp,"!!window.__TAURI_INTERNALS__?.invoke && !!document.querySelector('.menu__button')");
  report.probes=[];
  let engine;
  for(const force of [false,true]){
    const started=Date.now();
    engine=await call("forge3d_probe",{force});
    report.probes.push({force,elapsedMs:Date.now()-started,readiness:engine.readiness,
      detail:engine.detail,identity:engine.identity??null});
    await store();
    if(engine.identity||!/(?:within 90s|timed out|timeout)/i.test(JSON.stringify(engine)))break;
  }
  assert.ok(engine.identity,JSON.stringify(engine));
  assert.equal(engine.identity?.wheelSha256, await sha256File(env.FORGE3D_VERIFY_WHEEL));
  report.engine = { readiness:engine.readiness, detail:engine.detail, native:engine.identity.nativeExtensionSha256,
    wheelSha256:engine.identity.wheelSha256, adapter:engine.identity.adapter };
  const initial = await call("open_project",{path:source});
  let current = (await call("apply_command",{command:{type:"setRenderSettings",render:{
    ...initial.project.render,width:160,height:144,exposure:0.83}},sessionId:initial.sessionId,expectedSequence:initial.projectSequence})).state;
  const args = () => ({sessionId:current.sessionId,expectedSequence:current.projectSequence});
  const save = path => call("save_project",{path,exclusive:path!==null,...args()});
  const still = path => call("render_still",{path,view:null,exclusive:true,...args(),
    expectedEngineFingerprint:engine.identity.fingerprint});
  async function rejected(label,action,folder,expected) {
    const before = await state();
    const members = await inventory(folder);
    let error = null;
    try { await action(); } catch (e) { error = typeof e==="object" ? JSON.stringify(e,Object.getOwnPropertyNames(e)) : String(e); }
    const after = await state();
    const files = await inventory(folder);
    report.cases.push({label, error, members, files, session:before.sessionId, sequence:before.projectSequence});
    await store();
    assert.ok(error && error.length > 2, label+" should reject");
    if (expected) assert.match(error,expected,label+" wrong error");
    assert.deepEqual(after,before,label+" changed authoritative state");
    assert.deepEqual(files,members,label+" left unexpected files");
    assert.deepEqual(await hashes(references),protectedInputs);
  }
  for (const [label,path] of [
    ["case",source.toUpperCase()],["hard link",join(dir,"hard.studio3d")],
    ["symbolic link",join(dir,"symbolic.studio3d")],["junction",join(dir,"joined","A.studio3d")],
    ["redirected parent",join(dir,"joined","absent.studio3d")],
    ["traversal",workspace+"\\..\\inputs\\A.studio3d"],
    ["reserved name",workspace+"\\NUL.studio3d"],
    ["network","\\\\localhost\\C$"+source.slice(2)],
  ]) await rejected(label,()=>save(path),dirname(source));
  const saved = join(workspace,"copy.studio3d");
  current = await save(saved);
  assert.equal(current.path,saved);
  assert.equal(current.dirty,false);
  const digest = await sha256File(saved);
  const moved = join(workspace,"original.studio3d");
  await rename(saved,moved);
  await writeFile(saved,"competing writer\n",{flag:"wx"});
  const replacement = await sha256File(saved);
  await rejected("renamed and substituted project",()=>save(null),workspace);
  assert.equal(await sha256File(moved),digest);
  assert.equal(await sha256File(saved),replacement);
  current = await save(join(workspace,"copy-2.studio3d"));
  const control = join(workspace,"control.png");
  const frame = await still(control);
  assert.equal(frame.width,160);
  assert.equal(frame.height,144);
  report.positive = await hashes([control,join(workspace,"control.json"),current.path]);
  const checkVolume = async (label,folder,expected) => {
    await rejected(label+" project",()=>save(join(folder,"test.studio3d")),folder,expected);
    await rejected(label+" PNG and JSON",()=>still(join(folder,"test.png")),folder,expected);
    assert.deepEqual(await hashes(Object.keys(report.positive)), report.positive);
  };
  await checkVolume("no hard links",fat,/hard.link|hard link|hardlink/i);
  await checkVolume("access denied",denied,/denied|permission|os error 5/i);

  // The host creates exactly one 384 MiB disposable image. Check this
  // partition again before allocating bytes. Never fill a system drive.
  const allowed = await statfs(ntfs);
  assert.ok(allowed.bsize * allowed.blocks <= 220 * 1024 ** 2);
  const file = await open(join(ntfs,"qualification-space.bin"),"wx");
  let bytes = 0, enospc = 0;
  try {
    for(const n of [1024**2, 65536, 4096]) {
      const buf = Buffer.alloc(n, 17);
      while (bytes < 220 * 1024 ** 2) {
        try {
          const result = await file.write(buf);
          assert.ok(result.bytesWritten>0);
          bytes += result.bytesWritten;
        } catch(e) {
          if (e.code !== "ENOSPC") throw e;
          enospc++;
          break;
        }
      }
    }
  } finally { await file.close(); }
  const full = await statfs(ntfs);
  report.disk = {bytes, enospc, freeBytes:full.bsize*full.bavail, before:allowed};
  await store();
  assert.ok(enospc && report.disk.freeBytes < 4096);
  await checkVolume("disk full",ntfs,/space|full|os error 112|os error 39/i);
  assert.equal(await sha256File(saved),replacement);
  assert.equal(await sha256File(moved),digest);
  assert.deepEqual(await hashes(references),protectedInputs);
  report.passed=true;
} catch(error) {
  report.error=String(error.stack ?? error);
  throw error;
} finally {
  report.finished = new Date().toISOString();
  await store();
  await app.close();
}
