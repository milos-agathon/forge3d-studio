// Compare text, icon and focus colors to the rendered backdrop in WebView2.
import assert from "node:assert/strict";
import { readFile,writeFile,copyFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodePng } from "../../node_modules/@forge3d/web/dist/png-decode.js";
import { runDesktop,query,selector } from "./desktop_probe.mjs";
import { contrastRatio } from "../phase-e/stats.mjs";
import { sha256File } from "../package-windows-inputs.mjs";

function describe(scope) {
  const convert=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
  function channels(color){
    convert.clearRect(0,0,1,1);
    convert.fillStyle=color;
    convert.fillRect(0,0,1,1);
    return [...convert.getImageData(0,0,1,1).data];
  }
  const visible=(el,x,y)=>el.contains(document.elementFromPoint(x,y));
  const result=[];
  const register=(node,kind,rect,color,label)=>{
    const x=rect.x+rect.width/2,y=rect.y+rect.height/2;
    if(!rect.width||!rect.height||x<1||x>=innerWidth-1||y<1||y>=innerHeight-1||!visible(node,x,y))return;
    let opacity=1;
    for(let n=node;n;n=n.parentElement)opacity*=Number(getComputedStyle(n).opacity);
    const id=node.closest("[data-agent-id]")?.dataset.agentId;
    result.push({kind,id,tag:node.localName,class:node.getAttribute("class"),label:label.slice(0,90),
      disabled:!!node.closest(":disabled"),x,y,width:rect.width,height:rect.height,color:channels(color),opacity});
  };
  const roots=document.querySelectorAll(scope);
  for(const root of roots){
    const it=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    while(it.nextNode()){
      const text=it.currentNode,el=text.parentElement;
      if(!text.textContent.trim()||!el||el.closest("svg,script,style,option"))continue;
      const style=getComputedStyle(el);
      if(style.visibility!=="visible")continue;
      const range=document.createRange();range.selectNodeContents(text);
      for(const rect of range.getClientRects())register(el,"text",rect,style.color,text.textContent.trim());
    }
    for(const svg of root.querySelectorAll("button svg,.tree-row svg")){
      const owner=svg.closest("button,.tree-row");
      const style=getComputedStyle(svg);
      const color=style.stroke==="none"||style.stroke==="transparent"?style.color:style.stroke;
      register(owner,"icon",svg.getBoundingClientRect(),color,owner.getAttribute("aria-label")||owner.textContent.trim());
    }
  }
  const f=document.activeElement, s=getComputedStyle(f), r=f.getBoundingClientRect();
  const focus={id:f.dataset.agentId,visible:f.matches(":focus-visible"),x:r.x,y:r.y,w:r.width,h:r.height,
    outline:s.outlineStyle,width:parseFloat(s.outlineWidth),offset:parseFloat(s.outlineOffset),color:channels(s.outlineColor)};
  const root=getComputedStyle(document.documentElement);
  const palette=Object.fromEntries([...root].filter(v=>v.startsWith("--vp-")).map(v=>[v,root.getPropertyValue(v).trim()]));
  return {result,focus,palette,width:innerWidth,height:innerHeight};
}
await runDesktop("5.2 composited contrast and keyboard focus",async api=>{
  const {ev,c,data,output,workspace,submit,click,focus,key,wait,escape}=api;
  const baseline=await readFile(process.argv[5],"utf8");
  data.baseStyleSha256=await sha256File(process.argv[5]);
  const tokens=css=>Object.fromEntries([...css.matchAll(/(--vp-[a-z-]+)\s*:\s*([^;]+);/g)].map(m=>[m[1],m[2].trim()]));
  const original=tokens(baseline);
  assert.ok(Object.keys(original).length>=8);
  assert.deepEqual(tokens(await readFile("src/styles.css","utf8")),original);
  data.viewportPalette=original;
  const failures=[], counts={};
  await c.send("DOM.enable");await c.send("CSS.enable");
  const {styleSheetId}=await c.send("CSS.createStyleSheet",{frameId:(await c.send("Page.getFrameTree")).frameTree.frame.id});
  const style=text=>c.send("CSS.setStyleSheetText",{styleSheetId,text});
  async function sample(name,scope,keyboard=false){
    await delay(240);
    const raw=await ev("("+describe+")("+JSON.stringify(scope)+")");
    const {result,focus:target}=raw;
    assert.ok(result.length>0,"empty scope "+name);
    const visible=await c.screenshot();
    await writeFile(join(output,name+".png"),visible);
    // Keep borders, dimensions and compositing unchanged. Only the glyph
    // fill, icon pixels and outline are made transparent for background sampling.
    let bytes;
    try{
      await style("*{-webkit-text-fill-color:transparent!important;text-shadow:none!important;outline-color:transparent!important;transition:none!important} button svg,.tree-row svg {opacity:0!important}");
      await delay(70);
      bytes=await c.screenshot();
    } finally {await style("");}
    await writeFile(join(output,name+"-background.png"),bytes);
    const bg=decodePng(bytes), fg=decodePng(visible);
    assert.deepEqual([bg.width,bg.height],[fg.width,fg.height]);
    const pixel=(screen,x,y)=>{
      const u=Math.floor(x*screen.width/raw.width),v=Math.floor(y*screen.height/raw.height);
      assert.ok(u>=0&&v>=0&&u<screen.width&&v<screen.height);
      const index=(v*screen.width+u)*4;
      return [...screen.data.slice(index,index+3)];
    };
    for(const item of result){
      const samples=[-.26,0,.26].map(p=>pixel(bg,item.x+item.width*p,item.y));
      const alpha=item.opacity*item.color[3]/255;
      item.pairs=samples.map(background=>{
        const foreground=background.map((b,i)=>Math.round(b+(item.color[i]-b)*alpha));
        return {background,foreground,ratio:contrastRatio(foreground,background)};
      });
      item.ratio=Math.min(...item.pairs.map(row=>row.ratio));
      item.floor=item.kind==="text"?4.5:3;
      if(item.ratio<item.floor)failures.push({name,id:item.id||item.class,label:item.label,ratio:item.ratio,kind:item.kind,disabled:item.disabled});
      const key=item.disabled?"disabled":item.kind;
      counts[key]=(counts[key]??0)+1;
    }
    if(keyboard){
      assert.ok(target.id&&target.visible&&target.width>=2&&target.outline==="solid",JSON.stringify(target));
      const inset=-target.offset-target.width/2;
      const points=[[target.x+inset,target.y+target.h/2],[target.x+target.w-inset,target.y+target.h/2],
        [target.x+target.w/2,target.y+inset],[target.x+target.w/2,target.y+target.h-inset]];
      target.edges=points.map(([x,y])=>{
        const ring=pixel(fg,x,y), under=pixel(bg,x,y);
        return {x,y,ring,under,ratio:contrastRatio(ring,under)};
      });
      for(const edge of target.edges)if(edge.ratio<3)failures.push({name,id:target.id,kind:"outline",ratio:edge.ratio});
      counts.focus=(counts.focus??0)+1;
    }
    data.observations.push({name,scope,count:result.length,focus:target});
    await writeFile(join(output,name+".json"),JSON.stringify(raw,null,2));
    await writeFile(join(output,"contrast.json"),JSON.stringify({counts,failures},null,2));
    console.log(name,result.length,failures.length);
  }
  const pointer=async (id,type="mouseMoved")=>{
    const point=await ev("(()=>{const r="+query(id)+".getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await c.send("Input.dispatchMouseEvent",{type,...point,...(type==="mouseMoved"?{}:{button:"left",clickCount:1,buttons:type==="mousePressed"?1:0})});
  };
  const tab=async id=>{await key("Tab","Tab",9);await focus(id);};
  await c.send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await wait("!!"+query("preset-empty"));
  await sample("launch",".topbar,.launch-anvil,.statusbar");
  await tab("start.open");
  await sample("keyboard-launch",".launch-anvil",true);
  await pointer("start.new");
  await wait(query("start.new")+".matches(':hover')");
  await sample("hover",".launch-anvil");
  await pointer("start.new","mousePressed");
  await wait(query("start.new")+".matches(':active')");
  await sample("pressed",".launch-anvil");
  await c.send("Input.dispatchMouseEvent",{type:"mouseMoved",x:2,y:2,buttons:1});
  await c.send("Input.dispatchMouseEvent",{type:"mouseReleased",x:2,y:2,button:"left",clickCount:1,buttons:0});
  if(await ev("!!document.querySelector('dialog[open]')"))await escape();
  await click("menu.file"); await sample("file-menu","[role=menu]");
  await click("file.about");
  await wait("!!document.querySelector('dialog[open]')");
  await sample("about","dialog[open]");
  await escape();
  await submit("new bryce");
  await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true' && !!document.querySelector('.viewport-instruments')");
  const tree=await ev("document.querySelector('.tree-row')?.dataset.agentId");
  await pointer(tree);
  await sample("tree-hover",".workspace__panel--left");
  await click(tree);
  await wait("!!document.querySelector('.tree-row.is-selected')");
  await tab("tab-render");
  await sample("selected",".workspace__panel--left,.props__rail",true);
  const zoom=async factor=>c.send("Emulation.setDeviceMetricsOverride",{
    width:Math.floor(1440/factor),height:Math.floor(900/factor),deviceScaleFactor:factor,mobile:false});
  await zoom(1.25);
  await sample("keyboard-zoom",".props__rail",true);
  await zoom(1);
  await sample("toolbar",".viewport-toolbar,.viewport-instruments,.camera-strip,.viewport-attribution,.statusbar");
  for (const id of ["render","scene","light","atmosphere","map","object","animation"]) {
    await click("tab-"+id);
    await sample("tab-"+id,".props");
  }
  await click("workspace.cartography");
  await sample("layers",".workspace__panel--left");
  await submit("invalid-command",{status:"failed",keep:true,byKey:true});
  await sample("validation","dialog[open]",true);
  await zoom(1.25);
  await sample("validation-zoom","dialog[open]",true);
  await zoom(1);
  await escape();
  for(const name of ["A.studio3d","west.tif","east.tif","survey.geojson"]){
    await copyFile(join("docs","vp18-fixtures",name),join(workspace,name));
  }
  await submit('open "'+join(workspace,"A.studio3d")+'"',{decision:"discard"});
  await wait("!!document.querySelector('.terrain-compatibility')");
  await sample("warning",".terrain-compatibility,.statusbar");
  assert.ok(counts.text>40&&counts.icon>10&&counts.disabled>0&&counts.focus>=3,JSON.stringify(counts));
  data.counts=counts;
  assert.equal(failures.length,0,JSON.stringify(failures.slice(0,10)));
});
