// Seed only a new test profile, from individually verified Offline files.
import assert from "node:assert/strict";
import {constants} from "node:fs";
import {mkdir,readFile,stat,copyFile} from "node:fs/promises";
import {join,dirname} from "node:path";
import {sha256File} from "../package-windows-inputs.mjs";

export async function provisionCache(source,profile) {
  const cache=join(profile,"starter-data","v1");
  const entries = {};
  const sourceText=await readFile("src-tauri/src/starters.rs","utf8");
  const pins=sourceText.match(/const FILES:\s*&\[Asset\]\s*=\s*&\[([\s\S]*?)\];/)?.[1];
  assert.ok(pins,"Production asset list not found");
  const {starterData}=JSON.parse(await readFile(new URL("data-rights.json",import.meta.url),"utf8"));
  for(const [,file,bytes,sha] of pins.matchAll(/relative:\s*"([^"]+)",\s*bytes:\s*(\d+),\s*sha:\s*"([a-f0-9]{64})"/g)){
    const root=join(cache,sha),path=join(root,file);
    assert.ok(/^assets\/(tif|gpkg)\/[\w.-]+$/.test(file));
    assert.equal(starterData[file]?.sha256,sha,file);
    await mkdir(dirname(path),{recursive:true});
    if(!await stat(path).catch(e=>{if(e.code==="ENOENT")return null;throw e;})){
      await copyFile(join(source,file),path,constants.COPYFILE_EXCL);
    }
    assert.equal((await stat(path)).size,Number(bytes));
    assert.equal(await sha256File(path),sha);
    entries[file]=sha;
  }
  assert.equal(Object.keys(entries).length,8);
  return entries;
}
