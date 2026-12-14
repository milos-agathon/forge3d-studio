// Bind WebView2's accessible tree to semantic control IDs through immutable DOM backend IDs.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";
import {dom} from "./desktop.mjs";

function mounted(){
  const modal=[...document.querySelectorAll("dialog[open]")].find(d=>d.contains(document.activeElement)
    && d===document.activeElement.closest("dialog"));
  const root=modal??document;
  const ids=[...document.querySelectorAll("[data-agent-id]")].map(el=>el.dataset.agentId);
  const controls=[...root.querySelectorAll("button,input,textarea,select,summary,a[href],[role=button],[role=tab],[role=option],[role=treeitem],[role=tabpanel],[role=combobox]")];
  if(modal) controls.unshift(modal);
  return {duplicates:ids.filter((id,i)=>!id || ids.indexOf(id)!==i),
    controls:controls.filter(el=>el.getClientRects().length && getComputedStyle(el).visibility==="visible"
      && !el.closest('[aria-hidden=true]')).map(el=>({
        id:el.dataset.agentId,tag:el.localName,label:el.getAttribute("aria-label"),
        disabled:!!el.disabled,tabIndex:el.tabIndex,
        described:el.getAttribute("aria-describedby")?.split(" ").map(id=>document.getElementById(id)?.textContent?.trim()??null),
        locator:!el.dataset.agentId?el.outerHTML.slice(0,200):undefined,
      }))};
}

export async function inspect(ui,label){
  const {c,ev,record}=ui;
  const report=await ev("("+mounted+")()");
  const {root}=await c.send("DOM.getDocument",{depth:-1});
  const {nodes}=await c.send("Accessibility.getFullAXTree");
  const domIds=new Map();
  function visit(element){
    const attrs=element.attributes??[];
    for(let i=0;i<attrs.length;i+=2)if(attrs[i]==="data-agent-id")domIds.set(attrs[i+1],element.backendNodeId);
    for(const child of element.children??[])visit(child);
  }
  visit(root);
  const byId=new Map(nodes.filter(node=>!node.ignored&&node.backendDOMNodeId).map(node=>[node.backendDOMNodeId,node]));
  const errors=report.duplicates.map(id=>"duplicate "+id);
  for(const control of report.controls){
    const node=byId.get(domIds.get(control.id));
    control.role=node?.role?.value;
    control.name=node?.name?.value;
    if(!control.id||!control.role||!control.name?.trim())errors.push("missing ID, role or accessible name "+JSON.stringify(control));
    if(control.described?.some(text=>!text))errors.push("broken description "+control.id);
  }
  await record("accessibility",{label,errors,...report});
  return {controls:report.controls,errors};
}

export async function ring(ui,id){
  const {ev,record,key,wait}=ui;
  await key("Tab");
  await ev(dom(id)+".focus()");
  await wait("document.activeElement==="+dom(id),2000);
  await delay(55);
  const result=await ev('('+function(){
    const el=document.activeElement;
    const target=el.closest(".toggle")?.querySelector(".toggle__track")??el;
    const style=getComputedStyle(target);
    const r=target.getBoundingClientRect();
    const extent=parseFloat(style.outlineOffset)+parseFloat(style.outlineWidth);
    const clipped=[];
    for(let p=target.parentElement;p;p=p.parentElement){
      const ps=getComputedStyle(p),b=p.getBoundingClientRect();
      if((ps.overflowX!=="visible" && (b.left>r.left-extent+.5||b.right<r.right+extent-.5))||
        (ps.overflowY!=="visible" && (b.top>r.top-extent+.5||b.bottom<r.bottom+extent-.5)))clipped.push(p.className);
    }
    return {visible:el.matches(":focus-visible"),id:el.dataset.agentId,outline:style.outline,color:style.outlineColor,
      width:parseFloat(style.outlineWidth),shadow:style.boxShadow,background:style.backgroundColor,clipped,
      rectangle:r.toJSON(),screen:[innerWidth,innerHeight],inside:r.left>=extent-.5&&r.right<=innerWidth-extent+.5
        && r.top>=extent-.5&&r.bottom<=innerHeight-extent+.5};
  }.toString()+')()');
  await record("focus",result);
  return result.visible && (result.width>=1||result.shadow!=="none") && result.inside && result.clipped.length===0;
}

export function unchanged(controls,before,prefix) {
  const identity=items=>items.filter(item=>item.id?.startsWith(prefix)).map(({id,role,name})=>[id,role,name]).sort();
  const expected=identity(before);
  assert.ok(expected.length>0,"nothing to compare for "+prefix);
  assert.deepEqual(identity(controls),expected);
}
