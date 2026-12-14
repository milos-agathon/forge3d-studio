// An empty viewport can still retain the last vector pipeline cache through
// WebAssembly externrefs. Exercise a pair of real devices before opening Studio.
import assert from "node:assert/strict";
import {setTimeout as delay} from "node:timers/promises";

async function drawAndRetire() {
  const {Forge3DRuntime,VectorLayers}=await import(new URL("forge3d-web/index.js",document.baseURI).href);
  const devices=[],frames=[];
  const create=async()=>{
    const canvas=document.createElement("canvas");
    document.body.appendChild(canvas);
    const runtime=await Forge3DRuntime.create(canvas,{width:240,height:160,devicePixelRatio:1,memoryBudgetBytes:384*1024*1024});
    const ctx=canvas.getContext("webgpu");
    const {device}=ctx.getConfiguration();
    devices.push(new WeakRef(device));
    runtime.setCamera({position:[8,14,24],target:[8,0,8],up:[0,1,0],fovYDegrees:45,near:.05,far:1000});
    runtime.setTerrain({width:17,height:17,heights:Float32Array.from({length:17*17},(_,j)=>Math.sin(j*.1))});
    const vectors=new VectorLayers();
    vectors.add({name:"Test",style:{lineWidth:1,depthBias:0.01},features:[
      {id:1,kind:"line",positions:[[0,1,1],[9,1,10]],style:{color:[1,.8,0,1],opacity:1}}]});
    runtime.setVectorLayers(vectors);
    return {
      async draw(){
        frames.push(runtime.render());
        await device.queue.onSubmittedWorkDone();
      },
      async release(){
        runtime.setVectorLayers(null);
        runtime.dispose();
        ctx.unconfigure();
        device.destroy();
        canvas.remove();
        return {disposed:runtime.disposed,reason:(await device.lost).reason};
      }
    };
  };
  const first=await create(),second=await create();
  await first.draw();
  await second.draw();
  const a=await first.release();
  await second.draw();
  const b=await second.release();
  // Retain only weak references. A new vector renderer would otherwise
  // opportunistically sweep expired entries and hide the final device.
  window.__rev3VectorDevices=devices;
  return {frames,devices:[a,b]};
}

export async function verifyVectorCache({ev,c,ui}) {
  const result=await ev("("+drawAndRetire.toString()+")()");
  try {
    for(let i=0;i<2;i++){
      await c.send("HeapProfiler.collectGarbage");
      await delay(500);
    }
    result.retained=await ev("__rev3VectorDevices.map(x=>!!x.deref())");
    await ui.write("vector-devices",result);
    await ui.record("vector-devices",result);
    assert.deepEqual(result.frames,[true,true,true]);
    assert.deepEqual(result.devices,Array.from({length:2},()=>({disposed:true,reason:"destroyed"})));
    assert.deepEqual(result.retained,[false,false],"Vector cache retains a destroyed device");
  } finally {
    await ev("delete window.__rev3VectorDevices");
  }
}
