// Self-contained for serializing into WebView2 or a standalone browser.
export function sample(){
  const paint=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
  const colors=new Map();
  function color(spec){
    if(!colors.has(spec)){
      paint.clearRect(0,0,1,1);
      paint.fillStyle=spec;paint.fillRect(0,0,1,1);
      const c=[...paint.getImageData(0,0,1,1).data];c[3]/=255;
      colors.set(spec,c);
    }
    return colors.get(spec);
  }
  const styles=new Map();
  function style(el){
    if(!styles.has(el))styles.set(el,getComputedStyle(el));
    return styles.get(el);
  }
  const over=(top,bottom)=>{
    const a=top[3]+bottom[3]*(1-top[3]);
    if(!a)return [0,0,0,0];
    return [0,1,2].map(i=>(top[i]*top[3]+bottom[i]*bottom[3]*(1-top[3]))/a).concat(a);
  };
  function compose(el,ink){
    let result=ink;
    for(let n=el;n;n=n.parentElement){
      const s=style(n);
      const mixed=over(result,color(s.backgroundColor));
      mixed[3]*=Number(s.opacity);
      result=mixed;
    }
    return over(result,[255,255,255,1]).slice(0,3);
  }
  const rows=[];
  const root=document.activeElement?.closest("dialog[open]")??document.querySelector(".app");
  for(const el of root.querySelectorAll("*")){
    const s=style(el);
    if(!el.getClientRects().length||s.visibility==="hidden"||el.closest("option,script,style,[hidden],.starter-art"))continue;
    const target=el.closest("[data-agent-id]");
    const host=el.closest("button,input,select,[role=treeitem],[role=tab]");
    const sample=(kind,ink,label)=>{
      const css=color(ink);
      const foreground=compose(el,css),background=compose(el,[0,0,0,0]);
      rows.push({id:target?.dataset.agentId,element:el.localName+"."+[...el.classList].join("."),
        label:label.trim().replace(/\s+/g," ").slice(0,55),kind,
        disabled:!!host?.disabled,selected:!!el.closest(".is-selected,.is-active,[aria-selected=true],[aria-pressed=true]"),
        focused:el.matches(":focus-visible"),hover:el.matches(":hover"),active:el.matches(":active"),
        warning:!!el.closest(".hint--warn,.hint--boxed,[role=alert],[data-status=failed]"),ink,
        foreground,background});
    };
    const label=[...el.childNodes].filter(n=>n.nodeType===3).map(n=>n.nodeValue).join(" ");
    if(label.trim()&&el.namespaceURI.endsWith("xhtml"))sample("text",s.color,label);
    if(el.matches('input:not([type=checkbox],[type=range],[type=color]),select,textarea')&&el.value)
      sample("text",s.webkitTextFillColor||s.color,el.value);
    if(el.matches('input[placeholder]')&&!el.value)sample("placeholder",getComputedStyle(el,"::placeholder").color,el.placeholder);
    if(el.matches("svg")&&host&&!el.closest(".axis-gizmo")){
      sample("graphic",s.stroke!=="none"?s.stroke:s.color,host.getAttribute("aria-label")??host.textContent);
    }
    if(el.matches(".tree-kind,.tree-icon,.layerrow__eye"))sample("graphic",s.color,"tree");
    if(el.matches(":focus-visible")&&parseFloat(s.outlineWidth)>0)sample("focus",s.outlineColor,"outline");
  }
  return rows;
}
