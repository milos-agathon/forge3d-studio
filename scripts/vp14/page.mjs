// Installed on the gated desktop page before opening the fixture. Keep the
// actual IPC responses and the vectors attached at successful runtime draws.
export async function observePage(studio, trace = false) {
  const originalFetch=window.fetch;
  window.geometryCalls=[];
  window.fetch=async function(resource,init) {
    const response=await originalFetch.apply(this,arguments);
    const url=new URL(resource instanceof Request?resource.url:resource,location.href);
    const cmd=url.pathname.slice(1);
    if (url.hostname==="ipc.localhost" && cmd==="open_project") {
      window.vp14Open=await response.clone().json();
    }
    if (url.hostname==="ipc.localhost" && ["vector_geometry","graticule_geometry","polygon_geometry"].includes(cmd)) {
      const body=await response.clone().json();
      geometryCalls.push({cmd,args:JSON.parse(init.body),body});
    }
    return response;
  };
  if (!studio) return;
  const module=await import("/forge3d-web/index.js");
  window.vp14Camera=module.Camera;
  const proto=module.Forge3DRuntime.prototype;
  const vectors=new WeakMap(), set=proto.setVectorLayers, render=proto.render;
  let passes;
  if (trace) {
    const begin = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function(desc) {
      if (passes) passes.push(desc.label ?? "");
      return begin.call(this,desc);
    };
  }
  proto.setVectorLayers=function(layers) {
    const result=set.call(this,layers);
    vectors.set(this,layers);
    return result;
  };
  proto.render=function() {
    if (trace) passes=[];
    const result=render.call(this);
    if (result && window.forge3dViewportDiagnostics?.().terrainViewport.owns(this)) {
      window.vp14Layers=vectors.get(this)?.snapshot().layers??[];
      window.vp14VectorReport=this.getVectorReport();
      if (trace) window.vp15Trace={passes,postFx:this.getPostFxReport()};
      if(window.vp14Audit) window.vp14Audit.push(window.vp14Layers.filter(l=>l.name!=="Studio helpers"));
    }
    return result;
  };
}

export function pixel(studio, point) {
  if (studio) {
    const s=forge3dViewportDiagnostics().terrainViewport.diagnosticSubmission;
    const camera=new vp14Camera(s.camera);
    const world=point.map((v,i)=>(v-s.placement.translation[i])/s.placement.scale);
    const projected=camera.worldToScreen(world,s);
    return [projected.x,projected.y];
  }
  const {runtime:r,three}=__vp01FieldDiagnostics();
  const v=new three.Vector3(...point).project(r.camera),c=r.renderer.domElement;
  return [(1+v.x)*c.width/2,(1-v.y)*c.height/2];
}

// Challenge the exact clipping columns in the Field screenshot. Temporarily
// extend the two clipped features to their source bounds and join the split
// runs at both the terrain edge and the exterior turn.
export function extendFieldLines() {
  const { runtime } = __vp01FieldDiagnostics();
  const replacements = [];
  let west = 0, east = 0;
  for (const mesh of runtime.overlay.children) {
    const original = mesh.geometry;
    const { instanceStart, instanceEnd } = original?.attributes ?? {};
    if (!instanceStart || !instanceEnd) continue;
    const positions = [], edge = [];
    let changed = false;
    for (let i = 0; i < instanceStart.count; i++) {
      for (const attribute of [instanceStart, instanceEnd]) {
        let x = attribute.getX(i);
        const y = attribute.getY(i), z = attribute.getZ(i);
        if (Math.abs(x + 6) < 1e-5) {
          x = -9;
          west++;
          changed = true;
        } else if (Math.abs(x - 6) < 1e-5) {
          edge.push([x, y, z]);
          x = 8.4;
          east++;
          changed = true;
        }
        positions.push(x, y, z);
      }
    }
    if (!changed) continue;
    if (edge.length === 2) {
      positions.push(...edge.flat());
      for (const [, y, z] of edge) positions.push(8.4, y, z);
    }
    replacements.push({ mesh, original, positions });
  }
  if (west !== 1 || east !== 2) throw Error("Unexpected Field clipping fixture endpoints");
  const restore = () => {
    for (const { mesh, original } of replacements) {
      if (mesh.geometry !== original) mesh.geometry.dispose();
      mesh.geometry = original;
    }
    runtime.needsRender = true;
  };
  try {
    for (const { mesh, original, positions } of replacements) {
      mesh.geometry = new original.constructor().setPositions(positions);
    }
    runtime.needsRender = true;
    window.vp14RestoreFieldLines = restore;
  } catch (error) {
    restore();
    throw error;
  }
}

export async function holdNextVector() {
  const { bridge }=await import("/src/bridge/env.ts");
  const original=bridge.vectorGeometry;
  bridge.vectorGeometry=async function(...args) {
    bridge.vectorGeometry=original;
    const result=await original.apply(this,args);
    await new Promise(resolve=>window.releaseGeometry=resolve);
    window.vp14Released=true;
    return result;
  };
}

export async function saddleControl() {
  const { compileVectorPacket }=await import("/forge3d-web/vector-geometry.js");
  const { VectorLayers }=await import("/forge3d-web/index.js");
  const { drapePolylines }=await import("/src/viewport/cartography.ts");
  const { studioUnitsPerGroundUnit }=await import("/src/viewport/forge3dWebMapping.ts");
  const heights=[0,8,8,0], input=[[[-.25,.5],[.5,.5],[1.25,.5]]];
  const terrain={resolution:2,heights,minElevation:0,maxElevation:8,spanXz:[1,1]};
  const scale=studioUnitsPerGroundUnit(terrain);
  const vertices=drapePolylines(input,terrain,[1,1],1,0).positions;
  const vectors=new VectorLayers();
  vectors.add({name:"saddle control",features:[{kind:"line",positions:[[0,0,0],[.5,0,0]],id:1}],
    style:{drape:true,drapeOffset:0}});
  const packet=compileVectorPacket(vectors,{width:2,height:2,heights:new Float32Array(heights),spacing:[1,1],domain:[0,8],exaggeration:1});
  return {input,groundVertices:[...vertices].map(v=>v/scale),automatic:packet.vertices[0][1]};
}
