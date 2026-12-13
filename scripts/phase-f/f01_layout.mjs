// Packaged responsive checks under real WebView layout and text growth.
import assert from "node:assert/strict";
import { writeFile,copyFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runDesktop } from "./desktop_probe.mjs";

const sizes=[[1024,640],[1280,720],[1366,768],[1440,900],[1920,1080]];
const target = ".topbar button,.statusbar :is(button,summary),.viewport-toolbar button,.props__rail button,"+
  ".launch-anvil button,.recovery button,.render-queue button,.timeline button,.props__body button,"+
  ".workspace__panel--left button,.command-forge[open] :is(button,input),.camera-strip button,.viewport-instruments button,.inspector-body button";
function inspect(selector) {
  const box=e=>e.getBoundingClientRect();
  const dimensions=el=>el && [box(el).width,box(el).height];
  const canvas=document.querySelector(".viewport canvas.viewport-canvas:not([hidden])");
  const rows=[];
  const dialog=document.querySelector("dialog[open]");
  const elements=[...(dialog??document).querySelectorAll(selector)];
  for(const el of elements){
    const s=getComputedStyle(el), rect=box(el);
    if(!rect.width || !rect.height || s.visibility!=="visible")continue;
    let left=0,top=0,right=innerWidth,bottom=innerHeight,scroll=false;
    for(let n=el.parentElement;n;n=n.parentElement) {
      const r=box(n), p=getComputedStyle(n);
      if(["scroll","auto"].includes(p.overflowY) && n.scrollHeight>n.clientHeight)scroll=true;
      if(p.overflowX!=="visible") {left=Math.max(r.left,left);right=Math.min(r.right,right);}
      if(p.overflowY!=="visible") {top=Math.max(r.top,top);bottom=Math.min(r.bottom,bottom);}
    }
    const cx=rect.left+rect.width/2,cy=rect.top+rect.height/2;
    const clippedX=rect.left<left-1 || rect.right>right+1;
    const clippedY=rect.top<top-1 || rect.bottom>bottom+1;
    const cutText=el.tagName!=="INPUT" && (el.scrollWidth>el.clientWidth+2||el.scrollHeight>el.clientHeight+2) &&
      !el.title && !el.querySelector("[title]");
    const hit=document.elementFromPoint(cx,cy);
    const blocked=!el.disabled&&!el.contains(hit)&&!clippedY&&!clippedX;
    const reason=[clippedX?"horizontal":null,clippedY&&!scroll?"vertical":null,cutText?"label":null,blocked?"covered":null].filter(Boolean);
    rows.push({id:el.dataset.agentId,role:el.getAttribute("role")??el.tagName,disabled:!!el.disabled,
      rect:[rect.x,rect.y,rect.width,rect.height],font:parseFloat(s.fontSize),scroll,
      extent:[el.scrollWidth,el.clientWidth,el.scrollHeight,el.clientHeight],reason,
      coveredBy:blocked?(hit?.dataset.agentId||hit?.className?.baseVal||hit?.className||hit?.tagName):null});
  }
  return {client:[innerWidth,innerHeight],page:[document.documentElement.scrollWidth,document.documentElement.scrollHeight],
    canvas:dimensions(canvas), backing:canvas?[canvas.width,canvas.height]:null,rows,
    status:document.querySelector(".statusbar")?.innerText,warning:!!document.querySelector(".terrain-compatibility"),
    recovery:!!document.querySelector(".recovery"),queue:!!document.querySelector(".render-job"),
    timeline:!!document.querySelector(".timeline"), panel:!!document.querySelector(".workspace__panel--right"),
    overflow:!!document.querySelector(".statusbar__compact summary")?.offsetWidth};
}

await runDesktop("5.3 layout and reachable actions",async api=>{
  const {c,ev,wait,key,submit,click,data,workspace,screenshot,output,native,state,escape}=api;
  const files=[];
  const outcomes=[];
  await c.send("DOM.enable");
  await c.send("CSS.enable");
  const style=async()=>{
    const {frameTree}=await c.send("Page.getFrameTree");
    const {styleSheetId}=await c.send("CSS.createStyleSheet",{frameId:frameTree.frame.id});
    return text=>c.send("CSS.setStyleSheetText",{styleSheetId,text});
  };
  let css=await style();
  const setMetrics=async(w,h,factor)=>{
    await c.send("Emulation.setDeviceMetricsOverride",{width:Math.floor(w/factor),height:Math.floor(h/factor),
      mobile:false,deviceScaleFactor:factor});
    await wait("innerWidth==="+Math.floor(w/factor)+"&&innerHeight==="+Math.floor(h/factor));
    await delay(120);
  };
  const measure=async(label,selected=sizes)=>{
    for(const [w,h] of selected)for(const mode of ["normal","zoom-125","large-text-150"]){
      const zoom=mode==="zoom-125"?1.25:1;
      await setMetrics(w,h,zoom);
      if(mode==="large-text-150"){
        const rules=await ev("(()=>{const els=[...document.querySelectorAll('.app *')].filter(e=>e instanceof HTMLElement&&"+
          "e.getClientRects().length&&e.childNodes.length&&[...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()));"+
          "return els.map((e,i)=>{e.dataset.f01Text=i;return '[data-f01-text=\"'+i+'\"] {font-size:'+parseFloat(getComputedStyle(e).fontSize)*1.5+'px !important}'})})()");
        assert.ok(rules.length>10);
        await css(rules.join("\n"));
        await delay(220);
      }
      if(label!=="launch")await wait("!!document.querySelector('.viewport canvas.viewport-canvas:not([hidden])')?.getBoundingClientRect().width",80000);
      const result=await ev("("+inspect+")("+JSON.stringify(target)+")");
      const bad=result.rows.filter(x=>x.reason.length);
      const issues=[];
      if(new Set(result.rows.map(r=>r.id)).size!==result.rows.length||result.rows.some(r=>!r.id))issues.push("ambiguous action");
      if(result.page.some((v,i)=>v>result.client[i]+1))issues.push("page scrolling");
      if(label==="open" && mode==="normal" && [1024,1440].includes(w) &&
          JSON.stringify(result.canvas)!==JSON.stringify([w-646,h-106]))issues.push("fixture dimensions");
      if(label!=="launch"&&(!result.canvas||result.canvas.some(v=>!v)))issues.push("empty viewport");
      if(label==="collapsed"&&result.panel)issues.push("sidebar still open");
      if(label==="queue"&&!result.queue||label==="recovery"&&!result.recovery||label==="warning"&&!result.warning||
         label==="timeline"&&!result.timeline)issues.push("missing "+label);
      const id=[label,w,h,mode].join("-");
      const record={id,label,width:w,height:h,mode,zoom,...result,issues};
      if(w===1024||w===1440&&mode==="normal"||bad.length||issues.length)record.image=await screenshot(id);
      if(result.overflow){
        await click("status.details");
        await wait("document.querySelector('.statusbar__compact[open]')?.innerText?.length>5");
        record.details=await ev("document.querySelector('.statusbar__details').getBoundingClientRect().toJSON()");
        if(record.details.x<0||record.details.right>result.client[0]||record.details.y<0)issues.push("status disclosure");
        await click("status.details");
      }
      if(mode==="large-text-150"){await css("");await delay(205);}
      await writeFile(join(output,id+".json"),JSON.stringify(record,null,2));
      files.push(id+".json");
      const brief={id,bad:bad.map(x=>[x.id,x.reason]),issues,actions:result.rows.length,canvas:result.canvas};
      outcomes.push(brief);
      if(bad.length||issues.length)console.log(JSON.stringify(brief).slice(0,400));
    }
    await setMetrics(1440,900,1);
    data.observations.push({label,completed:files.length});
    await writeFile(join(output,"layouts.json"),JSON.stringify(outcomes,null,2));
  };
  const reload=async()=>{
    await ev("window.__f01OldDocument=true");
    await c.send("Page.reload");
    await wait(async()=>ev("!window.__f01OldDocument && !!document.querySelector('.menu__button')").catch(()=>false));
    await wait("!!document.querySelector('.menu__button') && !!document.querySelector('.viewport')");
    css=await style();
    await delay(350);
  };
  await measure("launch");
  await submit("new bryce");
  await wait("document.querySelector('.viewport')?.dataset.terrainReady==='true'",90000);
  await measure("open");
  await click("tab-animation");
  await measure("timeline");
  await click("tab-render");
  await key("n","KeyN",78,0);
  await wait("!!document.querySelector('.workspace--no-props')");
  await measure("collapsed");
  await key("n","KeyN",78,0);
  await wait("!!document.querySelector('.workspace__panel--right')");
  await submit('size 160 144; render "' + join(workspace,"layout.png")+'"',{status:["queued","applied"]});
  await wait("!!document.querySelector('.render-job--done,.render-job--completed,.render-job--succeeded')",120000);
  await measure("queue");
  await submit("exposure 1.03");
  const recovery=await native("autosave_now");
  assert.ok(recovery.id);
  await reload();
  await wait("!!document.querySelector('.recovery')");
  await measure("recovery");
  for(const name of ["A.studio3d","west.tif","east.tif","survey.geojson"]){
    await copyFile(join("docs","vp18-fixtures",name),join(workspace,name));
  }
  await submit('open "'+join(workspace,"A.studio3d")+'"',{decision:(await state())?.dirty?"discard":undefined});
  await measure("warning");
  const failures=outcomes.filter(row=>row.bad.length||row.issues.length);
  assert.equal(failures.length,0,JSON.stringify(failures.slice(0,4)));
  assert.equal(files.length,7*sizes.length*3);
});
