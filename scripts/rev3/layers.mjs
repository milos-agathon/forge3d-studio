// Adapted from the earlier Studio Phase F qualification procedure f01_layers.mjs.
// Compare the packaged controls and command palette, including actual engine output.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {join,basename} from "node:path";
import {writeFile,readFile,copyFile} from "node:fs/promises";
import {decodePng} from "../../node_modules/@forge3d/web/dist/png-decode.js";
import {sha256File} from "../package-windows-inputs.mjs";
import {runDesktop,stamp,query,digests} from "./suite.mjs";
import {q,openButton,alert} from "./assets.mjs";

const hash=data=>createHash("sha256").update(data).digest("hex");
const expected={imagery:"imagery",vector:"vector",polygon:"polygon",ramp:"elevationRamp",graticule:"graticule",plate:"plate"};
const invalid={ramp:"mystery",graticule:"extra",plate:'""'};
const title="Field review";
async function fixture(workspace){
  const files={};
  for(const name of ["A.studio3d","survey.geojson","east.tif","west.tif"]){
    await copyFile(join("docs/vp18-fixtures",name),join(workspace,name));
  }
  files.vector=join(workspace,"line; sample.geojson");
  files.polygon=join(workspace,"boundary; sample.geojson");
  files.imagery=join(workspace,"texture; sample.tif");
  await copyFile(join(workspace,"survey.geojson"),files.vector);
  const polygon=JSON.parse(await readFile(files.vector,"utf8"));
  polygon.features[0].geometry={type:"Polygon",coordinates:[[
    [400005,4099997],[400005,4099971],[400043,4099971],[400043,4099997],[400005,4099997],
  ]]};
  await writeFile(files.polygon,JSON.stringify(polygon));
  await copyFile(join(workspace,"east.tif"),files.imagery);
  for(const ext of ["geojson","tif"])await writeFile(join(workspace,"invalid."+ext),"Invalid binary\n");
  return files;
}
async function render(api,project,engine,label) {
  const path=join(api.workspace,label+".png");
  const result=await api.native("render_still",{path,view:null,sessionId:project.sessionId,
    expectedSequence:project.projectSequence,expectedEngineFingerprint:engine.identity.fingerprint});
  const image=decodePng(await readFile(path));
  assert.deepEqual([image.width,image.height],[project.project.render.width,project.project.render.height]);
  const colours=new Set();
  for(let i=0;i<image.data.length;i+=4)colours.add(image.data[i]+image.data[i+1]*256+image.data[i+2]*65536);
  assert.ok(colours.size>1,"Blank image");
  return {path:basename(path),sha256:await sha256File(path),rgbaSha256:hash(image.data),colours:colours.size,
    width:image.width,height:image.height,renderPath:result.renderPath};
}
async function projected(api,kind,layer,project,file) {
  const terrain=project.scene.objects.find(o=>o.kind.type==="terrain");
  const demPath=project.assets.find(a=>a.id===terrain.kind.asset).path;
  const args={demPath,vectorPath:file};
  let result;
  if(kind==="vector"||kind==="polygon") result=await api.native(kind+"_geometry",args);
  else if(kind==="graticule") {
    const empty=await api.native("graticule_geometry",{demPath:join(api.workspace,"west.tif"),intervalDeg:layer.intervalDeg,labels:layer.labels});
    assert.ok(empty.ok);assert.deepEqual(empty.lines,[]);assert.deepEqual(empty.labels,[]);
    result=await api.native("graticule_geometry",{demPath,intervalDeg:layer.intervalDeg,labels:layer.labels});
    assert.ok(result.lines.length>0&&result.labels.length===result.lines.length);
  }
  else if(kind==="imagery") result=await api.native("raster_preview",{path:file,width:64});
  else return null;
  if(kind!=="imagery")assert.ok(result.ok,JSON.stringify(result).slice(0,250));
  const content=JSON.stringify(result);
  assert.ok(content.length>10);
  return {keys:Object.keys(result),sha256:hash(content),bytes:content.length};
}
async function check(api,kind,files,route,engine) {
  const {workspace,submit,ev,click,wait,state,data,focus,c,enter}=api;
  const menu=route==="control", file=files[kind];
  console.log(route,kind);
  if(kind==="graticule")await submit("new swiss");
  else await submit("open "+q(join(workspace,"A.studio3d")));
  await submit("size 512 448");
  await click("workspace.cartography");
  await wait("!!"+query("layers.add"));
  const add=async path=>{
    const id="layers.add."+kind;
    if(!await ev("!!"+query(id)))await click("layers.add");
    if(path)await openButton(api,id,"open",path);
    else await click(id);
  };
  const initial=await state();
  const base=initial.project.cartography;
  const baseline=await render(api,initial,engine,kind+"-"+route+"-before");
  const before=await digests(workspace);
  if(file||!menu){
    const bad=file ? join(workspace,"invalid."+(kind==="imagery"?"tif":"geojson")) : undefined;
    let message;
    if(menu){await add(bad);message=await alert(api);}
    else {
      const badArg=bad?q(bad):invalid[kind];
      const result=await submit("layer add "+kind+" "+badArg+"; exposure 6",{status:"failed"});
      message=result.view;
    }
    const now=await state();
    assert.deepEqual(stamp(now),stamp(initial));
    assert.deepEqual(now.project,initial.project);
    assert.deepEqual(await digests(workspace),before);
    data.observations.push({route,kind,input:"invalid",message,rejected:true});
  }
  const input=file?q(file):({ramp:"viridis",plate:q(title),graticule:""})[kind];
  if(menu)await add(file);
  else await submit(("layer add "+kind+" "+input).trim());
  await wait(async()=> (await state()).project.cartography.length===base.length+1||await ev("!!document.querySelector('.toast--error')"));
  assert.equal(await ev("document.querySelector('.toast--error')?.innerText??''"),"");
  const added=await state(), layer=added.project.cartography.at(-1);
  assert.equal(added.historyLen,initial.historyLen+1);
  assert.equal(added.revision,initial.revision+1);
  assert.deepEqual(added.project.cartography.slice(0,-1),base);
  assert.equal(layer.type,expected[kind]);
  assert.equal(layer.visible,true);
  assert.deepEqual(await digests(workspace),before);
  const order=await ev("[...document.querySelectorAll('.layerrow__main')].map(e=>e.dataset.agentId)");
  assert.deepEqual(order,[...added.project.cartography].reverse().map(l=>"layer."+l.id+".select"));
  const undone=(await submit("undo")).after;
  assert.deepEqual(undone.project.cartography,base);
  assert.deepEqual(undone.project.assets,initial.project.assets);
  assert.deepEqual(undone.project.scene,initial.project.scene);
  const redone=(await submit("redo")).after;
  assert.deepEqual(redone.project.cartography,added.project.cartography);
  assert.deepEqual(redone.project.assets,added.project.assets);
  if(menu&&kind==="plate") {
    await click("layer."+layer.id+".select");
    await focus("layer."+layer.id+".properties.title");
    await c.send("Input.insertText",{text:title});await enter();
    await wait(async()=> (await state()).project.cartography.at(-1).title===title);
  }
  const id=kind+"-"+route;
  const path=join(workspace,id+".studio3d");
  const saved=(await submit("save "+q(path))).after;
  const sha256=await sha256File(path);
  const reopened=(await submit("open "+q(path))).after;
  assert.equal(await sha256File(path),sha256);
  assert.deepEqual(reopened.project.cartography,saved.project.cartography);
  assert.deepEqual(reopened.project.assets,saved.project.assets);
  const {id:layerId,asset:assetId,...parameters}=reopened.project.cartography.at(-1);
  assert.equal(layerId,layer.id);
  let asset=null;
  if(file){
    const ref=reopened.project.assets.find(a=>a.id===assetId);
    assert.equal(ref.path,file);
    assert.equal(ref.kind,kind==="imagery"?"orthophoto":"vector");
    const {id,...rest}=ref;
    asset={...rest,sha256:await sha256File(file)};
  }
  const geometry=await projected(api,kind,layer,reopened.project,file);
  const png=await render(api,reopened,engine,id);
  const actual={route,kind,input:"valid",asset,geometry,baseline,png,layerId,parameters,order,sha256,
    initial:stamp(initial),added:stamp(added),undone:stamp(undone),saved:stamp(saved),reopened:stamp(reopened)};
  data.observations.push(actual);
  assert.notEqual(png.rgbaSha256,baseline.rgbaSha256,kind+" has no visible effect on the fixture");
  for(const [name,sha] of Object.entries(before))assert.equal(await sha256File(join(workspace,name)),sha);
  return {asset,geometry,parameters,before:baseline.rgbaSha256,rgbaSha256:png.rgbaSha256,renderPath:png.renderPath};
}
await runDesktop("1.11 layer constructors and rendered parity",async api=>{
  const files=await fixture(api.workspace);
  const engine=await api.native("forge3d_probe",{force:false});
  assert.equal(engine.readiness,"verified");
  assert.equal(engine.identity.wheelSha256,api.data.wheelSha256);
  api.data.adapter=engine.identity.adapter;
  const selected=api.cases;
  for(const kind of Object.keys(expected)){
    if(selected.length&&!selected.includes(kind))continue;
    const palette=await check(api,kind,files,"palette",engine);
    const control=await check(api,kind,files,"control",engine);
    assert.deepEqual(control,palette);
  }
  api.data.expectedFiles=await digests(api.workspace);
});
