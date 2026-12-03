export function observePolygons(openFieldRings) {
  const fetch = window.fetch;
  const fixtures = new Map();
  window.vp15Raw = [];
  window.vp15Native = {};
  window.fetch = async function(resource, init) {
    const command = new URL(resource instanceof Request ? resource.url : resource,location.href).pathname;
    if (command==="/render_frame" || command==="/render_still") {
      const reply=await fetch.apply(this,arguments);
      const data=await reply.clone().json();
      window.vp15Native[command]={path:data.renderPath,width:data.width,height:data.height,
        ok:reply.headers.get("Tauri-Response")==="ok",error:typeof data==="string"?data:null};
      return reply;
    }
    if (!["/polygon_geometry","/vector_geometry"].includes(command)) return fetch.apply(this,arguments);
    const key = command + init?.body;
    const control = openFieldRings && window.vp15FieldControl;
    // Keep Field's control tied to the bridge bytes measured on its first
    // native load. Identical immutable geometry can then be replayed while
    // the real editor rebuilds its meshes after each Properties command.
    const reply = control && fixtures.has(key) ? fixtures.get(key).clone() : await fetch.apply(this,arguments);
    if (!fixtures.has(key) && openFieldRings && reply.headers.get("Tauri-Response")==="ok") fixtures.set(key,reply.clone());
    if (command !== "/polygon_geometry") return reply;
    const raw = await reply.clone().json();
    window.vp15Raw.push(structuredClone(raw));
    if (!control || !raw.exteriors) return reply;
    const open = ring => {
      if (ring.length && ring[0].every((v,i)=>v===ring.at(-1)[i])) ring.pop();
    };
    raw.exteriors.forEach(open);
    raw.holes.forEach(holes=>holes.forEach(open));
    return new Response(JSON.stringify(raw),{headers:reply.headers,status:reply.status});
  };
}

export function fieldOrder() {
  const {runtime:r} = __vp01FieldDiagnostics();
  const draws = [], restore = [];
  for (const mesh of r.overlay.children.filter(o=>o.renderOrder===3)) {
    mesh.geometry.computeBoundingSphere();
    const center = mesh.geometry.boundingSphere.center.clone().applyMatrix4(mesh.matrixWorld);
    const depth = center.clone().project(r.camera).z;
    const color = mesh.material.color;
    const onBefore = mesh.onBeforeRender;
    restore.push(()=>{mesh.onBeforeRender=onBefore;});
    mesh.onBeforeRender = function() {
      draws.push({layer:color.r>color.b?"red":"blue", depth, center:center.toArray()});
      return onBefore.apply(this,arguments);
    };
  }
  try {r.renderer.render(r.scene,r.camera);} finally {for(const reset of restore) reset();}
  // One material may draw both faces. Keep the first draw of each layer.
  return draws.filter((d,i)=>draws.findIndex(o=>o.layer===d.layer)===i);
}
