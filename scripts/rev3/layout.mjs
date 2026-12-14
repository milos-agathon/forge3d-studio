// Check the real shell as the window shrinks, with separately observed large
// text, banner, queue and inspector states. The device metrics are emulated.
import assert from "node:assert/strict";
import {join} from "node:path";
import {cp} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {invoke} from "../vp01/cdp.mjs";
import {desktop,dom,options} from "./desktop.mjs";
import {sha256File} from "../package-windows-inputs.mjs";

const opt=options();
const screens=[[1024,640],[1440,900],[1920,1080]];
const layouts=screens.flatMap(([w,h])=>[
  {w,h,scale:1},{w,h,scale:1,large:true},{w,h,scale:1.25},{w,h,scale:1.5},{w,h,scale:2}
]);
const areas={
  main:".topbar button, .statusbar button, .statusbar summary, .props__tab, .recovery button, .render-queue button",
  toolbar:".camera-strip button,.viewport-toolbar button,.viewport-overflow button",
  panel:".viewport-overflow:popover-open button",
  add:".add-menu__dropdown button",
  animation:".timeline button,.timeline select,.timeline input",
  file:".menu__dropdown button",
  view:".menu__dropdown button",
};
function inspect(selector) {
  const box=(r)=>[r.x,r.y,r.width,r.height];
  const root=document.documentElement;
  const viewport=document.querySelector(".viewport");
  const controls=[],failures=[];
  const measure=el=>{
    const id=el.dataset.agentId;
    if(!el.getClientRects().length || getComputedStyle(el).visibility!=="visible")return;
    if(!el.disabled)el.focus({preventScroll:true});
    el.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
    const r=el.getBoundingClientRect();
    const style=getComputedStyle(el);
    const focus=el.matches(":focus-visible");
    const problems=[];
    const extent=focus?Math.max(0,parseFloat(style.outlineOffset)+parseFloat(style.outlineWidth)):0;
    const inside=(a,b,c,d)=>a-extent>=c-.5 && b+extent<=d+.5;
    if(!inside(r.left,r.right,0,innerWidth)||!inside(r.top,r.bottom,0,innerHeight))problems.push("screen");
    for(let p=el.parentElement;p && p!==document.body;p=p.parentElement){
      const ps=getComputedStyle(p),b=p.getBoundingClientRect();
      if((ps.overflowX!=="visible" && !inside(r.left,r.right,b.left,b.right))||
         (ps.overflowY!=="visible" && !inside(r.top,r.bottom,b.top,b.bottom)))problems.push("clip "+p.className);
      // Top layer geometry is clipped by the panel and screen. The panel
      // itself escapes its host's overflow clip. Still require real hit tests.
      if(p.matches(":popover-open"))break;
    }
    const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    if(!el.disabled && !el.contains(hit))problems.push("covered by "+(hit?.dataset.agentId||hit?.className||hit?.tagName));
    if(el.localName==="button"&&el.scrollWidth>el.clientWidth+1&&style.overflowX!=="visible")problems.push("text width");
    if(!id)problems.push("missing ID");
    if(!el.disabled && document.activeElement!==el)problems.push("focus");
    if(focus && parseFloat(style.outlineWidth)<1 && style.boxShadow==="none")problems.push("ring");
    const row={id,disabled:!!el.disabled,focus,outline:style.outline,rect:box(r),textSize:parseFloat(style.fontSize),problems};
    controls.push(row);
    if(problems.length)failures.push(row);
  };
  document.querySelectorAll(selector).forEach(measure);
  const clipped=[];
  for(const el of [root,document.body,...document.querySelectorAll(".app,.topbar,.workspace,.workspace__center,.statusbar,.recovery,.render-queue,.timeline")]){
    if(el.scrollWidth>el.clientWidth+1 || el.scrollHeight>el.clientHeight+1)clipped.push({
      element:el.className || el.tagName,client:[el.clientWidth,el.clientHeight],scroll:[el.scrollWidth,el.scrollHeight]});
  }
  return {size:[innerWidth,innerHeight],dpr:devicePixelRatio,client:[viewport.clientWidth,viewport.clientHeight],
    canvas:[...viewport.querySelectorAll("canvas")].filter(c=>!c.hidden).map(c=>[c.className,c.width,c.height]),
    clipped,failures,controls,scroll:[scrollX,scrollY],hidden:!!document.querySelector(".workspace--no-props"),
    recovery:!!document.querySelector(".recovery"),warning:!!document.querySelector(".terrain-compatibility"),
    queue:!!document.querySelector(".render-queue"),timeline:!!document.querySelector(".timeline"),
    hook:!!document.querySelector("[data-viewport-backend]")&&!!document.querySelector(".viewport-readout__cursor dd")};
}
const fontTargets="button, input, select, summary, .recovery__text *, .terrain-compatibility, .render-job__label";
const enlarge="("+function(selector){
  return [...document.querySelectorAll(selector)].filter(e=>e.getClientRects().length).map((el,i)=>{
    const px=parseFloat(getComputedStyle(el).fontSize);
    el.setAttribute("data-rev3-font",String(i));
    return {i,px};
  });
}.toString()+")("+JSON.stringify(fontTargets)+")";
await desktop(opt,async({launch,write,record})=>{
  const rows=[],issues=[],root=join(opt.out,"fixtures");
  const enabled=phase=>!opt.cases?.length||opt.cases.includes(phase);
  const error=(row,what,detail)=>issues.push({phase:row.phase,mode:row.mode,area:row.area,what,detail});
  const run=async(ui,phases)=>{
    const {c,ev,key,click,wait,shot}=ui;
    await c.send("DOM.enable");
    await c.send("CSS.enable");
    const {frameTree}=await c.send("Page.getFrameTree");
    const {styleSheetId}=await c.send("CSS.createStyleSheet",{frameId:frameTree.frame.id});
    const applyStyle=text=>c.send("CSS.setStyleSheetText",{styleSheetId,text});
    const cycle=async()=>ev("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
    const resetText=async()=>{await applyStyle("");await ev("document.querySelectorAll('[data-rev3-font]').forEach(e=>e.removeAttribute('data-rev3-font'));true")};
    const failedShots=new Set();
    for(const phase of phases){
      if(!enabled(phase))continue;
      if(phase==="animation")await ui.command("tab animation");
      if(phase==="queue"){
        await ui.command("tab render");
        await ui.command("render "+JSON.stringify(join(root,"layout.png").replaceAll("\\","/")),
          {expected:["queued","running","completed"],timeout:135000});
        await wait("!!"+dom("queue.clear"),150000);
        await wait("!!document.querySelector('.render-job--done')");
      }
      if(phase==="warning"){
        if(await ev("!!"+dom("queue.clear")))await click("queue.clear");
        await ui.command("open "+JSON.stringify(join(root,"A.studio3d").replaceAll("\\","/")));
        await wait("!!document.querySelector('.terrain-compatibility')");
      }
      await wait("!!document.querySelector('[data-viewport-backend]') && !!document.querySelector('.viewport')");
      console.log("layout",phase);
      for(const {w,h,scale,large} of layouts){
        const width=Math.round(w/scale),height=Math.round(h/scale);
        await c.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:scale,mobile:false});
        await wait("innerWidth==="+width+"&&innerHeight==="+height+"&& devicePixelRatio==="+scale);
        await cycle();
        if(large){
          const fonts=await ev(enlarge);
          await applyStyle(fonts.map(({i,px})=>'[data-rev3-font="'+i+'"] {font-size:'+(px*1.5)+'px !important;}').join("\n"));
          await wait("Math.abs(parseFloat(getComputedStyle(document.querySelector('[data-rev3-font=\"0\"]')).fontSize)-"+(fonts[0].px*1.5)+")<0.1");
          await delay(240);
        }
        const mode=w+"x"+h+"-"+(large?"text150":scale);
        const snapshot=async(area,required=[])=>{
          const count=issues.length;
          const row={mode,phase,area,...await ev("("+inspect.toString()+")("+JSON.stringify(areas[area])+")")};
          if(row.failures.length)error(row,"focus and access",row.failures.map(e=>[e.id,e.problems]));
          if(row.clipped.length)error(row,"unintended overflow",row.clipped);
          if(row.scroll.some(Boolean))error(row,"page scrolled",row.scroll);
          if(row.client.some(n=>n<1))error(row,"empty viewport",row.client);
          if(!row.hook)error(row,"missing readout or backend");
          const ids=row.controls.map(e=>e.id);
          const missing=required.filter(id=>!ids.includes(id));
          if(missing.length)error(row,"unreachable actions",missing);
          if(area==="main"){
            const banner=phase==="recovery",hidden=phase==="hidden";
            if(row.recovery!==banner||row.hidden!==hidden||row.queue!==(phase==="queue")||
              row.warning!==(phase==="warning")||row.timeline!==(phase==="animation"))
              error(row,"wrong mounted state");
            if(["default","hidden","animation"].includes(phase)&&scale===1){
              const expected=[w-272-(hidden?0:352)-22,h-106];
              if(expected.some((n,i)=>n!==row.client[i]))error(row,"fixture dimensions",{expected,got:row.client});
            }
          }
          rows.push(row);
          await record("layout",{phase,area,mode,client:row.client,issues:issues.slice(count)});
          const key=phase+"-"+area;
          if((count!==issues.length&&!failedShots.has(key))||area==="main"&&
            ((scale===1&&!large)||w===1024&&(large||scale===2)))await shot(phase+"-"+mode+"-"+area);
          if(count!==issues.length)failedShots.add(key);
          return row;
        };
        const main=await snapshot("main",["menu.file","menu.view","workspace.scene","workspace.cartography",
          "open-command-forge","render-still","save-project","status.engine","status-perf-tier","hibernate",
          ...(phase==="hidden"?[]:["tab-render","tab-animation"]),...(phase==="queue"?["queue.clear"]:[]),
          ...(width<=1180?["status.details"]:[])]);
        if(width<=1180){
          await ev(dom("status.details")+".focus()");
          await key("Enter");await wait("!!document.querySelector('.statusbar__compact[open]')");
          const reach=await ev("(()=>{const e=document.querySelector('.statusbar__details'),r=e.getBoundingClientRect();return {text:e.innerText,onscreen:r.top>=0&&r.left>=0&&r.bottom<=innerHeight&&r.right<=innerWidth}})()");
          if(!reach.onscreen||!/autosave/i.test(reach.text)||!/selected/i.test(reach.text))error(main,"incomplete compact status",reach);
          await key("Enter");await wait("!document.querySelector('.statusbar__compact[open]')");
        }
        if(phase==="recovery")assert.equal(main.controls.filter(e=>e.id?.startsWith("recovery.")).length,3);
        if(phase==="animation")await snapshot("animation",["timeline.play","timeline.record","timeline.playhead","timeline.render"]);
        if(phase==="default"||phase==="hidden"){
          for(const area of ["file","view"]){
            await click("menu."+area);
            await wait("!!document.querySelector('.menu__dropdown')");
            await snapshot(area,area==="file"?["file.new","file.open","file.save-as","file.close",
              ...(width<=760?["file.undo","file.redo"]:[])]:["profile-high","profile-auto","profile-eco","view.hints","view.properties",
              ...(width<=760?["view.objects"]:[])]);
            await key("Escape");
            await wait("!document.querySelector('.menu__dropdown')");
          }
        }
        const overflow=await ev("!!"+dom("toolbar.more")+"?.offsetWidth");
        if(overflow){
          await snapshot("toolbar",["tool.select","tool.move","tool.rotate","tool.scale","toolbar.more"]);
          await ev(dom("toolbar.more")+".focus()");await key("Enter");
          await wait("!!document.querySelector('.viewport-overflow:popover-open')");
        }
        await snapshot(overflow?"panel":"toolbar",["viewport.add","mode.solid","mode.material","mode.rendered","viewport.fly","viewport.camera",
          "axes.world","axes.object","viewport.delete","viewport.duplicate",
          "camera-iso","camera-top","camera-north","camera-fit","camera-in","camera-out"]);
        if(overflow){
          await ev(dom("viewport.add")+".focus()");await key("Enter");
          await snapshot("add",["viewport.add.cube","viewport.add.sphere","viewport.add.plane","viewport.terrain","viewport.gltf"]);
          await key("Escape");
          await wait("!document.querySelector('.add-menu__dropdown')&&!!document.querySelector('.viewport-overflow:popover-open')");
          await key("Escape");
          await wait("!document.querySelector('.viewport-overflow:popover-open')");
        }
        if(large)await resetText();
        await ev("document.activeElement?.blur();true");
      }
      await c.send("Emulation.clearDeviceMetricsOverride");
      if(phase==="hidden"){await key("n");await wait("!document.querySelector('.workspace--no-props')");}
      await write("layout-progress",{issues,rows});
    }
  };
  await cp("docs/vp18-fixtures",root,{recursive:true});
  const protectedSource=join(root,"A.studio3d");
  const before=await sha256File(protectedSource);
  const ui=await launch("default");
  await ui.click("menu.view");await ui.click("view.renderer.compatibility");
  await ui.command('new bryce; size 128 96; save "' + join(root,"layout.studio3d")+'"');
  await ui.wait("!!document.querySelector('.viewport-readout__cursor dd')");
  await run(ui,["default"]);
  if(enabled("hidden")){
    await ui.ev("document.activeElement?.blur();true");await ui.key("n");
    await ui.wait("!!document.querySelector('.workspace--no-props')");
    await run(ui,["hidden"]);
  }
  await run(ui,["animation","queue","warning"]);
  assert.equal(await sha256File(protectedSource),before);
  if(enabled("recovery")){
    await ui.command("exposure 1.07");
    const recovery=await invoke(ui.c,"autosave_now");
    assert.ok(recovery?.id);
    const restarted=await launch("recovery");
    await restarted.wait("!!"+dom("recovery."+recovery.id+".restore"));
    await restarted.command("new bryce");
    await restarted.wait("!!document.querySelector('.recovery') && !!document.querySelector('.viewport-readout__cursor dd')");
    await run(restarted,["recovery"]);
  }
  await write("layout",{issues,rows,protectedSha256:before});
  console.log("areas",rows.length,"controls",rows.reduce((n,r)=>n+r.controls.length,0),"issues",issues.length);
  assert.deepEqual(issues,[]);
});
