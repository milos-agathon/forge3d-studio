// Sample CSS colors computed by the running WebView, including group opacity
// and intermediate transparent fills. Keep cursor, active and focus states distinct.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {desktop,dom,options} from "./desktop.mjs";
import {contrastRatio} from "../phase-e/stats.mjs";

import {sample} from "./contrast-sample.mjs";
await desktop(options(),async({launch,record,write})=>{
  const ui=await launch("contrast");
  const {ev,c,key,click,wait,shot,command}=ui;
  const samples=[],bad=[],states={};
  const scan=async(name,screenshot=false)=>{
    await delay(240);
    const rows=await ev("("+sample+")()");
    assert.ok(rows.length,name);
    for(const r of rows){
      r.state=name;
      r.ratio=contrastRatio(r.foreground,r.background);
      r.minimum=["text","placeholder"].includes(r.kind)?4.5:3;
      samples.push(r);
      if(!(r.ratio>=r.minimum))bad.push(r);
    }
    states[name]=rows.length;
    await record("contrast",{name,count:rows.length,failed:rows.filter(r=>r.ratio<r.minimum).length});
    await write("contrast-failures",bad);
    if(screenshot)await shot(name);
  };
  const mouse=async(id,type)=>{
    const point=await ev('(()=>{const b='+dom(id)+'.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()');
    await c.send("Input.dispatchMouseEvent",{type,...point,button:type==="mouseMoved"?"none":"left",buttons:type==="mousePressed"?1:0,clickCount:1});
  };
  const interactive=async id=>{
    await key("Tab");
    await ev(dom(id)+".focus()");
    assert.ok(await ev(dom(id)+".matches(':focus-visible')"));
    await scan("focus-"+id,true);
    await mouse(id,"mouseMoved");await scan("hover-"+id);
    await mouse(id,"mousePressed");
    try{await scan("pressed-"+id,true);}
    finally{await mouse(id,"mouseReleased");}
  };
  await wait("document.querySelectorAll('.launch-presets button').length===6");
  await scan("launch",true);
  await interactive("start.new");
  await wait("!!"+dom("dialog.new")+"?.open");
  await scan("new",true);
  await key("Escape");
  await command("invalid",{expected:"failed",keep:true});
  await scan("validation",true);await ui.closePalette();
  const created=await command("new empty");
  const cube=created.state.project.scene.objects.find(o=>o.name==="Cube");
  await command("select object "+cube.id);
  await scan("selected-object",true);
  await interactive("tab-render");
  for(const id of ["scene","light","atmosphere","map","object","animation"]) {
    await click("tab-"+id);
    await wait("!!"+dom("panel."+id));
    await scan("tab-"+id,true);
  }
  await click("menu.file");await scan("file");await key("Escape");
  await click("menu.view");await scan("view");await key("Escape");
  await command("layer add ramp viridis; layer add graticule");
  await click("workspace.cartography");
  await scan("layers",true);
  await click("layers.add");await scan("add-layer");
  await click("layers.add");
  await command("close",{expected:"cancelled",answer:async()=>{
    await scan("confirmation",true);await key("Escape");
  }});
  const categories=Object.fromEntries(["disabled","focused","hover","active","selected","warning"].map(k=>[k,samples.filter(s=>s[k]).length]));
  const distinct=[...new Map(bad.map(r=>[[r.kind,r.element,r.disabled,r.ink,r.background.join(",")].join("/"),r])).values()];
  await write("contrast",samples);
  await write("contrast-summary",{states,count:samples.length,categories,failed:bad.length,distinct});
  assert.ok(Object.values(categories).every(Boolean),JSON.stringify(categories));
  assert.ok(samples.some(s=>s.kind==="focus")&&samples.some(s=>s.kind==="graphic"));
  assert.equal(bad.length,0,JSON.stringify(distinct.map(s=>[s.kind,s.element,s.disabled,s.ratio])));
});
