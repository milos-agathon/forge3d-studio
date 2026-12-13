// Reproduce a lost-focus interruption on the actual VP-31 shadowed fixture.
import assert from "node:assert/strict";
import { readFile,mkdir,writeFile } from "node:fs/promises";
import { join,resolve,dirname } from "node:path";
import { launchStudio } from "../vp03/desktop.mjs";
import { invoke, until } from "../vp01/cdp.mjs";
import { sha256File } from "../package-windows-inputs.mjs";
import { beginWorldXDrag,instrument } from "../vp07-page.mjs";
import { activate,moveCube } from "../vp30-33/page.mjs";

const [shell,payload,source,out]=process.argv.slice(2).map(p=>resolve(p));
const fixture=join(source,"fixtures","shadowed.studio3d");
const shellSha256=await sha256File(shell);
assert.equal(shellSha256,JSON.parse(await readFile(payload)).shellSha256);
const original=JSON.parse(await readFile(join(source,"results.json")));
assert.ok(!original.passed && original.failure.includes("moveCube") && original.failure.includes("transform.translation.x"));
const profile=join(out,"profile");
await mkdir(profile,{recursive:true});
const app=await launchStudio({shell,dir:join(out,"logs"),root:dirname(shell),
  endpoint:new URL("http://127.0.0.1:0"),blocked:false,packaged:true,env:{FORGE3D_STUDIO_PROFILE_DIR:profile}});
const c=app.cdp, ev=s=>c.evaluate(s),state=()=>invoke(c,"project_state");
try{
  await until(c,"!!document.querySelector('.command-trigger')");
  await ev("document.querySelector('.command-trigger').click()");
  await until(c,"!!document.querySelector('[data-agent-id=command-forge-input]')");
  await ev("document.querySelector('[data-agent-id=command-forge-input]').focus()");
  await c.send("Input.insertText",{text:'open "' + fixture.replaceAll("\\","/") + '"'});
  await ev("document.querySelector('.command-forge form').requestSubmit()");
  await until(c,"!!document.querySelector('[data-agent-id=command-result][data-status=applied]')");
  await ev("document.querySelector('.command-forge header button').click()");
  await until(c,"document.querySelector('.viewport')?.dataset.terrainReady==='true' && document.querySelector('[data-viewport-backend]')?.innerText.includes('WebGPU available')");
  await ev("("+instrument.toString()+")()");
  const prior=(await state()).project.scene.objects.map(o=>o.id);
  await activate(c,"[...document.querySelectorAll('.viewport-toolbar button')].find(b=>b.textContent.trim()==='Add')");
  await activate(c,"[...document.querySelectorAll('.viewport-toolbar [role=menuitem]')].find(b=>b.textContent.trim()==='Cube')");
  await until(c,"__TAURI_INTERNALS__.invoke('project_state').then(s=>s.project.selection.some(id=>!"+JSON.stringify(prior)+".includes(id)))");
  const before=await state();
  const id=before.project.selection.find(k=>!prior.includes(k));
  const transform=s=>s.project.scene.objects.find(o=>o.id===id).transform;
  await activate(c,'document.querySelector(\'button[title="Move (G)"]\')');
  const release=await beginWorldXDrag(c,expression=>until(c,expression));
  await ev("window.dispatchEvent(new Event('blur'))");
  await release();
  const interrupted=await state();
  assert.deepEqual(transform(interrupted),transform(before));
  assert.equal(interrupted.revision,before.revision);
  const resumed=await moveCube(c,id);
  assert.notEqual(resumed.before.translation.x,resumed.after.translation.x);
  const result={shellSha256,fixtureSha256:await sha256File(fixture),passed:true,
    firstAttempt:await sha256File(join(source,"results.json")),before:transform(before),interrupted:transform(interrupted),
    resumed,trace:await ev("probe.trace"),injection:"Window blur after pointer drag and before pointer release"};
  await writeFile(join(out,"diagnosis.json"),JSON.stringify(result,null,2));
}finally{await app.close();}
